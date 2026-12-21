// =============================================================================
// renderer/effects/head-rig.js
//
// 頭部リグ (アドバンスド、dev_docs/plans/head-rig.md) の頂点変形。
// 頭と首から下を別の板に分けたキャラだけ、頭の板を首の支点で回し、顔の向き (yaw / pitch) を
// 「正面はほぼ平ら、縁だけ丸く落ちる」奥行きに貼って回した正射影で出す。後ろ髪は根元だけ頭に
// 追従し、首より下の毛先ほど遅れた (バネの) 首の傾きに寄る。体は腰の支点で少しだけ傾ける。
//
// 計算はすべてキャラ画像のピクセル座標 (左上原点・Y 下向き) で行う。板のローカル座標
// (板の中心が原点・+y 下) との変換は uRigXform (半分の大きさ・表示倍率・左右反転)。
// 光彩・影・オーラの板は左右反転 Group の外で、中身の輪郭だけ反転済みなので flipX = -1 で当てる。
//
// 役割 (uRigLayer.y):
//   0 = 体 (腰の傾きだけ) / 1 = 頭 / 2 = 後ろ髪 (後頭部側の面、首より下ほど追従が弱い)
//   3 = 光彩・影の輪郭 (頭と体が 1 枚に焼かれているので、首より上を頭として近似する)
//
// 参照実装: 申し送り資料の head_rig_reference.html。姿勢 0 で恒等 (元絵と画素一致) になることを
// 崩さないこと (Playwright で頭部リグ無しの描画と比べて確認している、dev_docs/plans/head-rig.md)。
// =============================================================================
import * as THREE from "three";

