// キャラの「頭部リグ」エディタ (アドバンスド、dev_docs/plans/head-rig.md)。
//
// キャラ詳細ダイアログには概要と「頭部リグを編集…」ボタンだけを置き、調整は大きな専用ダイアログ
// (characterHeadRigDialog) で行う。「反映して閉じる」で値を持ち帰り、キャラ詳細の「保存」で確定。
// 「キャンセル」/ Esc は開いたときの状態に戻す (体の変形エディタと同じ流れ)。
// 例外: 頭の土台画像の差し替えは選んだ時点でサーバに保存する (画像ファイルのため)。
//
// 絵は WebGL で描き、本番と同じキャラ材質 + 変形シェーダー (renderer/effects/head-rig.js) と
// 同じ動きの計算 (head-rig-motion.js) を通すので、ここでの見た目は実際の描画と一致する。
// 重ねた 2D キャンバスに頭の範囲・平らな範囲・首 / 腰の支点・鼻を描き、点はドラッグで動かせる。

import * as THREE from "three";

import { elements } from "./elements.js";
import { showToast } from "./toast.js";
import { createCharacterMaterial } from "./renderer/effects/character-material.js";
import { createDeformablePlaneGeometry } from "./renderer/effects/char-deform.js";
import {
  HEAD_RIG_ROLE,
  resolveHeadRig,
  applyHeadRigLayer,
  applyHeadRigPose,
} from "./renderer/effects/head-rig.js";
import { getHeadRigMotion, evaluateHeadRigPose } from "./head-rig-motion.js";

// 形と動きの既定値 (app/character_head_rig.py の HEAD_RIG_PARAM_SPECS と揃える)。座標系は絵ごと。
const SHAPE_DEFAULTS = {
  tilt: 0, falloff: 1.6, roundExp: 3, hairSpan: 380,
  depthScale: 1, flatX: 0.5, flatTop: 0.45, flatChin: 0.35, edgePow: 1,
  noseH: 0.12, noseSize: 0.12, cheekH: 0.05, cheekX: 0.55, cheekY: 0.35, cheekSize: 0.25, chinH: 0.04, chinY: 0.85,
  bangsDepth: 0.06, backDepth: 0.5,
  lookX: 10, lookY: 4, lookEvery: 2.5, lookSpeed: 4, centerBias: 0.35, tiltRange: 3, bodyRange: 0.8, jitter: 1,
  nodAmp: 1, hairLag: 1, maxYaw: 20, maxPitch: 15, maxRoll: 20,
};
const COORD_KEYS = ["cx", "cy", "rx", "ry", "neckX", "neckY", "noseX", "noseY", "hipY"];
const REQUIRED = ["cx", "cy", "rx", "ry", "neckX", "neckY"];

