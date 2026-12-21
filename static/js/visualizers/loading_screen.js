// =============================================================================
// visualizers/loading_screen.js
//
// ループするローディング / 待機画面。
//
// ★ ループの不変条件: 見た目は「位相 phase (0..1)」だけで決まる。動きの速さは必ず
//   「1 ループあたり整数回」で書くこと。非整数の周波数や Math.random を使うと、
//   書き出した動画を繰り返したときにつなぎ目が出る (tools/check_loading_loop.py が実ピクセルで検査)。
//   例外は「シーンの終わりで 100%」を選んだゲージだけ (ループしないと明示した設定)。
// =============================================================================

import { createCanvasPlane, disposeCanvasPlane, numParam, clamp, clamp01, hexToRgba } from "./_kit.js";
import { graphemes, hashRand } from "./comment-feed-core.js";

const TAU = Math.PI * 2;
const FONT_WAIT_MS = 3000;

const PALETTES = {
  minimal: { bg: "#1b2340", bg2: "#3a2d5c", accent: "#7cc7ff", accent2: "#ff9ecb", text: "#ffffff" },
  pop: { bg: "#ffd9e8", bg2: "#ffeef5", accent: "#ff6fa5", accent2: "#5ec8f2", text: "#5a3a4a" },
  cyber: { bg: "#050814", bg2: "#1a0b3a", accent: "#2cf5e0", accent2: "#ff3fa4", text: "#e8fdff" },
  night: { bg: "#0a1030", bg2: "#3b3a78", accent: "#ffe9a8", accent2: "#a9c8ff", text: "#ffffff" },
  progress: { bg: "#f4f7fb", bg2: "#dbe7f5", accent: "#3f7cf0", accent2: "#45c4b0", text: "#24324a" },
  retro: { bg: "#0b0b12", bg2: "#1c1c30", accent: "#5cff7a", accent2: "#ffd94a", text: "#f4f4f4" },
  equalizer: { bg: "#170f2e", bg2: "#42225f", accent: "#ff7ab8", accent2: "#6fd3ff", text: "#ffffff" },
};

/** 時刻 → ループ内の位相 (0 以上 1 未満)。浮動小数の誤差で 0.99999… になる境目は 0 に倒す。 */
export function loopPhase(sec, loopSec) {
  const L = Math.max(0.1, Number(loopSec) || 4);
  const p = (((Number(sec) || 0) % L) + L) % L / L;
  return p > 1 - 1e-6 || p < 1e-6 ? 0 : p;
}

export function normalizeLoadingParams(raw) {
  const p = raw || {};
  const design = Object.hasOwn(PALETTES, p.design) ? p.design : "minimal";
  const base = PALETTES[design];
  const hex = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v) : fallback);
  const colors = p.colorTheme === "custom"
    ? {
        bg: hex(p.bgColor, base.bg),
        bg2: hex(p.bgColor2, base.bg2),
        accent: hex(p.accentColor, base.accent),
        accent2: hex(p.accentColor2, base.accent2),
        text: hex(p.textColor, base.text),
      }
    : base;
  return {
    design,
    colors,
    title: String(p.title ?? "NOW LOADING"),
    subLines: String(p.subText ?? "").replace(/\\n/g, "\n").split("\n").map((s) => s.trim()).filter(Boolean),
    loopSec: clamp(numParam(p.loopSec, 4), 0.5, 120),
    progressSpan: p.progressSpan === "scene" ? "scene" : "loop",
    titleMotion: ["wave", "breath", "none"].includes(p.titleMotion) ? p.titleMotion : "wave",
    ellipsis: p.ellipsis !== "off",
    position: ["center", "bottom", "bottom_right"].includes(p.position) ? p.position : "center",
    scale: clamp(numParam(p.scale, 1), 0.1, 4),
    background: p.background !== "off",
    backgroundOpacity: clamp(numParam(p.backgroundOpacity, 1), 0, 1),
  };
}

const wave01 = (x) => (1 - Math.cos(TAU * x)) / 2; // 0 → 1 → 0 (周期 1)
const frac = (x) => x - Math.floor(x);

