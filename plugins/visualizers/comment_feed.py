"""疑似コメント欄 (VTuber 配信風に視聴者コメントが下から上へ流れる)。

視聴者名とコメント群は ``params.feed`` にテキストで登録し、切り替え表
(プロジェクト絶対時刻 → コメント群) で流す群を切り替える。到着時刻・抽選は
シード付きの決定的乱数で、ブラウザ側 (static/js/visualizers/comment-feed-core.js)
が時刻だけから再現する。音声解析は使わない (gl_data_streams なし)。

仕様: dev_docs/plans/comment-feed.md
"""
from __future__ import annotations

import json
import re
import unicodedata
from typing import Any

KEY = "comment_feed"
NAME = "コメント欄 (配信風)"

GL_MODULE = "/static/js/visualizers/comment_feed.js"
GL_VERSION = 1

ICON_DIR = "comment_icons"
_ICON_EXTS = (".png", ".jpg", ".jpeg", ".webp", ".gif")

_DEFAULT_FEED = {
    "names": "\n".join([
        "ねこまる", "そらいろ | 🐳", "kuroneko96 | 🐱", "通りすがりの狐", "ミント",
        "えんでゅー", "pine_apple", "ゆうやけ小焼け", "たぬき", "Hoshi",
    ]),
    "groups": [
        {
            "id": "g1",
            "name": "あいさつ",
            "rate": 30,
            "comments": "\n".join([
                "こんばんは！", "待機", "わこつです", "初見です🙌", "きたきた！",
                "今日もかわいい", "8888", "こんばんは〜🌙", "楽しみにしてた！", "声きれい",
            ]),
        },
        {
            "id": "g2",
            "name": "盛り上がり",
            "rate": 50,
            "comments": "\n".join([
                "草", "www", "神回", "ｗｗｗｗ", "鳥肌…", "💧🎧🎵💧🎧🎵",
                "最高！", "それな", "えらい", "👏👏👏",
            ]),
        },
    ],
    "schedule": [
        {"at": "0:00", "groupId": "g1"},
    ],
}

_CHAT_ONLY = {"theme": ["chat_panel"]}

