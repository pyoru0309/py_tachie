// 頭部リグの動き (dev_docs/plans/head-rig.md)。プレビューと書き出しで同じ姿勢になるよう、
// Math.random() と実時間は使わず、キャラごとのシード + シーン通算秒だけで決める。
//
//   見渡し (待機): 一定間隔 (lookEvery × 0.6〜1.5 秒) で注視点を選び、首は臨界減衰バネで追う。
//     注視点の列はシード付き乱数で順に決まり、バネは 1/120 秒刻みでシーン先頭から積分する
//     (途中から再生 / シークしても同じ時刻なら同じ姿勢)。直近の積分結果はキャッシュして続きから進める。
//   首かしげ・体・細かい揺れ: サイン波の和 n(t)。
//   後ろ髪の遅れ: (首の傾き + 体の傾き × 2) をバネ (k = 60, 減衰 9) で追い、差分を毛先の傾きにする。
//   しゃべり: 声が出始めたら (直前 0.25 秒以上無音) 0.5 秒で小さくうなずき、句ごとに顔を ±6° 振る。
//     声が出ているかはフレームごとの入力なので、ここだけは前フレームからの状態で追う
//     (時刻が戻った / 0.5 秒以上飛んだらリセット)。書き出しは先頭から順に描くので毎回同じになる。
//
// 角度は度で計算し、最後に rad にする。式は申し送り資料の参照実装 (head_rig_reference.html) を移植。

const DEG = Math.PI / 180;
const STEP = 1 / 120;
const TALK_SILENCE_SEC = 0.25;
const NOD_SEC = 0.5;