function roundRect(c, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  c.beginPath();
  c.moveTo(x + rr, y);
  c.arcTo(x + w, y, x + w, y + h, rr);
  c.arcTo(x + w, y + h, x, y + h, rr);
  c.arcTo(x, y + h, x, y, rr);
  c.arcTo(x, y, x + w, y, rr);
  c.closePath();
}

function disc(c, x, y, r) {
  c.beginPath();
  c.arc(x, y, Math.max(0, r), 0, TAU);
  c.fill();
}

function fillGradient(c, W, H, from, to, diagonal = false) {
  const g = c.createLinearGradient(0, 0, diagonal ? W : 0, H);
  g.addColorStop(0, from);
  g.addColorStop(1, to);
  c.fillStyle = g;
  c.fillRect(0, 0, W, H);
}

// ---------------------------------------------------------------------------
// 背景 (画面全体)
// ---------------------------------------------------------------------------

const BACKGROUNDS = {
  minimal(c, { W, H, colors }, ph) {
    fillGradient(c, W, H, colors.bg, colors.bg2, true);
    const blobs = [
      { x: 0.22, y: 0.28, r: 520, color: colors.accent, dir: 1, off: 0 },
      { x: 0.8, y: 0.75, r: 620, color: colors.accent2, dir: -1, off: 0.35 },
    ];
    for (const b of blobs) {
      const a = TAU * (b.dir * ph + b.off);
      const x = W * b.x + Math.cos(a) * 90;
      const y = H * b.y + Math.sin(a) * 70;
      const g = c.createRadialGradient(x, y, 0, x, y, b.r);
      g.addColorStop(0, hexToRgba(b.color, 0.26));
      g.addColorStop(1, hexToRgba(b.color, 0));
      c.fillStyle = g;
      c.fillRect(0, 0, W, H);
    }
  },

  pop(c, { W, H, colors }, ph) {
    c.fillStyle = colors.bg2;
    c.fillRect(0, 0, W, H);
    const period = 160;
    const shift = ph * period * 2; // 1 ループで 2 本ぶん流れる
    c.fillStyle = colors.bg;
    for (let x = -H - period * 2; x < W + period; x += period) {
      const x0 = x + (shift % period);
      c.beginPath();
      c.moveTo(x0, H);
      c.lineTo(x0 + H, 0);
      c.lineTo(x0 + H + period / 2, 0);
      c.lineTo(x0 + period / 2, H);
      c.closePath();
      c.fill();
    }
  },

  cyber(c, { W, H, colors }, ph) {
    fillGradient(c, W, H, colors.bg, colors.bg2);
    const horizon = H * 0.62;
    const glow = c.createRadialGradient(W / 2, horizon, 0, W / 2, horizon, W * 0.55);
    glow.addColorStop(0, hexToRgba(colors.accent2, 0.4));
    glow.addColorStop(1, hexToRgba(colors.accent2, 0));
    c.fillStyle = glow;
    c.fillRect(0, 0, W, H);
    // 床のグリッド: 手前ほど間隔が広い。1 ループで 4 マス進む。
    c.fillStyle = hexToRgba(colors.bg, 0.75);
    c.fillRect(0, horizon, W, H - horizon);
    c.lineWidth = 2;
    const depth = H - horizon;
    const step = frac(ph * 4);
    for (let i = 0; i < 16; i += 1) {
      const z = 16 - i - step; // 1 マス手前へ動くと次の線の位置に重なる
      if (z <= 0) continue;
      const y = horizon + depth / z;
      if (y > H + 2) continue;
      c.strokeStyle = hexToRgba(colors.accent, clamp01(1.15 / z + 0.08) * 0.75 * clamp01((16 - z) / 2));
      c.beginPath();
      c.moveTo(0, y);
      c.lineTo(W, y);
      c.stroke();
    }
    c.strokeStyle = hexToRgba(colors.accent, 0.32);
    for (let i = -14; i <= 14; i += 1) {
      c.beginPath();
      c.moveTo(W / 2 + i * 34, horizon);
      c.lineTo(W / 2 + i * 260, H);
      c.stroke();
    }
    c.strokeStyle = hexToRgba(colors.accent, 0.9);
    c.beginPath();
    c.moveTo(0, horizon);
    c.lineTo(W, horizon);
    c.stroke();
    // 走査光 (1 ループに 1 回、上から下へ。画面外から入って画面外へ抜ける)
    const sy = -160 + ph * (H + 320);
    const sg = c.createLinearGradient(0, sy - 80, 0, sy + 80);
    sg.addColorStop(0, hexToRgba(colors.accent, 0));
    sg.addColorStop(0.5, hexToRgba(colors.accent, 0.1));
    sg.addColorStop(1, hexToRgba(colors.accent, 0));
    c.fillStyle = sg;
    c.fillRect(0, sy - 80, W, 160);
  },

  night(c, { W, H, colors }, ph) {
    fillGradient(c, W, H, colors.bg, colors.bg2);
    for (let i = 0; i < 170; i += 1) {
      const x = hashRand(11, i, 0) * W;
      const y = hashRand(11, i, 1) * H * 0.86;
      const cycles = 1 + Math.floor(hashRand(11, i, 2) * 3); // 整数回またたく
      const tw = wave01(ph * cycles + hashRand(11, i, 3));
      c.fillStyle = hexToRgba(i % 5 === 0 ? colors.accent2 : "#ffffff", 0.2 + 0.75 * tw);
      disc(c, x, y, 0.9 + hashRand(11, i, 4) * 2.1);
    }
    // 三日月 (別 canvas を使わず 2 つの円弧の輪郭で抜く)
    const mx = W * 0.82;
    const my = H * 0.22;
    const r = 92;
    const mg = c.createRadialGradient(mx, my, r * 0.4, mx, my, r * 3.2);
    mg.addColorStop(0, hexToRgba(colors.accent, 0.28));
    mg.addColorStop(1, hexToRgba(colors.accent, 0));
    c.fillStyle = mg;
    c.fillRect(mx - r * 3.2, my - r * 3.2, r * 6.4, r * 6.4);
    c.fillStyle = colors.accent;
    c.beginPath();
    // 2 円の交点から交点までをつなぐ (先端がぴったり尖る)。
    const ox = r * 0.42;
    const oy = -r * 0.28;
    const r2 = r * 0.82;
    const d2 = ox * ox + oy * oy;
    const dir = Math.atan2(oy, ox);
    const a1 = Math.acos((d2 + r * r - r2 * r2) / (2 * Math.sqrt(d2) * r));
    const a2 = Math.acos((d2 + r2 * r2 - r * r) / (2 * Math.sqrt(d2) * r2));
    c.arc(mx, my, r, dir + a1, dir - a1 + TAU);
    c.arc(mx + ox, my + oy, r2, dir - (Math.PI - a2) + TAU, dir + (Math.PI - a2), true);
    c.closePath();
    c.fill();
    // 流れ星 (1 ループに 1 回)
    const s = (ph - 0.55) / 0.16;
    if (s > 0 && s < 1) {
      const x = W * 0.62 - s * 620;
      const y = H * 0.1 + s * 260;
      const a = Math.sin(Math.PI * s);
      const g = c.createLinearGradient(x, y, x + 220, y - 92);
      g.addColorStop(0, hexToRgba("#ffffff", 0.95 * a));
      g.addColorStop(1, hexToRgba("#ffffff", 0));
      c.strokeStyle = g;
      c.lineWidth = 4;
      c.lineCap = "round";
      c.beginPath();
      c.moveTo(x, y);
      c.lineTo(x + 220, y - 92);
      c.stroke();
    }
    // 丘
    for (const [k, amp, base, alpha] of [[2, 46, 0.9, 0.5], [3, 34, 0.95, 0.85]]) {
      c.fillStyle = hexToRgba(colors.bg, alpha);
      c.beginPath();
      c.moveTo(0, H);
      for (let x = 0; x <= W; x += 24) c.lineTo(x, H * base - Math.sin((x / W) * TAU * k * 0.5 + k) * amp);
      c.lineTo(W, H);
      c.closePath();
      c.fill();
    }
  },

  progress(c, { W, H, colors }, ph) {
    fillGradient(c, W, H, colors.bg, colors.bg2, true);
    const cell = 80;
    const d = ph * cell; // 1 ループで 1 マスぶん斜めに流れる
    c.fillStyle = hexToRgba(colors.accent, 0.1);
    for (let y = -cell; y < H + cell; y += cell) {
      for (let x = -cell; x < W + cell; x += cell) disc(c, x + d, y + d, 7);
    }
  },

  retro(c, { W, H, colors }, ph) {
    c.fillStyle = colors.bg;
    c.fillRect(0, 0, W, H);
    // ドットの星 (左へ 1 ループで画面幅の整数倍だけ流れる = 元の位置に戻る)
    const px = 6;
    for (let i = 0; i < 90; i += 1) {
      const speed = 1 + (i % 2);
      const x = frac(hashRand(5, i, 0) - ph * speed) * (W + px * 2) - px;
      const y = hashRand(5, i, 1) * H;
      c.fillStyle = hexToRgba(i % 7 === 0 ? colors.accent2 : colors.text, speed === 2 ? 0.8 : 0.35);
      c.fillRect(Math.round(x / px) * px, Math.round(y / px) * px, px, px);
    }
    // 市松の帯 (上下)
    const s = 36;
    const shift = ph * s * 4;
    for (const [y0, dir] of [[0, 1], [H - s * 2, -1]]) {
      for (let row = 0; row < 2; row += 1) {
        for (let i = -6; i * s < W + s * 6; i += 1) {
          if ((i + row) % 2 !== 0) continue;
          c.fillStyle = colors.bg2;
          c.fillRect(i * s + dir * shift, y0 + row * s, s, s);
        }
      }
    }
  },

  equalizer(c, { W, H, colors }, ph) {
    fillGradient(c, W, H, colors.bg, colors.bg2);
    const n = 64;
    const gap = 8;
    const bw = (W - gap * (n + 1)) / n;
    const g = c.createLinearGradient(0, H, 0, H * 0.45);
    g.addColorStop(0, hexToRgba(colors.accent, 0.95));
    g.addColorStop(1, hexToRgba(colors.accent2, 0.95));
    for (let i = 0; i < n; i += 1) {
      const u = i / n;
      const v = 0.45 * wave01(ph * 2 + u * 2)
        + 0.3 * wave01(ph * 5 - u * 3 + hashRand(3, i, 0) * 0.3)
        + 0.25 * wave01(ph * 7 + hashRand(3, i, 1));
      const h = 24 + v * H * 0.34;
      const x = gap + i * (bw + gap);
      c.fillStyle = g;
      roundRect(c, x, H - h, bw, h + 20, 8);
      c.fill();
      c.fillStyle = hexToRgba(colors.accent2, 0.16);
      roundRect(c, x, -20, bw, h * 0.42 + 20, 8);
      c.fill();
    }
  },
};

