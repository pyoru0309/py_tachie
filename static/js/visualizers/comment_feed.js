// =============================================================================
// visualizers/comment_feed.js
//
// 疑似コメント欄 GL プラグイン (VTuber 配信風に視聴者コメントが下から上へ流れる)。
// 到着列・積み上げ位置は comment-feed-core.js (純ロジック) が時刻だけから求める。
// ここは「欄の大きさの canvas に描いて CanvasTexture で貼る」だけ。
//
// - 時刻はタイムラインのルーラーと同じ絶対時刻 (ctx.timelineOffsetSec + sceneSec)。
// - 見た目が変わらないフレーム (到着アニメ無し・新着無し) は再描画も upload もしない。
// - カラー絵文字: font stack の汎用 family の手前にカラー絵文字フォントを挟む。
//
// 仕様: dev_docs/plans/comment-feed.md
// =============================================================================

import { createCanvasPlane, disposeCanvasPlane, numParam, clamp, hexToRgba } from "/static/js/visualizers/_kit.js";
import {
  normalizeFeed,
  buildChainedArrivals,
  layoutAt,
  wrapText,
  graphemes,
  autoNameColor,
} from "/static/js/visualizers/comment-feed-core.js";

const EMOJI_FONTS = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"';
const SLIDE_PX = 18;
const FONT_WAIT_MS = 3000;
const IMAGE_WAIT_MS = 4000;

function withEmojiFonts(stack) {
  const s = String(stack || "").trim() || "sans-serif";
  if (/Color Emoji/.test(s)) return s;
  const m = /,\s*(sans-serif|serif|system-ui)\s*$/.exec(s);
  if (m) return `${s.slice(0, m.index)}, ${EMOJI_FONTS}, ${m[1]}`;
  return `${s}, ${EMOJI_FONTS}`;
}

function normalizeParams(raw, width, height) {
  const p = raw || {};
  const theme = ["bubble", "chat_panel", "card"].includes(p.theme) ? p.theme : "bubble";
  const side = p.side === "left" ? "left" : "right";
  const panelWidth = Math.round(clamp(numParam(p.panelWidth, 480), 120, width));
  const marginX = Math.round(clamp(numParam(p.marginX, 40), 0, width - panelWidth));
  const top = Math.round(clamp(numParam(p.top, 40), 0, height - 80));
  const bottom = Math.round(clamp(numParam(p.bottom, 40), 0, height - top - 80));
  const showNameRaw = String(p.showName || "theme");
  return {
    theme,
    side,
    panelWidth,
    marginX,
    top,
    bottom,
    fontSize: clamp(numParam(p.fontSize, 28), 8, 120),
    maxLines: Math.round(clamp(numParam(p.maxLines, 3), 1, 12)),
    gap: clamp(numParam(p.gap, 12), 0, 200),
    showName: showNameRaw === "on" ? true : showNameRaw === "off" ? false : theme !== "chat_panel",
    showIcon: p.showIcon !== "off",
    nameColorMode: p.nameColorMode === "fixed" ? "fixed" : "auto",
    accentColor: /^#[0-9a-f]{6}$/i.test(String(p.accentColor || "")) ? String(p.accentColor) : "#4a8df0",
    opacity: clamp(numParam(p.opacity, 1), 0, 1),
    panelOpacity: clamp(numParam(p.panelOpacity, 0.75), 0, 1),
    headerTitle: String(p.headerTitle ?? ""),
    headerValue: String(p.headerValue ?? ""),
    headerSub: String(p.headerSub ?? ""),
    jitter: clamp(numParam(p.jitter, 0.7), 0, 1),
    burst: clamp(numParam(p.burst, 0.3), 0, 1),
    blendSec: clamp(numParam(p.blendSec, 3), 0, 60),
    prefill: p.prefill !== "off",
    seed: Math.round(numParam(p.seed, 1)),
    feed: p.feed,
  };
}

function withDeadline(promise, ms) {
  return Promise.race([promise.catch(() => null), new Promise((r) => setTimeout(() => r(null), ms))]);
}

