// =============================================================================
// renderer/texture-cache.js
//
// URL → Promise<THREE.Texture> の参照カウント付きキャッシュ。
//
// 参照が 0 になってもすぐには捨てず、RETAIN_BUDGET_BYTES まで古い順に残す。キャラの板は
// サーバが中身のハッシュで名付ける (plate_<key>.png) ので、ポーズが A → B → A と戻るカットでは
// 同じ URL がまた来る。毎回捨てると、そのたびにデコードと GPU 転送で再生が止まる。
//
// プレビューでは板のデコードを別スレッド (createImageBitmap) で済ませる。<img> のまま渡すと、
// 最初に描く瞬間に texSubImage2D の中で同期デコードが走る (1950×3000 で 1 枚 約 30ms)。
// 書き出しは従来どおり <img> を渡す。どちらも画素は同じ (原寸・色変換なし・straight alpha)。
// =============================================================================
import * as THREE from "three";
import { getRenderer, isPreserveDrawingBuffer } from "./core.js";

const RETAIN_BUDGET_BYTES = 384 * 1024 * 1024;

const cache = new Map();    // url -> Promise<THREE.Texture | null>
const refCounts = new Map(); // url -> number (0 = 使っていないが残してある)
const idle = new Map();     // url -> bytes (参照 0 のもの。挿入順 = 古い順)
let idleBytes = 0;

const loader = new THREE.TextureLoader();

function configure(texture) {
  // sRGB 入力 (PNG/WebP は基本 sRGB)。
  texture.colorSpace = THREE.SRGBColorSpace;
  // Y 軸を flip しないことで、Camera を Y-down (top=0,bottom=H) に揃える。
  texture.flipY = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function loadViaImage(url) {
  return new Promise((resolve) => {
    loader.load(url, (texture) => resolve(configure(texture)), undefined, (error) => {
      console.warn("[renderer] texture load failed", url, error);
      // 失敗しても reject しない。null を返してプレビューを継続する。
      resolve(null);
    });
  });
}

// 別スレッドでデコードした ImageBitmap を GPU 転送に使い、転送が済んだら <img> に差し替える。
// (ImageBitmap は展開済みの画素を抱え続けるので手放す。<img> は、キャラの絵を読む処理
// (texturePixelSource) と、別 renderer = 書き出しへの再転送のために残す。)
async function loadViaBitmap(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const objectUrl = URL.createObjectURL(blob);
  try {
    const image = new Image();
    const loaded = new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("image load failed"));
    });
    image.src = objectUrl;
    const [bitmap] = await Promise.all([
      createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" }),
      loaded,
    ]);
    const texture = configure(new THREE.Texture(bitmap));
    texture.userData.pixelSource = image;
    const releaseBitmap = () => {
      if (texture.image !== bitmap) return;
      texture.image = image;
      bitmap.close();
    };
    texture.onUpdate = releaseBitmap;
    texture.addEventListener("dispose", releaseBitmap);
    return texture;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// キャラの絵の画素を 2D canvas で読む処理 (光の粒・雷の輪郭) に渡す画像。必ずこれを使うこと。
// ImageBitmap と <img> は drawImage で縮めたときの補間が違い、texture.image を直接読むと
// 粒や雷の位置が書き出しとずれる。
export function texturePixelSource(texture) {
  return texture?.userData?.pixelSource || texture?.image || null;
}

function load(url) {
  const isPlate = /^\/project-cache\/.*\/plate_[0-9a-f]+\.png$/.test(url);
  if (!isPlate || !isPreserveDrawingBuffer() || typeof createImageBitmap !== "function") {
    return loadViaImage(url);
  }
  return loadViaBitmap(url).catch(() => loadViaImage(url));
}

export function loadTexture(url) {
  if (!url) return Promise.resolve(null);
  if (cache.has(url)) {
    refCounts.set(url, (refCounts.get(url) || 0) + 1);
    dropIdle(url);
    return cache.get(url);
  }
  const promise = load(url);
  cache.set(url, promise);
  refCounts.set(url, 1);
  return promise;
}

function dropIdle(url) {
  idleBytes -= idle.get(url) || 0;
  idle.delete(url);
}

function evict(url) {
  const promise = cache.get(url);
  dropIdle(url);
  cache.delete(url);
  refCounts.delete(url);
  promise?.then((tex) => tex?.dispose()).catch(() => {});
}

export function releaseTexture(url) {
  if (!url || !cache.has(url)) return;
  const next = Math.max(0, (refCounts.get(url) || 0) - 1);
  refCounts.set(url, next);
  if (next > 0) return;
  const promise = cache.get(url);
  promise.then((tex) => {
    // 待っている間に再び使われた / 捨てられたなら何もしない。
    if (cache.get(url) !== promise || refCounts.get(url) !== 0) return;
    // 読み込みに失敗したものは残さない (次の要求で取り直す)。
    if (!tex) { evict(url); return; }
    dropIdle(url);
    const image = tex.image;
    const bytes = (image?.naturalWidth || image?.width || 0) * (image?.naturalHeight || image?.height || 0) * 4;
    idle.set(url, bytes);
    idleBytes += bytes;
    while (idleBytes > RETAIN_BUDGET_BYTES && idle.size > 0) evict(idle.keys().next().value);
  }).catch(() => {});
}

// 使っていないテクスチャをすべて捨てる (プロジェクト切替・書き出し開始時)。
export function clearIdleTextures() {
  for (const url of [...idle.keys()]) evict(url);
}

let warmQueue = Promise.resolve();

// まだ GPU に載っていないテクスチャを 1 コマに 1 枚ずつ載せる。カットが切り替わった最初の描画や、
// 初めてのまばたき・口形で転送が固まって走り、再生が止まるのを防ぐ。
export function warmTextures(urls) {
  const targets = [...new Set(urls || [])];
  warmQueue = warmQueue.then(async () => {
    for (const url of targets) {
      const texture = await cache.get(url);
      // 待っている間に使われなくなったものは載せない。
      if (!texture || !(refCounts.get(url) > 0)) continue;
      const renderer = getRenderer();
      if (!renderer || !isPreserveDrawingBuffer()) return; // 書き出し中は触らない
      if (renderer.properties.get(texture).__version === texture.version) continue;
      renderer.initTexture(texture);
      await new Promise((resolve) => {
        // 裏に回ったタブでは rAF が止まるので、時間でも進める。
        const timer = setTimeout(resolve, 200);
        requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
      });
    }
  }).catch((error) => console.warn("[renderer] texture warm failed", error));
  return warmQueue;
}