// ---------------------------------------------------------------------------
// 文字とマーク (原点中心。position / scale は呼び側が translate / scale で当てる)
// ---------------------------------------------------------------------------

function fitSize(c, env, text, size, maxW) {
  c.font = env.font(size);
  const w = c.measureText(text).width;
  return w > maxW ? (size * maxW) / w : size;
}

function drawTitle(c, env, ph, y, size, { maxW = 1500, glow = 0, color = env.colors.text } = {}) {
  const { title } = env;
  if (!title) return;
  const dots = env.ellipsis ? "..." : "";
  const fs = fitSize(c, env, title + dots, size, maxW);
  c.save();
  c.font = env.font(fs);
  c.textAlign = "left";
  c.textBaseline = "middle";
  c.fillStyle = color;
  if (glow > 0) {
    c.shadowColor = env.colors.accent;
    c.shadowBlur = glow;
  }
  if (env.titleMotion === "breath") c.globalAlpha *= 0.45 + 0.55 * wave01(ph * 2);
  // 中央ぞろえは本文だけで決める (点が増えても文字は動かない)。
  const x0 = -c.measureText(title).width / 2;
  const gs = graphemes(title);
  if (env.titleMotion === "wave") {
    let prefix = "";
    gs.forEach((g, i) => {
      const x = x0 + c.measureText(prefix).width;
      const s = Math.sin(TAU * (ph * 2 - i * 0.07));
      c.fillText(g, x, y - Math.max(0, s) * fs * 0.2);
      prefix += g;
    });
  } else {
    c.fillText(title, x0, y);
  }
  if (dots) {
    const shown = Math.floor(frac(ph * 2) * 4); // 0 → 3 個を 1 ループに 2 回
    c.fillText(dots.slice(0, shown), x0 + c.measureText(title).width, y);
  }
  c.restore();
}