export const HEAD_RIG_GLSL = /* glsl */ `
  uniform vec4 uRigA;     // 頭の中心 x, y / 頭の半径 x, y (px)
  uniform vec4 uRigB;     // 首の支点 x, y / 鼻 x, y (px)
  uniform vec4 uRigC;     // なじませ幅 / 範囲の角ばり / 鼻の高さ / 鼻の広がり
  uniform vec4 uRigD;     // 横・おでこ・あご側の平らさ / 縁の落ち方
  uniform vec4 uRigE;     // 奥行きの強さ / 頬の張り / 頬の位置 x, y
  uniform vec4 uRigF;     // 頬の広がり / あごの出 / あごの位置 / 元絵のかしげ (rad)
  uniform vec4 uRigG;     // 腰の支点 y / 後ろ髪の追従幅 (px)
  uniform vec4 uRigPose;  // yaw / pitch / roll / 遅れた roll (rad)
  uniform vec4 uRigPose2; // うなずきの沈み (px) / 体の傾き (rad)
  uniform vec4 uRigLayer; // 有効 / 役割 / 面の向き (+1 顔側, -1 後頭部側) / 追加の奥行き
  uniform vec4 uRigXform; // 板の半分の大きさ x, y (表示 px) / 表示倍率 / 左右反転 (1 or -1)
  varying float vRigH;    // 奥行き (調整画面の色表示用)

  vec2 rigRot(vec2 o, float a) {
    float c = cos(a), s = sin(a);
    return vec2(c * o.x - s * o.y, s * o.x + c * o.y);
  }

  vec2 rigFaceTurn(vec2 img, float zSign) {
    vec2 center = uRigA.xy;
    vec2 radius = uRigA.zw;
    float tilt = uRigF.w;
    vec2 d = rigRot(img - center, -tilt) / radius;
    vec2 ad = abs(d) + 1e-5;
    float re = uRigC.y;
    float r = pow(pow(ad.x, re) + pow(ad.y, re), 1.0 / re);
    float w = 1.0 - smoothstep(1.0, uRigC.x, r);
    float fx = 1.0 - smoothstep(uRigD.x, 1.0, ad.x);
    float fy = 1.0 - smoothstep(d.y < 0.0 ? uRigD.y : uRigD.z, 1.0, ad.y);
    float h = pow(max(fx * fy, 0.0), uRigD.w) * uRigE.x;
    if (zSign > 0.0) {
      vec2 dn = rigRot(img - uRigB.zw, -tilt) / (radius * uRigC.w);
      h += uRigC.z * exp(-dot(dn, dn) * 2.0);
      vec2 dc = vec2(ad.x - uRigE.z, d.y - uRigE.w) / uRigF.x;
      h += uRigE.y * exp(-dot(dc, dc) * 2.0);
      vec2 dj = vec2(d.x, d.y - uRigF.z) / 0.3;
      h += uRigF.y * exp(-dot(dj, dj) * 2.0);
    }
    vRigH = h * w;
    vec3 q = vec3(d, zSign * h + uRigLayer.w);
    float cy = cos(uRigPose.x), sy = sin(uRigPose.x);
    q = vec3(cy * q.x + sy * q.z, q.y, -sy * q.x + cy * q.z);
    float cp = cos(uRigPose.y), sp = sin(uRigPose.y);
    q = vec3(q.x, cp * q.y - sp * q.z, sp * q.y + cp * q.z);
    return mix(img, center + rigRot(q.xy * radius, tilt), w);
  }

  vec2 rigRotAround(vec2 p, vec2 c, float a) {
    return c + rigRot(p - c, a);
  }

  vec2 rigHeadDeform(vec2 img) {
    float role = uRigLayer.y;
    vec2 neck = uRigB.xy;
    float hairSpan = max(uRigG.y, 1.0);
    if (role < 0.5) return img;
    if (role > 2.5) {
      // 光彩・影の輪郭: 首より上を頭として回す (首より下はそのまま)。
      float follow = 1.0 - smoothstep(neck.y - uRigA.w * 0.1, neck.y + uRigA.w * 0.2, img.y);
      vec2 p = mix(img, rigFaceTurn(img, 1.0), follow);
      p.y += uRigPose2.x * follow;
      return mix(img, rigRotAround(p, neck, uRigPose.z), follow);
    }
    float zSign = uRigLayer.z;
    // 頭にどれだけ追従するか: 頭は 1、後ろ髪は首より下ほど 0 へ。
    float follow = role > 1.5 ? 1.0 - smoothstep(neck.y - 60.0, neck.y + hairSpan, img.y) : 1.0;
    vec2 p = mix(img, rigFaceTurn(img, zSign), follow);
    p.y += uRigPose2.x * follow;
    // 首の傾き: 首より下へ垂れる髪ほど遅れた角度に寄せ、角度自体も弱める。
    float tip = smoothstep(neck.y, neck.y + hairSpan, img.y);
    float a = mix(uRigPose.z, uRigPose.w, tip);
    return rigRotAround(p, neck, role > 1.5 ? a * mix(1.0, 0.35, tip) : a);
  }

  // 板のローカル座標 (表示 px、中心原点・+y 下) → 変形後のローカル座標。
  vec2 headRigLocal(vec2 p) {
    vRigH = 0.0;
    if (uRigLayer.x < 0.5) return p;
    float fx = uRigXform.w;
    float s = max(uRigXform.z, 1e-4);
    vec2 img = (vec2(p.x * fx, p.y) + uRigXform.xy) / s;
    vec2 q = rigHeadDeform(img);
    // 体の傾き: 腰の支点まわり。腰より下はなめらかに 0 へ (足元は動かさない)。
    float hipY = uRigG.x;
    float band = max(uRigA.w * 0.6, 8.0);
    float wb = 1.0 - smoothstep(hipY - band, hipY + band, img.y);
    q = rigRotAround(q, vec2(uRigB.x, hipY), uRigPose2.y * wb);
    vec2 local = q * s - uRigXform.xy;
    return vec2(local.x * fx, local.y);
  }
`;

export const HEAD_RIG_ROLE = { body: 0, head: 1, backHair: 2, silhouette: 3 };

export function createHeadRigUniforms() {
  return {
    uRigA: { value: new THREE.Vector4(0, 0, 1, 1) },
    uRigB: { value: new THREE.Vector4() },
    uRigC: { value: new THREE.Vector4(1.6, 3, 0, 0.12) },
    uRigD: { value: new THREE.Vector4(0.5, 0.45, 0.35, 1) },
    uRigE: { value: new THREE.Vector4(1, 0, 0.55, 0.35) },
    uRigF: { value: new THREE.Vector4(0.25, 0, 0.85, 0) },
    uRigG: { value: new THREE.Vector4(0, 380, 0, 0) },
    uRigPose: { value: new THREE.Vector4() },
    uRigPose2: { value: new THREE.Vector4() },
    uRigLayer: { value: new THREE.Vector4() },
    uRigXform: { value: new THREE.Vector4(0, 0, 1, 1) },
  };
}

