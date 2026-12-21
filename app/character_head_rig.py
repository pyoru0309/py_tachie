"""キャラ定義の頭部リグ (`character_manifest.json` の `headRig`) とカット側の頭の動き。

頭と首から下を別の板にして、頭だけを首の支点で回す・うなずかせる・見渡させるための設定。
アドバンスド機能で、`headRig` が無い / `enabled` が偽 / 頭の土台画像が無いキャラは従来どおり描く。
計画は dev_docs/plans/head-rig.md、描画は static/js/renderer/effects/char-deform.js (HEAD_RIG_GLSL)、
動きは static/js/head-rig-motion.js。

    "headRig": {
      "enabled": true,
      "head": {                       # 頭の土台 (顔・耳・鼻など)。ベースは首から下だけにする
        "path": "assets/characters/<id>/head_rig/head.png",
        "sourceCombination": "face,ears,nose"
      },
      "frontRole": "body",            # 前面レイヤーを体 (動かさない) / 頭 (頭と一緒に動く) のどちらにするか
      "params": { "tilt": -8.7, "cx": 622, ... }   # 座標はキャラ画像のピクセル (左上原点・Y 下向き)
    }

カット側 (キャラごと) は `head`:

    "head": { "yaw": 0, "pitch": 0, "roll": 0, "body": 0,  # 手動の向き (度)
              "idle": 1.0,                              # 待機中の見渡し・ゆれの強さ (0 = 止める)
              "talk": 1.0 }                             # しゃべるときのうなずきの強さ
"""
from __future__ import annotations

from typing import Any

# (既定値, 最小, 最大, 小数桁)。座標系 (cx 等) は既定値なし = 絵ごとに推定する。
HEAD_RIG_PARAM_SPECS: dict[str, tuple[float | None, float, float, int]] = {
    # 頭の範囲と支点 (画像 px)
    "tilt": (0.0, -45.0, 45.0, 2),
    "cx": (None, -20000.0, 20000.0, 1),
    "cy": (None, -20000.0, 20000.0, 1),
    "rx": (None, 4.0, 20000.0, 1),
    "ry": (None, 4.0, 20000.0, 1),
    "falloff": (1.6, 1.05, 3.0, 3),
    "roundExp": (3.0, 2.0, 6.0, 2),
    "neckX": (None, -20000.0, 20000.0, 1),
    "neckY": (None, -20000.0, 20000.0, 1),
    "hipY": (None, -20000.0, 40000.0, 1),
    "hairSpan": (380.0, 0.0, 20000.0, 1),
    # 顔の形 (頭半径 = 1)
    "depthScale": (1.0, 0.0, 2.0, 3),
    "flatX": (0.5, 0.0, 0.95, 3),
    "flatTop": (0.45, 0.0, 0.95, 3),
    "flatChin": (0.35, 0.0, 0.95, 3),
    "edgePow": (1.0, 0.3, 3.0, 3),
    # 鼻・頬・あご
    "noseX": (None, -20000.0, 20000.0, 1),
    "noseY": (None, -20000.0, 20000.0, 1),
    "noseH": (0.12, 0.0, 0.4, 3),
    "noseSize": (0.12, 0.04, 0.3, 3),
    "cheekH": (0.05, 0.0, 0.3, 3),
    "cheekX": (0.55, 0.2, 0.9, 3),
    "cheekY": (0.35, -0.2, 0.8, 3),
    "cheekSize": (0.25, 0.1, 0.6, 3),
    "chinH": (0.04, 0.0, 0.3, 3),
    "chinY": (0.85, 0.4, 1.1, 3),
    "bangsDepth": (0.06, 0.0, 0.3, 3),
    "backDepth": (0.5, 0.0, 1.2, 3),
    # 待機中の動き
    "lookX": (10.0, 0.0, 25.0, 2),
    "lookY": (4.0, 0.0, 15.0, 2),
    "lookEvery": (2.5, 0.6, 8.0, 2),
    "lookSpeed": (4.0, 1.0, 12.0, 2),
    "centerBias": (0.35, 0.0, 1.0, 3),
    "tiltRange": (3.0, 0.0, 10.0, 2),
    "bodyRange": (0.8, 0.0, 4.0, 3),
    "jitter": (1.0, 0.0, 3.0, 3),
    # ゆれの強さ
    "nodAmp": (1.0, 0.0, 2.0, 3),
    "hairLag": (1.0, 0.0, 2.0, 3),
    # 角度の上限 (大きく回すと描き足しの無い部分が見えるため)
    "maxYaw": (20.0, 0.0, 45.0, 1),
    "maxPitch": (15.0, 0.0, 45.0, 1),
    "maxRoll": (20.0, 0.0, 45.0, 1),
}

# 描くのに必須の座標 (これが揃っていないリグは無効扱い)
HEAD_RIG_REQUIRED_PARAMS = ("cx", "cy", "rx", "ry", "neckX", "neckY")


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def normalize_head_rig_params(raw: Any) -> dict[str, float]:
    """パラメータを範囲内に丸める。座標系で値の無いものは入れない。"""
    raw = raw if isinstance(raw, dict) else {}
    out: dict[str, float] = {}
    for key, (default, lo, hi, digits) in HEAD_RIG_PARAM_SPECS.items():
        number = _number(raw.get(key))
        if number is None:
            if default is None:
                continue
            number = default
        out[key] = round(max(lo, min(hi, number)), digits)
    return out


def _normalize_head(raw: Any) -> dict[str, str] | None:
    if isinstance(raw, str):
        raw = {"path": raw}
    if not isinstance(raw, dict):
        return None
    path = str(raw.get("path") or "").strip().replace("\\", "/")
    combination = str(raw.get("sourceCombination") or "").strip()
    if not path and not combination:
        return None
    out: dict[str, str] = {}
    if path:
        out["path"] = path
    if combination:
        out["sourceCombination"] = combination
    return out