function drawSub(c, env, y, size, { color = env.colors.text, alpha = 0.85, maxW = 1400 } = {}) {
  c.save();
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillStyle = color;
  c.globalAlpha *= alpha;
  env.subLines.forEach((line, i) => {
    const fs = fitSize(c, env, line, size, maxW);
    c.font = env.font(fs);
    c.fillText(line, 0, y + i * size * 1.5);
  });
  c.restore();
}

const FOREGROUNDS = {
  minimal(c, env, ph) {
    const { colors } = env;
    const r = 70;
    c.lineCap = "round";
    c.lineWidth = 11;
    c.strokeStyle = hexToRgba(colors.text, 0.16);
    c.beginPath();
    c.arc(0, -140, r, 0, TAU);
    c.stroke();
    const start = TAU * (ph * 3 - 0.25);
    const len = TAU * (0.12 + 0.55 * wave01(ph * 2));
    const g = c.createLinearGradient(-r, -140 - r, r, -140 + r);
    g.addColorStop(0, colors.accent);
    g.addColorStop(1, colors.accent2);
    c.strokeStyle = g;
    c.beginPath();
    c.arc(0, -140, r, start, start + len);
    c.stroke();
    drawTitle(c, env, ph, 30, 92);
    drawSub(c, env, 140, 38);
  },

  pop(c, env, ph) {
    const { colors } = env;
    const h = 400 + Math.max(0, env.subLines.length - 1) * 57;
    c.save();
    c.shadowColor = hexToRgba(colors.accent, 0.35);
    c.shadowBlur = 40;
    c.shadowOffsetY = 14;
    c.fillStyle = "#ffffff";
    roundRect(c, -640, -220, 1280, h, 56);
    c.fill();
    c.restore();
    c.lineWidth = 8;
    c.strokeStyle = colors.accent;
    roundRect(c, -640, -220, 1280, h, 56);
    c.stroke();
    for (let i = 0; i < 5; i += 1) {
      const b = Math.abs(Math.sin(Math.PI * (ph * 4 - i * 0.12))); // 4 回はねる
      const squash = 1 - 0.28 * Math.pow(1 - b, 6);
      c.fillStyle = i % 2 === 0 ? colors.accent : colors.accent2;
      c.save();
      c.translate((i - 2) * 78, -86 - b * 62);
      c.scale(1 / squash, squash);
      disc(c, 0, 0, 23);
      c.restore();
    }
    drawTitle(c, env, ph, 12, 88, { maxW: 1160 });
    drawSub(c, env, 108, 38, { maxW: 1160 });
  },

  cyber(c, env, ph) {
    const { colors } = env;
    c.save();
    c.translate(0, -150);
    c.shadowBlur = 22;
    const ring = (r, width, color, turns, segments, fill) => {
      c.strokeStyle = color;
      c.shadowColor = color;
      c.lineWidth = width;
      for (let i = 0; i < segments; i += 1) {
        const a = TAU * (turns * ph + i / segments);
        c.beginPath();
        c.arc(0, 0, r, a, a + (TAU / segments) * fill);
        c.stroke();
      }
    };
    ring(112, 5, colors.accent, 1, 3, 0.72);
    ring(92, 12, hexToRgba(colors.accent, 0.5), -1, 24, 0.45);
    ring(66, 5, colors.accent2, -2, 2, 0.6);
    c.fillStyle = colors.accent;
    c.shadowColor = colors.accent;
    c.globalAlpha *= 0.4 + 0.6 * wave01(ph * 4);
    c.beginPath();
    c.moveTo(0, -24);
    c.lineTo(24, 0);
    c.lineTo(0, 24);
    c.lineTo(-24, 0);
    c.closePath();
    c.fill();
    c.restore();
    drawTitle(c, env, ph, 46, 92, { glow: 26 });
    drawSub(c, env, 150, 36, { color: colors.accent, alpha: 0.95 });
  },

  night(c, env, ph) {
    const { colors } = env;
    for (let i = 0; i < 8; i += 1) {
      const a = TAU * (i / 8 - 0.25);
      const lit = frac(i / 8 - ph * 2); // 明るい点が 1 ループに 2 周
      c.fillStyle = hexToRgba(colors.accent, 0.15 + 0.85 * Math.pow(lit, 2));
      disc(c, Math.cos(a) * 62, -140 + Math.sin(a) * 62, 7 + 7 * lit);
    }
    drawTitle(c, env, ph, 20, 92, { glow: 14 });
    drawSub(c, env, 128, 38);
  },

  progress(c, env, ph, value) {
    const { colors } = env;
    drawTitle(c, env, ph, -92, 92);
    const w = 1080;
    const h = 44;
    c.fillStyle = hexToRgba(colors.text, 0.12);
    roundRect(c, -w / 2, 0, w, h, h / 2);
    c.fill();
    c.save();
    c.globalAlpha *= value.alpha;
    const fill = Math.max(h, w * value.ratio);
    const g = c.createLinearGradient(-w / 2, 0, w / 2, 0);
    g.addColorStop(0, colors.accent);
    g.addColorStop(1, colors.accent2);
    c.fillStyle = g;
    roundRect(c, -w / 2, 0, fill, h, h / 2);
    c.fill();
    c.clip();
    c.fillStyle = "rgba(255,255,255,0.22)";
    const period = 60;
    const shift = frac(ph * 4) * period;
    for (let x = -w / 2 - period * 2; x < w / 2 + period; x += period) {
      c.beginPath();
      c.moveTo(x + shift, h);
      c.lineTo(x + shift + h, 0);
      c.lineTo(x + shift + h + period / 2, 0);
      c.lineTo(x + shift + period / 2, h);
      c.closePath();
      c.fill();
    }
    c.restore();
    c.font = env.font(40);
    c.textAlign = "right";
    c.textBaseline = "middle";
    c.fillStyle = colors.text;
    c.fillText(`${Math.round(value.ratio * 100)}%`, w / 2, h + 44);
    drawSub(c, env, 158, 38);
  },

  retro(c, env, ph, value) {
    const { colors } = env;
    drawTitle(c, env, ph, -96, 96, { color: colors.accent2 });
    const n = 16;
    const cell = 54;
    const x0 = (-n * cell) / 2;
    c.strokeStyle = colors.text;
    c.lineWidth = 8;
    c.strokeRect(x0 - 16, -10, n * cell + 32 - 8, 78);
    const lit = Math.floor(value.ratio * n + 1e-6);
    c.save();
    c.globalAlpha *= value.alpha;
    c.fillStyle = colors.accent;
    for (let i = 0; i < lit; i += 1) c.fillRect(x0 + i * cell, 6, cell - 8, 46);
    c.restore();
    drawSub(c, env, 138, 40, { alpha: frac(ph * 2) < 0.6 ? 1 : 0.12 });
  },

  equalizer(c, env, ph) {
    const { colors } = env;
    // 回るレコード
    c.save();
    c.translate(0, -165);
    c.rotate(TAU * ph * 2);
    c.fillStyle = "#101018";
    disc(c, 0, 0, 108);
    c.lineWidth = 2;
    c.strokeStyle = "rgba(255,255,255,0.16)";
    for (const r of [92, 78, 64]) {
      c.beginPath();
      c.arc(0, 0, r, 0, TAU);
      c.stroke();
    }
    c.fillStyle = "rgba(255,255,255,0.13)";
    for (const a of [0.02, 0.52]) {
      c.beginPath();
      c.moveTo(0, 0);
      c.arc(0, 0, 104, TAU * a, TAU * (a + 0.1));
      c.closePath();
      c.fill();
    }
    c.fillStyle = colors.accent;
    disc(c, 0, 0, 40);
    c.fillStyle = colors.accent2;
    disc(c, 22, 0, 8);
    c.fillStyle = "#101018";
    disc(c, 0, 0, 7);
    c.restore();
    drawTitle(c, env, ph, 14, 92);
    drawSub(c, env, 118, 38);
  },
};