PARAMS = [
    {"key": "theme", "type": "select", "default": "bubble", "label": "デザイン", "options": [
        {"value": "bubble", "label": "吹き出し型 (名前ラベル + 白い吹き出し)"},
        {"value": "chat_panel", "label": "チャット欄型 (黒パネル + 見出し)"},
        {"value": "card", "label": "カード型 (@名前 + 半透明カード)"},
    ]},
    {"key": "side", "type": "select", "default": "right", "label": "表示位置", "options": [
        {"value": "right", "label": "右"},
        {"value": "left", "label": "左"},
    ]},
    {"key": "panelWidth", "type": "number", "min": 240, "max": 960, "step": 10, "default": 480, "label": "欄の幅 (px)"},
    {"key": "marginX", "type": "number", "min": 0, "max": 400, "step": 2, "default": 40, "label": "画面端からの余白 (px)"},
    {"key": "top", "type": "number", "min": 0, "max": 900, "step": 2, "default": 40, "label": "欄の上端 (画面上から px)"},
    {"key": "bottom", "type": "number", "min": 0, "max": 900, "step": 2, "default": 40, "label": "欄の下端 (画面下から px)"},
    {"key": "fontSize", "type": "number", "min": 14, "max": 72, "step": 1, "default": 28, "label": "文字サイズ (px)"},
    {"key": "fontFamily", "type": "font", "default": "", "label": "書体"},
    {"key": "fontWeight", "type": "font_weight", "default": "bold", "label": "太さ"},
    {"key": "maxLines", "type": "number", "min": 1, "max": 8, "step": 1, "default": 3, "label": "1 件の最大行数"},
    {"key": "gap", "type": "number", "min": 0, "max": 60, "step": 1, "default": 12, "label": "コメント同士の間隔 (px)"},
    {"key": "showName", "type": "select", "default": "theme", "label": "名前", "options": [
        {"value": "theme", "label": "デザインの既定"},
        {"value": "on", "label": "出す"},
        {"value": "off", "label": "出さない"},
    ]},
    {"key": "showIcon", "type": "select", "default": "on", "label": "アイコン", "options": [
        {"value": "on", "label": "出す"},
        {"value": "off", "label": "出さない (空いた分は本文を詰める)"},
    ]},
    {"key": "nameColorMode", "type": "select", "default": "auto", "label": "名前ラベルの色", "options": [
        {"value": "auto", "label": "名前ごとに自動"},
        {"value": "fixed", "label": "固定色 (下のアクセント色)"},
    ]},
    {"key": "accentColor", "type": "color", "default": "#4a8df0", "label": "アクセント色"},
    {"key": "opacity", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 1.0, "label": "全体の不透明度"},
    {"key": "panelOpacity", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 0.75,
     "label": "パネル / カードの不透明度"},
    {"key": "headerTitle", "type": "text", "default": "▼チャンネル登録者数", "label": "見出し 1 行目",
     "showWhen": _CHAT_ONLY},
    {"key": "headerValue", "type": "text", "default": "12,345", "label": "見出しの大きな文字",
     "showWhen": _CHAT_ONLY},
    {"key": "headerSub", "type": "text", "default": "登録よろしくお願いします！", "label": "見出しの添え書き",
     "hint": "空欄の行は出しません。「\\n」で改行", "showWhen": _CHAT_ONLY},
    {"key": "jitter", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 0.7,
     "label": "タイミングの揺らぎ", "hint": "0 = 等間隔、1 = まったくの不規則"},
    {"key": "burst", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 0.3,
     "label": "連投の出やすさ"},
    {"key": "blendSec", "type": "number", "min": 0, "max": 20, "step": 0.5, "default": 3,
     "label": "切り替えのなじませ (秒)", "hint": "切り替え直後、前の群のコメントが少しずつ減りながら混ざる"},
    {"key": "prefill", "type": "select", "default": "on", "label": "始まりの状態", "options": [
        {"value": "on", "label": "最初からコメントで埋まっている"},
        {"value": "off", "label": "空の欄から始まる"},
    ]},
    {"key": "seed", "type": "number", "min": 1, "max": 99999, "step": 1, "default": 1,
     "label": "乱数の種", "hint": "変えると別の流れ方になる (同じ値なら毎回同じ)"},
    {"key": "continueFrom", "type": "project", "default": "", "label": "前のパートから続ける",
     "hint": "選んだプロジェクトの最後に見えていたコメントを積んだ状態で始まる。そのあとはこのプロジェクトの"
             "コメント群・切り替え表で流れる (見た目の設定は前のパートと揃える)"},
    {"key": "feed", "type": "comment_feed", "default": _DEFAULT_FEED, "label": "コメント"},
]


def _nfc(value: Any) -> str:
    return unicodedata.normalize("NFC", str(value or ""))


_ICON_SPLIT = re.compile(r"[|｜]")


def referenced_icon_files(feed: Any) -> list[str]:
    """視聴者名リスト (``名前 | アイコン``) から画像ファイル名らしい指定だけを集める。"""
    names = feed.get("names") if isinstance(feed, dict) else ""
    out: list[str] = []
    for line in _nfc(names).splitlines():
        parts = _ICON_SPLIT.split(line, maxsplit=1)
        if len(parts) < 2:
            continue
        icon = parts[1].strip()
        if icon.lower().endswith(_ICON_EXTS) and "/" not in icon and "\\" not in icon and icon not in out:
            out.append(icon)
    return out


# 「前のパートから続ける」をたどる上限 (パート 1 → 2 → … の段数。循環よけも兼ねる)。
MAX_CHAIN = 12

# 前のパートから受け取って描画に使うパラメータ (到着列の生成に効くものだけ)。
_CHAIN_KEYS = ("feed", "seed", "jitter", "burst", "blendSec", "prefill")


def _icons_for(params: dict[str, Any], project_ctx: Any) -> dict[str, str]:
    wanted = referenced_icon_files(params.get("feed"))
    if not wanted:
        return {}
    from app.visualizer import resolve_plugin_images

    return resolve_plugin_images(project_ctx, ICON_DIR, wanted)


