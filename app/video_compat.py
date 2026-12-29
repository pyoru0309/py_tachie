"""ブラウザで再生できない動画素材 (QuickTime の PNG / Animation / ProRes 等) の判定と変換。

プレビューは `<video>`、書き出しは WebCodecs でデコードするので、どちらも扱えない
コーデックの素材は H.264 の mp4 に変換してから使う。元素材は残す。

透過つき素材は「上半分 = 色 (アルファ乗算済み) / 下半分 = アルファ」を縦に並べた
`<name>.fixed.alpha.mp4` にする。WebCodecs は VP9 / HEVC のアルファを捨てるため、透過を
保ったままプレビューと書き出しで同じ絵を出せる形がこれしかない。元に戻すのは
`static/js/renderer/effects/packed-alpha.js`。
"""

from __future__ import annotations

import json
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from .encoders import build_encoder_args
from .global_config import ffmpeg_executable, ffprobe_executable
from .log_setup import app_logger
from .paths import PROJECT_ROOT
from .video_fix import run_ffmpeg_to_file

_log = app_logger("video_compat")

# 透過を縦に並べた動画の目印。フロント (packed-alpha.js) と同じ規則。
PACKED_ALPHA_SUFFIX = ".alpha.mp4"

PLAYABLE_CODECS = {"h264", "hevc", "vp8", "vp9", "av1"}
_ALPHA_PIX_FMT_PREFIXES = ("rgba", "bgra", "argb", "abgr", "yuva", "gbrap", "ya8", "ya16", "pal8")
_ALPHA_SAMPLES = 8


@dataclass(frozen=True)
class VideoStreamInfo:
    codec: str
    pix_fmt: str
    color_space: str
    width: int
    height: int
    fps: str
    duration: float
    has_audio: bool

    @property
    def playable(self) -> bool:
        return self.codec in PLAYABLE_CODECS

    @property
    def may_have_alpha(self) -> bool:
        return self.pix_fmt.startswith(_ALPHA_PIX_FMT_PREFIXES)

    def to_dict(self) -> dict[str, Any]:
        return {
            "codec": self.codec,
            "pixFmt": self.pix_fmt,
            "width": self.width,
            "height": self.height,
            "durationSec": self.duration,
            "playable": self.playable,
            "mayHaveAlpha": self.may_have_alpha,
        }


def is_packed_alpha(path: str | Path) -> bool:
    return str(path).lower().endswith(PACKED_ALPHA_SUFFIX)


def probe_video_stream(src: Path) -> VideoStreamInfo | None:
    """映像ストリームの形式を調べる。映像が無い / ffprobe が失敗したら None。"""
    cmd = [
        ffprobe_executable(), "-v", "error",
        "-show_entries",
        "stream=codec_type,codec_name,pix_fmt,color_space,width,height,avg_frame_rate,r_frame_rate"
        ":format=duration",
        "-of", "json", str(src),
    ]
    try:
        r = subprocess.run(
            cmd, cwd=PROJECT_ROOT, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=60.0, check=False,
        )
        data = json.loads(r.stdout) if r.returncode == 0 else {}
    except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError):
        return None
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video is None:
        return None
    fps = next(
        (str(video[k]) for k in ("avg_frame_rate", "r_frame_rate")
         if str(video.get(k) or "0/0").split("/")[0] != "0"),
        "30",
    )
    try:
        duration = float((data.get("format") or {}).get("duration") or 0.0)
    except ValueError:
        duration = 0.0
    return VideoStreamInfo(
        codec=str(video.get("codec_name") or ""),
        pix_fmt=str(video.get("pix_fmt") or ""),
        color_space=str(video.get("color_space") or "unknown"),
        width=int(video.get("width") or 0),
        height=int(video.get("height") or 0),
        fps=fps,
        duration=duration,
        has_audio=any(s.get("codec_type") == "audio" for s in streams),
    )