/** ゲージの値。loop: 85% で満タン → 保持 → 消える (次のループの 0% へ段差なくつながる)。 */
export function gaugeValue(ph, sceneRatio = null) {
  if (sceneRatio != null) return { ratio: clamp01(sceneRatio), alpha: 1 };
  const t = clamp01(ph / 0.82);
  // 一定速度だと機械的なので、途中で少し溜める。
  const ratio = clamp01(t + Math.sin(t * TAU * 2) * 0.045);
  return { ratio, alpha: Math.min(clamp01(ph / 0.03), 1 - clamp01((ph - 0.93) / 0.07)) };
}

/** 1 フレーム描く。ph だけで絵が決まる (sceneRatio はループしない設定のときだけ渡す)。 */
export function drawLoadingFrame(c, env, ph, sceneRatio = null) {
  const { W, H } = env;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalAlpha = 1;
  c.clearRect(0, 0, W, H);
  if (env.background && env.backgroundOpacity > 0) {
    c.save();
    BACKGROUNDS[env.design](c, env, ph);
    c.restore();
    // 絵柄の中は半透明を重ねて描くので、不透明度は最後に全体へ一括で掛ける。
    if (env.backgroundOpacity < 1) {
      c.save();
      c.globalCompositeOperation = "destination-in";
      c.fillStyle = `rgba(0,0,0,${env.backgroundOpacity})`;
      c.fillRect(0, 0, W, H);
      c.restore();
    }
  }
  c.save();
  let s = env.scale;
  if (env.position === "bottom") {
    s *= 0.72;
    c.translate(W / 2, H - 60 - 215 * s);
  } else if (env.position === "bottom_right") {
    s *= 0.42;
    c.font = env.font(92);
    const half = env.design === "pop" ? 650 : Math.max(
      ["progress", "retro"].includes(env.design) ? 560 : 130,
      Math.min(1500, c.measureText(env.title + (env.ellipsis ? "..." : "")).width) / 2,
      ...env.subLines.map((line) => Math.min(1400, (c.measureText(line).width * 38) / 92) / 2),
    );
    c.translate(W - 60 - half * s, H - 50 - 215 * s);
  } else {
    c.translate(W / 2, H / 2 + 30);
  }
  c.scale(s, s);
  FOREGROUNDS[env.design](c, env, ph, gaugeValue(ph, sceneRatio));
  c.restore();
}

