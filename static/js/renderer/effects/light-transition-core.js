// =============================================================================
// renderer/effects/light-transition-core.js
//
// キャラの光の登場・退場 (dev_docs/plans/character-light-transition.md) のうち、
// three.js / DOM に依存しない部分: 設定の正規化と、カット内の時刻 → 状態の時間割。
// tools/check_light_transition.mjs が Node から直接 import して検証する。
//
// 状態 (computeLightTransitionState の返値):
//   visible   : 体を描くか (登場の開始前・退場の散り終わり後は false)
//   glowMix   : 体の色を発光色に置き換える割合 0..1
//   dissolve  : 体が崩れている割合 0..1 (1 = 全部消えた)
//   particleP : 粒の進み (「散る」の進み 0..1。集まるは 1 - 集まるの進み)。粒を出さない段階は -1
//   halo      : 外側の光の明るさ 0..1 (cfg.halo × intensity は描画側で掛ける)
//
// 粒と体の崩れは同じ式でつながっている (描画側の GLSL と JS で同じ):
//   散るの進み p (0..1) のうち、前半 DISSOLVE_SPAN で体が崩れきる。
//     dissolve = easeIn(min(1, p / DISSOLVE_SPAN))      (easeIn = 2 乗)
//   画素 (崩れる順番の値 k) は dissolve が (k + EDGE) / (1 + 2 EDGE) を超えたときに消え、
//   その場所の粒はそこから FLIGHT_SPAN の間飛ぶ。最後の粒は p = 1 でちょうど消える。
// =============================================================================

export const LT_DISSOLVE_SPAN = 0.55;
export const LT_FLIGHT_SPAN = 1 - LT_DISSOLVE_SPAN;
export const LT_EDGE = 0.04;

export const LT_DIRECTIONS = ["radial", "up", "down", "left", "right", "swirl"];
export const LT_ORDERS = ["random", "top", "bottom", "center", "edge"];

const COLOR_RE = /^#[0-9a-f]{6}$/i;