// [key, ラベル, 最小, 最大, 刻み, 単位]。最小 / 最大が関数なら絵の大きさ (W, H) から決める。
const SLIDER_GROUPS = [
  ["試しに動かす（保存しません）", [
    ["previewYaw", "顔の左右", -25, 25, 0.5, "°"],
    ["previewPitch", "顔の上下", -20, 20, 0.5, "°"],
    ["previewRoll", "首の傾き", -20, 20, 0.5, "°"],
    ["previewBody", "体の傾き", -8, 8, 0.1, "°"],
  ]],
  ["頭の範囲と支点（画像 px）", [
    ["tilt", "元絵のかしげ", -25, 25, 0.1, "°"],
    ["cx", "頭の中心 X", 0, (W) => W, 1, ""],
    ["cy", "頭の中心 Y", 0, (W, H) => H, 1, ""],
    ["rx", "頭の半径 X", 4, (W) => W / 2, 1, ""],
    ["ry", "頭の半径 Y", 4, (W, H) => H / 2, 1, ""],
    ["falloff", "なじませ幅", 1.05, 3, 0.01, "×"],
    ["neckX", "首の支点 X", 0, (W) => W, 1, ""],
    ["neckY", "首の支点 Y", 0, (W, H) => H, 1, ""],
    ["hipY", "腰の支点 Y", 0, (W, H) => H * 1.2, 1, ""],
    ["hairSpan", "後ろ髪の追従幅", 0, (W, H) => H, 5, ""],
  ]],
  ["顔の形（奥行きの付け方）", [
    ["depthScale", "奥行きの強さ", 0, 2, 0.01, "×"],
    ["flatX", "横の平らさ", 0, 0.95, 0.01, ""],
    ["flatTop", "おでこの平らさ", 0, 0.95, 0.01, ""],
    ["flatChin", "あご側の平らさ", 0, 0.95, 0.01, ""],
    ["edgePow", "縁の落ち方", 0.3, 3, 0.05, ""],
    ["roundExp", "範囲の角ばり", 2, 6, 0.1, ""],
  ]],
  ["鼻・頬・あご", [
    ["noseX", "鼻 X", 0, (W) => W, 1, ""],
    ["noseY", "鼻 Y", 0, (W, H) => H, 1, ""],
    ["noseH", "鼻の高さ", 0, 0.4, 0.005, ""],
    ["noseSize", "鼻の広がり", 0.04, 0.3, 0.005, ""],
    ["cheekH", "頬の張り", 0, 0.3, 0.005, ""],
    ["cheekX", "頬の位置 横", 0.2, 0.9, 0.01, ""],
    ["cheekY", "頬の位置 縦", -0.2, 0.8, 0.01, ""],
    ["cheekSize", "頬の広がり", 0.1, 0.6, 0.01, ""],
    ["chinH", "あごの出", 0, 0.3, 0.005, ""],
    ["chinY", "あごの位置", 0.4, 1.1, 0.01, ""],
  ]],
  ["待機中の動き", [
    ["lookX", "見渡す範囲 左右", 0, 25, 0.5, "°"],
    ["lookY", "見渡す範囲 上下", 0, 15, 0.5, "°"],
    ["lookEvery", "視線を移す間隔", 0.6, 8, 0.1, "秒"],
    ["lookSpeed", "首の速さ", 1, 12, 0.1, ""],
    ["centerBias", "正面に戻る率", 0, 1, 0.01, ""],
    ["tiltRange", "首かしげの揺れ", 0, 10, 0.1, "°"],
    ["bodyRange", "体の揺れ", 0, 4, 0.05, "°"],
    ["jitter", "細かい揺れ", 0, 3, 0.05, "°"],
  ]],
  ["ゆれの強さ・上限", [
    ["nodAmp", "うなずき", 0, 2, 0.05, "×"],
    ["hairLag", "髪の遅れ", 0, 2, 0.05, "×"],
    ["bangsDepth", "前髪の奥行き", 0, 0.3, 0.005, ""],
    ["backDepth", "後ろ髪の奥行き", 0, 1.2, 0.01, ""],
    ["maxYaw", "左右の上限", 0, 45, 1, "°"],
    ["maxPitch", "上下の上限", 0, 45, 1, "°"],
    ["maxRoll", "傾きの上限", 0, 45, 1, "°"],
  ]],
];

const DEPTH_FRAG = /* glsl */ `
  precision highp float;
  uniform sampler2D uMap;
  uniform float uShowDepth;
  uniform float uIsHead;
  varying vec2 vUv;
  varying float vRigH;
  void main() {
    vec4 c = texture2D(uMap, vUv);
    if (uShowDepth > 0.5 && uIsHead > 0.5) {
      // 奥行き: 青 = 奥 → 黄 = 前 → 赤 = いちばん前
      float v = clamp(vRigH, 0.0, 1.4);
      vec3 k = v < 1.0
        ? mix(vec3(0.1, 0.2, 0.8), vec3(1.0, 0.85, 0.2), v)
        : mix(vec3(1.0, 0.85, 0.2), vec3(0.95, 0.2, 0.2), (v - 1.0) / 0.4);
      c.rgb = mix(c.rgb, k * k, 0.7);
    }
    gl_FragColor = c;
    #include <colorspace_fragment>
  }
`;

const editor = {
  character: null,
  assetRoot: "",
  characterName: "",
  enabled: false,
  frontRole: "body",
  headPath: "",
  params: {},
  preview: { previewYaw: 0, previewPitch: 0, previewRoll: 0, previewBody: 0 },
  toggles: { idle: true, talk: false, guide: true, depth: false, full: false },
  loaded: "",
  snapshot: null,
  layers: null,       // [{ key, image, role, bangs }]
  imageSize: { w: 1, h: 1 },
  loadToken: 0,
  gl: null,
  rafId: 0,
  startMs: 0,
  dragging: null,
  view: { s: 1, cx: 0, cy: 0 },
};

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round(v, step) {
  const digits = step >= 1 ? 1 : Math.min(4, Math.max(0, Math.ceil(-Math.log10(step)) + 1));
  return Number(Number(v).toFixed(digits));
}

function hasCoords() {
  return REQUIRED.every((key) => Number.isFinite(Number(editor.params[key])));
}

