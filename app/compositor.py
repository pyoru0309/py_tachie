"""v2 scene-bundle 用の Pillow 補助ヘルパ。

v1 (Pillow フル描画) パイプラインは撤去済み。本 module は以下に絞る:

- ``CharacterRequest`` / ``RenderRequest`` (scene-bundle / preview の入力 dataclass)
- ``request_from_payload`` / ``character_request_from_payload`` (payload パース)
- ``apply_idle_motion_to_payload`` / ``apply_shake_to_payload`` (motion 補正)
- ``bake_preview_layers`` (v2 scene-bundle が GL texture として使うキャラレイヤー PNG)
- ``compute_dialogue_layout`` (canvas2D 側 ``drawDialogueOnCanvas`` のレイアウト計算ソース)
- ``existing_font_path`` / ``paths_for_weight`` / ``get_font`` (フォント解決)
"""
from __future__ import annotations

import hashlib
import json
import os
import textwrap
from collections.abc import Iterable
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFont

from .character_head_rig import normalize_character_head
from .character_deform import (
    normalize_character_aura,
    normalize_character_lightning,
    normalize_character_streaks,
    normalize_character_light_transition,
    normalize_character_sway,
)
from .assets import asset_url



CANVAS_SIZE = (1920, 1080)


@dataclass
class CharacterRequest:
    id: str
    name: str
    base: str | None
    cheek: str | None
    eye: str | None
    mouth: str | None
    bangs: str | None
    back_hair: str | None
    fronts: list[str]
    eye_above_bangs: bool
    character_x: int
    character_y: int
    character_scale: float
    remove_white: bool
    show_character: bool
    # 左右反転 (v2): キャラ本体レイヤーのみ中心軸で反転して描画する。
    # scale を負数化すると幅/中央寄せ計算が崩れるので別フィールドとして保持する。
    flip_x: bool = False
    # cut 単位の乗算カラーフィルター。v2 では shader 側で適用する (scene-bundle が
    # raw 値を per-character payload に乗せる)。None または enabled=False で未適用。
    color_filter: dict[str, Any] | None = None
    # cut 単位の glow / drop shadow。フロント側 cut.state.characterEffects を直接読む
    # 形に揃えてあるので、ここでは raw 値だけ保持して scene-bundle には乗せない。
    glow: dict[str, Any] | None = None
    drop_shadow: dict[str, Any] | None = None
    # B-2: マルチキャラレイアウト用。crop ({x,y,width,height}) は scene-builder
    # で clippingPlanes による矩形クリップに使う。layout_slot は再計算 / ダイアログ
    # 表示用のメタ。両方 None なら従来通り (= 全画面描画 + 自由配置)。
    crop: dict[str, Any] | None = None
    layout_slot: int | None = None
    # M-1: per-character motion ({type, settings})。None なら "動かない"。
    # type は "shake_x"/"shake_y"/"zoom"/"move" のいずれか。
    motion: dict[str, Any] | None = None
    # BPM 上下ゆれ (bob) ({bpm, amplitudePx})。motion とは独立。None なら無効。
    bob: dict[str, Any] | None = None
    # 揺れピンの強さ ({strength})。None = キャラ定義どおり。app/character_deform.py
    sway: dict[str, Any] | None = None
    # オーラ (キャラの特殊効果)。None = 無し。app/character_deform.py
    aura: dict[str, Any] | None = None
    # 雷・光の筋 (キャラの特殊効果 Phase B)。None = 無し。
    lightning: dict[str, Any] | None = None
    streaks: dict[str, Any] | None = None
    # 光の登場・退場 (光の粒で集まる / 飛び散る)。None = 無し。
    light_transition: dict[str, Any] | None = None
    # 頭の動き (カット側、app/character_head_rig.py)。None = 既定。キャラ定義に頭部リグが無ければ無視。
    head: dict[str, Any] | None = None


@dataclass
class RenderRequest:
    background: str
    foreground: str
    characters: list[CharacterRequest]
    text: str
    font_size: int
    font_family: str
    font_weight: str
    text_align: str
    text_lines: int
    box_opacity: int
    speech_placement: str
    show_speech_box: bool
    speaker_character_id: str
    speaker_name: str
    speaker_name_font_size: int
    show_speaker_name: bool
    inactive_character_opacity: float
    box_border_width: int
    box_border_color: str
    box_background_color: str
    # セリフ枠の四隅角丸 (px)。プロジェクト設定の textDefaults から流入し、
    # cut 単位の textStyle には保存されない。
    box_border_radius_tl: int
    box_border_radius_tr: int
    box_border_radius_bl: int
    box_border_radius_br: int
    text_color: str
    text_outline_width: int
    text_outline_color: str
    box_overlay_image: str | None
    speech_offset_x: int
    speech_offset_y: int
    speech_padding_x: int
    speech_padding_y: int
    line_gap: int
    letter_spacing: float = 0.0
    # R8: 個別文字間カーニング。生テキストの gap index (str) → delta(1/1000em)。
    # v2 (Canvas2D) 経路で layoutTextRun が行ごとに適用する。レイアウト出力にそのまま
    # 同梱し、クライアント側で行スライスする (サーバ描画 v1 では未使用)。
    char_kerning: dict = field(default_factory=dict)
    # オプティカルカーニング (左右 ink ベアリング + 日本語 punctuation 係数 → letter_spacing 一律加算)。
    # Pillow 経路 (v1) では現状未実装、Canvas2D (v2) 経路で layoutTextRun が読む。
    # textDefaults から流入し、cut 単位の textStyle には保存されない。
    enable_optical_kerning: bool = False
    # 高品位モード: 各 glyph の輪郭を見て「衝突しない最大詰め」を直接計算する。
    # enable_optical_kerning と AND で作用。重い処理だが字形ベースで詰まり方が均等になる。
    optical_kerning_high_quality: bool = False
    output_name: str | None = None
    # 同時に話すキャラのインスタンス ID (cut.coSpeakers)。非話者として暗くしない。
    co_speaker_ids: list[str] = field(default_factory=list)
    motion_zoom_scale: float = 1.0
    motion_zoom_origin: str = "center"
    # F4.5: 背景画像のぼかし量 (px)。0 で無効。シーンの videoTrack には適用しない
    # (このフィールドは bg 画像描画パスでのみ参照される)。
    background_blur_px: float = 0.0
    # 背景画像が未指定 (透過扱い) のときに塗る単色。opacity=0 で完全透明 (= 何も塗らない)。
    # 背景画像 / videoTrack が指定されているときは無視する (= cover で覆われるため)。
    background_color: str = "#000000"
    background_color_opacity: float = 0.0
    # セリフ本文 (枠ではなく文字) の光彩 / ドロップシャドウ。canvas2D (v2) のみ実装。
    # cut.state.textStyle.dialogueGlow / dialogueDropShadow から流入する。
    dialogue_glow: dict[str, Any] | None = None
    dialogue_drop_shadow: dict[str, Any] | None = None
    # 前景の表示位置 (plane 左上の絶対座標, 0,0 = 画面左上)。None = 中央配置。
    foreground_x: float | None = None
    foreground_y: float | None = None
    # 前景 / 背景の拡大率 (1.0 = 従来通り: 前景 contain / 背景 cover フィット)。
    foreground_scale: float = 1.0
    background_scale: float = 1.0
    # 背景の表示位置 (plane 左上の絶対座標)。None = 中央配置。
    background_x: float | None = None
    background_y: float | None = None
    # ケンバーンズ (カット尺いっぱいの緩やかなズーム / パン)。None = 無効。
    ken_burns: dict[str, Any] | None = None


def remove_exact_white(rgba: Image.Image) -> Image.Image:
    arr = np.asarray(rgba.convert("RGBA"), dtype=np.uint8).copy()
    exact_white = (arr[:, :, 0] == 255) & (arr[:, :, 1] == 255) & (arr[:, :, 2] == 255)
    arr[exact_white, 3] = 0
    return Image.fromarray(arr, "RGBA")


def to_layer(image: Image.Image, remove_white: bool) -> Image.Image:
    rgba = image.convert("RGBA")
    if not remove_white:
        return rgba
    if image.mode in ("RGBA", "LA") and rgba.getchannel("A").getextrema()[0] < 255:
        return rgba

    return remove_exact_white(rgba)