def _read_rgba_frame(src: Path, at_sec: float, info: VideoStreamInfo) -> np.ndarray | None:
    cmd = [
        ffmpeg_executable(), "-v", "error", "-ss", f"{at_sec:.3f}", "-i", str(src),
        "-map", "0:v:0", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ]
    try:
        r = subprocess.run(cmd, cwd=PROJECT_ROOT, capture_output=True, timeout=60.0, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    if len(r.stdout) != info.width * info.height * 4:
        return None
    return np.frombuffer(r.stdout, np.uint8).reshape(-1, 4)


def _has_transparent_frame(src: Path) -> bool:
    """全フレームを走査して、不透明でない画素が 1 つでもあれば True。"""
    cmd = [
        ffmpeg_executable(), "-v", "error", "-i", str(src), "-map", "0:v:0",
        "-vf", "format=rgba,alphaextract,signalstats,"
               "metadata=print:key=lavfi.signalstats.YMIN:file=-",
        "-f", "null", "-",
    ]
    r = subprocess.run(
        cmd, cwd=PROJECT_ROOT, capture_output=True, text=True,
        encoding="utf-8", errors="replace", check=False,
    )
    mins = [float(line.split("=", 1)[1]) for line in r.stdout.splitlines() if "YMIN=" in line]
    return any(v < 250 for v in mins)


def detect_alpha(src: Path, info: VideoStreamInfo) -> tuple[bool, bool]:
    """(実際に透過を使っているか, 色がアルファ乗算済みか) を返す。

    アルファつきの形式でも全面不透明な素材は多い。数フレームの抜き取りで透過が見つから
    なければ、途中だけ透ける素材を取りこぼさないよう全フレームを見る。

    乗算済みかどうかはファイルに記録されないので画素から判断する。乗算済みなら色は必ず
    アルファ以下になるため、それを超える半透明の画素があれば通常 (ストレート) の透過。
    """
    if not info.may_have_alpha:
        return False, False
    has_alpha = False
    straight = False
    for i in range(_ALPHA_SAMPLES):
        px = _read_rgba_frame(src, info.duration * i / _ALPHA_SAMPLES, info)
        if px is None:
            continue
        alpha = px[:, 3]
        if alpha.min() >= 250:
            continue
        has_alpha = True
        semi = (alpha > 0) & (alpha < 250)
        over = px[semi, :3].max(axis=1).astype(np.int16) > alpha[semi].astype(np.int16) + 3
        if over.size and over.mean() > 0.001:
            straight = True
            break
    if not has_alpha:
        has_alpha = _has_transparent_frame(src)
        straight = has_alpha
    return has_alpha, has_alpha and not straight


def _fit_size(width: int, height: int, max_w: int, max_h: int) -> tuple[int, int]:
    scale = min(1.0, max_w / width, max_h / height)
    return max(2, round(width * scale / 2) * 2), max(2, round(height * scale / 2) * 2)


def build_filter(info: VideoStreamInfo, *, alpha: bool, premultiplied: bool) -> str:
    """変換用の映像フィルタ。色は HD 標準の BT.709 / limited range に揃える。"""
    is_rgb = info.color_space in ("gbr", "rgb") or info.pix_fmt.startswith(
        ("rgb", "bgr", "gbr", "argb", "abgr", "0rgb", "0bgr", "pal8", "gray", "ya"))
    # 色空間の記録が無い YUV は、swscale の既定 (BT.601) ではなく HD 標準として読む。
    in_matrix = "" if is_rgb or info.color_space != "unknown" else ":in_color_matrix=bt709"
    to_yuv = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p"
    if not alpha:
        w, h = _fit_size(info.width, info.height, 3840, 2160)
        return f"scale={w}:{h}{in_matrix}:out_color_matrix=bt709:out_range=tv,format=yuv420p"
    # 2 段重ねで高さが倍になるので、H.264 の HW デコード上限に収まる大きさにする。
    w, h = _fit_size(info.width, info.height, 3840, 1080)
    premul = "" if premultiplied else "premultiply=inplace=1,"
    return (
        f"scale={w}:{h}{in_matrix},format=gbrap,split[c][a];"
        f"[c]{premul}format=gbrp[color];"
        "[a]alphaextract,format=gbrp[alpha];"
        f"[color][alpha]vstack,{to_yuv}"
    )


def convert_for_browser(
    src: Path,
    info: VideoStreamInfo,
    dest: Path,
    *,
    alpha: bool,
    premultiplied: bool,
    encoder_kind: str = "hw",
    progress_cb: Callable[[float], None] | None = None,
    stderr_cb: Callable[[str], None] | None = None,
) -> tuple[bool, str]:
    """`info` の素材を H.264 mp4 に変換する。戻り値は (成功したか, 使ったエンコーダ)。"""
    video_args, resolved_kind = build_encoder_args(encoder_kind)
    audio_args = (
        ["-map", "0:a:0", "-af", "aresample=async=1000:first_pts=0", "-c:a", "aac", "-b:a", "192k"]
        if info.has_audio else []
    )
    cmd = [
        ffmpeg_executable(), "-y", "-fflags", "+genpts", "-i", str(src),
        "-filter_complex",
        f"[0:v:0]{build_filter(info, alpha=alpha, premultiplied=premultiplied)}[v]",
        "-map", "[v]",
        "-fps_mode", "cfr", "-r", info.fps,
        *video_args,
        "-g", "30",
        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
        "-color_range", "tv",
        *audio_args,
    ]
    _log.info("convert: %s (%s/%s) → %s premultiplied=%s",
              src.name, info.codec, info.pix_fmt, dest.name, premultiplied)
    ok = run_ffmpeg_to_file(
        cmd, dest, total_duration_sec=info.duration or None,
        progress_cb=progress_cb, stderr_cb=stderr_cb,
    )
    return ok, resolved_kind