function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function roundRectPath(c, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  c.beginPath();
  c.moveTo(x + rr, y);
  c.lineTo(x + w - rr, y);
  c.arcTo(x + w, y, x + w, y + rr, rr);
  c.lineTo(x + w, y + h - rr);
  c.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  c.lineTo(x + rr, y + h);
  c.arcTo(x, y + h, x, y + h - rr, rr);
  c.lineTo(x, y + rr);
  c.arcTo(x, y, x + rr, y, rr);
  c.closePath();
}

export async function createVisualizerLayer(ctx) {
  const { THREE, width = 1920, height = 1080 } = ctx;
  const p = normalizeParams(ctx.params, width, height);
  const areaH = Math.max(80, height - p.top - p.bottom);
  const x0 = p.side === "right" ? width - p.marginX - p.panelWidth : p.marginX;
  const plane = createCanvasPlane(THREE, p.panelWidth, areaH);
  plane.mesh.position.set(x0 + p.panelWidth / 2, p.top + areaH / 2, 0);
  const { canvas, c2d, texture } = plane;
  const W = canvas.width;
  const H = canvas.height;

  // ---- フォント ----
  // 空欄 = 「(プロジェクト既定)」。fontResolver("") は常に LINE Seed JP を返すので、
  // プロジェクトの既定書体 ID に置き換えてから解決する。
  const familyId = String(ctx.params?.fontFamily || ctx.defaultFontId || "");
  const resolved = typeof ctx.fontResolver === "function"
    ? ctx.fontResolver(familyId, String(ctx.params?.fontWeight || "bold"))
    : { family: "sans-serif", weight: "700" };
  const family = withEmojiFonts(resolved?.family);
  const weight = String(resolved?.weight || "700");
  const fs = p.fontSize;
  const font = (size, w = weight) => `${w} ${Math.round(size * 10) / 10}px ${family}`;
  if (typeof document !== "undefined" && document.fonts?.load) {
    const sizes = [fs, fs * 0.6, fs * 2.1];
    await withDeadline(
      Promise.all(sizes.map((s) => document.fonts.load(font(s), "あA1😀").catch(() => null))),
      FONT_WAIT_MS,
    );
  }

  // ---- アイコン画像 ----
  // 前のパートのアイコンも使う (同じファイル名なら自分のプロジェクトの画像を優先)。
  const previous = Array.isArray(ctx.staticData?.previous) ? ctx.staticData.previous : [];
  const iconUrls = Object.assign({}, ...previous.map((part) => part?.icons || {}), ctx.staticData?.icons || {});
  const iconImages = new Map();
  await withDeadline(Promise.all(Object.entries(iconUrls).map(async ([name, url]) => {
    const img = await loadImage(url);
    if (img) iconImages.set(name, img);
  })), IMAGE_WAIT_MS);

  // ---- 到着列 (区間の終わりまで。原点は固定なのでカットごとに作り直しても同じ列) ----
  const offset = Number(ctx.timelineOffsetSec) || 0;
  const cutStart = Number(ctx.cutStartSec) || 0;
  const cutEnd = cutStart + (Number(ctx.frameCount) || 0) * (Number(ctx.frameDurationSec) || 0);
  const endSec = offset + Math.max(Number(ctx.sceneTotalSec) || 0, cutEnd) + 1;
  const feed = normalizeFeed(p.feed);
  // 前のパートがあれば、その終わりに見えていたコメントを負の時刻で手前に積む。
  const { arrivals } = buildChainedArrivals(previous, {
    feed, seed: p.seed, jitter: p.jitter, burst: p.burst, blendSec: p.blendSec, prefill: p.prefill, endSec,
  });

  const measureWidth = (text, f) => {
    c2d.font = f;
    return c2d.measureText(text).width;
  };
  const nameColor = (name) => (p.nameColorMode === "fixed" ? p.accentColor : autoNameColor(name));

  function drawIcon(icon, name, cx, cy, d) {
    const r = d / 2;
    c2d.save();
    c2d.beginPath();
    c2d.arc(cx, cy, r, 0, Math.PI * 2);
    c2d.closePath();
    const img = icon?.kind === "image" ? iconImages.get(icon.value) : null;
    if (img) {
      c2d.clip();
      const s = Math.max(d / img.naturalWidth, d / img.naturalHeight);
      const iw = img.naturalWidth * s;
      const ih = img.naturalHeight * s;
      c2d.drawImage(img, cx - iw / 2, cy - ih / 2, iw, ih);
    } else if (icon?.kind === "emoji") {
      c2d.fillStyle = "rgba(255,255,255,0.92)";
      c2d.fill();
      c2d.font = font(d * 0.6, "400");
      c2d.textAlign = "center";
      c2d.textBaseline = "middle";
      c2d.fillStyle = "#222";
      c2d.fillText(icon.value, cx, cy + d * 0.04);
    } else {
      c2d.fillStyle = autoNameColor(name);
      c2d.fill();
      const g = graphemes(name)[0] || "?";
      c2d.font = font(d * 0.5);
      c2d.textAlign = "center";
      c2d.textBaseline = "middle";
      c2d.fillStyle = "#ffffff";
      c2d.fillText(g, cx, cy + d * 0.03);
    }
    c2d.restore();
  }

  // ---- チャット欄型の見出し ----
  const header = (() => {
    if (p.theme !== "chat_panel") return { height: 0, draw: () => {} };
    const pad = fs * 0.6;
    const rows = [];
    const add = (text, size) => {
      const t = String(text || "").trim();
      if (t) rows.push({ text: t, size });
    };
    add(p.headerTitle, fs * 0.8);
    add(p.headerValue, fs * 2.1);
    for (const line of String(p.headerSub || "").replace(/\\n/g, "\n").split("\n")) add(line, fs * 0.72);
    if (!rows.length) return { height: pad * 0.5, draw: () => {} };
    let h = pad;
    for (const row of rows) {
      row.y = h + row.size * 0.5 * 1.15;
      h += row.size * 1.15;
    }
    h += pad;
    return {
      height: h,
      draw() {
        c2d.save();
        c2d.textAlign = "center";
        c2d.textBaseline = "middle";
        c2d.fillStyle = "#ffffff";
        for (const row of rows) {
          c2d.font = font(row.size);
          c2d.fillText(row.text, W / 2, row.y, W - pad * 2);
        }
        c2d.restore();
      },
    };
  })();
  const listTop = header.height;
  const listH = Math.max(40, H - listTop - (p.theme === "chat_panel" ? fs * 0.4 : 0));

  // ---- 1 件ぶんの寸法と描画 (テーマごと) ----
  const layoutCache = new Map();

  function buildBubble(a) {
    const d = p.showIcon ? Math.round(fs * 1.8) : 0;
    const sp = p.showIcon ? Math.round(fs * 0.35) : 0;
    const tagFont = font(fs * 0.6);
    const tagH = fs * 0.95;
    const tagPadX = fs * 0.4;
    const padX = fs * 0.6;
    const padY = fs * 0.42;
    const lineH = fs * 1.3;
    const contentMax = W - d - sp - 2;
    const textFont = font(fs);
    const lines = wrapText(a.text, contentMax - padX * 2, (s) => measureWidth(s, textFont), p.maxLines);
    const textW = Math.max(...lines.map((l) => measureWidth(l, textFont)), fs);
    const bubbleW = Math.min(contentMax, textW + padX * 2);
    const bubbleH = lines.length * lineH + padY * 2 - (lineH - fs) * 0.5;
    const nameText = graphemes(a.name).length > 24 ? `${graphemes(a.name).slice(0, 23).join("")}…` : a.name;
    const tagW = Math.min(contentMax, measureWidth(nameText, tagFont) + tagPadX * 2);
    const head = p.showName ? tagH + fs * 0.2 : 0;
    const height = Math.max(d, head + bubbleH);
    const right = p.side === "right";
    return {
      height,
      draw(yTop) {
        if (d > 0) {
          const avatarCx = right ? W - d / 2 - 1 : d / 2 + 1;
          drawIcon(a.icon, a.name, avatarCx, yTop + d / 2, d);
        }
        const cx0 = right ? W - d - sp : d + sp; // 内容の外側端
        if (p.showName) {
          const tx = right ? cx0 - tagW : cx0;
          c2d.fillStyle = nameColor(a.name);
          roundRectPath(c2d, tx, yTop, tagW, tagH, tagH / 2);
          c2d.fill();
          c2d.font = tagFont;
          c2d.fillStyle = "#ffffff";
          c2d.textAlign = "center";
          c2d.textBaseline = "middle";
          c2d.fillText(nameText, tx + tagW / 2, yTop + tagH / 2 + fs * 0.02, tagW - tagPadX);
        }
        const by = yTop + head;
        const bx = right ? cx0 - bubbleW : cx0;
        c2d.save();
        c2d.shadowColor = "rgba(0,0,0,0.25)";
        c2d.shadowBlur = fs * 0.25;
        c2d.shadowOffsetY = fs * 0.06;
        c2d.fillStyle = `rgba(255,255,255,${0.5 + 0.5 * p.panelOpacity})`;
        roundRectPath(c2d, bx, by, bubbleW, bubbleH, fs * 0.6);
        c2d.fill();
        c2d.restore();
        c2d.font = textFont;
        c2d.fillStyle = "#202020";
        c2d.textAlign = "left";
        c2d.textBaseline = "middle";
        lines.forEach((line, i) => {
          c2d.fillText(line, bx + padX, by + padY + fs * 0.5 + i * lineH);
        });
      },
    };
  }

  function buildChatRow(a) {
    const pad = fs * 0.6;
    const d = p.showIcon ? Math.round(fs * 1.05) : 0;
    const textX = pad + (d > 0 ? d + fs * 0.35 : 0);
    const textFont = font(fs);
    const nameFont = font(fs * 0.62);
    const lineH = fs * 1.25;
    const lines = wrapText(a.text, W - textX - pad, (s) => measureWidth(s, textFont), p.maxLines);
    const nameH = p.showName ? fs * 0.8 : 0;
    const height = Math.max(d, nameH + lines.length * lineH - (lineH - fs) * 0.5);
    return {
      height,
      draw(yTop) {
        if (d > 0) drawIcon(a.icon, a.name, pad + d / 2, yTop + d / 2, d);
        c2d.textAlign = "left";
        c2d.textBaseline = "middle";
        if (p.showName) {
          c2d.font = nameFont;
          c2d.fillStyle = p.nameColorMode === "fixed" ? p.accentColor : "rgba(255,255,255,0.62)";
          c2d.fillText(a.name, textX, yTop + fs * 0.35, W - textX - pad);
        }
        c2d.save();
        c2d.shadowColor = "rgba(0,0,0,0.6)";
        c2d.shadowBlur = fs * 0.12;
        c2d.font = textFont;
        c2d.fillStyle = "#ffffff";
        lines.forEach((line, i) => {
          c2d.fillText(line, textX, yTop + nameH + fs * 0.5 + i * lineH);
        });
        c2d.restore();
      },
    };
  }

  function buildCard(a) {
    const d = Math.round(fs * 1.15); // 名前の行の高さ (アイコンの直径を兼ねる)
    // カード型のアイコンは名前の行に付く (名前を出さないときは従来どおり行ごと無し)。
    const iconD = p.showIcon && p.showName ? d : 0;
    const nameIndent = iconD > 0 ? iconD + fs * 0.3 : 0;
    const nameFont = font(fs * 0.62);
    const textFont = font(fs);
    const padX = fs * 0.65;
    const padY = fs * 0.45;
    const lineH = fs * 1.3;
    const lines = wrapText(a.text, W - padX * 2 - 2, (s) => measureWidth(s, textFont), p.maxLines);
    const textW = Math.max(...lines.map((l) => measureWidth(l, textFont)), fs);
    const cardW = Math.min(W - 2, textW + padX * 2);
    const cardH = lines.length * lineH + padY * 2 - (lineH - fs) * 0.5;
    const head = p.showName ? d + fs * 0.25 : 0;
    const right = p.side === "right";
    return {
      height: head + cardH,
      draw(yTop) {
        if (iconD > 0) {
          const ax = right ? W - d / 2 - 1 : d / 2 + 1;
          drawIcon(a.icon, a.name, ax, yTop + d / 2, d);
        }
        if (p.showName) {
          c2d.save();
          c2d.font = nameFont;
          c2d.textBaseline = "middle";
          c2d.textAlign = right ? "right" : "left";
          c2d.fillStyle = p.nameColorMode === "fixed" ? p.accentColor : "rgba(255,255,255,0.88)";
          c2d.shadowColor = "rgba(0,0,0,0.5)";
          c2d.shadowBlur = fs * 0.15;
          const nx = right ? W - 1 - nameIndent : 1 + nameIndent;
          c2d.fillText(`@${a.name}`, nx, yTop + d / 2, W - 2 - nameIndent);
          c2d.restore();
        }
        const cy = yTop + head;
        const cx = right ? W - 1 - cardW : 1;
        c2d.fillStyle = `rgba(255,255,255,${0.08 + 0.24 * p.panelOpacity})`;
        roundRectPath(c2d, cx, cy, cardW, cardH, fs * 0.55);
        c2d.fill();
        c2d.lineWidth = Math.max(1, fs * 0.05);
        c2d.strokeStyle = `rgba(255,255,255,${0.15 + 0.4 * p.panelOpacity})`;
        c2d.stroke();
        c2d.save();
        c2d.shadowColor = "rgba(0,0,0,0.45)";
        c2d.shadowBlur = fs * 0.15;
        c2d.font = textFont;
        c2d.fillStyle = "#ffffff";
        c2d.textAlign = "left";
        c2d.textBaseline = "middle";
        lines.forEach((line, i) => {
          c2d.fillText(line, cx + padX, cy + padY + fs * 0.5 + i * lineH);
        });
        c2d.restore();
      },
    };
  }

  const builder = p.theme === "chat_panel" ? buildChatRow : p.theme === "card" ? buildCard : buildBubble;
  const itemOf = (a) => {
    let item = layoutCache.get(a.index);
    if (!item) {
      item = builder(a);
      layoutCache.set(a.index, item);
    }
    return item;
  };

  let lastSignature = null;
  function render(t) {
    const { items, animating, newest } = layoutAt(arrivals, t, {
      heightOf: (a) => itemOf(a).height,
      gap: p.gap,
      areaHeight: listH,
      fadeBand: Math.min(80, listH * 0.3),
    });
    const signature = `${newest}|${animating ? t.toFixed(4) : "still"}`;
    if (signature === lastSignature) return;
    lastSignature = signature;

    c2d.setTransform(1, 0, 0, 1, 0, 0);
    c2d.clearRect(0, 0, W, H);
    c2d.globalAlpha = p.opacity;
    if (p.theme === "chat_panel") {
      c2d.fillStyle = `rgba(0,0,0,${p.panelOpacity})`;
      roundRectPath(c2d, 0, 0, W, H, Math.min(16, fs * 0.5));
      c2d.fill();
      header.draw();
    }
    c2d.save();
    c2d.beginPath();
    c2d.rect(0, listTop, W, listH);
    c2d.clip();
    const listBottom = listTop + listH;
    for (const it of items) {
      const item = itemOf(it.arrival);
      const yTop = listBottom - it.bottom - it.height + (1 - it.enter) * SLIDE_PX;
      c2d.globalAlpha = p.opacity * it.alpha;
      item.draw(yTop);
    }
    c2d.restore();
    c2d.globalAlpha = 1;
    texture.needsUpdate = true;
  }

  function update(frameState) {
    const sceneSec = Number.isFinite(Number(frameState?.sceneSec))
      ? Number(frameState.sceneSec)
      : cutStart + (Number(frameState?.elapsedSec) || 0);
    render(offset + sceneSec);
  }

  update({ sceneSec: cutStart, elapsedSec: 0 });

  return {
    object3D: plane.mesh,
    // 画面 UI なのでケンバーンズ (world group のズーム・パン) に付いて動かない。
    screenFixed: true,
    update,
    dispose() {
      layoutCache.clear();
      disposeCanvasPlane(plane);
    },
  };
}
