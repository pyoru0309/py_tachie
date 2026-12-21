// =============================================================================
// visualizers/endroll.js
//
// エンドロール GL プラグイン。記法・レイアウト・時間は endroll-core.js (純ロジック)。
//
// 長いクレジットを毎フレーム描き直さないよう、行の束 (タイル) ごとに 1 回だけ canvas に
// 描いて板に貼り、板を動かす。画面の近くに来たタイルだけ描き、離れたら捨てる。
// 位置は時刻だけで決まるので、プレビューのシークも書き出しも同じ絵になる。
// =============================================================================

import { numParam, clamp, hexToRgba, hexToColor } from "/static/js/visualizers/_kit.js";
import {
  parseCredits, splitPages, layoutCredits, scrollTimeline, pageAt, packTiles,
} from "/static/js/visualizers/endroll-core.js";

const FONT_WAIT_MS = 3000;
const IMAGE_WAIT_MS = 4000;
const PAD = 40; // タイルの外周の余白 (影がはみ出す分)
const PRELOAD_PX = 300;

function withDeadline(promise, ms) {
  return Promise.race([promise.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
}

function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0 ? img : null);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function normalizeParams(raw) {
  const p = raw || {};
  const hex = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v) : fallback);
  return {
    credits: String(p.credits ?? ""),
    mode: p.mode === "pages" ? "pages" : "scroll",
    timing: p.timing === "speed" ? "speed" : "fit",
    speed: clamp(numParam(p.speed, 120), 1, 5000),
    startSec: Math.max(0, numParam(p.startSec, 0)),
    durationSec: Math.max(0, numParam(p.durationSec, 0)),
    ending: p.ending === "scroll_out" ? "scroll_out" : "stop_last",
    holdSec: Math.max(0, numParam(p.holdSec, 3)),
    fadeSec: Math.max(0, numParam(p.fadeSec, 0.8)),
    sizes: {
      large: clamp(numParam(p.sizeLarge, 88), 8, 400),
      medium: clamp(numParam(p.sizeMedium, 54), 8, 400),
      small: clamp(numParam(p.sizeSmall, 36), 8, 400),
    },
    lineSpacing: clamp(numParam(p.lineSpacing, 1.6), 0.8, 6),
    pairStyle: p.pairStyle === "leader" ? "leader" : "center",
    pairGap: clamp(numParam(p.pairGap, 70), 0, 1200),
    gridColumns: Math.round(clamp(numParam(p.gridColumns, 3), 1, 12)),
    centerX: numParam(p.centerX, 960),
    contentWidth: clamp(numParam(p.contentWidth, 1300), 100, 1920),
    textColor: hex(p.textColor, "#ffffff"),
    roleColor: hex(p.roleColor, "#c9d2e3"),
    accentColor: hex(p.accentColor, "#ffd68a"),
    shadow: clamp(numParam(p.shadow, 0.5), 0, 1),
    edgeFade: clamp(numParam(p.edgeFade, 120), 0, 540),
    backdropColor: hex(p.backdropColor, "#000000"),
    backdropOpacity: clamp(numParam(p.backdropOpacity, 0.6), 0, 1),
  };
}