export async function createVisualizerLayer(ctx) {
  const { THREE, width = 1920, height = 1080 } = ctx;
  const p = normalizeLoadingParams(ctx.params);
  const resolved = typeof ctx.fontResolver === "function"
    ? ctx.fontResolver(String(ctx.params?.fontFamily || ctx.defaultFontId || "line_seed_jp"), String(ctx.params?.fontWeight || "bold"))
    : { family: "sans-serif", weight: "700" };
  const font = (size) => `${resolved.weight || "700"} ${Math.round(size * 10) / 10}px ${resolved.family || "sans-serif"}`;
  if (typeof document !== "undefined" && document.fonts?.load) {
    // Google Fonts は文字集合ごとに分割配信されるので、実際に描く文字で読み込む。
    await Promise.race([
      document.fonts.load(font(92), `${p.title}${p.subLines.join("")}0123456789%.`).catch(() => null),
      new Promise((r) => setTimeout(r, FONT_WAIT_MS)),
    ]);
  }
  const plane = createCanvasPlane(THREE, width, height);
  const env = { ...p, W: plane.canvas.width, H: plane.canvas.height, font };
  const cutStart = Number(ctx.cutStartSec) || 0;
  const total = Number(ctx.sceneTotalSec) || 0;
  const useSceneRatio = p.progressSpan === "scene" && ["progress", "retro"].includes(p.design) && total > 0;

  let last = null;
  function update(frameState) {
    const sec = Number.isFinite(Number(frameState?.sceneSec))
      ? Number(frameState.sceneSec)
      : cutStart + (Number(frameState?.elapsedSec) || 0);
    const ph = loopPhase(sec, p.loopSec);
    // 最後のフレーム (total - 1/24) で 100% に届かせる。
    const ratio = useSceneRatio ? sec / Math.max(1 / 24, total - 1 / 24) : null;
    const key = `${ph.toFixed(6)}|${ratio == null ? "" : ratio.toFixed(6)}`;
    if (key === last) return;
    last = key;
    drawLoadingFrame(plane.c2d, env, ph, ratio);
    plane.texture.needsUpdate = true;
  }
  update({ sceneSec: cutStart });

  return {
    object3D: plane.mesh,
    screenFixed: true, // 画面 UI。ケンバーンズに付いて動かない
    update,
    dispose() { disposeCanvasPlane(plane); },
  };
}
