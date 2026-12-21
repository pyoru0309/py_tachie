// =============================================================================
// renderer/effects/light-transition.js
//
// キャラの光の登場・退場 (光の粒で集まる / 飛び散る)。dev_docs/plans/character-light-transition.md
//
//   体   : キャラ材質 (character-material.js) の uniform uLt* で、色を発光色に置き換え、
//          「崩れる順番の値」k(uv) が崩れのしきい値より小さい画素を捨てる (境目は燃え際として明るく)。
//   粒   : THREE.Points。置き場所 (ホーム) はキャラの絵を縮めて透明度を読んで拾う。位置は頂点シェーダーが
//          時刻 (進み) から出すので CPU は毎フレーム uniform を流すだけ。ホームの k は体と同じ GLSL で求め、
//          崩れた場所から粒が飛び立つ (集まるは時間を逆にしたもの)。
//   外側の光: 光彩と同じ輪郭 RT のぼかしに発光色を乗せる板 (scene-builder が作る)。
//
// 時間割・正規化は light-transition-core.js (Node から検査できるように three.js 非依存)。
// 粒は左右反転 Group の内側に置く (ホームは反転前の座標)。左右へ飛ばす向きと渦の回りは uFlip で直す。
// =============================================================================
import * as THREE from "three";
import { LT_DISSOLVE_SPAN, LT_FLIGHT_SPAN, LT_EDGE, LT_ORDERS, LT_DIRECTIONS } from "./light-transition-core.js";

export {
  normalizeLightTransition,
  computeLightTransitionState,
  lightTransitionBodyLevel,
  NEUTRAL_LIGHT_STATE,
} from "./light-transition-core.js";

const MAX_PARTICLES = 12000;
const BASE_PARTICLES = 3000;
const SAMPLE_COLS = 160;
// 外側の光のぼかし (表示 px)
export const LIGHT_HALO_BLUR_PX = 26;

// 体と粒で共有する「崩れる順番の値」。uv は絵全体の uv (v = 0 が上)。
export const LT_ORDER_GLSL = /* glsl */ `
  float ltHash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
  }
  float ltNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = ltHash(i);
    float b = ltHash(i + vec2(1.0, 0.0));
    float c = ltHash(i + vec2(0.0, 1.0));
    float d = ltHash(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  }
  // order: 0 random / 1 top / 2 bottom / 3 center / 4 edge
  float ltOrderValue(vec2 uv, float order, float seed, float aspect) {
    vec2 p = vec2(uv.x * aspect, uv.y) * 13.0 + vec2(seed * 13.17, seed * 7.31);
    float f = ltNoise(p) * 0.55 + ltNoise(p * 2.3 + 17.0) * 0.3 + ltNoise(p * 5.1 + 31.0) * 0.15;
    float n = clamp((f - 0.5) * 2.4 + 0.5, 0.0, 1.0);
    if (order < 0.5) return n;
    float base;
    if (order < 1.5) base = uv.y;
    else if (order < 2.5) base = 1.0 - uv.y;
    else {
      vec2 c = (uv - 0.5) * vec2(aspect, 1.0);
      float r = length(c) / length(vec2(aspect * 0.5, 0.5));
      base = order < 3.5 ? r : 1.0 - r;
    }
    return clamp(base * 0.78 + n * 0.22, 0.0, 1.0);
  }
`;

// キャラ材質の fragment に足す処理 (character-material.js が埋め込む)。c は texture の色 (linear)。
export const LT_BODY_UNIFORMS_GLSL = /* glsl */ `
  uniform float uLtOn;
  uniform vec3 uLtColor;
  uniform vec3 uLtCore;
  uniform float uLtMix;
  uniform float uLtShade;
  uniform float uLtDissolve;
  uniform float uLtOrder;
  uniform float uLtSeed;
  uniform float uLtAspect;
`;

