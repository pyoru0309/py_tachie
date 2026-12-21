"""ループするローディング / 待機画面 (配信の開始前などに流す)。

動きは「ループの長さ」の中で必ず元の状態へ戻る。シーンの長さをループの整数倍に
しておけば、書き出した動画をそのまま繰り返し再生してもつなぎ目が出ない。
描画は static/js/visualizers/loading_screen.js (音声解析なし)。
"""
from __future__ import annotations

KEY = "loading_screen"
NAME = "ローディング画面 (ループ)"

GL_MODULE = "/static/js/visualizers/loading_screen.js"
GL_VERSION = 1

_CUSTOM = {"colorTheme": ["custom"]}

PARAMS = [
    {"key": "design", "type": "select", "default": "minimal", "label": "デザイン", "options": [
        {"value": "minimal", "label": "シンプル (回るリング)"},
        {"value": "pop", "label": "ポップ (斜めストライプ + はねる玉)"},
        {"value": "cyber", "label": "サイバー (走るグリッド + HUD)"},
        {"value": "night", "label": "星空 (月と流れ星)"},
        {"value": "progress", "label": "プログレスバー (0 → 100%)"},
        {"value": "retro", "label": "レトロゲーム (ブロックゲージ)"},
        {"value": "equalizer", "label": "ミュージック (イコライザ風の波)"},
    ]},
    {"key": "title", "type": "text", "default": "NOW LOADING", "label": "大きな文字",
     "hint": "例: まもなく始まります"},
    {"key": "subText", "type": "text", "default": "配信開始までしばらくお待ちください", "label": "添え書き",
     "hint": "「\\n」で改行"},
    {"key": "loopSec", "type": "number", "min": 1, "max": 30, "step": 0.5, "default": 4, "label": "ループの長さ (秒)",
     "hint": "シーンの長さをこの倍数にすると、つなぎ目なくループする"},
    {"key": "progressSpan", "type": "select", "default": "loop", "label": "ゲージの進み方", "options": [
        {"value": "loop", "label": "ループごとに 0 → 100%"},
        {"value": "scene", "label": "シーンの終わりで 100% (ループしない)"},
    ], "showWhen": {"design": ["progress", "retro"]}},
    {"key": "titleMotion", "type": "select", "default": "wave", "label": "大きな文字の動き", "options": [
        {"value": "wave", "label": "1 文字ずつはねる"},
        {"value": "breath", "label": "ゆっくり明滅"},
        {"value": "none", "label": "動かさない"},
    ]},
    {"key": "ellipsis", "type": "select", "default": "on", "label": "末尾の「...」", "options": [
        {"value": "on", "label": "1 つずつ増える"},
        {"value": "off", "label": "付けない"},
    ]},
    {"key": "position", "type": "select", "default": "center", "label": "文字とマークの位置", "options": [
        {"value": "center", "label": "中央"},
        {"value": "bottom", "label": "下"},
        {"value": "bottom_right", "label": "右下に小さく"},
    ]},
    {"key": "scale", "type": "number", "min": 0.3, "max": 2, "step": 0.05, "default": 1, "label": "文字とマークの大きさ (倍)"},
    {"key": "background", "type": "select", "default": "on", "label": "背景の絵柄", "options": [
        {"value": "on", "label": "出す"},
        {"value": "off", "label": "出さない (下の背景や他のビジュアライザを見せる)"},
    ]},
    {"key": "backgroundOpacity", "type": "number", "min": 0, "max": 1, "step": 0.05, "default": 1,
     "label": "背景の絵柄の不透明度", "showWhen": {"background": ["on"]}},
    {"key": "fontFamily", "type": "font", "default": "", "label": "書体"},
    {"key": "fontWeight", "type": "font_weight", "default": "bold", "label": "太さ"},
    {"key": "colorTheme", "type": "select", "default": "design", "label": "配色", "options": [
        {"value": "design", "label": "デザインの既定"},
        {"value": "custom", "label": "自分で決める"},
    ]},
    {"key": "bgColor", "type": "color", "default": "#1b2340", "label": "背景色 1", "showWhen": _CUSTOM},
    {"key": "bgColor2", "type": "color", "default": "#3a2d5c", "label": "背景色 2", "showWhen": _CUSTOM},
    {"key": "accentColor", "type": "color", "default": "#7cc7ff", "label": "アクセント色 1", "showWhen": _CUSTOM},
    {"key": "accentColor2", "type": "color", "default": "#ff9ecb", "label": "アクセント色 2", "showWhen": _CUSTOM},
    {"key": "textColor", "type": "color", "default": "#ffffff", "label": "文字色", "showWhen": _CUSTOM},
]
