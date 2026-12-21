"""エンドロール (スタッフロール)。

クレジットは Markdown に似た記法のテキスト 1 本 (``params.credits``) で書く。解析と
レイアウト・時間の計算は static/js/visualizers/endroll-core.js、描画は endroll.js。
音声解析なし。画像 (ロゴ等) は ``assets/credit_images/`` をプロジェクト → 共通の順に探す。
"""
from __future__ import annotations

import re
import unicodedata
from typing import Any

KEY = "endroll"
NAME = "エンドロール"

GL_MODULE = "/static/js/visualizers/endroll.js"
GL_VERSION = 1

IMAGE_DIR = "credit_images"

_DEFAULT_CREDITS = """# 作品タイトル
第1話「サブタイトル」


### CAST
キャラクターA | 山田 花子
キャラクターB | 鈴木 一郎
ナレーション | 佐藤 次郎


### STAFF
企画・脚本 | 高橋 三郎
イラスト | 田中 四葉
| 伊藤 五月
動画編集 | 渡辺 六花


### MUSIC
## 「主題歌のタイトル」
作詞・作曲 | 中村 七海
歌 | 小林 八重


### SPECIAL THANKS
- 協力者A
- 協力者B
- 協力者C
- 協力者D
- 協力者E

---
-# この作品はフィクションです。

制作
## サークル名
-# © 2026 サークル名"""

_HELP = [
    ["# 文字", "大きい文字 (中央)"],
    ["## 文字", "中くらいの文字 (中央)"],
    ["文字", "小さい文字 (中央)"],
    ["-# 文字", "さらに小さい注記 (中央)"],
    ["### 文字", "見出し (アクセント色。CAST / STAFF など)"],
    ["役職 | 名前", "役職を右寄せ、名前を左寄せで並べる"],
    ["| 名前", "役職を空けて、同じ役職の 2 人目以降"],
    ["- 名前", "続けて書くと複数列に並べる"],
    ["---", "区切り線"],
    ["空行", "1 行ぶん空ける (続けるとその分空く)"],
    ["[空き 5]", "5 行ぶん空ける"],
    ["[改ページ]", "ページ切り替えのときの区切り"],
    ["![400](logo.png)", "画像を幅 400px で置く (assets/credit_images/)"],
    ["\\# 文字", "行頭に \\ を付けると記号をそのまま出す (途中の | は \\|)"],
]

_SNIPPETS = [
    {"label": "大", "text": "# 大きい文字"},
    {"label": "中", "text": "## 中くらいの文字"},
    {"label": "小", "text": "小さい文字"},
    {"label": "見出し", "text": "### STAFF"},
    {"label": "役職と名前", "text": "役職 | 名前"},
    {"label": "名前の一覧", "text": "- 名前1\n- 名前2\n- 名前3"},
    {"label": "区切り線", "text": "---"},
    {"label": "空き", "text": "[空き 5]"},
    {"label": "改ページ", "text": "[改ページ]"},
    {"label": "画像", "text": "![400](logo.png)"},
]

_SCROLL = {"mode": ["scroll"]}