export const LT_BODY_APPLY_GLSL = /* glsl */ `
  if (uLtOn > 0.5) {
    float ltK = ltOrderValue(vUv, uLtOrder, uLtSeed, uLtAspect);
    float ltThr = uLtDissolve * (1.0 + 2.0 * ${LT_EDGE.toFixed(4)}) - ${LT_EDGE.toFixed(4)};
    if (ltK < ltThr) discard;
    float ltLuma = dot(outRgb, vec3(0.299, 0.587, 0.114));
    vec3 ltGlow = uLtColor * mix(1.0, clamp(ltLuma * 2.0, 0.0, 1.5), uLtShade);
    outRgb = mix(outRgb, ltGlow, uLtMix);
    // 崩れの境目 (燃え際) は芯の色寄りに明るく。
    if (uLtDissolve > 0.0) {
      float ltBand = 1.0 - smoothstep(0.0, ${(LT_EDGE * 1.5).toFixed(4)}, ltK - ltThr);
      outRgb = mix(outRgb, mix(uLtColor, uLtCore, 0.6) * 1.4, ltBand);
    }
  }
`;

export function createLightBodyUniforms() {
  return {
    uLtOn: { value: 0 },
    uLtColor: { value: new THREE.Color("#8fe3ff") },
    uLtCore: { value: new THREE.Color("#ffffff") },
    uLtMix: { value: 0 },
    uLtShade: { value: 0 },
    uLtDissolve: { value: 0 },
    uLtOrder: { value: 0 },
    uLtSeed: { value: 0 },
    uLtAspect: { value: 1 },
  };
}

// 体の材質に設定を入れる (ビルド時に 1 回)。
export function setupLightBodyMaterial(material, cfg, w, h) {
  const u = material?.uniforms;
  if (!u?.uLtOn) return;
  u.uLtOn.value = 1;
  u.uLtColor.value.set(cfg.color);
  u.uLtCore.value.set(cfg.core);
  u.uLtShade.value = cfg.shade;
  u.uLtOrder.value = Math.max(0, LT_ORDERS.indexOf(cfg.order));
  u.uLtSeed.value = cfg.seed + 1;
  u.uLtAspect.value = h > 0 ? w / h : 1;
}

// 毎フレーム: 状態を体の材質へ流す。
export function applyLightStateToBody(materials, st) {
  const dissolve = st.visible ? st.dissolve : 1;
  for (const m of materials) {
    const u = m?.uniforms;
    if (!u?.uLtOn) continue;
    if (u.uLtMix.value !== st.glowMix) u.uLtMix.value = st.glowMix;
    if (u.uLtDissolve.value !== dissolve) u.uLtDissolve.value = dissolve;
  }
}

// ---- 粒の置き場所 ------------------------------------------------------------------

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// images: キャラの絵 (どれも同じ大きさ)。w / h: 表示サイズ。返値: { uv: Float32Array, count, cx, cy }
// (cx, cy は不透明な部分の重心、ローカル座標)。取れなければ null。
export function sampleBodyPoints(images, w, h, cfg, seed) {
  const list = images.filter(Boolean);
  if (!list.length) return null;
  const iw = list[0].naturalWidth || list[0].videoWidth || list[0].width;
  const ih = list[0].naturalHeight || list[0].videoHeight || list[0].height;
  if (!(iw > 0) || !(ih > 0)) return null;
  const gw = SAMPLE_COLS;
  const gh = Math.max(8, Math.round((gw * ih) / iw));
  let data;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = gw;
    canvas.height = gh;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    for (const img of list) ctx.drawImage(img, 0, 0, gw, gh);
    data = ctx.getImageData(0, 0, gw, gh).data;
  } catch (_err) {
    return null;
  }
  const cells = [];
  let sx = 0;
  let sy = 0;
  for (let y = 0; y < gh; y += 1) {
    for (let x = 0; x < gw; x += 1) {
      if (data[(y * gw + x) * 4 + 3] > 100) {
        cells.push(y * gw + x);
        sx += x;
        sy += y;
      }
    }
  }
  if (!cells.length) return null;
  const area = cells.length / (gw * gh);
  const count = Math.min(
    MAX_PARTICLES,
    Math.max(200, Math.round(BASE_PARTICLES * cfg.density * Math.max(0.4, Math.min(1.6, area / 0.3)))),
  );
  const rng = mulberry32(seed * 2654435761 + cfg.seed * 97 + 1);
  const uv = new Float32Array(count * 2);
  for (let i = 0; i < count; i += 1) {
    const cell = cells[Math.floor(rng() * cells.length)];
    const cx = cell % gw;
    const cy = Math.floor(cell / gw);
    uv[i * 2] = (cx + rng()) / gw;
    uv[i * 2 + 1] = (cy + rng()) / gh;
  }
  return {
    uv,
    count,
    cx: ((sx / cells.length + 0.5) / gw - 0.5) * w,
    cy: ((sy / cells.length + 0.5) / gh - 0.5) * h,
  };
}