export async function createVisualizerLayer(ctx) {
  const { THREE, width = 1920, height = 1080 } = ctx;
  const p = normalizeParams(ctx.params);
  const resolve = typeof ctx.fontResolver === "function"
    ? (w) => ctx.fontResolver(String(ctx.params?.fontFamily || ctx.defaultFontId || "line_seed_jp"), w)
    : () => ({ family: "sans-serif", weight: "400" });
  const face = resolve(String(ctx.params?.fontWeight || "regular"));
  const fontOf = (size) => `${face.weight || "400"} ${Math.round(size * 10) / 10}px ${face.family || "sans-serif"}`;
  if (typeof document !== "undefined" && document.fonts?.load) {
    // Google Fonts は文字集合ごとに分割配信されるので、実際に使う文字で読み込む。
    await withDeadline(document.fonts.load(fontOf(p.sizes.small), p.credits || "あ"), FONT_WAIT_MS);
  }
  const images = new Map();
  await withDeadline(Promise.all(
    Object.entries(ctx.staticData?.images || {}).map(async ([name, url]) => {
      const img = await loadImage(url);
      if (img) images.set(name, img);
    }),
  ), IMAGE_WAIT_MS);

  // ---- レイアウト ----
  const measureCtx = document.createElement("canvas").getContext("2d");
  const measure = (text, size) => {
    measureCtx.font = fontOf(size);
    return measureCtx.measureText(text).width;
  };
  const imageSize = (file) => {
    const img = images.get(file);
    return img ? { w: img.naturalWidth, h: img.naturalHeight } : null;
  };
  const rows = parseCredits(p.credits);
  const layout = (r, extra) => layoutCredits(r, p, measure, imageSize, extra);
  const total = p.durationSec > 0
    ? p.durationSec
    : Math.max(0.1, (Number(ctx.sceneTotalSec) || 0) - p.startSec);
  let sections; // 1 枚ずつの内容 (scroll は 1 つ、pages はページ数)
  let timeline = null;
  if (p.mode === "pages") {
    sections = splitPages(rows).map((page) => {
      const l = layout(page);
      const scale = Math.min(1, (height - 100) / Math.max(1, l.height));
      return { layout: l, scale, y: Math.round((height - l.height * scale) / 2) };
    });
  } else {
    const flow = rows.filter((row) => row.type !== "page");
    let l = layout(flow);
    if (p.ending === "stop_last") {
      // 最後のまとまりが中央で止まったとき、前の行が画面に残らないだけ空ける。
      l = layout(flow, { minLastGap: Math.max(0, (height - l.lastBlock.height) / 2 + 10) });
    }
    sections = flow.length ? [{ layout: l, scale: 1, y: height }] : [];
    timeline = scrollTimeline({
      height: l.height, lastBlock: l.lastBlock, viewHeight: height, durationSec: total,
      timing: p.timing, speed: p.speed, ending: p.ending, holdSec: p.holdSec, fadeSec: p.fadeSec,
    });
  }

  // ---- 板 ----
  const root = new THREE.Object3D();
  const disposables = [];
  const makeTexture = (canvas) => {
    const t = new THREE.CanvasTexture(canvas);
    t.colorSpace = THREE.SRGBColorSpace;
    t.flipY = false;
    t.minFilter = THREE.LinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = false;
    return t;
  };
  const baseMaterial = {
    transparent: true, depthTest: false, depthWrite: false, toneMapped: false,
    side: THREE.DoubleSide, forceSinglePass: true,
  };
  let backdrop = null;
  if (p.backdropOpacity > 0) {
    const geom = new THREE.PlaneGeometry(width, height);
    const mat = new THREE.MeshBasicMaterial({
      ...baseMaterial, color: hexToColor(THREE, p.backdropColor), opacity: p.backdropOpacity,
    });
    backdrop = new THREE.Mesh(geom, mat);
    backdrop.position.set(width / 2, height / 2, 0);
    backdrop.frustumCulled = false;
    root.add(backdrop);
    disposables.push(geom, mat);
  }
  const blankCanvas = document.createElement("canvas");
  blankCanvas.width = blankCanvas.height = 1;
  const blank = makeTexture(blankCanvas);
  disposables.push(blank);

  // 画面の上下の端で薄くする。板ごとではなく画面上の y で決めるのでシェーダで掛ける。
  const fadePx = p.mode === "scroll" ? p.edgeFade : 0;
  const patchShader = (shader) => {
    shader.uniforms.uEdgeFade = { value: fadePx };
    shader.uniforms.uViewHeight = { value: height };
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nvarying float vScreenY;")
      .replace("#include <project_vertex>",
        "#include <project_vertex>\nvScreenY = (modelMatrix * vec4(transformed, 1.0)).y;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>",
        "#include <common>\nvarying float vScreenY;\nuniform float uEdgeFade;\nuniform float uViewHeight;")
      .replace("#include <map_fragment>",
        "#include <map_fragment>\nif (uEdgeFade > 0.0) diffuseColor.a *= "
        + "smoothstep(0.0, uEdgeFade, vScreenY) * smoothstep(0.0, uEdgeFade, uViewHeight - vScreenY);");
  };

  const tileW = Math.ceil(p.contentWidth) + PAD * 2;
  for (const section of sections) {
    section.node = new THREE.Object3D();
    section.node.position.set(p.centerX, section.y, 0);
    section.node.scale.set(section.scale, section.scale, 1);
    section.node.visible = false;
    root.add(section.node);
    section.tiles = packTiles(section.layout.items).map((tile) => {
      const h = Math.ceil(tile.h) + PAD * 2;
      const geom = new THREE.PlaneGeometry(tileW, h);
      const mat = new THREE.MeshBasicMaterial({ ...baseMaterial, map: blank });
      mat.onBeforeCompile = patchShader;
      mat.customProgramCacheKey = () => "endroll-edge-fade";
      const mesh = new THREE.Mesh(geom, mat);
      mesh.position.set(0, tile.y - PAD + h / 2, 0);
      mesh.frustumCulled = false;
      section.node.add(mesh);
      disposables.push(geom, mat);
      return { ...tile, pxH: h, mesh, mat, texture: null };
    });
  }

  const colorOf = (kind) => (kind === "role" ? p.roleColor : kind === "heading" ? p.accentColor : p.textColor);

  function drawTile(tile) {
    const canvas = document.createElement("canvas");
    canvas.width = tileW;
    canvas.height = tile.pxH;
    const c = canvas.getContext("2d");
    c.translate(tileW / 2, PAD - tile.y);
    c.textBaseline = "middle";
    if (p.shadow > 0) {
      c.shadowColor = `rgba(0,0,0,${p.shadow})`;
      c.shadowBlur = 10;
      c.shadowOffsetY = 2;
    }
    for (const item of tile.items) {
      for (const t of item.texts) {
        c.font = fontOf(t.size);
        c.textAlign = t.align;
        c.fillStyle = colorOf(t.kind);
        c.globalAlpha = t.kind === "note" ? 0.85 : 1;
        c.fillText(t.text, t.x, t.y);
      }
      c.globalAlpha = 1;
      if (item.leader) {
        const { x0, x1, y } = item.leader;
        c.fillStyle = hexToRgba(p.roleColor, 0.85);
        const step = p.sizes.small * 0.42;
        // 右端からそろえて打つと、行ごとの点の縦位置がそろう。
        for (let x = Math.floor(x1 / step) * step; x >= x0; x -= step) {
          c.beginPath();
          c.arc(x, y, Math.max(1.2, p.sizes.small * 0.06), 0, Math.PI * 2);
          c.fill();
        }
      }
      if (item.rule) {
        c.fillStyle = hexToRgba(p.accentColor, 0.8);
        c.fillRect(-item.rule.width / 2, item.rule.y - 1, item.rule.width, 2);
      }
      if (item.image) {
        const { file, y, w, h } = item.image;
        const img = images.get(file);
        c.save();
        c.shadowColor = "transparent";
        if (img) c.drawImage(img, -w / 2, y, w, h);
        c.restore();
      }
    }
    tile.texture = makeTexture(canvas);
    tile.mat.map = tile.texture;
  }

  function releaseTile(tile) {
    if (!tile.texture) return;
    tile.mat.map = blank;
    tile.texture.dispose();
    tile.texture = null;
  }

  function showSection(section, y, alpha) {
    section.node.visible = alpha > 0;
    section.node.position.y = y;
    for (const tile of section.tiles) {
      const top = y + (tile.y - PAD) * section.scale;
      const bottom = top + tile.pxH * section.scale;
      const near = alpha > 0 && bottom > -PRELOAD_PX && top < height + PRELOAD_PX;
      if (near && !tile.texture) drawTile(tile);
      else if (!near) releaseTile(tile);
      tile.mesh.visible = near && bottom > 0 && top < height;
      tile.mat.opacity = alpha;
    }
  }

  const cutStart = Number(ctx.cutStartSec) || 0;
  function update(frameState) {
    const sec = Number.isFinite(Number(frameState?.sceneSec))
      ? Number(frameState.sceneSec)
      : cutStart + (Number(frameState?.elapsedSec) || 0);
    const t = sec - p.startSec;
    if (backdrop) {
      // 下地は始まりでふわっと出す。終わりは残す (最後に背景が急に明るく戻らないように)。
      const inAlpha = p.startSec > 0 && p.fadeSec > 0 ? clamp(t / p.fadeSec, 0, 1) : t >= 0 ? 1 : 0;
      backdrop.material.opacity = p.backdropOpacity * inAlpha;
      backdrop.visible = inAlpha > 0;
    }
    if (timeline) {
      const { y, alpha } = timeline.at(t);
      if (sections[0]) showSection(sections[0], y, alpha);
    } else {
      const { index, alpha } = pageAt(t, sections.length, total, p.fadeSec);
      sections.forEach((s, i) => showSection(s, s.y, i === index ? alpha : 0));
    }
  }
  update({ sceneSec: cutStart });

  return {
    object3D: root,
    screenFixed: true, // 画面 UI。ケンバーンズに付いて動かない
    update,
    dispose() {
      for (const s of sections) for (const tile of s.tiles) releaseTile(tile);
      for (const d of disposables) d.dispose();
    },
  };
}