def project_length_sec(scenario: dict[str, Any]) -> float:
    """書き出し動画と同じ数え方のプロジェクトの長さ (秒)。最後のシーンだけテロップのはみ出しを含める
    (app/v2_export.py の project_total_sec、static/js/scenario.js の projectLengthSec と同じ)。"""
    from app.export_video import _scene_total_duration
    from app.scenario import resolve_effective_scene

    scenes = [s for s in (scenario.get("scenes") or []) if isinstance(s, dict)]
    return sum(
        _scene_total_duration(resolve_effective_scene(scenario, s), include_telops=(i == len(scenes) - 1))
        for i, s in enumerate(scenes)
    )


def find_ending_comment_feed(scenario: dict[str, Any]) -> dict[str, Any] | None:
    """プロジェクトの終わりに出ているコメント欄の params (最後のシーンの実効ビジュアライザから)。

    プロジェクト通しのビジュアライザなら projectSettings 側が使われる (resolve_effective_scene)。
    重ねがけ (extraLayers) の中も探す。無効・見つからなければ None。
    """
    from app.scenario import resolve_effective_scene

    scenes = [s for s in (scenario.get("scenes") or []) if isinstance(s, dict)]
    if not scenes:
        return None
    viz = resolve_effective_scene(scenario, scenes[-1]).get("visualizer")
    if not isinstance(viz, dict):
        return None
    for layer in (viz, *[x for x in (viz.get("extraLayers") or []) if isinstance(x, dict)]):
        if layer.get("enabled") and layer.get("pluginKey") == KEY:
            params = layer.get("params")
            return dict(params) if isinstance(params, dict) else {}
    return None


def _defaults() -> dict[str, Any]:
    return {spec["key"]: spec.get("default") for spec in PARAMS}


def previous_parts(params: dict[str, Any], current_project_id: str) -> tuple[list[dict[str, Any]], str]:
    """「前のパートから続ける」を古い順にたどる。

    戻り値: (古い順のパート [{projectId, title, lengthSec, params(到着列用), icons}], 問題があれば説明)。
    前のパートのプロジェクトは読むだけで書き込まない。
    """
    from app.project_locations import find_project_location
    from app.utils import project_context, read_project_file

    chain: list[dict[str, Any]] = []
    seen = {_nfc(current_project_id)}
    target = _nfc(params.get("continueFrom")).strip()
    problem = ""
    while target:
        if target in seen:
            problem = f"「{target}」で前のパートの指定が循環しています"
            break
        if len(chain) >= MAX_CHAIN:
            problem = f"前のパートは {MAX_CHAIN} 段までしかたどりません"
            break
        seen.add(target)
        if find_project_location(target) is None:
            problem = f"前のパート「{target}」が見つかりません (保管場所が外れている可能性があります)"
            break
        ctx = project_context(target)
        try:
            with ctx.scenario_path.open("r", encoding="utf-8") as handle:
                scenario = json.load(handle)
        except (OSError, ValueError) as exc:
            problem = f"前のパート「{target}」のシナリオを読めません: {exc}"
            break
        raw = find_ending_comment_feed(scenario)
        if raw is None:
            problem = f"前のパート「{target}」の終わりにコメント欄がありません"
            break
        merged = {**_defaults(), **raw}
        title = str(read_project_file(ctx).get("title") or target)
        chain.append({
            "projectId": target,
            "title": title,
            "lengthSec": round(project_length_sec(scenario), 6),
            "params": {k: merged.get(k) for k in _CHAIN_KEYS},
            "icons": _icons_for(merged, ctx),
        })
        target = _nfc(merged.get("continueFrom")).strip()
    chain.reverse()
    return chain, problem


def gl_static_data(params: dict[str, Any], project_ctx: Any) -> dict[str, Any]:
    """参照されているアイコン画像 (``{ファイル名: URL}``、プロジェクト → 共通の順) と、
    「前のパートから続ける」の前のパートたち (古い順) を返す。"""
    out: dict[str, Any] = {"icons": _icons_for(params, project_ctx)}
    if _nfc(params.get("continueFrom")).strip():
        current_id = str(getattr(project_ctx, "id", "") or "")
        chain, problem = previous_parts(params, current_id)
        out["previous"] = chain
        if problem:
            from app.log_setup import app_logger

            app_logger("comment_feed").warning("%s", problem)
            out["previousProblem"] = problem
    return out