def normalize_head_rig(raw: Any) -> dict[str, Any]:
    """`headRig` を正規化する。設定が無ければ空 dict (= 頭部リグなし)。"""
    if not isinstance(raw, dict):
        return {}
    head = _normalize_head(raw.get("head"))
    params = normalize_head_rig_params(raw.get("params"))
    if not head and not raw.get("enabled") and not isinstance(raw.get("params"), dict):
        return {}
    out: dict[str, Any] = {
        "enabled": bool(raw.get("enabled")),
        "frontRole": "head" if raw.get("frontRole") == "head" else "body",
        "params": params,
    }
    if head:
        out["head"] = head
    return out


def head_rig_is_active(rig: Any) -> bool:
    """描画に使えるリグか (有効・頭の土台画像あり・必須座標あり)。"""
    if not isinstance(rig, dict) or not rig.get("enabled"):
        return False
    head = rig.get("head")
    if not isinstance(head, dict) or not head.get("path"):
        return False
    params = rig.get("params") or {}
    return all(_number(params.get(key)) is not None for key in HEAD_RIG_REQUIRED_PARAMS)


def head_rig_to_yaml(rig: Any) -> dict[str, Any]:
    """import_manifest.yml に書く形 (head は PSD の combination 文字列)。"""
    rig = normalize_head_rig(rig)
    if not rig:
        return {}
    out: dict[str, Any] = {"enabled": rig["enabled"]}
    head = rig.get("head") or {}
    if head.get("sourceCombination"):
        out["head"] = head["sourceCombination"]
    elif head.get("path"):
        out["headPath"] = head["path"]
    out["frontRole"] = rig["frontRole"]
    out["params"] = dict(rig["params"])
    return out


def head_rig_from_yaml(raw: Any) -> dict[str, Any]:
    """import_manifest.yml の headRig ブロック → 内部形 (head.sourceCombination のみ、path は取り込み時に付く)。"""
    if not isinstance(raw, dict):
        return {}
    head: dict[str, str] = {}
    head_raw = raw.get("head")
    if isinstance(head_raw, str) and head_raw.strip():
        head["sourceCombination"] = head_raw.strip()
    elif isinstance(head_raw, dict):
        head = _normalize_head(head_raw) or {}
    if isinstance(raw.get("headPath"), str) and raw["headPath"].strip():
        head["path"] = raw["headPath"].strip()
    merged = dict(raw)
    merged["head"] = head or None
    return normalize_head_rig(merged)


def estimate_head_rig_params(head_image: Any, eye_image: Any = None) -> dict[str, float]:
    """頭の土台画像 (と開いた目の画像) から、頭の範囲・支点の初期値を推定する。

    頭の外接矩形から中心と半径、矩形の下端から首の支点を決める。目の画像があれば
    左右のかたまりの重心を結ぶ線の角度を元絵のかしげ (tilt) にする。
    """
    import numpy as np

    rgba = head_image.convert("RGBA")
    alpha = np.asarray(rgba.getchannel("A"), dtype=np.uint8)
    ys, xs = np.nonzero(alpha > 16)
    if xs.size == 0:
        return {}
    x0, x1 = float(xs.min()), float(xs.max())
    y0, y1 = float(ys.min()), float(ys.max())
    width = max(8.0, x1 - x0)
    height = max(8.0, y1 - y0)
    cx = (x0 + x1) / 2
    # 頭頂〜あごの中心は外接矩形の中心より少し上 (あご・首の描き足しが下に伸びるため)
    cy = y0 + height * 0.46
    rx = width * 0.5 * 0.9
    ry = height * 0.5 * 0.92
    out = {
        "cx": cx,
        "cy": cy,
        "rx": rx,
        "ry": ry,
        "neckX": cx,
        "neckY": y1 - height * 0.04,
        "noseX": cx,
        "noseY": cy + ry * 0.3,
        "hipY": y1 + height * 3.2,
        "hairSpan": height * 2.0,
    }
    if eye_image is not None:
        eye_alpha = np.asarray(eye_image.convert("RGBA").getchannel("A"), dtype=np.uint8)
        eys, exs = np.nonzero(eye_alpha > 32)
        if exs.size > 20:
            mid = (float(exs.min()) + float(exs.max())) / 2
            left = exs < mid
            right = ~left
            if left.sum() > 5 and right.sum() > 5:
                lx, ly = exs[left].mean(), eys[left].mean()
                rxx, ryy = exs[right].mean(), eys[right].mean()
                import math

                angle = math.degrees(math.atan2(ryy - ly, rxx - lx))
                if abs(angle) <= 30:
                    out["tilt"] = angle
                out["noseX"] = (lx + rxx) / 2
                out["noseY"] = max(out["noseY"], (ly + ryy) / 2 + ry * 0.18)
    return normalize_head_rig_params(out)


def normalize_character_head(raw: Any) -> dict[str, Any] | None:
    """カット側の頭の動き。未設定 (None) = 既定 (手動 0°・待機 100%・うなずき 100%)。"""
    if not isinstance(raw, dict):
        return None

    def num(key: str, default: float, lo: float, hi: float) -> float:
        value = _number(raw.get(key))
        if value is None:
            value = default
        return round(max(lo, min(hi, value)), 2)

    return {
        "yaw": num("yaw", 0.0, -45.0, 45.0),
        "pitch": num("pitch", 0.0, -45.0, 45.0),
        "roll": num("roll", 0.0, -45.0, 45.0),
        "body": num("body", 0.0, -15.0, 15.0),
        "idle": num("idle", 1.0, 0.0, 2.0),
        "talk": num("talk", 1.0, 0.0, 2.0),
    }