function setMessage(text) {
  if (elements.characterHeadRigMessage) elements.characterHeadRigMessage.textContent = text || "";
}

function assetUrl(path) {
  if (!path) return null;
  return encodeURI(path.startsWith("/") ? path : `/assets/${path}`);
}

function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

// ---- 絵の読み込み -------------------------------------------------------------

// 既定の髪型プリセット (無ければ先頭) のベース・前髪・後ろ髪と、開いた目・閉じた口を使う。
function pickLayerItems(character) {
  const list = (key) => character?.[key] || [];
  const byId = (key, id) => list(key).find((item) => item.id === id) || null;
  const hair = (character?.hairstylePresets || []).find((p) => p.isDefault) || (character?.hairstylePresets || [])[0] || null;
  const defaults = character?.defaults || {};
  const base = byId("bases", hair?.baseId) || byId("bases", defaults.baseId) || list("bases")[0] || null;
  const bangs = hair ? byId("bangs", hair.bangsId) : list("bangs")[0] || null;
  const backHair = hair ? byId("backHairs", hair.backHairId) : list("backHairs")[0] || null;
  const eye = list("eyes").find((e) => e.flags?.blinkOpen) || list("eyes")[0] || null;
  const mouth = list("mouths").find((m) => m.flags?.lipClosed) || list("mouths")[0] || null;
  return { backHair, base, eye, mouth, bangs };
}

async function loadLayers() {
  const token = ++editor.loadToken;
  const items = pickLayerItems(editor.character);
  const specs = [
    { key: "backHair", path: items.backHair?.path, role: HEAD_RIG_ROLE.backHair },
    { key: "base", path: items.base?.path, role: HEAD_RIG_ROLE.body },
    { key: "head", path: editor.headPath, role: HEAD_RIG_ROLE.head, bust: editor.headVersion },
    { key: "eye", path: items.eye?.path, role: HEAD_RIG_ROLE.head },
    { key: "mouth", path: items.mouth?.path, role: HEAD_RIG_ROLE.head },
    { key: "bangs", path: items.bangs?.path, role: HEAD_RIG_ROLE.head, bangs: true },
  ];
  // 頭の土台は差し替え直後に同じパスで読み直すので、ブラウザのキャッシュを避ける。
  const images = await Promise.all(specs.map((spec) => {
    const url = assetUrl(spec.path);
    return loadImage(url && spec.bust ? `${url}?v=${spec.bust}` : url);
  }));
  if (token !== editor.loadToken) return;
  editor.layers = specs
    .map((spec, i) => ({ ...spec, image: images[i] }))
    .filter((layer) => layer.image);
  const first = editor.layers.find((layer) => layer.key === "base") || editor.layers[0];
  editor.imageSize = first ? { w: first.image.naturalWidth, h: first.image.naturalHeight } : { w: 1, h: 1 };
  disposeGlScene();
  buildSliders();
  syncInfo();
}

// ---- WebGL ---------------------------------------------------------------------

function disposeGlScene() {
  const gl = editor.gl;
  if (!gl) return;
  for (const entry of gl.meshes || []) {
    gl.scene.remove(entry.mesh);
    entry.mesh.geometry.dispose();
    entry.mesh.material.dispose();
    entry.texture.dispose();
  }
  gl.meshes = null;
}

function ensureGl() {
  const canvas = elements.characterHeadRigGlCanvas;
  if (!canvas || !editor.layers?.length) return null;
  if (!editor.gl) {
    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    } catch (err) {
      console.warn("[head-rig-editor] WebGL を初期化できません", err);
      return null;
    }
    renderer.setClearColor(0x000000, 0);
    editor.gl = { renderer, scene: new THREE.Scene(), camera: new THREE.OrthographicCamera(-1, 1, -1, 1, -10, 10), meshes: null };
  }
  const gl = editor.gl;
  if (!gl.meshes) {
    const { w, h } = editor.imageSize;
    gl.meshes = editor.layers.map((layer, i) => {
      const texture = new THREE.Texture(layer.image);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false; // 本番 (texture-cache.js) と同じ: Y-down カメラと組み合わせる
      texture.needsUpdate = true;
      const material = createCharacterMaterial(texture, null);
      material.fragmentShader = DEPTH_FRAG;
      material.uniforms.uShowDepth = { value: 0 };
      material.uniforms.uIsHead = { value: layer.role === HEAD_RIG_ROLE.head ? 1 : 0 };
      material.userData.rigBangs = !!layer.bangs;
      const detail = layer.role === HEAD_RIG_ROLE.body ? false : "dense";
      const mesh = new THREE.Mesh(createDeformablePlaneGeometry(w, h, detail), material);
      mesh.frustumCulled = false;
      mesh.renderOrder = i;
      gl.scene.add(mesh);
      return { mesh, texture, layer };
    });
  }
  return gl;
}