// ---- 粒 -------------------------------------------------------------------------

const PARTICLE_VERT = /* glsl */ `
  attribute vec2 aUv;
  attribute vec4 aRand;
  uniform float uP;
  uniform float uOrder;
  uniform float uSeed;
  uniform float uAspect;
  uniform vec2 uSize;        // 表示サイズ (w, h)
  uniform vec2 uCenter;
  uniform float uSpread;     // 飛ぶ距離 (表示 px)
  uniform float uDir;        // 0 radial / 1 up / 2 down / 3 left / 4 right / 5 swirl
  uniform float uFlip;       // 左右反転なら -1
  uniform float uPointSize;  // 粒の大きさ (描画先 px)
  varying float vBright;
  varying float vFade;
  ${LT_ORDER_GLSL}
  vec2 rot(vec2 v, float a) {
    float c = cos(a);
    float s = sin(a);
    return vec2(c * v.x - s * v.y, s * v.x + c * v.y);
  }
  void main() {
    float k = ltOrderValue(aUv, uOrder, uSeed, uAspect);
    float d0 = clamp((k + ${LT_EDGE.toFixed(4)}) / (1.0 + 2.0 * ${LT_EDGE.toFixed(4)}), 0.0, 1.0);
    float p0 = ${LT_DISSOLVE_SPAN.toFixed(4)} * sqrt(d0);
    float q = (uP - p0) / ${LT_FLIGHT_SPAN.toFixed(4)};
    if (uP < 0.0 || q < 0.0 || q > 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vBright = 0.0;
      vFade = 0.0;
      return;
    }
    vec2 home = (aUv - 0.5) * uSize;
    vec2 rel = home - uCenter;
    float e = 1.0 - (1.0 - q) * (1.0 - q);
    float dist = uSpread * (0.35 + 0.65 * aRand.y);
    float jitter = (aRand.x - 0.5);
    vec2 dir;
    if (uDir < 0.5) {
      dir = rot(normalize(rel + vec2(0.001, 0.0)), jitter * 0.9);
    } else if (uDir < 1.5) {
      dir = normalize(vec2(jitter * 0.7, -1.0));
    } else if (uDir < 2.5) {
      dir = normalize(vec2(jitter * 0.7, 1.0));
    } else if (uDir < 3.5) {
      dir = normalize(vec2(-uFlip, jitter * 0.7));
    } else if (uDir < 4.5) {
      dir = normalize(vec2(uFlip, jitter * 0.7));
    } else {
      dir = vec2(0.0);
    }
    vec2 pos;
    if (uDir > 4.5) {
      // 渦: 重心のまわりを回りながら外へ。
      float ang = uFlip * e * (1.6 + aRand.x * 1.4);
      pos = uCenter + rot(rel, ang) + normalize(rel + vec2(0.001, 0.0)) * dist * e * 0.7;
    } else {
      pos = home + dir * dist * e;
    }
    // 少しの揺らぎ (飛ぶほど大きく)
    pos += vec2(sin(q * 9.0 + aRand.z * 6.283), cos(q * 7.0 + aRand.w * 6.283)) * (6.0 + 0.02 * uSpread) * q;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 0.0, 1.0);
    // 生まれた (集まるでは着いた) 瞬間に明るく光り、飛ぶほど小さく暗く。
    vBright = (1.0 + 2.2 * exp(-q * 14.0)) * (0.6 + 0.4 * aRand.w);
    vFade = pow(1.0 - q, 1.4);
    gl_PointSize = max(1.0, uPointSize * (0.55 + 0.9 * aRand.z) * (1.0 - 0.55 * q));
  }
`;