const DEG = Math.PI / 180;
const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

// キャラ定義 headRig.params (+ 板の大きさ) → シェーダー / 動きの計算に使う形。座標が足りなければ null。
export function resolveHeadRig(rawRig, layerWidth, layerHeight, scale = 1) {
  const p = rawRig?.params;
  if (!p) return null;
  for (const key of ["cx", "cy", "rx", "ry", "neckX", "neckY"]) {
    if (!Number.isFinite(Number(p[key]))) return null;
  }
  const s = Number(scale) > 0 ? Number(scale) : 1;
  const ry = Math.max(4, num(p.ry, 100));
  const neckY = num(p.neckY, 0);
  return {
    params: { ...p },
    frontRole: rawRig.frontRole === "head" ? "head" : "body",
    halfX: (Number(layerWidth) || 0) / 2,
    halfY: (Number(layerHeight) || 0) / 2,
    scale: s,
    A: [num(p.cx, 0), num(p.cy, 0), Math.max(4, num(p.rx, 100)), ry],
    B: [num(p.neckX, 0), neckY, num(p.noseX, num(p.cx, 0)), num(p.noseY, num(p.cy, 0) + ry * 0.3)],
    C: [Math.max(1.05, num(p.falloff, 1.6)), Math.max(2, num(p.roundExp, 3)), num(p.noseH, 0.12), Math.max(0.04, num(p.noseSize, 0.12))],
    D: [num(p.flatX, 0.5), num(p.flatTop, 0.45), num(p.flatChin, 0.35), Math.max(0.3, num(p.edgePow, 1))],
    E: [num(p.depthScale, 1), num(p.cheekH, 0.05), num(p.cheekX, 0.55), num(p.cheekY, 0.35)],
    F: [Math.max(0.1, num(p.cheekSize, 0.25)), num(p.chinH, 0.04), num(p.chinY, 0.85), num(p.tilt, 0) * DEG],
    G: [num(p.hipY, neckY + ry * 7), Math.max(1, num(p.hairSpan, 380)), 0, 0],
    bangsDepth: num(p.bangsDepth, 0.06),
    backDepth: num(p.backDepth, 0.5),
  };
}

// 板 1 枚ぶんの固定値 (役割・面の向き・奥行き・座標変換)。rig = null なら無効化。
export function applyHeadRigLayer(material, rig, { role = HEAD_RIG_ROLE.body, flipX = false } = {}) {
  const u = material?.uniforms;
  if (!u?.uRigLayer) return;
  if (!rig) {
    u.uRigLayer.value.set(0, 0, 1, 0);
    return;
  }
  u.uRigA.value.set(...rig.A);
  u.uRigB.value.set(...rig.B);
  u.uRigC.value.set(...rig.C);
  u.uRigD.value.set(...rig.D);
  u.uRigE.value.set(...rig.E);
  u.uRigF.value.set(...rig.F);
  u.uRigG.value.set(...rig.G);
  const zSign = role === HEAD_RIG_ROLE.backHair ? -1 : 1;
  const depth = role === HEAD_RIG_ROLE.backHair ? -rig.backDepth : (material.userData?.rigBangs ? rig.bangsDepth : 0);
  u.uRigLayer.value.set(1, role, zSign, depth);
  u.uRigXform.value.set(rig.halfX, rig.halfY, rig.scale, flipX ? -1 : 1);
  material.userData.rigRole = role;
}

// 毎フレーム: 姿勢 (rad / px)。pose = { yaw, pitch, roll, rollLag, nodShift, body }。
// flipX のキャラは画面上の向きを保つため、呼び出し側で yaw / roll / body の符号を反転して渡す。
export function applyHeadRigPose(materials, pose) {
  for (const material of materials) {
    const u = material?.uniforms;
    if (!u?.uRigPose || !(u.uRigLayer.value.x > 0.5)) continue;
    u.uRigPose.value.set(pose.yaw || 0, pose.pitch || 0, pose.roll || 0, pose.rollLag || 0);
    u.uRigPose2.value.set(pose.nodShift || 0, pose.body || 0, 0, 0);
  }
}