def dim_character(character: Image.Image, opacity: float) -> Image.Image:
    opacity = max(0.0, min(1.0, opacity))
    if opacity <= 0:
        return character
    overlay = Image.new("RGBA", character.size, (0, 0, 0, 0))
    alpha = character.getchannel("A").point(lambda value: round(value * opacity))
    overlay.putalpha(alpha)
    character.alpha_composite(overlay)
    return character


def existing_font_path(candidate: str) -> Path | None:
    path = Path(candidate).expanduser()
    if not path.is_absolute():
        # 相対パス (assets/... / projects/...) は PROJECT_ROOT 基準。CWD 基準に
        # すると、リポジトリルート以外から起動したとき候補が全滅して OS フォント
        # へ黙ってフォールバックし、canvas 描画とレイアウト計算がずれる。
        # projects/<id>/... は保管場所を横断して解決する (外付けディスク上の
        # プロジェクトでもフォントが見つかるように)。
        from .utils import resolve_root_rel

        path = resolve_root_rel(path)
    return path if path.exists() else None


def paths_for_weight(font_item: dict[str, Any], weight: str) -> list[str]:
    weights = font_item.get("weights", {})
    if weights:
        return (
            weights.get(weight)
            or weights.get("regular")
            or weights.get("medium")
            or weights.get("bold")
            or next(iter(weights.values()), [])
        )
    return font_item.get("paths", [])


def _system_font(family: str, weight: str, size: int) -> ImageFont.FreeTypeFont | None:
    """PC インストール済みフォント (sys_*) を絶対パス + TTC index で開く。"""
    try:
        from .system_fonts import resolve_face

        face = resolve_face(family, weight)
    except Exception:  # noqa: BLE001
        return None
    if not face:
        return None
    path, index = face
    try:
        if index >= 0:
            return ImageFont.truetype(path, size=size, index=index)
        return ImageFont.truetype(path, size=size)
    except OSError:
        return None