PARAMS = [
    {"key": "credits", "type": "textarea", "default": _DEFAULT_CREDITS, "label": "クレジット", "rows": 18,
     "help": _HELP, "snippets": _SNIPPETS},
    {"key": "mode", "type": "select", "default": "scroll", "label": "流し方", "options": [
        {"value": "scroll", "label": "下から上へ流す"},
        {"value": "pages", "label": "ページごとに切り替える ([改ページ] で区切る)"},
    ]},
    {"key": "timing", "type": "select", "default": "fit", "label": "速さ", "options": [
        {"value": "fit", "label": "時間に合わせて自動"},
        {"value": "speed", "label": "速さを指定"},
    ], "showWhen": _SCROLL},
    {"key": "speed", "type": "number", "min": 10, "max": 1000, "step": 5, "default": 120, "label": "流れる速さ (px / 秒)",
     "showWhen": {"mode": ["scroll"], "timing": ["speed"]}},
    {"key": "startSec", "type": "number", "min": 0, "max": 3600, "step": 0.5, "default": 0, "label": "始めるまでの時間 (秒)",
     "hint": "シーンの先頭から数える"},
    {"key": "durationSec", "type": "number", "min": 0, "max": 3600, "step": 0.5, "default": 0, "label": "流す時間 (秒)",
     "hint": "0 = シーンの終わりまで"},
    {"key": "ending", "type": "select", "default": "stop_last", "label": "終わり方", "options": [
        {"value": "stop_last", "label": "最後のまとまりを中央で止める"},
        {"value": "scroll_out", "label": "最後まで流しきる"},
    ], "showWhen": _SCROLL, "hint": "まとまり = 最後の空行より後ろ"},
    {"key": "holdSec", "type": "number", "min": 0, "max": 60, "step": 0.5, "default": 3, "label": "止めておく時間 (秒)",
     "showWhen": {"mode": ["scroll"], "ending": ["stop_last"]}},
    {"key": "fadeSec", "type": "number", "min": 0, "max": 10, "step": 0.1, "default": 0.8, "label": "フェードの時間 (秒)",
     "hint": "ページの切り替わりと、最後に消えるとき"},
    {"key": "sizeLarge", "type": "number", "min": 12, "max": 300, "step": 2, "default": 88, "label": "大の文字サイズ (px)"},
    {"key": "sizeMedium", "type": "number", "min": 12, "max": 200, "step": 2, "default": 54, "label": "中の文字サイズ (px)"},
    {"key": "sizeSmall", "type": "number", "min": 12, "max": 120, "step": 1, "default": 36, "label": "小の文字サイズ (px)",
     "hint": "役職・名前・見出しもこの大きさ"},
    {"key": "lineSpacing", "type": "number", "min": 1, "max": 4, "step": 0.05, "default": 1.6, "label": "行間 (倍)"},
    {"key": "fontFamily", "type": "font", "default": "", "label": "書体"},
    {"key": "fontWeight", "type": "font_weight", "default": "regular", "label": "太さ"},
    {"key": "pairStyle", "type": "select", "default": "center", "label": "役職と名前の並べ方", "options": [
        {"value": "center", "label": "中央ぞろえ (役職は右寄せ、名前は左寄せ)"},
        {"value": "leader", "label": "両端ぞろえ (点線でつなぐ)"},
    ]},
    {"key": "pairGap", "type": "number", "min": 0, "max": 600, "step": 5, "default": 70, "label": "役職と名前の間 (px)",
     "showWhen": {"pairStyle": ["center"]}},
    {"key": "gridColumns", "type": "number", "min": 1, "max": 8, "step": 1, "default": 3, "label": "名前の一覧の列数"},
    {"key": "centerX", "type": "number", "min": 0, "max": 1920, "step": 10, "default": 960, "label": "中心の X 位置 (px)",
     "hint": "イラストを横に置くときは左右へ寄せる"},
    {"key": "contentWidth", "type": "number", "min": 200, "max": 1920, "step": 10, "default": 1300, "label": "使う幅 (px)",
     "hint": "入りきらない行は折り返す"},
    {"key": "textColor", "type": "color", "default": "#ffffff", "label": "文字色"},
    {"key": "roleColor", "type": "color", "default": "#c9d2e3", "label": "役職の色"},
    {"key": "accentColor", "type": "color", "default": "#ffd68a", "label": "アクセント色 (見出し・区切り線)"},
    {"key": "shadow", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 0.5, "label": "文字の影の濃さ"},
    {"key": "edgeFade", "type": "number", "min": 0, "max": 500, "step": 10, "default": 120, "label": "上下の端をぼかす幅 (px)",
     "showWhen": _SCROLL},
    {"key": "backdropColor", "type": "color", "default": "#000000", "label": "下地の色"},
    {"key": "backdropOpacity", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 0.6, "label": "下地の濃さ",
     "hint": "0 = 下地なし、1 = 背景を完全に隠す"},
]

_IMAGE_LINE = re.compile(r"^!\[[^\]]*\]\(([^)]+)\)$")


def referenced_images(credits: Any) -> list[str]:
    """``![幅](ファイル名)`` の行からファイル名を集める。パス区切りを含むものは使わない。"""
    out: list[str] = []
    for line in unicodedata.normalize("NFC", str(credits or "")).splitlines():
        match = _IMAGE_LINE.match(line.strip())
        name = match.group(1).strip() if match else ""
        if name and "/" not in name and "\\" not in name and name not in out:
            out.append(name)
    return out


def gl_static_data(params: dict[str, Any], project_ctx: Any) -> dict[str, Any]:
    from app.visualizer import resolve_plugin_images

    return {"images": resolve_plugin_images(project_ctx, IMAGE_DIR, referenced_images(params.get("credits")))}
