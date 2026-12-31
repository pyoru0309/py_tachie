"""まとめ動画: 複数プロジェクトを順番に並べ、再エンコードなしで 1 本の動画にする。

設計は ``dev_docs/plans/project-bundle.md``。絵はブラウザ (``static/js/bundle/``) が
プロジェクトごとに描いて既存の書き出し WebSocket へ送り、ここでは

  1. まとめ (並び順と書き出し設定) の保存。アプリ内は ``app_state/bundles/<id>.json``、
     追加した保管場所は ``<保管場所>/_bundles/<id>.json``
  2. パート (= プロジェクト 1 本ぶん) の音声 PCM 作成と検算
  3. 全パートの連結 (映像はコピー、音声は最後に 1 回だけ変換)

を受け持つ。

作業フォルダ (``.work_<まとめ ID>/``) は完成ファイルと同じ場所に置く。途中で止まっても
終わったパートは残り、次の書き出しで中身 (``project_fingerprint``) が同じなら使い回す。
完成ファイルは作業フォルダ内で作り、検算に通ってから正式な名前へ移す。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unicodedata
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from fastapi import APIRouter, HTTPException

from . import paths as _paths
from .config import ensure_config
from .export_video import _scene_total_duration, container_args
from .global_config import ffmpeg_executable, ffprobe_executable, resolve_video_preset
from .log_setup import app_logger
from .manifest import ensure_manifest
from .project_locations import (
    BUILTIN_LOCATION_ID,
    default_location_id,
    find_project_location,
    iter_project_dirs,
    load_locations,
    location_by_id,
)
from .scenario import ensure_scenario
from .timecode import PROJECT_FPS
from .utils import project_context, project_thumbnail_path, read_project_file, write_json_atomic
from .v2_export import _build_project_mux_command, allow_output_dir, get_export_plan
from .version import __version__

_log = app_logger("bundles")
router = APIRouter()

_ID_RE = re.compile(r"^bundle_[A-Za-z0-9_]{1,48}$")
MAX_ITEMS = 200
AUDIO_RATE = 48000  # 合成は常に 48kHz ステレオ。1 フレーム = ちょうど 2000 サンプル
AUDIO_CHANNELS = 2
AUDIO_BITRATES = ("128k", "192k", "256k", "320k")

_file_lock = threading.RLock()


class BundleError(Exception):
    """利用者に見せる失敗。``code`` は画面側の分岐用。"""

    def __init__(self, code: str, detail: str, status: int = 400, **extra: Any) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail
        self.status = status
        self.extra = extra

    def http(self) -> HTTPException:
        return HTTPException(
            status_code=self.status,
            detail={"code": self.code, "message": self.detail, **self.extra},
        )


def _nfc(value: Any) -> str:
    return unicodedata.normalize("NFC", str(value or "")).strip()


# ---------------------------------------------------------------------------
# まとめの保存
# ---------------------------------------------------------------------------


def _bundles_dir(location) -> Path:
    # 先頭の "_" はプロジェクト ID と衝突しない目印 (_output_root と同じ)。
    if location.id == BUILTIN_LOCATION_ID:
        return _paths.STATE_DIR / "bundles"
    return location.path / "_bundles"


def _check_id(bundle_id: str) -> None:
    if not _ID_RE.fullmatch(str(bundle_id or "")):
        raise BundleError("INVALID_ID", "まとめの ID が不正です")


def _iter_bundle_files() -> Iterable[tuple[Any, Path]]:
    """つながっている全保管場所のまとめ。同じ ID が複数あれば登録順で先勝ち。"""
    seen: set[str] = set()
    for location in load_locations():
        if not location.available:
            continue
        try:
            files = sorted(_bundles_dir(location).glob("bundle_*.json"))
        except OSError:
            continue
        for path in files:
            if _ID_RE.fullmatch(path.stem) and path.stem not in seen:
                seen.add(path.stem)
                yield location, path


def _find_bundle(bundle_id: str) -> tuple[Any, Path]:
    """まとめの (保管場所, ファイル)。未接続なら見つからない扱いにし、別の場所に作り直さない。"""
    _check_id(bundle_id)
    for location in load_locations():
        path = _bundles_dir(location) / f"{bundle_id}.json"
        if location.available and path.is_file():
            return location, path
    raise BundleError("NOT_FOUND", "まとめが見つかりません。保管場所が未接続か、削除されています", 404)


def _bundle_path(bundle_id: str) -> Path:
    return _find_bundle(bundle_id)[1]


def normalize_audio(raw: Any) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    codec = str(raw.get("codec") or "")
    bitrate = str(raw.get("bitrate") or "")
    return {
        "codec": codec if codec in ("aac", "pcm_s16le", "pcm_s24le") else "aac",
        "bitrate": bitrate if bitrate in AUDIO_BITRATES else "192k",
        "sampleRate": 44100 if raw.get("sampleRate") in (44100, "44100") else 48000,
    }


def normalize_bundle(raw: Any, bundle_id: str) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    items: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw.get("items") if isinstance(raw.get("items"), list) else []:
        project_id = _nfc(entry.get("projectId")) if isinstance(entry, dict) else ""
        if not project_id or len(items) >= MAX_ITEMS:
            continue
        item_id = str(entry.get("id") or "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", item_id) or item_id in seen:
            item_id = f"i_{uuid.uuid4().hex[:8]}"
        seen.add(item_id)
        items.append({"id": item_id, "projectId": project_id})
    export = raw.get("export") if isinstance(raw.get("export"), dict) else {}
    return {
        "version": 1,
        "id": bundle_id,
        "title": _nfc(raw.get("title"))[:80] or "まとめ動画",
        "items": items,
        "export": {
            "presetId": str(export.get("presetId") or "")[:64],
            "fast": export.get("fast") is not False,
            "audio": normalize_audio(export.get("audio")),
            "locationId": str(export.get("locationId") or "")[:64],
            # 保管場所ではなく、好きなフォルダに保存するとき (絶対パス)。空なら locationId。
            "folder": str(export.get("folder") or "").strip()[:1024],
        },
        # 作業フォルダを作った場所。保存先を変えた後も片付けられるように控える (サーバ専用)。
        "workDirs": [str(d) for d in raw.get("workDirs") or [] if isinstance(d, str)],
        "createdAt": str(raw.get("createdAt") or ""),
        "updatedAt": str(raw.get("updatedAt") or ""),
    }


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def load_bundle(bundle_id: str) -> dict[str, Any]:
    path = _bundle_path(bundle_id)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise BundleError("NOT_FOUND", "まとめが見つかりません", 404) from exc
    except (OSError, ValueError) as exc:
        raise BundleError("BROKEN", f"まとめを読めません: {exc}", 500) from exc
    return normalize_bundle(raw, bundle_id)


def list_bundles() -> list[dict[str, Any]]:
    out = []
    for location, path in _iter_bundle_files():
        try:
            bundle = load_bundle(path.stem)
        except BundleError as exc:
            _log.warning("skip %s: %s", path, exc)
            continue
        out.append({
            "id": bundle["id"], "title": bundle["title"],
            "itemCount": len(bundle["items"]), "updatedAt": bundle["updatedAt"],
            "locationId": location.id, "locationName": location.name,
        })
    out.sort(key=lambda item: (item["updatedAt"], item["id"]), reverse=True)
    return out


def create_bundle(payload: Any) -> dict[str, Any]:
    bundle_id = f"bundle_{datetime.now():%Y%m%d_%H%M%S}_{uuid.uuid4().hex[:4]}"
    bundle = normalize_bundle({**payload, "workDirs": []}, bundle_id)
    bundle["createdAt"] = bundle["updatedAt"] = _now()
    # 新規プロジェクトと同じ既定の保管場所に作る。未接続ならアプリ内に置く。
    location = location_by_id(default_location_id())
    if location is None or not location.available:
        location = location_by_id(BUILTIN_LOCATION_ID)
    with _file_lock:
        write_json_atomic(_bundles_dir(location) / f"{bundle_id}.json", bundle)
    return bundle


def move_bundle(bundle_id: str, location_id: str) -> dict[str, Any]:
    """まとめの情報だけを別の保管場所へ移す。プロジェクトと動画は動かさない。"""
    _require_idle(bundle_id)
    with _file_lock:
        source_location, source = _find_bundle(bundle_id)
        target_location = location_by_id(location_id)
        if target_location is None or not target_location.available:
            raise BundleError("LOCATION_MISSING", "保管場所が見つかりません。接続を確認してください", 409)
        if target_location.id != source_location.id:
            target = _bundles_dir(target_location) / source.name
            if target.exists():
                raise BundleError("CONFLICT", f"「{target_location.name}」に同じまとめがすでにあります", 409)
            bundle = load_bundle(bundle_id)
            try:
                write_json_atomic(target, bundle)
            except OSError as exc:
                raise BundleError(
                    "NOT_WRITABLE", f"「{target_location.name}」に書き込めません: {exc.strerror or exc}", 409,
                ) from exc
            source.unlink()  # 移した先に書けてから元を消す
    return {"locationId": target_location.id}


def update_bundle(bundle_id: str, payload: Any) -> dict[str, Any]:
    with _file_lock:
        current = load_bundle(bundle_id)
        payload = payload if isinstance(payload, dict) else {}
        merged = {**current, **{k: payload[k] for k in ("title", "items", "export") if k in payload}}
        bundle = normalize_bundle(merged, bundle_id)
        bundle["updatedAt"] = _now()
        write_json_atomic(_bundle_path(bundle_id), bundle)
    return bundle


def delete_bundle(bundle_id: str) -> None:
    """まとめと、その作業フォルダを消す。プロジェクトと完成した動画は消さない。"""
    path = _bundle_path(bundle_id)
    _require_idle(bundle_id)
    for work in _existing_work_dirs(bundle_id):
        shutil.rmtree(work, ignore_errors=True)
    path.unlink()


def replace_project_id(old_id: str, new_id: str) -> None:
    """プロジェクトの改名・移動で ID が変わったとき、全まとめの参照を付け替える。"""
    old, new = _nfc(old_id), _nfc(new_id)
    if not old or old == new:
        return
    with _file_lock:
        for _location, path in _iter_bundle_files():
            try:
                bundle = load_bundle(path.stem)
            except BundleError as exc:
                _log.warning("replace_project_id: skip %s: %s", path, exc)
                continue
            hit = False
            for item in bundle["items"]:
                if item["projectId"] == old:
                    item["projectId"] = new
                    hit = True
            if hit:
                write_json_atomic(path, bundle)


# ---------------------------------------------------------------------------
# プロジェクトの情報
# ---------------------------------------------------------------------------


def _scenario_frames(scenario_path: Path) -> tuple[Optional[int], int]:
    """保存済みシナリオから (総フレーム数, シーン数)。読むだけで書き戻さない。

    一覧表示用。旧形式などフレーム数が直接書かれていないものは None (書き出し時は
    正規化済みの plan を使うので、そこで正しい値になる)。
    """
    try:
        scenario = json.loads(scenario_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, 0
    scenes = [s for s in (scenario.get("scenes") or []) if isinstance(s, dict)]
    cuts = [c for s in scenes for c in (s.get("cuts") or []) if isinstance(c, dict)]
    if not cuts or any("durationFrame" not in c for c in cuts):
        return None, len(scenes)
    total = 0
    for index, scene in enumerate(scenes):
        sec = _scene_total_duration(scene, include_telops=(index == len(scenes) - 1))
        total += max(1, int(round(sec * PROJECT_FPS)))
    return total, len(scenes)


def list_bundle_projects() -> list[dict[str, Any]]:
    out = []
    for location, project_dir in iter_project_dirs():
        try:
            ctx = project_context(project_dir.name)
            project = read_project_file(ctx)
            frames, scenes = _scenario_frames(ctx.scenario_path)
        except Exception as exc:  # noqa: BLE001 — 1 件壊れていても一覧は出す
            _log.warning("project %s を読めません: %s", project_dir, exc)
            continue
        out.append({
            "id": _nfc(ctx.id),
            "title": project.get("title") or ctx.id,
            "thumbnail": project_thumbnail_path(ctx),
            "locationName": location.name,
            "frames": frames,
            "scenes": scenes,
            "sortTimestamp": project.get("lastOpenedAt") or project.get("updatedAt") or "",
        })
    out.sort(key=lambda p: p["sortTimestamp"], reverse=True)
    return out


def list_output_locations() -> list[dict[str, Any]]:
    out = []
    for loc in load_locations():
        free = None
        if loc.available:
            try:
                free = shutil.disk_usage(loc.path).free
            except OSError:
                pass
        out.append({
            "id": loc.id, "name": loc.name, "available": loc.available,
            "freeBytes": free, "isDefault": loc.id == default_location_id(),
        })
    return out


def _project_ctx(project_id: str):
    found = find_project_location(project_id)
    if found is None:
        raise BundleError(
            "PROJECT_MISSING",
            f"プロジェクト「{project_id}」が見つかりません。保管場所が未接続か、削除されています", 409,
        )
    return project_context(found[1].name)


# 描画結果に関わらないもの (キャッシュ・書き出し・バックアップ・ゴミ箱) は見ない。
_IGNORED_DIRS = {".trash", "_trash", "trash", "__pycache__"}


def _stat_tree(root: Path) -> Iterable[str]:
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in _IGNORED_DIRS and not d.startswith(".work_"))
        for name in sorted(files):
            if name.startswith("."):
                continue
            path = Path(base) / name
            try:
                stat = path.stat()
            except OSError:
                continue
            yield f"{path.relative_to(root).as_posix()}:{stat.st_size}:{stat.st_mtime_ns}"


def common_assets_signature() -> str:
    digest = hashlib.sha1()
    for line in _stat_tree(_paths.ASSETS_DIR):
        digest.update(line.encode("utf-8", "surrogatepass"))
    return digest.hexdigest()


def project_fingerprint(ctx, common_signature: str | None = None) -> str:
    """そのプロジェクトの絵と音を決めるもの一式の指紋。

    シナリオと設定類は中身、素材 (プロジェクト + 共通) は大きさと更新時刻で見る。
    シナリオは開くだけで正規化されて書き戻ることがあるので、先に正規化を済ませる。
    """
    ensure_config(ctx)
    ensure_scenario(ensure_manifest(ctx), ctx)
    digest = hashlib.sha1(__version__.encode())
    files = [ctx.scenario_path] + sorted(
        p for p in ctx.root.glob("*.json") if p.name != "project.json"
    )
    for path in files:
        try:
            digest.update(path.name.encode("utf-8", "surrogatepass") + path.read_bytes())
        except OSError:
            digest.update(b"-")
    for line in _stat_tree(ctx.root / "assets"):
        digest.update(line.encode("utf-8", "surrogatepass"))
    digest.update((common_signature or common_assets_signature()).encode())
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# 作業フォルダ
# ---------------------------------------------------------------------------


def _output_root(location) -> Path:
    # 組み込みは outputs/bundles、登録済みの保管場所はその直下。先頭の "_" は
    # プロジェクト ID (slugify が両端の "_" を落とす) と絶対に衝突しない目印。
    if location.id == BUILTIN_LOCATION_ID:
        return _paths.OUTPUT_DIR / "bundles"
    return location.path / "_bundle_outputs"


def _resolve_output_root(bundle: dict[str, Any]) -> Path:
    """完成ファイルを置くフォルダ。利用者が選んだフォルダは、無ければ作らずに止める。"""
    folder = bundle["export"]["folder"]
    if not folder:
        root = _output_root(_resolve_location(bundle))
        root.mkdir(parents=True, exist_ok=True)
        return root
    root = Path(folder)
    if not root.is_absolute() or not root.is_dir():
        raise BundleError("LOCATION_MISSING", f"保存先「{folder}」が見つかりません。接続を確認してください", 409)
    if not _is_writable(root):
        raise BundleError("NOT_WRITABLE", f"保存先「{folder}」に書き込めません。別のフォルダを選んでください", 409)
    return root


def _is_writable(folder: Path) -> bool:
    # os.access は読み取り専用マウントや macOS の許可設定を見落とすので、実際に書いてみる。
    try:
        with tempfile.TemporaryFile(dir=folder):
            return True
    except OSError:
        return False


def _places() -> list[dict[str, str]]:
    """フォルダ選びの出発点: ホームと、つながっているディスク。"""
    home = Path.home()
    places = [("ホーム", home)]
    if sys.platform == "win32":
        places += [(f"{c}:", Path(f"{c}:\\")) for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" if os.path.isdir(f"{c}:\\")]
    else:
        bases = [Path("/Volumes")] if sys.platform == "darwin" else [
            Path("/media") / home.name, Path("/run/media") / home.name, Path("/mnt"),
        ]
        for base in bases:
            try:
                # /Volumes には起動ディスクへのリンクもあるので、実際のマウントだけにする。
                places += [(d.name, d) for d in sorted(base.iterdir()) if not d.is_symlink() and os.path.ismount(d)]
            except OSError:
                continue
    return [{"name": _nfc(name), "path": str(path)} for name, path in places]


def browse_folder(raw: str) -> dict[str, Any]:
    folder = Path(raw).expanduser() if raw else Path.home()
    if not folder.is_absolute() or not folder.is_dir():
        raise BundleError("NOT_FOUND", f"フォルダ「{raw}」が見つかりません", 404)
    try:
        names = [e.name for e in os.scandir(folder) if not e.name.startswith((".", "$")) and e.is_dir()]
        free = shutil.disk_usage(folder).free
    except OSError as exc:
        raise BundleError("NOT_READABLE", f"フォルダ「{folder}」を開けません: {exc.strerror or exc}", 403) from exc
    names.sort(key=str.casefold)
    return {
        "path": str(folder), "parent": "" if folder.parent == folder else str(folder.parent),
        "folders": [{"name": _nfc(n), "path": str(folder / n)} for n in names],
        "places": _places(), "freeBytes": free, "writable": _is_writable(folder),
    }


def _resolve_location(bundle: dict[str, Any]):
    location = location_by_id(bundle["export"]["locationId"] or default_location_id())
    if location is None or not location.available:
        name = location.name if location else bundle["export"]["locationId"]
        # 未接続のまま mkdir すると起動ディスク側に /Volumes/<名前> を作ってしまう。
        raise BundleError("LOCATION_MISSING", f"保存先「{name}」が見つかりません。接続を確認してください", 409)
    return location


def _work_name(bundle_id: str) -> str:
    return f".work_{bundle_id}"


def _existing_work_dirs(bundle_id: str) -> list[Path]:
    name = _work_name(bundle_id)
    dirs = [_output_root(loc) / name for loc in load_locations() if loc.available]
    try:
        recorded = [Path(d) for d in load_bundle(bundle_id)["workDirs"]]
    except BundleError:
        recorded = []
    # 消す対象にもなるので、控えた場所でも名前が違うものは決して触らない。
    dirs += [d for d in recorded if d.name == name and d not in dirs]
    return [d for d in dirs if d.is_dir()]


def _record_work_dir(bundle_id: str, work: Path) -> None:
    with _file_lock:
        bundle = load_bundle(bundle_id)
        # 外れているディスクの分は、次につないだときに片付けられるよう残す。
        keep = [d for d in bundle["workDirs"] if d != str(work) and (Path(d).is_dir() or not Path(d).parent.is_dir())]
        bundle["workDirs"] = [*keep, str(work)][-20:]
        write_json_atomic(_bundle_path(bundle_id), bundle)


def _read_run(work: Path) -> dict[str, Any] | None:
    try:
        run = json.loads((work / "run.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return run if isinstance(run, dict) and isinstance(run.get("parts"), dict) else None


def _part_key(project_id: str) -> str:
    return hashlib.sha1(_nfc(project_id).encode()).hexdigest()[:12]


def _part_done(work: Path, part: dict[str, Any] | None) -> bool:
    if not part or not part.get("done"):
        return False
    try:
        return (
            (work / part["video"]).stat().st_size == part["videoBytes"]
            and (work / part["audio"]).stat().st_size == part["audioBytes"]
        )
    except (OSError, KeyError):
        return False


def _sample_bytes(audio: dict[str, Any]) -> int:
    return 3 if audio["codec"] == "pcm_s24le" else 2


# 容量の見積もりに使う映像の目安 (byte/秒)。ProRes HQ は実測 約 23.5MB/秒。
# H.264 / H.265 は絵で大きく変わるので、高速書き出しの目標値 (16Mbps) を上限の目安に置く。
def _video_bytes_per_sec(preset: dict[str, Any]) -> float:
    if preset.get("videoCodec") == "prores_ks":
        args = [str(a) for a in preset.get("videoArgs") or []]
        profile = args[args.index("-profile:v") + 1] if "-profile:v" in args[:-1] else "3"
        return {"0": 6e6, "1": 13e6, "2": 18.5e6}.get(profile, 27.5e6)
    return 2e6


def estimate_bytes(preset: dict[str, Any], audio: dict[str, Any], total: int, remaining: int) -> dict[str, int]:
    rate = _video_bytes_per_sec(preset)
    pcm = AUDIO_RATE * AUDIO_CHANNELS * _sample_bytes(audio)
    final = total / PROJECT_FPS * (rate + (pcm if audio["codec"] != "aac" else 40_000))
    parts = remaining / PROJECT_FPS * (rate + pcm)
    return {"final": int(final), "peak": int(final + parts)}


def _resolve_settings(bundle: dict[str, Any], raw: Any) -> tuple[dict[str, Any], dict[str, Any]]:
    raw = raw if isinstance(raw, dict) else {}
    preset_id = str(raw.get("presetId") or "")
    preset = resolve_video_preset(preset_id)
    if not preset or preset.get("id") != preset_id:
        raise BundleError("INVALID_PRESET", "書き出し形式が見つかりません。選び直してください")
    if preset.get("alpha"):
        raise BundleError("INVALID_PRESET", "透過形式はまとめ動画では使えません")
    audio = normalize_audio(raw.get("audio"))
    if audio["codec"] != "aac" and preset.get("extension") != ".mov":
        audio["codec"] = "aac"  # MP4 にリニア PCM は入れない (読めないソフトが多い)
    transport = "webcodecs-h264" if raw.get("transport") == "webcodecs-h264" else "rawrgba"
    if transport == "webcodecs-h264" and not (
        preset.get("videoCodec") == "libx264" and preset.get("extension") == ".mp4"
    ):
        raise BundleError("INVALID_PRESET", "この形式では高速書き出しを使えません")
    options = raw.get("presetOptions") if isinstance(raw.get("presetOptions"), dict) else {}
    settings = {
        "presetId": preset_id, "presetOptions": options, "transport": transport, "audio": audio,
    }
    return settings, preset


def _settings_key(settings: dict[str, Any], preset: dict[str, Any]) -> str:
    # 音声の仕上げ (AAC / ビットレート / 周波数) は連結時だけに効くので、パートの
    # 使い回しには中間 PCM の深さだけが関わる。プリセットは中身の変更も見る。
    material = {
        "options": settings["presetOptions"], "transport": settings["transport"],
        "sampleBytes": _sample_bytes(settings["audio"]),
        "preset": {k: preset.get(k) for k in (
            "id", "extension", "videoCodec", "videoArgs", "pixFmt", "colorSpace", "alternateEncoders",
        )},
    }
    return hashlib.sha1(json.dumps(material, sort_keys=True, default=str).encode()).hexdigest()


# ---------------------------------------------------------------------------
# 時間のかかる処理 (音声合成 / 連結) は裏で走らせ、画面は状態を取りに来る
# ---------------------------------------------------------------------------


class _Job:
    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.state = "running"
        self.progress = 0.0
        self.result: dict[str, Any] | None = None
        self.error: dict[str, Any] | None = None
        self.cancelled = False
        self.proc: subprocess.Popen | None = None

    def view(self) -> dict[str, Any]:
        return {
            "kind": self.kind, "state": self.state, "progress": round(self.progress, 4),
            "result": self.result, "error": self.error,
        }


_jobs: dict[str, _Job] = {}
_jobs_lock = threading.Lock()


def _require_idle(bundle_id: str) -> None:
    with _jobs_lock:
        job = _jobs.get(bundle_id)
        if job is not None and job.state == "running":
            raise BundleError("BUSY", "このまとめは書き出しの処理中です", 409)


def _start_job(bundle_id: str, kind: str, task: Callable[[_Job], dict[str, Any]]) -> _Job:
    with _jobs_lock:
        current = _jobs.get(bundle_id)
        if current is not None and current.state == "running":
            raise BundleError("BUSY", "このまとめは書き出しの処理中です", 409)
        job = _jobs[bundle_id] = _Job(kind)

    def runner() -> None:
        try:
            job.result = task(job)
            job.state = "done"
        except BundleError as exc:
            job.error = {"code": exc.code, "message": exc.detail}
            job.state = "error"
        except Exception as exc:  # noqa: BLE001
            _log.exception("%s failed (%s)", kind, bundle_id)
            job.error = {"code": "INTERNAL", "message": f"{type(exc).__name__}: {exc}"}
            job.state = "error"

    threading.Thread(target=runner, name=f"bundle-{kind}", daemon=True).start()
    return job


def _run_ffmpeg(job: _Job, args: list[str], *, cwd: Path, total_sec: float, label: str) -> None:
    """ffmpeg を走らせて進捗を job に反映する。長さに上限は設けない (中止はできる)。"""
    if job.cancelled:
        raise BundleError("CANCELLED", "中止しました")
    # stderr を PIPE にすると、読まないうちに溢れて ffmpeg が止まる。ファイルへ流す。
    with tempfile.TemporaryFile() as err:
        try:
            proc = subprocess.Popen(
                [args[0], "-progress", "pipe:1", "-nostats", *args[1:]],
                cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=err,
                text=True, encoding="utf-8", errors="replace",
            )
        except OSError as exc:
            raise BundleError("FFMPEG", f"ffmpeg を起動できません: {exc}", 500) from exc
        job.proc = proc
        try:
            if job.cancelled:
                proc.kill()
            assert proc.stdout is not None
            for line in proc.stdout:
                match = re.match(r"out_time_us=(\d+)", line)
                if match and total_sec > 0:
                    job.progress = min(1.0, int(match.group(1)) / 1e6 / total_sec)
            rc = proc.wait()
        finally:
            job.proc = None
        if job.cancelled:
            raise BundleError("CANCELLED", "中止しました")
        if rc != 0:
            err.seek(0)
            tail = err.read()[-1500:].decode("utf-8", "replace")
            _log.error("%s: ffmpeg rc=%s %s", label, rc, tail)
            raise BundleError("FFMPEG", f"{label}に失敗しました (ffmpeg {rc}): {tail[-400:]}", 500)


def _probe(path: Path, *, data_hash: bool = False) -> dict[str, dict[str, Any]]:
    cmd = [ffprobe_executable(), "-v", "error"]
    if data_hash:
        cmd += ["-show_data_hash", "MD5"]
    cmd += ["-show_streams", "-of", "json", str(path)]
    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120, check=False,
        )
        streams = json.loads(proc.stdout or "{}").get("streams") or []
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        raise BundleError("PROBE", f"動画を確認できません ({path.name}): {exc}", 500) from exc
    return {str(s.get("codec_type")): s for s in streams}


def _video_frames(stream: dict[str, Any] | None) -> int:
    try:
        return int((stream or {}).get("nb_frames") or 0)
    except ValueError:
        return 0


# ---------------------------------------------------------------------------
# 書き出しの流れ: run → (パートごとに begin → ブラウザが描画 → finish) → concat
# ---------------------------------------------------------------------------


def start_run(bundle_id: str, payload: Any) -> dict[str, Any]:
    payload = payload if isinstance(payload, dict) else {}
    _require_idle(bundle_id)
    bundle = load_bundle(bundle_id)
    if not bundle["items"]:
        raise BundleError("EMPTY", "プロジェクトを追加してください")
    settings, preset = _resolve_settings(bundle, payload.get("settings"))
    contexts = {}
    missing = []
    for item in bundle["items"]:
        try:
            contexts[item["projectId"]] = _project_ctx(item["projectId"])
        except BundleError:
            missing.append(item["projectId"])
    if missing:
        raise BundleError(
            "PROJECT_MISSING", f"見つからないプロジェクトがあります: {'、'.join(dict.fromkeys(missing))}", 409,
        )
    root = _resolve_output_root(bundle)
    work = root / _work_name(bundle_id)

    # 保存先を変えたときや形式を変えたときの古いパートは、もう使えないので片付ける。
    key = _settings_key(settings, preset)
    old_run = _read_run(work)
    for stale in _existing_work_dirs(bundle_id):
        if stale != work or payload.get("fresh") or old_run is None or old_run.get("settingsKey") != key:
            shutil.rmtree(stale, ignore_errors=True)
    if not work.is_dir():
        old_run = None

    common = common_assets_signature()
    parts: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for item in bundle["items"]:
        part_key = _part_key(item["projectId"])
        order.append(part_key)
        if part_key in parts:
            continue  # 同じプロジェクトを 2 回並べても描くのは 1 回
        ctx = contexts[item["projectId"]]
        fingerprint = project_fingerprint(ctx, common)
        old = (old_run or {}).get("parts", {}).get(part_key)
        if _part_done(work, old) and old.get("fingerprint") == fingerprint:
            parts[part_key] = old
            continue
        plan = get_export_plan(ctx.id)
        parts[part_key] = {
            "projectId": item["projectId"], "frames": int(plan["grandTotalFrames"]), "done": False,
            "video": f"{part_key}{preset.get('extension') or '.mp4'}", "audio": f"{part_key}.pcm",
        }

    total = sum(parts[k]["frames"] for k in order)
    remaining = sum(p["frames"] for p in parts.values() if not p["done"])
    estimate = estimate_bytes(preset, settings["audio"], total, remaining)
    free = shutil.disk_usage(root).free
    if free < estimate["peak"] and not payload.get("force"):
        raise BundleError(
            "LOW_SPACE",
            f"保存先の空きが足りない可能性があります (必要 最大 約 {estimate['peak'] / 1e9:.1f} GB、"
            f"空き {free / 1e9:.1f} GB)", 409,
        )

    _record_work_dir(bundle_id, work)
    work.mkdir(exist_ok=True)
    wanted = {name for p in parts.values() if p["done"] for name in (p["video"], p["audio"])}
    for entry in work.iterdir():
        if entry.is_file() and entry.name not in wanted and entry.name != "run.json":
            entry.unlink(missing_ok=True)
    run = {
        "version": 1, "runId": uuid.uuid4().hex, "bundleId": bundle_id, "title": bundle["title"],
        "settings": settings, "settingsKey": key, "order": order, "parts": parts, "startedAt": _now(),
    }
    write_json_atomic(work / "run.json", run)
    return {
        "runId": run["runId"], "settings": settings, "totalFrames": total, "order": order,
        "parts": {
            k: {"projectId": p["projectId"], "frames": p["frames"], "done": p["done"]}
            for k, p in parts.items()
        },
    }


def _active_run(bundle_id: str, run_id: str) -> tuple[Path, dict[str, Any]]:
    _bundle_path(bundle_id)
    for work in _existing_work_dirs(bundle_id):
        run = _read_run(work)
        if run and run.get("runId") == run_id:
            return work, run
    raise BundleError("RUN_LOST", "この書き出しは別の画面でやり直されたか、保存先が外れました", 409)


def _run_part(run: dict[str, Any], part_key: str) -> dict[str, Any]:
    part = run["parts"].get(part_key)
    if part is None:
        raise BundleError("NOT_FOUND", "パートが見つかりません", 404)
    return part


def begin_part(bundle_id: str, run_id: str, part_key: str) -> dict[str, Any]:
    """描画の直前に呼ぶ。この時点の中身の指紋を控え、映像の書き出し先を返す。"""
    _require_idle(bundle_id)
    work, run = _active_run(bundle_id, run_id)
    part = _run_part(run, part_key)
    ctx = _project_ctx(part["projectId"])
    part["fingerprint"] = project_fingerprint(ctx)
    part["frames"] = int(get_export_plan(ctx.id)["grandTotalFrames"])
    part["done"] = False
    allow_output_dir(work)
    write_json_atomic(work / "run.json", run)
    return {
        "projectId": ctx.id, "frames": part["frames"], "outputPath": str(work / part["video"]),
    }


def finish_part(bundle_id: str, run_id: str, part_key: str) -> _Job:
    """描き終えた映像を検算し、音声 PCM を作る。描画中に編集されていたら changed を返す。"""
    work, run = _active_run(bundle_id, run_id)
    part = _run_part(run, part_key)

    def task(job: _Job) -> dict[str, Any]:
        ctx = _project_ctx(part["projectId"])
        video = work / part["video"]
        frames = _video_frames(_probe(video).get("video"))
        if frames == part["frames"]:
            _render_part_audio(job, ctx, work, part, run["settings"]["audio"])
        # サーバは描画中もディスクのシナリオを読むので、前後で中身が変わっていたら
        # 新旧が混ざっている。尺が合わないのも、まず編集を疑う。
        if project_fingerprint(ctx) != part.get("fingerprint"):
            return {"changed": True}
        if frames != part["frames"]:
            raise BundleError(
                "FRAME_MISMATCH",
                f"「{part['projectId']}」のフレーム数が合いません ({frames} / {part['frames']})", 500,
            )
        part.update(
            done=True, videoBytes=video.stat().st_size, audioBytes=(work / part["audio"]).stat().st_size,
        )
        write_json_atomic(work / "run.json", run)
        return {"changed": False}

    return _start_job(bundle_id, "part", task)


def _render_part_audio(job: _Job, ctx, work: Path, part: dict[str, Any], audio: dict[str, Any]) -> None:
    scenario = ensure_scenario(ensure_manifest(ctx), ctx)
    width = _sample_bytes(audio)
    target = work / part["audio"]
    cmd, _has_audio = _build_project_mux_command(
        video_path=work / part["video"], output_path=target, scenario=scenario,
        mono_to_stereo=True, audio_bitrate="192k",
        audio_codec="pcm_s24le" if width == 3 else "pcm_s16le",
        audio_sample_rate=AUDIO_RATE, audio_only_raw=True,
    )
    _run_ffmpeg(
        job, cmd, cwd=_paths.PROJECT_ROOT, total_sec=part["frames"] / PROJECT_FPS, label="音声の作成",
    )
    # 映像の尺ちょうどに揃える (足りなければ無音)。ずれがパートごとに積もるのを防ぐ。
    samples = part["frames"] * AUDIO_RATE // PROJECT_FPS
    with target.open("r+b") as handle:
        handle.truncate(samples * AUDIO_CHANNELS * width)


_SAME_KEYS = ("codec_name", "profile", "level", "width", "height", "pix_fmt", "color_space", "time_base")


def _check_joinable(work: Path, run: dict[str, Any]) -> dict[str, Any]:
    """再エンコードなしでつなげる条件 (映像の形式が全パートで同じ) を確かめる。"""
    first: dict[str, Any] | None = None
    keys = list(_SAME_KEYS)
    if run["settings"]["transport"] != "webcodecs-h264":
        # WebCodecs は各キーフレームに復号設定が入るので、ヘッダの違いは問題にならない。
        keys.append("extradata_hash")
    for part_key in dict.fromkeys(run["order"]):
        part = run["parts"][part_key]
        stream = _probe(work / part["video"], data_hash=True).get("video") or {}
        if first is None:
            first = stream
            continue
        differ = [k for k in keys if stream.get(k) != first.get(k)]
        if differ:
            raise BundleError(
                "NOT_JOINABLE",
                f"「{part['projectId']}」の映像形式がほかのパートと違うため、つなげません "
                f"({', '.join(differ)})。「最初からやり直す」で書き出してください", 500,
            )
    return first or {}


def _safe_file_stem(title: str) -> str:
    stem = re.sub(r'[\x00-\x1f\\/:*?"<>|]', "_", _nfc(title)).strip(" ._")
    return stem[:60] or "bundle"


def concat_run(bundle_id: str, run_id: str) -> _Job:
    work, run = _active_run(bundle_id, run_id)
    waiting = [p["projectId"] for p in run["parts"].values() if not _part_done(work, p)]
    if waiting:
        raise BundleError("NOT_READY", f"まだ描いていないパートがあります: {'、'.join(waiting)}", 409)

    def task(job: _Job) -> dict[str, Any]:
        settings = run["settings"]
        audio = settings["audio"]
        preset = resolve_video_preset(settings["presetId"])
        parts = [run["parts"][k] for k in run["order"]]
        frames = sum(p["frames"] for p in parts)
        total_sec = frames / PROJECT_FPS
        stream = _check_joinable(work, run)
        extension = Path(parts[0]["video"]).suffix
        # 作業フォルダを cwd にして ASCII の相対名だけを渡す (日本語・記号・`|` を含む
        # パスの引用や、Windows のドライブ名を気にしなくて済む)。
        (work / "list.txt").write_text(
            "".join(f"file '{p['video']}'\n" for p in parts), encoding="utf-8",
        )
        joined = work / f"joined{extension}"
        width = _sample_bytes(audio)
        cmd = [
            ffmpeg_executable(), "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-i", "list.txt",
            "-f", "s24le" if width == 3 else "s16le", "-ar", str(AUDIO_RATE),
            "-ac", str(AUDIO_CHANNELS), "-i", "concat:" + "|".join(p["audio"] for p in parts),
            "-map", "0:v", "-map", "1:a", "-c:v", "copy",
        ]
        if stream.get("codec_name") == "hevc":
            cmd += ["-tag:v", "hvc1"]  # QuickTime / Safari が読める印
        cmd += ["-c:a", audio["codec"]]
        if audio["codec"] == "aac":
            cmd += ["-b:a", audio["bitrate"]]
        cmd += ["-ar", str(audio["sampleRate"]), *container_args(preset or {}), joined.name]
        try:
            _run_ffmpeg(job, cmd, cwd=work, total_sec=total_sec, label="動画の連結")
            _verify_joined(joined, frames)
        except BaseException:
            joined.unlink(missing_ok=True)
            raise
        final = work.parent / f"{_safe_file_stem(run['title'])}_{datetime.now():%Y%m%d_%H%M%S}{extension}"
        os.replace(joined, final)
        # 完成ファイルが確定してから、使い終わったパートを消す。
        shutil.rmtree(work, ignore_errors=True)
        return {"outputPath": str(final), "bytes": final.stat().st_size, "frames": frames}

    return _start_job(bundle_id, "concat", task)


def _verify_joined(path: Path, frames: int) -> None:
    streams = _probe(path)
    video, audio = streams.get("video"), streams.get("audio")
    got = _video_frames(video)
    if got != frames:
        raise BundleError("VERIFY", f"つないだ動画のフレーム数が合いません ({got} / {frames})", 500)
    expected = frames / PROJECT_FPS
    for label, stream in (("映像", video), ("音声", audio)):
        duration = float((stream or {}).get("duration") or 0)
        start = float((stream or {}).get("start_time") or 0)
        if abs(duration - expected) > 1 / PROJECT_FPS or abs(start) > 1 / PROJECT_FPS:
            raise BundleError(
                "VERIFY", f"つないだ動画の{label}の長さが合いません ({duration:.3f} / {expected:.3f} 秒)", 500,
            )


def run_status(bundle_id: str) -> dict[str, Any]:
    """画面を開き直したときの「続きから」の材料と、裏の処理の状態。"""
    _bundle_path(bundle_id)
    with _jobs_lock:
        job = _jobs.get(bundle_id)
    done: list[str] = []
    for work in _existing_work_dirs(bundle_id):
        run = _read_run(work)
        if run:
            done = [p["projectId"] for p in run["parts"].values() if _part_done(work, p)]
    return {"job": job.view() if job else None, "doneProjects": done}


def cancel_job(bundle_id: str) -> None:
    with _jobs_lock:
        job = _jobs.get(bundle_id)
    if job is None or job.state != "running":
        return
    job.cancelled = True
    proc = job.proc
    if proc is not None:
        try:
            proc.kill()
        except OSError:
            pass


def discard_run(bundle_id: str) -> None:
    _bundle_path(bundle_id)
    _require_idle(bundle_id)
    for work in _existing_work_dirs(bundle_id):
        shutil.rmtree(work, ignore_errors=True)


# ---------------------------------------------------------------------------
# API
# ---------------------------------------------------------------------------


def _call(func: Callable[..., Any], *args: Any) -> Any:
    try:
        return func(*args)
    except BundleError as exc:
        raise exc.http() from exc


@router.get("/api/bundles")
def api_list_bundles() -> dict[str, Any]:
    return {"bundles": list_bundles()}


@router.get("/api/bundle-sources")
def api_bundle_sources() -> dict[str, Any]:
    return {"projects": list_bundle_projects(), "locations": list_output_locations(), "fps": PROJECT_FPS}


@router.get("/api/bundle-folder")
def api_browse_folder(path: str = "") -> dict[str, Any]:
    return _call(browse_folder, path)


@router.post("/api/bundles")
def api_create_bundle(payload: dict[str, Any]) -> dict[str, Any]:
    return _call(create_bundle, payload)


@router.get("/api/bundles/{bundle_id}")
def api_get_bundle(bundle_id: str) -> dict[str, Any]:
    location = _call(_find_bundle, bundle_id)[0]
    return {**_call(load_bundle, bundle_id), "locationId": location.id}


@router.post("/api/bundles/{bundle_id}/move")
def api_move_bundle(bundle_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _call(move_bundle, bundle_id, str(payload.get("locationId") or ""))


@router.put("/api/bundles/{bundle_id}")
def api_update_bundle(bundle_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _call(update_bundle, bundle_id, payload)


@router.delete("/api/bundles/{bundle_id}")
def api_delete_bundle(bundle_id: str) -> dict[str, Any]:
    _call(delete_bundle, bundle_id)
    return {"ok": True}


@router.get("/api/bundles/{bundle_id}/run")
def api_run_status(bundle_id: str) -> dict[str, Any]:
    return _call(run_status, bundle_id)


@router.post("/api/bundles/{bundle_id}/run")
def api_start_run(bundle_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return _call(start_run, bundle_id, payload)


@router.delete("/api/bundles/{bundle_id}/run")
def api_discard_run(bundle_id: str) -> dict[str, Any]:
    _call(discard_run, bundle_id)
    return {"ok": True}


@router.post("/api/bundles/{bundle_id}/run/{run_id}/parts/{part_key}/begin")
def api_begin_part(bundle_id: str, run_id: str, part_key: str) -> dict[str, Any]:
    return _call(begin_part, bundle_id, run_id, part_key)


@router.post("/api/bundles/{bundle_id}/run/{run_id}/parts/{part_key}/finish")
def api_finish_part(bundle_id: str, run_id: str, part_key: str) -> dict[str, Any]:
    return _call(finish_part, bundle_id, run_id, part_key).view()


@router.post("/api/bundles/{bundle_id}/run/{run_id}/concat")
def api_concat(bundle_id: str, run_id: str) -> dict[str, Any]:
    return _call(concat_run, bundle_id, run_id).view()


@router.post("/api/bundles/{bundle_id}/cancel")
def api_cancel(bundle_id: str) -> dict[str, Any]:
    _call(cancel_job, bundle_id)
    return {"ok": True}