// null / 空文字は Number() が 0 にしてしまうので、サーバ (float(None) → 既定値) に合わせて既定値にする。
const num = (v, fallback, lo, hi) => {
  if (v == null || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fallback;
};
const color = (v, fallback) => (typeof v === "string" && COLOR_RE.test(v.trim()) ? v.trim().toLowerCase() : fallback);

// サーバの normalize_character_light_transition (app/character_deform.py) と同じ範囲。
// 登場も退場も無効 / 未設定なら null。
export function normalizeLightTransition(raw) {
  if (!raw || typeof raw !== "object") return null;
  const rin = raw.in && typeof raw.in === "object" ? raw.in : {};
  const rout = raw.out && typeof raw.out === "object" ? raw.out : {};
  const inOn = !!rin.enabled;
  const outOn = !!rout.enabled;
  if (!inOn && !outOn) return null;
  return {
    in: {
      enabled: inOn,
      startSec: num(rin.startSec, 0, 0, 60),
      gatherSec: num(rin.gatherSec, 1.2, 0.1, 10),
      holdSec: num(rin.holdSec, 0.3, 0, 10),
      revealSec: num(rin.revealSec, 0.5, 0, 10),
    },
    out: {
      enabled: outOn,
      glowSec: num(rout.glowSec, 0.4, 0, 10),
      scatterSec: num(rout.scatterSec, 1.2, 0.1, 10),
      endMarginSec: num(rout.endMarginSec, 0, 0, 60),
    },
    color: color(raw.color, "#8fe3ff"),
    core: color(raw.core, "#ffffff"),
    shade: num(raw.shade, 0.15, 0, 1),
    intensity: num(raw.intensity, 1, 0, 3),
    halo: num(raw.halo, 0.6, 0, 2),
    density: num(raw.density, 1, 0.2, 3),
    particleSize: num(raw.particleSize, 6, 1, 24),
    spread: num(raw.spread, 1, 0.1, 3),
    direction: LT_DIRECTIONS.includes(raw.direction) ? raw.direction : "radial",
    order: LT_ORDERS.includes(raw.order) ? raw.order : "random",
    seed: Math.round(num(raw.seed, 0, 0, 9999)),
  };
}

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const smooth = (v) => {
  const t = clamp01(v);
  return t * t * (3 - 2 * t);
};

export const NEUTRAL_LIGHT_STATE = Object.freeze({ visible: true, glowMix: 0, dissolve: 0, particleP: -1, halo: 0 });

// 散るの進み p → 体の崩れ。
export function dissolveFromScatterProgress(p) {
  const u = clamp01(p / LT_DISSOLVE_SPAN);
  return u * u;
}

// 崩れる順番の値 k の画素・粒が飛び始める「散るの進み」。
export function particleStartProgress(k) {
  const d0 = clamp01((k + LT_EDGE) / (1 + 2 * LT_EDGE));
  return LT_DISSOLVE_SPAN * Math.sqrt(d0);
}

// 登場の時間割 (カット先頭からの秒 t)。登場が無効なら null。
function entranceState(cin, t) {
  if (!cin?.enabled) return null;
  const t0 = cin.startSec;
  const t1 = t0 + cin.gatherSec;
  const t2 = t1 + cin.holdSec;
  const t3 = t2 + cin.revealSec;
  if (t < t0) return { visible: false, glowMix: 1, dissolve: 1, particleP: -1, halo: 0 };
  if (t < t1) {
    const g = (t - t0) / cin.gatherSec;
    const p = 1 - g;
    const d = dissolveFromScatterProgress(p);
    // 外側の光は体が現れた分だけ (体より先に人型の光だけが出ないように)。
    return { visible: true, glowMix: 1, dissolve: d, particleP: p, halo: smooth(g) * (1 - d) };
  }
  if (t < t2) return { visible: true, glowMix: 1, dissolve: 0, particleP: -1, halo: 1 };
  if (t < t3) {
    const r = smooth((t - t2) / cin.revealSec);
    return { visible: true, glowMix: 1 - r, dissolve: 0, particleP: -1, halo: 1 - r };
  }
  return null;
}

// 退場の時間割。散り終わり = カット終了 - endMarginSec から逆算する。退場が無効なら null。
function exitState(cout, t, cutDurationSec) {
  if (!cout?.enabled || !(cutDurationSec > 0)) return null;
  const t3 = cutDurationSec - cout.endMarginSec;
  const t2 = t3 - cout.scatterSec;
  const t1 = t2 - cout.glowSec;
  if (t < t1) return null;
  if (t < t2) {
    const u = smooth(cout.glowSec > 0 ? (t - t1) / cout.glowSec : 1);
    return { visible: true, glowMix: u, dissolve: 0, particleP: -1, halo: u };
  }
  if (t < t3) {
    const p = (t - t2) / cout.scatterSec;
    const d = dissolveFromScatterProgress(p);
    return { visible: true, glowMix: 1, dissolve: d, particleP: p, halo: 1 - d };
  }
  return { visible: false, glowMix: 1, dissolve: 1, particleP: -1, halo: 0 };
}

// カット内の時刻 t (秒、コマ打ちしない) とカットの長さから状態を出す。
// 登場と退場が重なるときは「強いほう」を取る (退場が始まれば登場は打ち切られる)。
// 粒は退場のものを優先する (同時に 2 組は出さない)。
export function computeLightTransitionState(cfg, t, cutDurationSec) {
  if (!cfg) return NEUTRAL_LIGHT_STATE;
  const time = Number(t) || 0;
  const a = entranceState(cfg.in, time);
  const b = exitState(cfg.out, time, Number(cutDurationSec) || 0);
  if (!a && !b) return NEUTRAL_LIGHT_STATE;
  if (!a) return b;
  if (!b) return a;
  return {
    visible: a.visible && b.visible,
    glowMix: Math.max(a.glowMix, b.glowMix),
    dissolve: Math.max(a.dissolve, b.dissolve),
    particleP: b.particleP >= 0 ? b.particleP : a.particleP,
    halo: Math.max(a.halo, b.halo),
  };
}

// 登場と退場の時間が重なっているか (UI の注意表示用)。
export function lightTransitionOverlaps(cfg, cutDurationSec) {
  if (!cfg?.in?.enabled || !cfg?.out?.enabled) return false;
  const inEnd = cfg.in.startSec + cfg.in.gatherSec + cfg.in.holdSec + cfg.in.revealSec;
  const outStart = cutDurationSec - cfg.out.endMarginSec - cfg.out.scatterSec - cfg.out.glowSec;
  return inEnd > outStart + 1e-6;
}

// 体の見え方 (0..1)。ほかの効果 (光彩・影・オーラ・雷) の明るさに掛ける。
export function lightTransitionBodyLevel(st) {
  if (!st || !st.visible) return 0;
  return 1 - st.dissolve;
}