function stageSize() {
  const stage = elements.characterHeadRigStage;
  return { w: Math.max(1, stage?.clientWidth || 1), h: Math.max(1, stage?.clientHeight || 1) };
}

// 表示範囲 (画像 px)。頭アップは頭の範囲の周り、全身は絵全体。
function updateView() {
  const { w: iw, h: ih } = editor.imageSize;
  const p = editor.params;
  let x0 = 0, y0 = 0, x1 = iw, y1 = ih;
  if (!editor.toggles.full && hasCoords()) {
    const rx = num(p.rx, 100), ry = num(p.ry, 100);
    x0 = num(p.cx, iw / 2) - rx * 2.4;
    x1 = num(p.cx, iw / 2) + rx * 2.4;
    y0 = num(p.cy, ih / 3) - ry * 2.0;
    y1 = Math.max(num(p.neckY, 0), num(p.cy, 0)) + ry * 1.6;
  }
  const { w, h } = stageSize();
  const s = Math.min(w / (x1 - x0), h / (y1 - y0)) * 0.94;
  editor.view = { s, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}

function imgToScreen(x, y) {
  const { w, h } = stageSize();
  const { s, cx, cy } = editor.view;
  return [w / 2 + (x - cx) * s, h / 2 + (y - cy) * s];
}

function screenToImg(sx, sy) {
  const { w, h } = stageSize();
  const { s, cx, cy } = editor.view;
  return [cx + (sx - w / 2) / s, cy + (sy - h / 2) / s];
}

function currentRigSpec() {
  if (!hasCoords()) return null;
  const { w, h } = editor.imageSize;
  return resolveHeadRig({ params: editor.params, frontRole: editor.frontRole }, w, h, 1);
}

// しゃべり模擬: 1.8 秒しゃべって 0.8 秒黙る、をくり返す (決定的)。
function simulatedVoiced(t) {
  const k = t % 2.6;
  return k > 0.8;
}

function renderGl(t) {
  const gl = ensureGl();
  if (!gl) return;
  const { w, h } = stageSize();
  gl.renderer.setPixelRatio(window.devicePixelRatio || 1);
  gl.renderer.setSize(w, h, false);
  updateView();
  const { s, cx, cy } = editor.view;
  const { w: iw, h: ih } = editor.imageSize;
  // 板のローカル座標は絵の中心が原点。
  const lx = cx - iw / 2;
  const ly = cy - ih / 2;
  Object.assign(gl.camera, {
    left: lx - w / (2 * s), right: lx + w / (2 * s), top: ly - h / (2 * s), bottom: ly + h / (2 * s),
  });
  gl.camera.updateProjectionMatrix();
  const rig = currentRigSpec();
  const materials = gl.meshes.map((entry) => entry.mesh.material);
  for (const entry of gl.meshes) {
    applyHeadRigLayer(entry.mesh.material, rig, { role: entry.layer.role });
    entry.mesh.material.uniforms.uShowDepth.value = editor.toggles.depth ? 1 : 0;
  }
  if (rig) {
    const motion = getHeadRigMotion(`editor|${editor.assetRoot}`, editor.params);
    const pose = evaluateHeadRigPose(motion, {
      sceneSec: t,
      voiced: editor.toggles.talk && simulatedVoiced(t),
      cut: {
        yaw: editor.preview.previewYaw,
        pitch: editor.preview.previewPitch,
        roll: editor.preview.previewRoll,
        body: editor.preview.previewBody,
        idle: editor.toggles.idle ? 1 : 0,
        talk: editor.toggles.talk ? 1 : 0,
      },
    });
    applyHeadRigPose(materials, pose);
  }
  gl.renderer.render(gl.scene, gl.camera);
}

// ---- 重ね描き (範囲・支点) ------------------------------------------------------

function drawOverlay() {
  const canvas = elements.characterHeadRigCanvas;
  if (!canvas) return;
  const { w, h } = stageSize();
  const dpr = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!editor.layers?.length) {
    ctx.fillStyle = "rgba(127,127,127,0.9)";
    ctx.font = "14px sans-serif";
    ctx.textAlign = "center";
    ctx.fillText("絵を読み込めませんでした", w / 2, h / 2);
    return;
  }
  if (!editor.toggles.guide || !hasCoords()) return;
  const p = editor.params;
  const tilt = (num(p.tilt, 0) * Math.PI) / 180;
  const rot = (x, y) => [Math.cos(tilt) * x - Math.sin(tilt) * y, Math.sin(tilt) * x + Math.cos(tilt) * y];
  const toS = (lx, ly) => {
    const [ox, oy] = rot(lx * p.rx, ly * p.ry);
    return imgToScreen(p.cx + ox, p.cy + oy);
  };
  const superellipse = (scale) => {
    const e = num(p.roundExp, 3);
    ctx.beginPath();
    for (let i = 0; i <= 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      const c = Math.cos(a), si = Math.sin(a);
      const x = Math.sign(c) * Math.abs(c) ** (2 / e) * scale;
      const y = Math.sign(si) * Math.abs(si) ** (2 / e) * scale;
      const [sx, sy] = toS(x, y);
      if (i === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
    ctx.stroke();
  };
  ctx.lineWidth = 2;
  ctx.strokeStyle = "#d9792b";
  superellipse(1);
  ctx.setLineDash([5, 5]);
  ctx.lineWidth = 1;
  superellipse(num(p.falloff, 1.6));
  ctx.setLineDash([]);
  // 平らな範囲 (おでこ側 / あご側で別)
  ctx.strokeStyle = "rgba(255, 211, 110, 0.85)";
  ctx.beginPath();
  const fx = num(p.flatX, 0.5), ft = num(p.flatTop, 0.45), fc = num(p.flatChin, 0.35);
  [[-fx, -ft], [fx, -ft], [fx, fc], [-fx, fc], [-fx, -ft]].forEach(([x, y], i) => {
    const [sx, sy] = toS(x, y);
    if (i === 0) ctx.moveTo(sx, sy);
    else ctx.lineTo(sx, sy);
  });
  ctx.stroke();
  const dot = (x, y, r, color) => {
    const [sx, sy] = imgToScreen(x, y);
    ctx.beginPath();
    ctx.arc(sx, sy, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "rgba(0,0,0,0.6)";
    ctx.stroke();
  };
  for (const handle of handles()) dot(handle.x, handle.y, handle.r, handle.color);
}

function handles() {
  const p = editor.params;
  if (!hasCoords()) return [];
  const list = [
    { id: "center", x: p.cx, y: p.cy, r: 5, color: "#d9792b" },
    { id: "neck", x: p.neckX, y: p.neckY, r: 7, color: "#d9792b" },
    { id: "nose", x: num(p.noseX, p.cx), y: num(p.noseY, p.cy), r: 4.5, color: "#ffd36e" },
  ];
  if (Number.isFinite(Number(p.hipY))) list.push({ id: "hip", x: p.neckX, y: p.hipY, r: 6, color: "#ffffff" });
  return list;
}

// ---- ループ ----------------------------------------------------------------------

function frame(ms) {
  if (!elements.characterHeadRigDialog?.open) {
    editor.rafId = 0;
    return;
  }
  const t = (ms - editor.startMs) / 1000;
  renderGl(Math.max(0, t));
  drawOverlay();
  editor.rafId = requestAnimationFrame(frame);
}

function startLoop() {
  if (editor.rafId) return;
  editor.startMs = performance.now();
  editor.rafId = requestAnimationFrame(frame);
}

function stopLoop() {
  if (editor.rafId) cancelAnimationFrame(editor.rafId);
  editor.rafId = 0;
}

// ---- スライダー ----------------------------------------------------------------

function sliderValue(key) {
  if (key in editor.preview) return editor.preview[key];
  if (key in editor.params) return num(editor.params[key], 0);
  return SHAPE_DEFAULTS[key] ?? 0;
}

function formatValue(v, unit) {
  const text = Math.abs(v) < 10 && v % 1 ? Number(v).toFixed(2) : String(Math.round(v * 10) / 10);
  return text + unit;
}

function buildSliders() {
  const box = elements.characterHeadRigSliders;
  if (!box) return;
  const { w, h } = editor.imageSize;
  box.textContent = "";
  for (const [title, rows] of SLIDER_GROUPS) {
    const heading = document.createElement("h4");
    heading.textContent = title;
    box.append(heading);
    for (const [key, label, min, max, step, unit] of rows) {
      const row = document.createElement("div");
      row.className = "character-head-rig-row";
      const id = `characterHeadRigSlider_${key}`;
      const lab = document.createElement("label");
      lab.htmlFor = id;
      lab.textContent = label;
      const input = document.createElement("input");
      input.type = "range";
      input.id = id;
      input.min = String(typeof min === "function" ? min(w, h) : min);
      input.max = String(typeof max === "function" ? Math.round(max(w, h)) : max);
      input.step = String(step);
      input.dataset.key = key;
      input.dataset.unit = unit;
      const out = document.createElement("output");
      out.htmlFor = id;
      row.append(lab, input, out);
      box.append(row);
      input.addEventListener("input", () => {
        const v = Number(input.value);
        if (key in editor.preview) editor.preview[key] = v;
        else editor.params[key] = round(v, step);
        out.textContent = formatValue(v, unit);
        updateSummary();
      });
    }
  }
  syncSliders();
}

function syncSliders() {
  for (const input of elements.characterHeadRigSliders?.querySelectorAll("input[type=range]") || []) {
    const key = input.dataset.key;
    const v = sliderValue(key);
    input.value = String(v);
    const out = input.nextElementSibling;
    if (out) out.textContent = formatValue(v, input.dataset.unit || "");
    // 座標が未推定のときは座標系のスライダーを使えないようにする。
    input.disabled = COORD_KEYS.includes(key) && !hasCoords();
  }
}

function syncInfo() {
  if (elements.characterHeadRigEnabled) elements.characterHeadRigEnabled.checked = editor.enabled;
  if (elements.characterHeadRigFrontRole) elements.characterHeadRigFrontRole.value = editor.frontRole;
  if (elements.characterHeadRigHeadInfo) {
    elements.characterHeadRigHeadInfo.textContent = editor.headPath
      ? `頭の土台: ${editor.headPath.split("/").pop()}`
      : "頭の土台: 未設定 — PSD 取り込みで「頭部リグの頭」を指定するか、画像を選んでください。ベースは首から下だけにしてください。";
  }
  for (const button of elements.characterHeadRigToggleButtons || []) {
    button.setAttribute("aria-pressed", editor.toggles[button.dataset.headRigToggle] ? "true" : "false");
  }
  if (!editor.headPath) setMessage("頭の土台画像が無いと頭部リグは働きません（従来どおりの表示になります）。");
  else if (!hasCoords()) setMessage("頭の範囲と支点がまだありません。「範囲と支点を推定」を押してください。");
  else setMessage("");
}

// ---- 概要 (キャラ詳細ダイアログ) --------------------------------------------------

function updateSummary() {
  const el = elements.characterHeadRigSummary;
  if (!el) return;
  if (!editor.headPath && !editor.enabled) {
    el.textContent = "未設定（頭と首から下を分けた素材で使えます）";
  } else {
    const parts = [editor.enabled ? "有効" : "無効"];
    parts.push(editor.headPath ? "頭の土台あり" : "頭の土台なし");
    if (!hasCoords()) parts.push("範囲と支点が未設定");
    parts.push(`前面 = ${editor.frontRole === "head" ? "頭" : "体"}`);
    el.textContent = parts.join(" / ");
  }
  if (JSON.stringify(collectCharacterHeadRig()) !== editor.loaded) {
    const dirty = document.createElement("span");
    dirty.className = "is-dirty";
    dirty.textContent = "（未保存の変更あり）";
    el.append(" ", dirty);
  }
}

// ---- 操作 ------------------------------------------------------------------------

function pointerPos(event) {
  const rect = elements.characterHeadRigCanvas.getBoundingClientRect();
  return [event.clientX - rect.left, event.clientY - rect.top];
}

function onPointerDown(event) {
  if (!editor.toggles.guide) return;
  const [px, py] = pointerPos(event);
  let best = null;
  for (const handle of handles()) {
    const [sx, sy] = imgToScreen(handle.x, handle.y);
    const d = Math.hypot(sx - px, sy - py);
    if (d <= handle.r + 8 && (!best || d < best.d)) best = { id: handle.id, d };
  }
  if (!best) return;
  editor.dragging = { id: best.id, view: { ...editor.view } };
  elements.characterHeadRigCanvas.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function onPointerMove(event) {
  const drag = editor.dragging;
  if (!drag) return;
  // ドラッグ中は表示範囲を固定する (頭の位置を動かすと頭アップの枠が追いかけて点が逃げるため)。
  editor.view = drag.view;
  const [px, py] = pointerPos(event);
  const { w, h } = stageSize();
  const { s, cx, cy } = drag.view;
  const x = round(cx + (px - w / 2) / s, 1);
  const y = round(cy + (py - h / 2) / s, 1);
  const p = editor.params;
  if (drag.id === "center") {
    const dx = x - p.cx, dy = y - p.cy;
    p.cx = x;
    p.cy = y;
    if (Number.isFinite(Number(p.noseX))) p.noseX = round(p.noseX + dx, 1);
    if (Number.isFinite(Number(p.noseY))) p.noseY = round(p.noseY + dy, 1);
  } else if (drag.id === "neck") {
    p.neckX = x;
    p.neckY = y;
  } else if (drag.id === "nose") {
    p.noseX = x;
    p.noseY = y;
  } else if (drag.id === "hip") {
    p.hipY = y;
  }
  syncSliders();
  updateSummary();
}

function onPointerUp() {
  editor.dragging = null;
}

async function estimateParams({ silent = false } = {}) {
  if (!editor.assetRoot) return;
  try {
    const response = await fetch("/api/characters/head-rig/estimate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetRoot: editor.assetRoot }),
    });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
    const result = await response.json();
    const estimated = result.params || {};
    for (const key of [...COORD_KEYS, "tilt", "hairSpan"]) {
      if (Number.isFinite(Number(estimated[key]))) editor.params[key] = Number(estimated[key]);
    }
    syncSliders();
    syncInfo();
    updateSummary();
    if (!silent) setMessage("頭の範囲・支点・かしげを推定しました。絵に合わせて点やスライダーで調整してください。");
  } catch (err) {
    if (!silent) setMessage(`推定できませんでした: ${err.message || err}`);
  }
}

async function uploadHeadImage(file) {
  if (!file || !editor.assetRoot) return;
  const form = new FormData();
  form.append("asset_root", editor.assetRoot);
  form.append("file", file);
  try {
    const response = await fetch("/api/characters/head-rig/head-image", { method: "POST", body: form });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).detail || response.statusText);
    const result = await response.json();
    const rig = result.headRig || {};
    editor.headPath = rig.head?.path || "";
    // 画像を変えたら座標は推定し直した値を使う (他のパラメータは編集中の値のまま)。
    for (const key of [...COORD_KEYS, "tilt"]) {
      if (Number.isFinite(Number(rig.params?.[key])) && !Number.isFinite(Number(editor.params[key]))) {
        editor.params[key] = Number(rig.params[key]);
      }
    }
    if (!editor.enabled) editor.enabled = true;
    // 画像は保存済み。キャッシュを避けるため URL を変えて読み直す。
    editor.headVersion = Date.now();
    await loadLayers();
    updateSummary();
    showToast("頭の土台画像を保存しました。キャラ詳細の「保存」で頭部リグの設定を確定してください");
  } catch (err) {
    setMessage(`画像を保存できませんでした: ${err.message || err}`);
  }
}

function resetShape() {
  for (const [key, value] of Object.entries(SHAPE_DEFAULTS)) {
    if (key === "tilt" || key === "hairSpan") continue;
    editor.params[key] = value;
  }
  syncSliders();
  updateSummary();
}

async function copyJson() {
  const text = JSON.stringify({ enabled: editor.enabled, frontRole: editor.frontRole, params: editor.params }, null, 2);
  try {
    await navigator.clipboard.writeText(text);
    setMessage("設定を JSON でコピーしました。");
  } catch {
    setMessage(text);
  }
}

function pasteJson() {
  const text = window.prompt("頭部リグの JSON を貼り付けてください（{\"params\": {...}} か、params そのもの）");
  if (!text) return;
  try {
    const data = JSON.parse(text);
    const params = data && typeof data.params === "object" ? data.params : data;
    if (!params || typeof params !== "object") throw new Error("params がありません");
    for (const [key, value] of Object.entries(params)) {
      if (key in SHAPE_DEFAULTS || COORD_KEYS.includes(key)) {
        if (Number.isFinite(Number(value))) editor.params[key] = Number(value);
      }
    }
    if (typeof data.enabled === "boolean") editor.enabled = data.enabled;
    if (data.frontRole === "head" || data.frontRole === "body") editor.frontRole = data.frontRole;
    syncSliders();
    syncInfo();
    updateSummary();
    setMessage("JSON を読み込みました。");
  } catch (err) {
    setMessage(`JSON を読めませんでした: ${err.message || err}`);
  }
}

// ---- ダイアログの開閉 -------------------------------------------------------------

function cloneState() {
  return { enabled: editor.enabled, frontRole: editor.frontRole, params: { ...editor.params } };
}

function openDialog() {
  const dialog = elements.characterHeadRigDialog;
  if (!dialog || !editor.character) return;
  editor.snapshot = cloneState();
  if (elements.characterHeadRigHeading) {
    elements.characterHeadRigHeading.textContent = editor.characterName
      ? `${editor.characterName} の頭部リグ`
      : "頭部リグ";
  }
  syncInfo();
  syncSliders();
  dialog.showModal();
  startLoop();
  // 頭の土台はあるのに範囲・支点が無ければ、最初に一度だけ推定する。
  if (editor.headPath && !hasCoords()) estimateParams({ silent: true });
}

function closeDialog({ apply }) {
  stopLoop();
  if (!apply && editor.snapshot) {
    editor.enabled = editor.snapshot.enabled;
    editor.frontRole = editor.snapshot.frontRole;
    editor.params = editor.snapshot.params;
  }
  editor.snapshot = null;
  editor.dragging = null;
  if (elements.characterHeadRigDialog?.open) elements.characterHeadRigDialog.close();
  updateSummary();
}

function bindEvents() {
  const canvas = elements.characterHeadRigCanvas;
  if (!canvas || canvas.dataset.bound === "1") return;
  canvas.dataset.bound = "1";
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  for (const button of elements.characterHeadRigToggleButtons || []) {
    button.addEventListener("click", () => {
      const key = button.dataset.headRigToggle;
      editor.toggles[key] = !editor.toggles[key];
      syncInfo();
    });
  }
  elements.characterHeadRigEnabled?.addEventListener("change", () => {
    editor.enabled = !!elements.characterHeadRigEnabled.checked;
    updateSummary();
  });
  elements.characterHeadRigFrontRole?.addEventListener("change", () => {
    editor.frontRole = elements.characterHeadRigFrontRole.value === "head" ? "head" : "body";
    updateSummary();
  });
  elements.characterHeadRigHeadFileButton?.addEventListener("click", () => elements.characterHeadRigHeadFile?.click());
  elements.characterHeadRigHeadFile?.addEventListener("change", () => {
    const file = elements.characterHeadRigHeadFile.files?.[0];
    elements.characterHeadRigHeadFile.value = "";
    uploadHeadImage(file);
  });
  elements.characterHeadRigEstimateButton?.addEventListener("click", () => estimateParams());
  elements.characterHeadRigResetButton?.addEventListener("click", resetShape);
  elements.characterHeadRigCopyButton?.addEventListener("click", copyJson);
  elements.characterHeadRigPasteButton?.addEventListener("click", pasteJson);
  elements.openCharacterHeadRigButton?.addEventListener("click", openDialog);
  elements.applyCharacterHeadRigButton?.addEventListener("click", () => closeDialog({ apply: true }));
  elements.cancelCharacterHeadRigButton?.addEventListener("click", () => closeDialog({ apply: false }));
  elements.characterHeadRigDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDialog({ apply: false });
  });
  elements.characterManagerDialog?.addEventListener("close", () => {
    if (elements.characterHeadRigDialog?.open) closeDialog({ apply: false });
  });
}