const PARTICLE_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uCore;
  uniform float uIntensity;
  uniform float uAlpha;
  varying float vBright;
  varying float vFade;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float r2 = dot(c, c) * 4.0;
    if (r2 > 1.0) discard;
    float soft = exp(-r2 * 3.5);
    float core = exp(-r2 * 14.0);
    vec3 col = mix(uColor, uCore, core);
    gl_FragColor = vec4(col * soft * vBright * vFade * uIntensity * uAlpha * 1.3, 1.0);
    #include <colorspace_fragment>
  }
`;

// points: sampleBodyPoints の返値。flipX: 左右反転 Group の内側に置くので向きを直す係数。
export function createLightParticles(points, cfg, w, h, { flipX = false, seed = 0 } = {}) {
  if (!points) return null;
  const geometry = new THREE.BufferGeometry();
  const n = points.count;
  const pos = new Float32Array(n * 3);
  const rand = new Float32Array(n * 4);
  const rng = mulberry32(seed * 7919 + cfg.seed * 31 + 5);
  for (let i = 0; i < n * 4; i += 1) rand[i] = rng();
  geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geometry.setAttribute("aUv", new THREE.BufferAttribute(points.uv, 2));
  geometry.setAttribute("aRand", new THREE.BufferAttribute(rand, 4));
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uP: { value: -1 },
      uOrder: { value: Math.max(0, LT_ORDERS.indexOf(cfg.order)) },
      uSeed: { value: cfg.seed + 1 },
      uAspect: { value: h > 0 ? w / h : 1 },
      uSize: { value: new THREE.Vector2(w, h) },
      uCenter: { value: new THREE.Vector2(points.cx, points.cy) },
      uSpread: { value: cfg.spread * h * 0.6 },
      uDir: { value: Math.max(0, LT_DIRECTIONS.indexOf(cfg.direction)) },
      uFlip: { value: flipX ? -1 : 1 },
      uPointSize: { value: cfg.particleSize },
      uColor: { value: new THREE.Color(cfg.color) },
      uCore: { value: new THREE.Color(cfg.core) },
      uIntensity: { value: cfg.intensity },
      uAlpha: { value: 1 },
    },
    vertexShader: PARTICLE_VERT,
    fragmentShader: PARTICLE_FRAG,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    blending: THREE.AdditiveBlending,
    forceSinglePass: true,
  });
  const mesh = new THREE.Points(geometry, material);
  mesh.frustumCulled = false;
  mesh.visible = false;
  return mesh;
}

// 毎フレーム: 粒の進みと大きさ (表示 px → 描画先 px の係数 pxScale)、不透明度を流す。
export function updateLightParticles(mesh, cfg, st, { pxScale = 1, alpha = 1 } = {}) {
  if (!mesh) return;
  const on = st.particleP >= 0 && alpha > 0;
  mesh.visible = on;
  if (!on) return;
  const u = mesh.material.uniforms;
  u.uP.value = st.particleP;
  u.uPointSize.value = cfg.particleSize * pxScale;
  u.uAlpha.value = alpha;
}