const motionCache = new Map();

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// 32bit の文字列ハッシュ (FNV-1a)。
export function hashString(text) {
  let h = 0x811c9dc5;
  const s = String(text ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// mulberry32。状態は数値で持つ (状態のコピーで乱数列を共有しないように)。
function rngNext(holder) {
  holder.rngState = (holder.rngState + 0x6d2b79f5) >>> 0;
  let t = holder.rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function makeRng(seed) {
  const holder = { rngState: seed >>> 0 };
  return () => rngNext(holder);
}

// n(t,a,b,c) = 0.5 sin(at) + 0.3 sin(bt + 1.7) + 0.2 sin(ct + 4.1)
function wave(t, a, b, c) {
  return Math.sin(t * a) * 0.5 + Math.sin(t * b + 1.7) * 0.3 + Math.sin(t * c + 4.1) * 0.2;
}

export function headRigMotionParams(raw) {
  const p = raw || {};
  return {
    lookX: num(p.lookX, 10),
    lookY: num(p.lookY, 4),
    lookEvery: Math.max(0.3, num(p.lookEvery, 2.5)),
    lookSpeed: Math.max(0.5, num(p.lookSpeed, 4)),
    centerBias: clamp(num(p.centerBias, 0.35), 0, 1),
    tiltRange: num(p.tiltRange, 3),
    bodyRange: num(p.bodyRange, 0.8),
    jitter: num(p.jitter, 1),
    nodAmp: num(p.nodAmp, 1),
    hairLag: num(p.hairLag, 1),
    maxYaw: num(p.maxYaw, 20),
    maxPitch: num(p.maxPitch, 15),
    maxRoll: num(p.maxRoll, 20),
    cy: num(p.cy, 0),
    neckY: num(p.neckY, 0),
  };
}

// 待機の見渡しと後ろ髪の遅れの状態 (強さ 1・手動 0 のときの値)。カットの設定に依らないので
// カットを跨いでも続きから積分できる。
function initialIdleState(seed) {
  return {
    t: 0,
    rngState: seed >>> 0,
    lookX: 0, lookY: 0, lookVx: 0, lookVy: 0,
    targetX: 0, targetY: 0,
    nextLook: 1,
    lag: 0, lagV: 0,
  };
}

function cloneIdleState(s) {
  return { ...s };
}

function idleRollBody(P, t, lookX) {
  return {
    roll: P.tiltRange * wave(t, 0.23, 0.47, 0.89) + lookX * 0.15,
    body: P.bodyRange * wave(t, 0.19, 0.37, 0.71),
  };
}

function stepIdle(s, P) {
  const t = s.t;
  if (t >= s.nextLook) {
    const r = () => rngNext(s);
    if (r() < P.centerBias) {
      s.targetX = (r() * 0.3 - 0.15) * P.lookX;
      s.targetY = (r() * 0.4 - 0.2) * P.lookY;
    } else {
      s.targetX = (r() * 2 - 1) * P.lookX;
      s.targetY = (r() * 2 - 1) * P.lookY;
    }
    s.nextLook = t + P.lookEvery * (0.6 + r() * 0.9);
  }
  const w = P.lookSpeed;
  s.lookVx += (w * w * (s.targetX - s.lookX) - 2 * w * s.lookVx) * STEP;
  s.lookX += s.lookVx * STEP;
  s.lookVy += (w * w * (s.targetY - s.lookY) - 2 * w * s.lookVy) * STEP;
  s.lookY += s.lookVy * STEP;
  const { roll, body } = idleRollBody(P, t, s.lookX);
  const target = roll + body * 2;
  s.lagV += ((target - s.lag) * 60 - s.lagV * 9) * STEP;
  s.lag += s.lagV * STEP;
  s.t = t + STEP;
}

function idleStateAt(entry, P, sec) {
  const tEnd = Math.max(0, sec);
  if (!entry.idle || entry.idle.t > tEnd + 1e-9) entry.idle = initialIdleState(entry.seed);
  const s = entry.idle;
  // 長いシーンの先へ飛んだときでも、ステップは軽いのでそのまま積分する (10 分で 7.2 万回)。
  while (s.t + STEP <= tEnd + 1e-9) stepIdle(s, P);
  // 刻みの間はもう 1 歩先と線形補間する (60fps のプレビューでも滑らかに)。
  const next = cloneIdleState(s);
  stepIdle(next, P);
  const f = clamp((tEnd - s.t) / STEP, 0, 1);
  const lerp = (a, b) => a + (b - a) * f;
  return {
    lookX: lerp(s.lookX, next.lookX),
    lookY: lerp(s.lookY, next.lookY),
    lag: lerp(s.lag, next.lag),
  };
}

function updateTalk(entry, sec, voiced) {
  let talk = entry.talk;
  const jumped = !talk || talk.lastSec == null || sec < talk.lastSec - 1e-6 || sec - talk.lastSec > 0.5;
  if (jumped) {
    talk = entry.talk = {
      lastSec: sec,
      voiced: !!voiced,
      silentSince: voiced ? -Infinity : sec,
      voicedSince: voiced ? sec : -Infinity,
      nodStart: -Infinity,
      lookTarget: 0,
      look: 0,
    };
    return talk;
  }
  const dt = sec - talk.lastSec;
  if (voiced && !talk.voiced) {
    if (sec - talk.silentSince >= TALK_SILENCE_SEC) {
      talk.nodStart = sec;
      // 句ごとの顔の振り。時刻から決めるので書き出しでも同じ向きになる。
      const r = makeRng(hashString(`${entry.seed}|${Math.round(sec * 24)}`));
      talk.lookTarget = (r() * 2 - 1) * 6;
    }
    talk.voicedSince = sec;
  }
  if (!voiced && talk.voiced) talk.silentSince = sec;
  // 黙ってしばらくしたら正面に戻す。
  if (!voiced && sec - talk.silentSince > 1.5) talk.lookTarget = 0;
  talk.look += (talk.lookTarget - talk.look) * (1 - Math.exp(-dt * 3));
  talk.voiced = !!voiced;
  talk.lastSec = sec;
  return talk;
}

// キャラ 1 体ぶんの動き。key は同じシーン内の同じキャラで共通 (= カットを跨いでキャッシュを使う)。
export function getHeadRigMotion(key, rawParams) {
  const params = headRigMotionParams(rawParams);
  const cacheKey = `${key}|${JSON.stringify(params)}`;
  let entry = motionCache.get(cacheKey);
  if (!entry) {
    entry = { seed: hashString(key), params, idle: null, talk: null };
    motionCache.set(cacheKey, entry);
    // 使い捨てのキーが溜まらないように古いものから捨てる。
    if (motionCache.size > 64) motionCache.delete(motionCache.keys().next().value);
  }
  return entry;
}

export function clearHeadRigMotionCache() {
  motionCache.clear();
}

// 姿勢を求める。cut = カット側の head ({yaw, pitch, roll, body, idle, talk}、未設定 = 既定)。
// 返値は rad / px: { yaw, pitch, roll, rollLag, body, nodShift }。flipX は画面上の向きを保つための反転。
export function evaluateHeadRigPose(entry, { sceneSec = 0, voiced = false, cut = null, flipX = false } = {}) {
  const P = entry.params;
  const idleK = clamp(num(cut?.idle, 1), 0, 2);
  const talkK = clamp(num(cut?.talk, 1), 0, 2);
  let yaw = num(cut?.yaw, 0);
  let pitch = num(cut?.pitch, 0);
  let roll = num(cut?.roll, 0);
  let body = num(cut?.body, 0);

  const t = Math.max(0, num(sceneSec, 0));
  const idle = idleStateAt(entry, P, t);
  const rb = idleRollBody(P, t, idle.lookX);
  yaw += idleK * (idle.lookX + P.jitter * 0.6 * wave(t, 1.31, 2.03, 2.97));
  pitch += idleK * (idle.lookY + P.jitter * 0.4 * wave(t, 1.17, 1.91, 3.13));
  roll += idleK * rb.roll;
  body += idleK * rb.body;

  const talk = updateTalk(entry, t, voiced);
  const k = t - talk.nodStart;
  const nod = k > 0 && k < NOD_SEC ? Math.sin((k / NOD_SEC) * Math.PI) : 0;
  pitch -= talkK * P.nodAmp * 6 * nod;
  yaw += talkK * P.nodAmp * talk.look;

  yaw = clamp(yaw, -P.maxYaw, P.maxYaw);
  pitch = clamp(pitch, -P.maxPitch, P.maxPitch);
  roll = clamp(roll, -P.maxRoll, P.maxRoll);

  // 後ろ髪の毛先: 待機の傾きの遅れ (バネの位置 - 目標) を足す。手動の傾きには遅れを付けない。
  const lagDiff = idle.lag - (rb.roll + rb.body * 2);
  const rollLag = roll + lagDiff * P.hairLag * idleK;
  // うなずき: 首の支点まわりに前へ傾くぶん、頭が少し下がる。
  const nodShift = Math.sin(-pitch * DEG) * (P.neckY - P.cy) * 0.35;

  const sign = flipX ? -1 : 1;
  return {
    yaw: sign * yaw * DEG,
    pitch: pitch * DEG,
    roll: sign * roll * DEG,
    rollLag: sign * rollLag * DEG,
    body: sign * body * DEG,
    nodShift,
  };
}