// ---- 公開 API --------------------------------------------------------------------

export function loadCharacterHeadRigEditor(character) {
  bindEvents();
  stopLoop();
  const rig = character?.headRig || {};
  editor.character = character || null;
  editor.assetRoot = character?.assetRoot || "";
  editor.characterName = character?.name || character?.id || "";
  editor.enabled = !!rig.enabled;
  editor.frontRole = rig.frontRole === "head" ? "head" : "body";
  editor.headPath = rig.head?.path || "";
  editor.params = { ...SHAPE_DEFAULTS, ...(rig.params || {}) };
  editor.hadRig = !!(rig.enabled || rig.head || rig.params);
  editor.loaded = JSON.stringify(collectCharacterHeadRig());
  editor.layers = null;
  disposeGlScene();
  if (elements.openCharacterHeadRigButton) elements.openCharacterHeadRigButton.disabled = !character;
  updateSummary();
  if (character) loadLayers();
}

// 保存用。頭部リグを一度も設定していないキャラは null (= 保存しない)。頭の土台のパスはサーバ側が持つ。
export function collectCharacterHeadRig() {
  if (!editor.hadRig && !editor.enabled && !editor.headPath) return null;
  const params = {};
  for (const [key, value] of Object.entries(editor.params)) {
    if (Number.isFinite(Number(value))) params[key] = Number(value);
  }
  return { enabled: editor.enabled, frontRole: editor.frontRole, params };
}