def get_font(
    size: int,
    family: str,
    weight: str,
    config: dict[str, Any] | None = None,
) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates: list[str] = []
    if config:
        for item in config.get("fonts", []):
            if item.get("id") == family:
                candidates.extend(paths_for_weight(item, weight))
                break
        if not candidates:
            system_font = _system_font(family, weight, size)
            if system_font is not None:
                return system_font
        if not candidates:
            for item in config.get("fonts", []):
                if item.get("id") == config.get("defaultFont"):
                    candidates.extend(paths_for_weight(item, config.get("defaultFontWeight", "regular")))
                    break
        if not candidates:
            # defaultFont 自体が PC フォント (sys_*) のケース
            system_font = _system_font(
                str(config.get("defaultFont") or ""), str(config.get("defaultFontWeight") or "regular"), size
            )
            if system_font is not None:
                return system_font

    candidates.extend(
        [
            "/Library/Fonts/NotoSansJP-Regular.otf",
            "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc",
            "/System/Library/Fonts/ヒラギノ角ゴシック W4.ttc",
            "/System/Library/Fonts/ヒラギノ丸ゴ ProN W4.ttc",
            "/Library/Fonts/Arial Unicode.ttf",
            "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        ]
    )
    for candidate in candidates:
        path = existing_font_path(candidate)
        if path:
            return ImageFont.truetype(str(path), size=size)
    return ImageFont.load_default()


# 日本語の禁則処理。
# - LINE_START_FORBIDDEN: 行頭に置きたくない文字 (句読点 / 終わり括弧 / 小書き文字 等)。
#   折り返し直後にこれらが来る場合は、前の行の末尾に「追い込み」(=ぶら下げ) する。
# - LINE_END_FORBIDDEN: 行末に置きたくない文字 (始まり括弧 等)。
#   折り返し直前にこれらが来る場合は、次の行の頭に「押し出し」する。
LINE_START_FORBIDDEN = set(
    # 句読点 + ASCII の停止記号
    "、。，．・：；！？!?,.;:"
    # 終わり括弧 (和文 / 全角 / ASCII)
    "”’）)」』】〕〉》］]｝}〙〗｠"
    # 小書き / 長音 / 繰返し / 中黒
    "ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶーゝゞヽヾ々"
)
LINE_END_FORBIDDEN = set(
    "“‘（(「『【〔〈《［[｛{〘〖｟"
)


def wrap_text(
    text: str,
    font: ImageFont.ImageFont,
    max_width: int,
    max_lines: int,
    letter_spacing: float = 0.0,
) -> list[str]:
    if not text:
        return [""]

    def fits(s: str) -> bool:
        # 実描画幅 (letter_spacing 込み) で判定。枠を先に決めてこの幅で折り返すことで、
        # letterSpacing 増減で右がはみ出す/余る現象を防ぐ。
        return measure_text_width(font, s, letter_spacing) <= max_width

    lines: list[str] = []
    for paragraph in text.splitlines() or [text]:
        current = ""
        for char in paragraph:
            candidate = current + char
            # 余白に収まる、または current が空 (= 1 文字でも max_width を超える書体)
            # の場合はそのまま積む。current 空のときに break すると空行を量産するので
            # 必ず 1 文字は載せる。
            if fits(candidate) or not current:
                current = candidate
                continue
            # 折り返し直前 (char で current が溢れる) で禁則チェック。
            if char in LINE_START_FORBIDDEN:
                # 行頭禁止文字: 例外的に max_width を 1 文字ぶら下げてもよい。
                # 句読点・小書き等は box 内で多少はみ出してもセリフ感が損なわれない。
                current = candidate
                continue
            if current[-1] in LINE_END_FORBIDDEN:
                # 行末禁止文字 (始まり括弧): 末尾の 1 文字を次の行へ送る。
                last = current[-1]
                current = current[:-1]
                if current:
                    lines.append(current)
                    if len(lines) >= max_lines:
                        return lines[:max_lines]
                current = last + char
                continue
            # 通常の改行。
            lines.append(current)
            if len(lines) >= max_lines:
                return lines[:max_lines]
            current = char
        lines.append(current)
        if len(lines) >= max_lines:
            return lines[:max_lines]
    return lines[:max_lines]


def draw_text_with_spacing(
    draw: ImageDraw.ImageDraw,
    xy: tuple[float, float],
    text: str,
    *,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    fill,
    anchor: str = "lt",
    stroke_width: int = 0,
    stroke_fill=None,
    letter_spacing: float = 0.0,
) -> float:
    """letter_spacing 分だけ文字間を詰める／開ける形で描画。返り値は描画後の x。

    letter_spacing が 0 の場合は ImageDraw.text へ素通し。
    PIL は文字間を直接サポートしないので 1 文字ずつ描く必要がある。
    anchor は左上 (lt) ベース前提。
    """
    if not text:
        return float(xy[0])
    if letter_spacing == 0:
        kwargs = {}
        if stroke_width > 0 and stroke_fill is not None:
            kwargs = {"stroke_width": stroke_width, "stroke_fill": stroke_fill}
        draw.text(xy, text, fill=fill, font=font, anchor=anchor, **kwargs)
        bbox = draw.textbbox(xy, text, font=font, anchor=anchor)
        return float(bbox[2])
    x, y = float(xy[0]), float(xy[1])
    kwargs = {}
    if stroke_width > 0 and stroke_fill is not None:
        kwargs = {"stroke_width": stroke_width, "stroke_fill": stroke_fill}
    for ch in text:
        draw.text((x, y), ch, fill=fill, font=font, anchor=anchor, **kwargs)
        bbox = draw.textbbox((0, 0), ch, font=font, anchor="lt")
        x += (bbox[2] - bbox[0]) + letter_spacing
    return x


def measure_text_width(font, text: str, letter_spacing: float = 0.0) -> int:
    if not text:
        return 0
    measure = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    if letter_spacing == 0:
        bbox = measure.textbbox((0, 0), text, font=font, anchor="lt")
        return int(bbox[2] - bbox[0])
    width = 0
    for ch in text:
        bbox = measure.textbbox((0, 0), ch, font=font, anchor="lt")
        width += (bbox[2] - bbox[0])
    width += int(round(letter_spacing * max(0, len(text) - 1)))
    return int(width)


def parse_hex_color(value: str | None, fallback: tuple[int, int, int]) -> tuple[int, int, int]:
    if not value:
        return fallback
    text = value.strip().lstrip("#")
    if len(text) == 3:
        text = "".join(char * 2 for char in text)
    if len(text) != 6:
        return fallback
    try:
        return tuple(int(text[index : index + 2], 16) for index in (0, 2, 4))  # type: ignore[return-value]
    except ValueError:
        return fallback


def clamp_rect(left: int, top: int, right: int, bottom: int) -> tuple[int, int, int, int]:
    width = max(1, right - left)
    height = max(1, bottom - top)
    if left < 0:
        right -= left
        left = 0
    if top < 0:
        bottom -= top
        top = 0
    if right > CANVAS_SIZE[0]:
        left -= right - CANVAS_SIZE[0]
        right = CANVAS_SIZE[0]
    if bottom > CANVAS_SIZE[1]:
        top -= bottom - CANVAS_SIZE[1]
        bottom = CANVAS_SIZE[1]
    left = max(0, left)
    top = max(0, top)
    right = min(CANVAS_SIZE[0], max(left + width, right))
    bottom = min(CANVAS_SIZE[1], max(top + height, bottom))
    return (left, top, right, bottom)


def dialogue_box_rect(request: RenderRequest, box_height: int | None = None) -> tuple[int, int, int, int]:
    # 既定高さは段数連動 (1段=250, 以降+60/段: 2段=310, 3段=370, 4段=430)。
    # 実際の描画では compute_dialogue_layout が dynamic_box_height を渡すため、
    # この既定値は width 算出用の初回呼び出し (height は未使用) のフォールバック。
    if box_height is None:
        lines = max(1, int(request.text_lines or 1))
        box_height = 250 if lines == 1 else 250 + (lines - 1) * 60
    box_height = box_height or 250
    offset_x = max(0, request.speech_offset_x)
    offset_y = max(0, request.speech_offset_y)
    side_width = 720
    placement = request.speech_placement or "bottom"
    if placement == "top":
        return clamp_rect(offset_x, offset_y, CANVAS_SIZE[0] - offset_x, offset_y + box_height)
    if placement == "left":
        return clamp_rect(offset_x, offset_y, offset_x + side_width, offset_y + box_height)
    if placement == "right":
        return clamp_rect(CANVAS_SIZE[0] - offset_x - side_width, offset_y, CANVAS_SIZE[0] - offset_x, offset_y + box_height)
    if placement == "center":
        width = max(1, CANVAS_SIZE[0] - offset_x * 2)
        top = (CANVAS_SIZE[1] - box_height) // 2 + offset_y
        left = (CANVAS_SIZE[0] - width) // 2
        return clamp_rect(left, top, left + width, top + box_height)
    bottom = CANVAS_SIZE[1] - offset_y
    return clamp_rect(offset_x, bottom - box_height, CANVAS_SIZE[0] - offset_x, bottom)


def text_body_anchor(
    request: RenderRequest,
    text_width: int,
    text_height: int,
) -> tuple[int, int]:
    """セリフ枠を表示しないとき (show_speech_box=False) のテキスト本体の左上座標。

    placement に加えて ``text_align`` も加味する: 横方向に幅を持つ placement
    (top/bottom/left/right) では、配置エリアの中で left/center/right に応じて
    body 全体を寄せる。これを怠ると align=center を選んでも左寄せのままに見える。
    """
    offset_x = max(0, request.speech_offset_x)
    offset_y = max(0, request.speech_offset_y)
    placement = request.speech_placement or "bottom"
    align = (request.text_align or "left").lower()
    canvas_w, canvas_h = CANVAS_SIZE
    side_width = 720

    def horizontal_in(area_left: int, area_width: int) -> int:
        # 配置エリア (area_left, area_left+area_width) 内で text_align に従って寄せる。
        if align == "center":
            return area_left + max(0, (area_width - text_width) // 2)
        if align == "right":
            return area_left + max(0, area_width - text_width)
        return area_left

    if placement == "top":
        return (horizontal_in(offset_x, canvas_w - 2 * offset_x), offset_y)
    if placement == "left":
        return (horizontal_in(offset_x, side_width), offset_y)
    if placement == "right":
        return (horizontal_in(canvas_w - offset_x - side_width, side_width), offset_y)
    if placement == "center":
        return ((canvas_w - text_width) // 2 + offset_x, (canvas_h - text_height) // 2 + offset_y)
    # bottom (default)
    return (horizontal_in(offset_x, canvas_w - 2 * offset_x), canvas_h - offset_y - text_height)


def _render_rounded_rect_mask(
    width: int,
    height: int,
    tl: int,
    tr: int,
    br: int,
    bl: int,
) -> Image.Image:
    """8bit alpha (``L``) の角丸矩形マスクを生成する。

    CSS 互換のスケーリング (隣接 2 角の合計が辺長を超えるときの比率縮小) は
    呼び出し側で済んでいる前提。"""
    mask = Image.new("L", (max(0, width), max(0, height)), 0)
    if width <= 0 or height <= 0:
        return mask
    mdraw = ImageDraw.Draw(mask)
    # 中央の十字状の領域を塗りつぶし、各角だけ pieslice で別途描画する。
    mdraw.rectangle((max(tl, bl), 0, width - 1 - max(tr, br), height - 1), fill=255)
    mdraw.rectangle((0, max(tl, tr), width - 1, height - 1 - max(bl, br)), fill=255)
    if tl > 0:
        mdraw.pieslice((0, 0, 2 * tl - 1, 2 * tl - 1), 180, 270, fill=255)
    if tr > 0:
        mdraw.pieslice((width - 2 * tr, 0, width - 1, 2 * tr - 1), 270, 360, fill=255)
    if br > 0:
        mdraw.pieslice((width - 2 * br, height - 2 * br, width - 1, height - 1), 0, 90, fill=255)
    if bl > 0:
        mdraw.pieslice((0, height - 2 * bl, 2 * bl - 1, height - 1), 90, 180, fill=255)
    return mask


def _draw_speech_box_with_corner_radii(
    canvas: Image.Image,
    bbox: tuple[int, int, int, int],
    radii_css: tuple[int, int, int, int],
    fill: tuple[int, int, int, int],
    border: tuple[int, int, int, int],
    border_width: int,
) -> None:
    """セリフ枠を四隅別の角丸 + ボーダーで描画する (Pillow 経路)。

    ボーダーは CSS の ``outline`` のように ``bbox`` の **外側** に描く。中心線
    ストロークだと半透明 fill と border 色が混ざってしまうため、外側マスクから
    内側マスクを差し引いた領域だけにボーダー色を塗る方式に揃える。"""
    left, top, right, bottom = bbox
    width = max(0, right - left)
    height = max(0, bottom - top)
    if width <= 0 or height <= 0:
        return
    tl, tr, br, bl = (max(0, int(r)) for r in radii_css)
    # 入力 radii は compute_dialogue_layout 側で CSS 互換スケーリング済みだが、
    # 単独経路から呼ばれる可能性も想定して safety net として再度比率縮小する。
    factor = 1.0
    if width > 0:
        if tl + tr > width:
            factor = min(factor, width / (tl + tr))
        if bl + br > width:
            factor = min(factor, width / (bl + br))
    if height > 0:
        if tl + bl > height:
            factor = min(factor, height / (tl + bl))
        if tr + br > height:
            factor = min(factor, height / (tr + br))
    if factor < 1.0:
        tl = int(tl * factor)
        tr = int(tr * factor)
        br = int(br * factor)
        bl = int(bl * factor)

    inner_mask = _render_rounded_rect_mask(width, height, tl, tr, br, bl)
    bw = max(0, int(border_width))

    # ボーダーを bbox の外側に描く: 外側マスク (= 元 box + bw 周り拡張) から
    # 内側マスクを引いて差分の輪に border 色を流し込み、その後で内側 fill を
    # 上書きする。先に外側を塗っておくことで、半透明 fill とボーダー色が
    # 重ならず境目がきれいに分離する。
    if bw > 0 and border[3] > 0:
        outer_w = width + 2 * bw
        outer_h = height + 2 * bw
        # 角がシャープ (radius 0) の場合は外側もシャープに保つ。
        outer_tl = tl + bw if tl > 0 else 0
        outer_tr = tr + bw if tr > 0 else 0
        outer_br = br + bw if br > 0 else 0
        outer_bl = bl + bw if bl > 0 else 0
        outer_mask = _render_rounded_rect_mask(outer_w, outer_h, outer_tl, outer_tr, outer_br, outer_bl)
        inner_on_outer = Image.new("L", (outer_w, outer_h), 0)
        inner_on_outer.paste(inner_mask, (bw, bw))
        border_mask = ImageChops.subtract(outer_mask, inner_on_outer)
        border_layer = Image.new("RGBA", (outer_w, outer_h), border)
        canvas.paste(border_layer, (left - bw, top - bw), border_mask)

    # 内側 fill を最後に paste するので、ボーダーとの境目は内側 mask 形状で
    # きっちり区切られる。
    fill_img = Image.new("RGBA", (width, height), fill)
    canvas.paste(fill_img, (left, top), inner_mask)


def compute_dialogue_layout(
    request: RenderRequest,
    config: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """``draw_dialogue`` の幾何計算 (folding / box rect / baselines) を抽出し、
    Pillow と Canvas2D の両経路で使える dict として返す。

    返値:
      ``None`` の場合は描画対象なし (text 空 + box 非表示)。
      それ以外は ``box`` (オプション) / ``overlayImage`` / ``speaker`` (オプション) /
      ``textLines`` (各行の baseline 座標) / フォント・色情報を含む。
    """
    if not request.text and not request.show_speech_box:
        return None
    font = get_font(request.font_size, request.font_family, request.font_weight, config)
    speaker_font = get_font(request.speaker_name_font_size, request.font_family, request.font_weight, config)
    measure = ImageDraw.Draw(Image.new("RGBA", (1, 1)))
    text_padding_x = max(0, request.speech_padding_x)
    text_padding_y = max(0, request.speech_padding_y)
    initial_left, _it, initial_right, _ib = dialogue_box_rect(request)
    initial_width = initial_right - initial_left
    # 枠ありは内側パディング (text_padding_x×2) を差し引いた幅で折り返す。
    # 枠なしは「枠の内側」という概念が無いので、配置エリア全幅を使う。
    # (R9) これを差し引いたまま左端に padding を足さず左寄せすると、右側だけに
    #      padding 相当の余白が残り「枠非表示時に右余白が過剰」になっていた。
    if request.show_speech_box:
        max_text_width = max(120, initial_width - text_padding_x * 2)
    else:
        max_text_width = max(120, initial_width)
    # 折り返しは「実際に描画される幅」(letter_spacing 込み) で判定する。これをしないと
    # letterSpacing をプラスにすると枠からはみ出し、マイナス/詰めにすると右が余る
    # (折り返し点が実描画とずれる) ため、枠を先に決めてその幅で wrap する。
    letter_spacing = float(request.letter_spacing or 0.0)
    lines = wrap_text(request.text, font, max_text_width, request.text_lines, letter_spacing)
    speaker_name = request.speaker_name.strip() if request.show_speaker_name else ""
    line_gap = max(0, request.line_gap)
    ascent, descent = font.getmetrics() if hasattr(font, "getmetrics") else (request.font_size, request.font_size // 4)
    speaker_ascent, speaker_descent = (
        speaker_font.getmetrics() if hasattr(speaker_font, "getmetrics") else (request.speaker_name_font_size, request.speaker_name_font_size // 4)
    )
    line_height = ascent + descent
    total_text_height = line_height * len(lines) + line_gap * max(0, len(lines) - 1)
    speaker_height = speaker_ascent + speaker_descent if speaker_name else 0
    speaker_gap = 10 if speaker_name else 0
    dynamic_box_height = max(1, total_text_height + speaker_height + speaker_gap + text_padding_y * 2)
    left, top, right, bottom = dialogue_box_rect(request, dynamic_box_height)
    box_height = bottom - top
    opacity = max(0, min(255, request.box_opacity))

    if request.show_speech_box:
        text_left = left
        text_right = right
        content_height = total_text_height + speaker_height + speaker_gap
        content_top = top + max(0, (box_height - content_height) / 2)
        speaker_pos = (
            {"x": left + text_padding_x, "baselineY": content_top + speaker_ascent}
            if speaker_name else None
        )
        baseline = content_top + speaker_height + speaker_gap + ascent
    else:
        widest_text = 1
        for line in lines:
            widest_text = max(widest_text, measure_text_width(font, line or " ", letter_spacing))
        total_body_height = total_text_height + speaker_height + speaker_gap
        body_left, body_top = text_body_anchor(request, widest_text, total_body_height)
        body_left = max(0, min(CANVAS_SIZE[0] - widest_text, body_left))
        body_top = max(0, min(CANVAS_SIZE[1] - total_body_height, body_top))
        text_left = body_left
        text_right = body_left + widest_text
        speaker_pos = (
            {"x": text_left, "baselineY": body_top + speaker_ascent}
            if speaker_name else None
        )
        baseline = body_top + speaker_height + speaker_gap + ascent

    text_lines_layout: list[dict[str, Any]] = []
    for index, line in enumerate(lines):
        text_width = measure_text_width(font, line or " ", letter_spacing)
        if request.text_align == "center":
            x = text_left + ((text_right - text_left) - text_width) / 2
        else:
            x = text_left + text_padding_x if request.show_speech_box else text_left
        y = baseline + index * (line_height + line_gap)
        text_lines_layout.append({
            "text": line,
            "x": float(x),
            "baselineY": float(y),
            "width": int(text_width),
        })

    overlay_url = asset_url(str(request.box_overlay_image)) if request.box_overlay_image else None

    box_w = max(0, right - left)
    box_h = max(0, bottom - top)
    # CSS 仕様 (border-radius) と同じく、隣接 2 角の合計が辺長を超えるときだけ
    # 全体を比率縮小する。各角は単独では box_w / box_h の上限まで使える。
    # 例: 左下 / 右下を box_h まで伸ばして上辺だけ角丸無しにする等。
    rtl = max(0, int(request.box_border_radius_tl))
    rtr = max(0, int(request.box_border_radius_tr))
    rbr = max(0, int(request.box_border_radius_br))
    rbl = max(0, int(request.box_border_radius_bl))
    factor = 1.0
    if box_w > 0:
        if rtl + rtr > box_w:
            factor = min(factor, box_w / (rtl + rtr))
        if rbl + rbr > box_w:
            factor = min(factor, box_w / (rbl + rbr))
    if box_h > 0:
        if rtl + rbl > box_h:
            factor = min(factor, box_h / (rtl + rbl))
        if rtr + rbr > box_h:
            factor = min(factor, box_h / (rtr + rbr))
    radius_tl = int(rtl * factor)
    radius_tr = int(rtr * factor)
    radius_br = int(rbr * factor)
    radius_bl = int(rbl * factor)

    return {
        "showSpeechBox": bool(request.show_speech_box),
        "box": {
            "left": int(left),
            "top": int(top),
            "right": int(right),
            "bottom": int(bottom),
            "fillColor": request.box_background_color,
            "fillOpacity": int(opacity),
            "borderColor": request.box_border_color,
            # 「濃さ 0」でボーダーも透明になるよう、boxOpacity 連動。
            # v2 では shader 側で blend mode (screen / multiply) を選択するため、
            # ここでは opacity を 0..255 でそのまま透過させる。
            "borderOpacity": int(opacity),
            "borderWidth": max(0, int(request.box_border_width)),
            "radius": 0,
            "borderRadius": {
                "tl": int(radius_tl),
                "tr": int(radius_tr),
                "bl": int(radius_bl),
                "br": int(radius_br),
            },
        } if request.show_speech_box else None,
        "overlayImageUrl": overlay_url,
        "speaker": {
            **speaker_pos,
            "text": speaker_name,
            "fontSize": int(request.speaker_name_font_size),
        } if speaker_pos else None,
        "textLines": text_lines_layout,
        # R8: 個別文字間カーニング。生テキスト + gap マップをそのまま渡し、
        # クライアント (dialogue.js) が行ごとにスライスして layoutTextRun に適用する。
        "charKerning": request.char_kerning if isinstance(request.char_kerning, dict) else {},
        "rawText": str(request.text or ""),
        # R8(追加): クライアント側でオプティカル/個別字間込みの再折り返し + 縦再配置を
        # 行うためのスカラー群。ボックス矩形 (box) はサーバ値を保持するので塗り/枠とは
        # 不整合しない。再折り返しはボックス内に縦中央寄せで収め直すだけ。
        "maxTextWidth": int(max_text_width),
        "maxLines": int(request.text_lines or 1),
        "padX": int(text_padding_x),
        "padY": int(text_padding_y),
        "offsetX": int(max(0, request.speech_offset_x)),
        "offsetY": int(max(0, request.speech_offset_y)),
        "speechPlacement": str(request.speech_placement or "bottom"),
        "speakerHeight": int(speaker_height),
        "speakerGap": int(speaker_gap),
        "speakerAscent": int(speaker_ascent),
        # 行内 align 再計算用 (JS 側 layoutTextRun が optical kerning ON のとき
        # 各行幅を再計測して center/right 揃えを引き直すために使う)。
        # textBoxInner.left/right は「行頭/行末として許容される x 範囲」、
        # padX は showSpeechBox=True のときの内側パディング。
        "textBoxInner": {
            "left": float(text_left),
            "right": float(text_right),
            "padX": int(text_padding_x) if request.show_speech_box else 0,
        },
        "textAlign": str(request.text_align or "left"),
        "enableOpticalKerning": bool(request.enable_optical_kerning),
        "opticalKerningHighQuality": bool(request.optical_kerning_high_quality),
        "fontSize": int(request.font_size),
        "fontFamily": str(request.font_family or ""),
        "fontWeight": str(request.font_weight or "regular"),
        "lineHeight": int(line_height),
        "lineGap": int(line_gap),
        "ascent": int(ascent),
        "descent": int(descent),
        "letterSpacing": letter_spacing,
        "textColor": request.text_color,
        "textOpacity": 255,
        "speakerOpacity": 230,
        "outlineWidth": max(0, int(request.text_outline_width)),
        "outlineColor": request.text_outline_color,
        # セリフ本文の光彩 / ドロップシャドウ (canvas2D で適用)。
        # 未指定や enabled=False のときは renderer 側で no-op。
        "dialogueGlow": request.dialogue_glow,
        "dialogueDropShadow": request.dialogue_drop_shadow,
    }


def asset_path(project_root: Path, rel_path: str | None) -> Path | None:
    """論理相対パス (``assets/...`` / ``projects/<id>/...``) を実ファイルパスへ解決する。

    ``project_root / rel`` で組むと、外付けディスク等 PROJECT_ROOT の外の保管場所に
    あるプロジェクトの素材が見つからず、キャラレイヤーが黙って空 PNG に焼かれる
    (= キャラが表示されない)。``projects/<id>/`` は保管場所を横断して解決する。
    ``project_root`` は互換のため残しているが、traversal ガードは登録済み保管場所を含む
    ``is_inside_allowed_roots`` で行う。
    """
    if not rel_path:
        return None
    from .utils import is_inside_allowed_roots, resolve_root_rel

    rel = str(rel_path)
    if Path(rel).is_absolute():
        path = Path(rel).resolve()
    else:
        path = resolve_root_rel(rel).resolve()
    if not is_inside_allowed_roots(path):
        raise ValueError("Asset path is outside of project root")
    return path


def is_transparent_background(background_rel: str | None) -> bool:
    return not (background_rel and str(background_rel).strip())



def _load_preview_layer(project_root: Path, rel_path: str | None, remove_white: bool, layer_size: tuple[int, int]) -> Image.Image | None:
    if not rel_path:
        return None
    full = asset_path(project_root, rel_path)
    if not full or not full.exists():
        return None
    with Image.open(full) as source:
        layer = to_layer(source, remove_white)
    if layer.size != layer_size:
        canvas = Image.new("RGBA", layer_size, (0, 0, 0, 0))
        canvas.alpha_composite(layer, (0, 0))
        layer = canvas
    return layer


@dataclass(frozen=True)
class PreviewPlate:
    """scene-bundle が GL texture として使う板 1 枚の焼き方。``key`` は中身を決める入力のハッシュ。

    ``blank`` = True は「空の板へ paths を順に重ねる」、False は「1 枚の素材をそのまま使う」
    (= 素材が無ければ板も無い)。
    """

    paths: tuple[str, ...]
    blank: bool
    key: str


@lru_cache(maxsize=4096)
def _image_size_cached(path: str, mtime_ns: int, size: int) -> tuple[int, int]:
    with Image.open(path) as source:
        return source.size


def plan_preview_layers(
    project_root: Path,
    character_request: CharacterRequest,
    eye_variant_paths: dict[str, str | None],
    mouth_variant_paths: dict[str, str | None],
    is_speaker: bool,
    inactive_opacity: float,
    head_rig: dict[str, Any] | None = None,
    hair_split: bool = False,
    version: int = 0,
) -> dict[str, Any]:
    """bake_preview_layers が焼く板の一覧を、画素を読まずに組み立てる (読むのは PNG ヘッダと stat だけ)。

    板の ``key`` は「重ねる素材のパス・更新時刻・サイズ、重ね順、板の大きさ、白抜き、減光」だけから
    作る。カットや座標・セリフが違っても絵が同じなら同じ key になるので、焼いた PNG も GPU の
    テクスチャもカットをまたいで共有できる (カットごとに別名で焼くと、切り替えのたびに
    全レイヤーのデコードと GPU 転送が走り、高解像度のキャラが並ぶと再生が止まる)。
    焼き方を変えたら呼び出し側の ``version`` を上げること。
    """
    req = character_request
    rig_head = (head_rig or {}).get("headPath")
    files: dict[str, tuple[Path, int, int] | None] = {}

    def file_of(rel: str | None) -> tuple[Path, int, int] | None:
        if not rel:
            return None
        if rel not in files:
            full = asset_path(project_root, rel)
            try:
                st = full.stat() if full else None
                files[rel] = (full, st.st_mtime_ns, st.st_size) if st else None
            except FileNotFoundError:
                files[rel] = None
        return files[rel]

    layer_size = (1024, 1536)
    for rel in (
        req.back_hair, req.base, req.cheek, req.bangs, *(req.fronts or []),
        *eye_variant_paths.values(), *mouth_variant_paths.values(), rig_head,
    ):
        found = file_of(rel)
        if found:
            size = _image_size_cached(str(found[0]), found[1], found[2])
            if size[0] * size[1] > layer_size[0] * layer_size[1]:
                layer_size = size

    dim = None if is_speaker else max(0.0, min(1.0, float(inactive_opacity)))
    if dim is not None and dim >= 1.0:
        dim = None

    def plate(rels: Iterable[str | None], blank: bool) -> PreviewPlate | None:
        paths = tuple(rel for rel in rels if file_of(rel))
        if not paths and not blank:
            return None
        recipe = json.dumps(
            [version, layer_size, bool(req.remove_white), dim, blank,
             [[rel, files[rel][1], files[rel][2]] for rel in paths]],
            ensure_ascii=False,
        )
        return PreviewPlate(paths, blank, hashlib.sha1(recipe.encode("utf-8")).hexdigest()[:20])

    back_hair, bangs = req.back_hair, req.bangs
    hair: dict[str, PreviewPlate] | None = None
    if hair_split:
        hair = {}
        if (bangs_plate := plate([bangs], False)) is not None:
            hair["bangs"] = bangs_plate
        bangs = None  # 以降の under / over / 頭の板には焼かない
        if not rig_head:
            if (back_plate := plate([back_hair], False)) is not None:
                hair["backHair"] = back_plate
            back_hair = None

    fronts = list(req.fronts or [])
    bangs_low = bangs if req.eye_above_bangs else None
    bangs_high = None if req.eye_above_bangs else bangs
    rig: dict[str, PreviewPlate] | None = None
    if rig_head:
        front_is_head = (head_rig or {}).get("frontRole") == "head"
        rig = {
            "backHair": plate([back_hair], True),
            "headUnder": plate([rig_head, req.cheek, bangs_low], True),
            "headOver": plate([bangs_high, *(fronts if front_is_head else [])], True),
        }
        under = plate([req.base], True)
        over = plate([] if front_is_head else fronts, True)
    else:
        # 後ろ髪は最下層 (base よりも下)。
        under = plate([back_hair, req.base, req.cheek, bangs_low], True)
        over = plate([bangs_high, *fronts], True)

    return {
        "layerSize": layer_size,
        "removeWhite": bool(req.remove_white),
        "dim": dim,
        "under": under,
        "over": over,
        "eyes": {key: plate([rel], False) for key, rel in eye_variant_paths.items()},
        "mouths": {key: plate([rel], False) for key, rel in mouth_variant_paths.items()},
        "rig": rig,
        "hair": hair,
    }


class PreviewPlateBaker:
    """plan_preview_layers の板を 1 枚ずつ画像にする。同じ素材は 1 回だけ読む。"""

    def __init__(self, project_root: Path, plan: dict[str, Any]) -> None:
        self._root = project_root
        self._size = plan["layerSize"]
        self._remove_white = plan["removeWhite"]
        self._dim = plan["dim"]
        self._loaded: dict[str, Image.Image | None] = {}

    def _load(self, rel: str) -> Image.Image | None:
        if rel not in self._loaded:
            self._loaded[rel] = _load_preview_layer(self._root, rel, self._remove_white, self._size)
        return self._loaded[rel]

    def bake(self, plate: PreviewPlate | None) -> Image.Image | None:
        if plate is None:
            return None
        if plate.blank:
            image = Image.new("RGBA", self._size, (0, 0, 0, 0))
            for rel in plate.paths:
                layer = self._load(rel)
                if layer is not None:
                    image.alpha_composite(layer, (0, 0))
        else:
            image = self._load(plate.paths[0])
            # 同じ素材を複数の板が使う。dim_character はその場で書き換えるのでコピーしてから。
            if image is not None and self._dim is not None:
                image = image.copy()
        if image is not None and self._dim is not None:
            image = dim_character(image, self._dim)
        return image


def bake_preview_layers(
    project_root: Path,
    character_request: CharacterRequest,
    eye_variant_paths: dict[str, str | None],
    mouth_variant_paths: dict[str, str | None],
    is_speaker: bool,
    inactive_opacity: float,
    head_rig: dict[str, Any] | None = None,
    hair_split: bool = False,
) -> dict[str, Any]:
    """話者・非話者ごとに必要なレイヤー素材を焼く。アンチエイリアスはプレビューでは省略。

    hair_split (髪だけに効かせる揺れピンのあるキャラ、character_deform.deform_needs_hair_split) なら、
    前髪 (と、頭部リグなしなら後ろ髪) を under / over / 頭の板から外して別の板 ("hair") にする:
      hair.backHair = 後ろ髪 (頭部リグありのときは rig.backHair がもともと後ろ髪だけなので作らない)
      hair.bangs = 前髪。重なり順は eyeAboveBangs に従い、目の下 / 口の上に置く (scene-builder)。

    head_rig (頭部リグが有効なキャラだけ、{"headPath", "frontRole"}) を渡すと、頭と体を別の板に分ける:
      rigBackHair = 後ろ髪 / under = ベース (首から下) / rigHeadUnder = 頭の土台 + 頬 (+ 目より奥の前髪)
      目・口 (従来どおり) / rigHeadOver = 前髪 (+ 頭役の前面) / over = 体役の前面
    頭部リグなしのキャラは従来どおり under / over の 2 枚に固める。

    v4 では ベース → 頬 → (eyeAboveBangs=true なら 前髪) → 目 → 口 → (eyeAboveBangs=false なら 前髪) → 前面 の順で焼く。
    口パク／目パチで差し替えが必要なのは目と口だけ。それ以外は under/over に固める。

    色フィルタは v2 では shader 側で適用するため、ここでは焼き込まない。
    """
    plan = plan_preview_layers(
        project_root, character_request, eye_variant_paths, mouth_variant_paths,
        is_speaker, inactive_opacity, head_rig=head_rig, hair_split=hair_split,
    )
    bake = PreviewPlateBaker(project_root, plan).bake

    def bake_all(plates: dict[str, PreviewPlate | None] | None) -> dict[str, Image.Image | None] | None:
        return None if plates is None else {key: bake(plate) for key, plate in plates.items()}

    return {
        "layerSize": plan["layerSize"],
        "under": bake(plan["under"]),
        "over": bake(plan["over"]),
        "eyes": bake_all(plan["eyes"]),
        "mouths": bake_all(plan["mouths"]),
        "rig": bake_all(plan["rig"]),
        "hair": bake_all(plan["hair"]),
    }


def character_request_from_payload(payload: dict[str, Any], fallback: dict[str, Any] | None = None) -> CharacterRequest:
    fallback = fallback or {}
    character = payload.get("character", fallback.get("character", {}))
    fronts_raw = payload.get("fronts")
    if not isinstance(fronts_raw, list):
        fronts_raw = fallback.get("fronts") if isinstance(fallback.get("fronts"), list) else []
    fronts = [str(item) for item in fronts_raw if isinstance(item, str) and item]
    # cut state の characterEffects を CharacterRequest に伝搬。cut 単位の値なので
    # payload (= 個別キャラ) より fallback を優先する。
    color_filter_cfg: dict[str, Any] | None = None
    glow_cfg: dict[str, Any] | None = None
    drop_shadow_cfg: dict[str, Any] | None = None
    effects_raw = fallback.get("characterEffects")
    if isinstance(effects_raw, dict):
        cf = effects_raw.get("colorFilter")
        if isinstance(cf, dict):
            color_filter_cfg = cf
        gl = effects_raw.get("glow")
        if isinstance(gl, dict):
            glow_cfg = gl
        ds = effects_raw.get("dropShadow")
        if isinstance(ds, dict):
            drop_shadow_cfg = ds
    # B-2: crop / layoutSlot は payload (= cut.state.characters[i]) から直接読む。
    # fallback (= 1 つ目のキャラの defaults) には乗せない (= マルチキャラ間で
    # 値が漏れない設計)。
    raw_crop = payload.get("crop")
    crop_cfg = None
    if isinstance(raw_crop, dict):
        try:
            cw = float(raw_crop.get("width") or 0)
            ch = float(raw_crop.get("height") or 0)
            if cw > 0 and ch > 0:
                crop_cfg = {
                    "x": float(raw_crop.get("x") or 0),
                    "y": float(raw_crop.get("y") or 0),
                    "width": cw,
                    "height": ch,
                }
        except (TypeError, ValueError):
            crop_cfg = None
    raw_slot = payload.get("layoutSlot")
    layout_slot_cfg = None
    if raw_slot is not None:
        try:
            slot_value = int(raw_slot)
            if slot_value >= 0:
                layout_slot_cfg = slot_value
        except (TypeError, ValueError):
            layout_slot_cfg = None
    raw_motion = payload.get("motion") if isinstance(payload.get("motion"), dict) else None
    motion_cfg = None
    if raw_motion:
        m_type = str(raw_motion.get("type") or "none")
        if m_type in ("shake_x", "shake_y", "zoom", "move"):
            m_settings = raw_motion.get("settings") if isinstance(raw_motion.get("settings"), dict) else {}
            motion_cfg = {"type": m_type, "settings": dict(m_settings)}
    raw_bob = payload.get("bob") if isinstance(payload.get("bob"), dict) else None
    bob_cfg = None
    if raw_bob:
        # 揺れ方 (style / hold / rate / bpmSource / onlyWhileSinging) ごと正規化して
        # scene-bundle に渡す。計算はブラウザ (static/js/body-bob.js)。
        from .scenario import _normalize_character_bob

        bob_cfg = _normalize_character_bob(raw_bob)
    return CharacterRequest(
        id=str(payload.get("id") or fallback.get("id") or ""),
        name=str(payload.get("name") or fallback.get("name") or ""),
        base=payload.get("base") or fallback.get("base") or None,
        cheek=payload.get("cheek") or fallback.get("cheek") or None,
        eye=payload.get("eye") or fallback.get("eye") or None,
        mouth=payload.get("mouth") or fallback.get("mouth") or None,
        bangs=payload.get("bangs") or fallback.get("bangs") or None,
        back_hair=payload.get("back_hair") or fallback.get("back_hair") or None,
        fronts=fronts,
        eye_above_bangs=bool(payload.get("eyeAboveBangs", fallback.get("eyeAboveBangs", False))),
        character_x=int(character.get("x", 830)),
        character_y=int(character.get("y", -18)),
        character_scale=float(character.get("scale", 0.72)),
        remove_white=bool(payload.get("removeWhite", fallback.get("removeWhite", True))),
        show_character=bool(payload.get("showCharacter", fallback.get("showCharacter", True))),
        flip_x=bool(payload.get("flipX", fallback.get("flipX", False))),
        color_filter=color_filter_cfg,
        glow=glow_cfg,
        drop_shadow=drop_shadow_cfg,
        crop=crop_cfg,
        layout_slot=layout_slot_cfg,
        motion=motion_cfg,
        bob=bob_cfg,
        sway=normalize_character_sway(payload.get("sway")),
        aura=normalize_character_aura(payload.get("aura")),
        lightning=normalize_character_lightning(payload.get("lightning")),
        streaks=normalize_character_streaks(payload.get("streaks")),
        light_transition=normalize_character_light_transition(payload.get("lightTransition")),
        head=normalize_character_head(payload.get("head")),
    )


def request_from_payload(
    payload: dict[str, Any],
    config: dict[str, Any] | None = None,
) -> RenderRequest:
    text_style = payload.get("textStyle", {})
    text_defaults = (config or {}).get("textDefaults") or {}

    # UI に cut 単位の入力を持たないキー (オフセット / 枠余白 / ボーダー / 装飾 PNG /
    # 話者名サイズ / 非話者の暗さ / 角丸) は textDefaults を一次ソースに採用する。
    # cut.state.textStyle には saveScenario の都合で古い値が残るため、ここで上書き
    # しないと「設定保存→即時反映」が壊れる。
    def _project_default_int(
        key: str,
        default: int,
        *,
        min_value: int = 0,
        max_value: int | None = None,
    ) -> int:
        raw = text_defaults.get(key, text_style.get(key, default))
        try:
            value = int(raw)
        except (TypeError, ValueError):
            value = int(default)
        value = max(min_value, value)
        if max_value is not None:
            value = min(max_value, value)
        return value

    def _project_default_float(
        key: str,
        default: float,
        *,
        min_value: float = 0.0,
        max_value: float | None = None,
    ) -> float:
        raw = text_defaults.get(key, text_style.get(key, default))
        try:
            value = float(raw)
        except (TypeError, ValueError):
            value = float(default)
        value = max(min_value, value)
        if max_value is not None:
            value = min(max_value, value)
        return value

    def _project_default_str(key: str, default: str) -> str:
        raw = text_defaults.get(key, text_style.get(key, default))
        return str(default if raw is None else raw)

    def _radius(key: str) -> int:
        # 上限は 500px (枠半幅相当) — 余白との組合せで 1/4 楕円表現も許容する。
        return _project_default_int(key, 0, min_value=0, max_value=500)

    def _coord_or_none(value: Any) -> float | None:
        # 前景 / 背景 X / Y: 空欄 / 非数値は None = 中央配置。
        if value is None or value == "":
            return None
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    def _scale_or_one(value: Any) -> float:
        # 前景 / 背景の拡大率。空欄 / 非数値 / 0 以下は 1.0 (= 従来のフィット)。
        try:
            scale = float(value)
        except (TypeError, ValueError):
            return 1.0
        if not (scale > 0):
            return 1.0
        return min(4.0, max(0.05, scale))
    character_payloads = payload.get("characters")
    if isinstance(character_payloads, list):
        characters = [
            character_request_from_payload(item, payload)
            for item in character_payloads
            if isinstance(item, dict)
        ]
    else:
        characters = [character_request_from_payload(payload)]
    # F3 / F4: cut 単位のキャラ効果 (色フィルター / 光彩 / 影) を全 CharacterRequest に伝搬。
    character_effects = payload.get("characterEffects")
    if isinstance(character_effects, dict):
        color_filter = character_effects.get("colorFilter") if isinstance(character_effects.get("colorFilter"), dict) else None
        glow = character_effects.get("glow") if isinstance(character_effects.get("glow"), dict) else None
        drop_shadow = character_effects.get("dropShadow") if isinstance(character_effects.get("dropShadow"), dict) else None
        for character in characters:
            character.color_filter = color_filter
            character.glow = glow
            character.drop_shadow = drop_shadow
    speaker_character_id = str(payload.get("speakerCharacterId") or "")
    speaker_name = str(payload.get("speakerName") or "")
    if speaker_character_id and not any(character.id == speaker_character_id for character in characters):
        speaker_character_id = ""
    if not speaker_character_id and payload.get("text") and characters:
        speaker_character_id = characters[0].id
    if speaker_character_id and not speaker_name:
        speaker = next((character for character in characters if character.id == speaker_character_id), None)
        speaker_name = speaker.name if speaker else ""
    # 同時に話すキャラ (cut.coSpeakers)。カットに居るキャラだけ。話者名欄には
    # メインの話者に続けて「・」でつなぐ (セリフ本文はメインのまま)。
    co_speaker_ids: list[str] = []
    for item in payload.get("coSpeakers") or []:
        cid = str(item.get("characterId") or "") if isinstance(item, dict) else ""
        if not cid or cid == speaker_character_id or cid in co_speaker_ids:
            continue
        if any(character.id == cid for character in characters):
            co_speaker_ids.append(cid)
    if co_speaker_ids and speaker_character_id:
        names = [speaker_name] if speaker_name else []
        for cid in co_speaker_ids:
            co = next((character for character in characters if character.id == cid), None)
            if co and co.name and co.name not in names:
                names.append(co.name)
        speaker_name = "・".join(names)

    motion_type = str(payload.get("motionType") or "none")
    motion_settings = payload.get("motionSettings") if isinstance(payload.get("motionSettings"), dict) else {}
    motion_zoom_scale = 1.0
    motion_zoom_origin = "center"
    if motion_type == "zoom":
        zoom_cfg = motion_settings.get("zoom") if isinstance(motion_settings, dict) else None
        if isinstance(zoom_cfg, dict):
            try:
                motion_zoom_scale = max(1.0, min(2.0, float(zoom_cfg.get("scale", 1.0))))
            except (TypeError, ValueError):
                motion_zoom_scale = 1.0
            origin_value = str(zoom_cfg.get("origin") or "center")
            if origin_value not in ("center", "top", "bottom"):
                origin_value = "center"
            motion_zoom_origin = origin_value

    return RenderRequest(
        background=payload.get("background", "BG_classroom.jpg"),
        foreground=str(payload.get("foreground") or ""),
        characters=characters,
        text=payload.get("text", ""),
        font_size=int(text_style.get("fontSize", 54)),
        font_family=text_style.get("fontFamily", "noto_sans_jp"),
        font_weight=text_style.get("fontWeight", "regular"),
        text_align=text_style.get("align", "left"),
        text_lines=int(text_style.get("lines", 2)),
        box_opacity=int(text_style.get("boxOpacity", 215)),
        speech_placement=text_style.get("speechPlacement") or payload.get("speechPlacement") or "bottom",
        show_speech_box=bool(payload.get("showSpeechBox", True)),
        speaker_character_id=speaker_character_id,
        co_speaker_ids=co_speaker_ids,
        speaker_name=speaker_name,
        speaker_name_font_size=_project_default_int("speakerNameFontSize", 28, min_value=12, max_value=80),
        show_speaker_name=bool(
            payload.get("showSpeakerName", text_style.get("showSpeakerName", True))
        ),
        inactive_character_opacity=_project_default_float(
            "inactiveCharacterOpacity", 0.5, min_value=0.0, max_value=1.0
        ),
        box_border_width=_project_default_int("boxBorderWidth", 3, min_value=0, max_value=100),
        box_border_color=_project_default_str("boxBorderColor", "#ffffff"),
        box_background_color=_project_default_str("boxBackgroundColor", "#14181c"),
        box_border_radius_tl=_radius("boxBorderRadiusTL"),
        box_border_radius_tr=_radius("boxBorderRadiusTR"),
        box_border_radius_bl=_radius("boxBorderRadiusBL"),
        box_border_radius_br=_radius("boxBorderRadiusBR"),
        text_color=str(text_style.get("textColor", "#ffffff")),
        text_outline_width=max(0, min(12, int(text_style.get("textOutlineWidth", 0)))),
        text_outline_color=str(text_style.get("textOutlineColor", "#666666")),
        box_overlay_image=(_project_default_str("boxOverlayImage", "") or None),
        speech_offset_x=_project_default_int("speechOffsetX", 120),
        speech_offset_y=_project_default_int("speechOffsetY", 70),
        speech_padding_x=_project_default_int("speechPaddingX", 60),
        speech_padding_y=_project_default_int("speechPaddingY", 0),
        line_gap=max(0, int(text_style.get("lineGap", 16))),
        # letterSpacing は scenario / config では 1/1000 em で保持されるので、
        # ここで描画用 px に変換する (RenderRequest.letter_spacing は px)。
        letter_spacing=(
            (float(text_style.get("letterSpacing", 0) or 0) / 1000.0)
            * float(text_style.get("fontSize", 54) or 54)
        ),
        char_kerning=(text_style.get("charKerning") if isinstance(text_style.get("charKerning"), dict) else {}),
        enable_optical_kerning=bool(
            text_defaults.get("enableOpticalKerning", text_style.get("enableOpticalKerning", False))
        ),
        optical_kerning_high_quality=bool(
            text_defaults.get(
                "opticalKerningHighQuality",
                text_style.get("opticalKerningHighQuality", False),
            )
        ),
        output_name=payload.get("outputName") or None,
        motion_zoom_scale=motion_zoom_scale,
        motion_zoom_origin=motion_zoom_origin,
        background_blur_px=max(0.0, float(payload.get("backgroundBlurPx") or 0.0)),
        background_color=str(payload.get("backgroundColor") or "#000000"),
        background_color_opacity=max(0.0, min(1.0, float(payload.get("backgroundColorOpacity") or 0.0))),
        dialogue_glow=(
            dict(text_style.get("dialogueGlow"))
            if isinstance(text_style.get("dialogueGlow"), dict)
            else (
                dict(text_defaults.get("dialogueGlow"))
                if isinstance(text_defaults.get("dialogueGlow"), dict)
                else None
            )
        ),
        dialogue_drop_shadow=(
            dict(text_style.get("dialogueDropShadow"))
            if isinstance(text_style.get("dialogueDropShadow"), dict)
            else (
                dict(text_defaults.get("dialogueDropShadow"))
                if isinstance(text_defaults.get("dialogueDropShadow"), dict)
                else None
            )
        ),
        foreground_x=_coord_or_none(payload.get("foregroundX")),
        foreground_y=_coord_or_none(payload.get("foregroundY")),
        foreground_scale=_scale_or_one(payload.get("foregroundScale")),
        background_scale=_scale_or_one(payload.get("backgroundScale")),
        background_x=_coord_or_none(payload.get("backgroundX")),
        background_y=_coord_or_none(payload.get("backgroundY")),
        ken_burns=(
            dict(payload.get("kenBurns"))
            if isinstance(payload.get("kenBurns"), dict)
            else None
        ),
    )


def shake_offset(
    motion_settings: dict[str, Any] | None,
    motion_type: str,
    elapsed_seconds: float,
) -> tuple[float, float]:
    """話者キャラに加える x/y のシェイクオフセットを返す（プレビューでは 0 を渡すこと）"""
    import math

    if motion_type not in ("shake_x", "shake_y") or elapsed_seconds is None:
        return (0.0, 0.0)
    motion_settings = motion_settings or {}
    key = "shakeX" if motion_type == "shake_x" else "shakeY"
    cfg = motion_settings.get(key) or {}
    try:
        amplitude = float(cfg.get("amplitude", 0))
        count = float(cfg.get("count", 0))
        duration = float(cfg.get("duration", 0))
    except (TypeError, ValueError):
        return (0.0, 0.0)
    if amplitude <= 0 or count <= 0 or duration <= 0:
        return (0.0, 0.0)
    if elapsed_seconds < 0 or elapsed_seconds >= duration:
        return (0.0, 0.0)
    offset = amplitude * math.sin(2.0 * math.pi * count * (elapsed_seconds / duration))
    if motion_type == "shake_x":
        return (offset, 0.0)
    return (0.0, offset)


def idle_motion_offset(
    idle_motion: dict[str, Any] | None,
    timeline_seconds: float | None,
) -> tuple[float, float]:
    """シーン全体に流れる呼吸 (breath) と BPM ボブ (bpmBob) の Y オフセットを返す。

    両方の正弦波を加算する。x は常に 0。`timeline_seconds` はシーン先頭からの絶対秒。
    """
    import math

    if not isinstance(idle_motion, dict) or timeline_seconds is None:
        return (0.0, 0.0)
    try:
        t = float(timeline_seconds)
    except (TypeError, ValueError):
        return (0.0, 0.0)
    dy = 0.0
    breath = idle_motion.get("breath") if isinstance(idle_motion.get("breath"), dict) else None
    if breath:
        try:
            amp = max(0.0, float(breath.get("amplitudePx") or 0))
            period = max(0.05, float(breath.get("periodSec") or 4.0))
        except (TypeError, ValueError):
            amp = 0.0
            period = 4.0
        if amp > 0 and period > 0:
            dy += amp * math.sin(2.0 * math.pi * (t / period))
    bpm = idle_motion.get("bpm")
    bpm_bob = idle_motion.get("bpmBob") if isinstance(idle_motion.get("bpmBob"), dict) else None
    if bpm and bpm_bob:
        try:
            bpm_value = float(bpm)
            amp = max(0.0, float(bpm_bob.get("amplitudePx") or 0))
        except (TypeError, ValueError):
            bpm_value = 0.0
            amp = 0.0
        if bpm_value > 0 and amp > 0:
            period = 60.0 / bpm_value
            dy += amp * math.sin(2.0 * math.pi * (t / period))
    return (0.0, dy)


def apply_idle_motion_to_payload(
    payload: dict[str, Any],
    idle_motion: dict[str, Any] | None,
    timeline_seconds: float | None,
) -> dict[str, Any]:
    """全キャラの character.y にシーン idle motion (呼吸+BPMボブ) を加算した payload を返す。"""
    if not isinstance(idle_motion, dict) or timeline_seconds is None:
        return payload
    dx, dy = idle_motion_offset(idle_motion, timeline_seconds)
    if dx == 0 and dy == 0:
        return payload
    new_payload = dict(payload)
    chars = payload.get("characters") or []
    new_chars = []
    for char in chars:
        if not isinstance(char, dict):
            new_chars.append(char)
            continue
        new_char = dict(char)
        new_char["character"] = dict(char.get("character") or {})
        new_char["character"]["x"] = float(new_char["character"].get("x", 0)) + dx
        new_char["character"]["y"] = float(new_char["character"].get("y", 0)) + dy
        new_chars.append(new_char)
    new_payload["characters"] = new_chars
    return new_payload


def apply_shake_to_payload(
    payload: dict[str, Any],
    motion_settings: dict[str, Any] | None,
    elapsed_seconds: float | None,
) -> dict[str, Any]:
    """話者キャラの character.x/y にシェイクオフセットを加算して新しい payload を返す"""
    motion_type = str(payload.get("motionType") or "none")
    if motion_type not in ("shake_x", "shake_y") or elapsed_seconds is None:
        return payload
    speaker_id = str(payload.get("speakerCharacterId") or "")
    if not speaker_id:
        return payload
    dx, dy = shake_offset(motion_settings, motion_type, elapsed_seconds)
    if dx == 0 and dy == 0:
        return payload
    new_payload = dict(payload)
    chars = payload.get("characters") or []
    new_chars = []
    for char in chars:
        if not isinstance(char, dict):
            new_chars.append(char)
            continue
        if char.get("id") != speaker_id:
            new_chars.append(char)
            continue
        new_char = dict(char)
        new_char["character"] = dict(char.get("character") or {})
        new_char["character"]["x"] = float(new_char["character"].get("x", 0)) + dx
        new_char["character"]["y"] = float(new_char["character"].get("y", 0)) + dy
        new_chars.append(new_char)
    new_payload["characters"] = new_chars
    return new_payload
