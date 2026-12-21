// =============================================================================
// visualizers/endroll-core.js
//
// エンドロールの純ロジック (DOM / three.js 非依存): 記法の解析・レイアウト・時刻 → 位置。
// 描画は endroll.js。検査は tools/check_loading_endroll.mjs。
//
// 記法の一覧は plugins/visualizers/endroll.py の _HELP (= 編集画面の「書き方」) が正。
// =============================================================================

import { wrapText } from "./comment-feed-core.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v) => clamp(v, 0, 1);

/** エスケープされていない最初の | / ｜ の位置。無ければ -1。 */
function findSeparator(line) {
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\") i += 1;
    else if (line[i] === "|" || line[i] === "｜") return i;
  }
  return -1;
}

const unescapeText = (s) => s.replace(/\\([\\|｜#\-![])/g, "$1").trim();

/** クレジットのテキスト → 行の配列。 */
export function parseCredits(text) {
  const rows = [];
  const lines = String(text ?? "").normalize("NFC").replace(/\r\n?/g, "\n").split("\n");
  // 末尾の空行は意味を持たない (「最後のまとまり」の判定を狂わせない)。
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  for (const raw of lines) {
    const line = raw.trim();
    let m;
    if (!line) {
      rows.push({ type: "blank", lines: 1 });
    } else if (/^-{3,}$/.test(line)) {
      rows.push({ type: "rule" });
    } else if (/^\[(改ページ|page)\]$/i.test(line)) {
      rows.push({ type: "page" });
    } else if ((m = /^\[(?:空き|space)[\s:：]*(\d+(?:\.\d+)?)\]$/i.exec(line))) {
      rows.push({ type: "blank", lines: clamp(Number(m[1]), 0, 200) });
    } else if ((m = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(line))) {
      const width = parseFloat(m[1]);
      rows.push({ type: "image", file: m[2].trim(), width: width > 0 ? width : 0 });
    } else if ((m = /^(#{1,3})\s+(.+)$/.exec(line))) {
      rows.push({ type: ["large", "medium", "heading"][m[1].length - 1], text: unescapeText(m[2]) });
    } else if ((m = /^-#\s+(.+)$/.exec(line))) {
      rows.push({ type: "note", text: unescapeText(m[1]) });
    } else if ((m = /^-\s+(.+)$/.exec(line))) {
      const last = rows[rows.length - 1];
      if (last?.type === "grid") last.items.push(unescapeText(m[1]));
      else rows.push({ type: "grid", items: [unescapeText(m[1])] });
    } else {
      const sep = findSeparator(line);
      if (sep >= 0) {
        rows.push({ type: "pair", role: unescapeText(line.slice(0, sep)), name: unescapeText(line.slice(sep + 1)) });
      } else {
        rows.push({ type: "text", text: unescapeText(line) });
      }
    }
  }
  return rows;
}

/** [改ページ] で区切る。空のページは作らず、ページ前後の空行は落とす。 */
export function splitPages(rows) {
  const pages = [[]];
  for (const row of rows) {
    if (row.type === "page") pages.push([]);
    else pages[pages.length - 1].push(row);
  }
  return pages
    .map((page) => {
      let a = 0;
      let b = page.length;
      while (a < b && page[a].type === "blank") a += 1;
      while (b > a && page[b - 1].type === "blank") b -= 1;
      return page.slice(a, b);
    })
    .filter((page) => page.length);
}

/**
 * 行 → 座標付きの部品。x は中心 0 の相対値、y は先頭 0 から下向き。
 *
 * opts: { sizes: {large, medium, small}, lineSpacing, contentWidth, pairGap, pairStyle, gridColumns }
 * measure(text, size, kind) → 幅 px / imageSize(file) → {w, h} | null
 * 戻り値: { items: [{ y, h, texts[], rule?, image? }], height, lastBlock: {top, height} }
 *   texts[] = { text, x, y (行の中心), align, size, kind }
 * minLastGap: 最後のまとまりの直前に最低限空ける高さ (中央で止めたとき前の行を画面外へ出す)。
 */
export function layoutCredits(rows, opts, measure, imageSize = () => null, { minLastGap = 0 } = {}) {
  const { sizes, lineSpacing, contentWidth: cw } = opts;
  const sizeOf = {
    large: sizes.large, medium: sizes.medium, heading: sizes.small, text: sizes.small,
    note: Math.max(8, sizes.small * 0.7), pair: sizes.small, grid: sizes.small,
  };
  const items = [];
  let y = 0;

  // 最後のまとまり = 最後の空き (空行 / [空き]) より後ろ。
  let lastStart = 0;
  rows.forEach((row, i) => { if (row.type === "blank" && i < rows.length - 1) lastStart = i + 1; });
  let lastTop = 0;

  const wrap = (text, maxW, size, kind) => (text
    ? wrapText(text, maxW, (s) => measure(s, size, kind), 50)
    : [""]);
  // cells: [{ lines, x, align, kind }] を 1 つの行ブロックにする。
  const pushCells = (cells, size) => {
    const lh = size * lineSpacing;
    const n = Math.max(...cells.map((c) => c.lines.length));
    const texts = [];
    for (const cell of cells) {
      cell.lines.forEach((text, i) => {
        if (text) texts.push({ text, x: cell.x, y: y + lh * (i + 0.5), align: cell.align, size, kind: cell.kind });
      });
    }
    const item = { y, h: lh * n, texts };
    items.push(item);
    y += item.h;
    return item;
  };

  rows.forEach((row, index) => {
    if (index === lastStart) {
      if (index > 0 && items.length) {
        const prev = items[items.length - 1];
        y = Math.max(y, prev.y + prev.h + minLastGap);
      }
      lastTop = y;
    }
    if (row.type === "blank") {
      y += sizes.small * lineSpacing * row.lines;
    } else if (row.type === "rule") {
      const h = sizes.small * lineSpacing;
      items.push({ y, h, texts: [], rule: { y: y + h / 2, width: cw * 0.5 } });
      y += h;
    } else if (row.type === "image") {
      const natural = imageSize(row.file);
      if (!natural) {
        pushCells([{ lines: [`（画像が見つかりません: ${row.file}）`], x: 0, align: "center", kind: "note" }], sizeOf.note);
      } else {
        const w = Math.min(cw, row.width || natural.w);
        const h = (natural.h / natural.w) * w;
        const pad = sizes.small * 0.4;
        items.push({ y, h: h + pad * 2, texts: [], image: { file: row.file, y: y + pad, w, h } });
        y += h + pad * 2;
      }
    } else if (row.type === "pair") {
      const size = sizeOf.pair;
      if (opts.pairStyle === "leader") {
        const half = cw * 0.46;
        const role = wrap(row.role, half, size, "role");
        const name = wrap(row.name, half, size, "text");
        const item = pushCells([
          { lines: role, x: -cw / 2, align: "left", kind: "role" },
          { lines: name, x: cw / 2, align: "right", kind: "text" },
        ], size);
        if (row.role && row.name) {
          const x0 = -cw / 2 + measure(role[0], size, "role") + size * 0.6;
          const x1 = cw / 2 - measure(name[0], size, "text") - size * 0.6;
          if (x1 - x0 > size) item.leader = { x0, x1, y: item.y + size * lineSpacing * 0.5 };
        }
      } else {
        const half = Math.max(size, (cw - opts.pairGap) / 2);
        pushCells([
          { lines: wrap(row.role, half, size, "role"), x: -opts.pairGap / 2, align: "right", kind: "role" },
          { lines: wrap(row.name, half, size, "text"), x: opts.pairGap / 2, align: "left", kind: "text" },
        ], size);
      }
    } else if (row.type === "grid") {
      const size = sizeOf.grid;
      const cols = Math.max(1, opts.gridColumns);
      const colW = cw / cols;
      for (let i = 0; i < row.items.length; i += cols) {
        const part = row.items.slice(i, i + cols);
        // 端数の行も中央にそろえる。
        pushCells(part.map((text, k) => ({
          lines: wrap(text, colW - size * 0.5, size, "text"),
          x: (k - (part.length - 1) / 2) * colW,
          align: "center",
          kind: "text",
        })), size);
      }
    } else if (row.text) {
      const size = sizeOf[row.type];
      pushCells([{ lines: wrap(row.text, cw, size, row.type), x: 0, align: "center", kind: row.type }], size);
    }
  });
  return { items, height: y, lastBlock: { top: lastTop, height: y - lastTop } };
}

/**
 * スクロールの時間割。戻り値の at(t) は t 秒 (流し始めから) の { y: 先頭行の画面 y, alpha }。
 *
 * ending = "stop_last": 最後のまとまりが画面中央に来たら止まり、holdSec 後に fadeSec で消える。
 * timing = "fit": 止めておく時間も含めて durationSec にちょうど収める / "speed": speed px/s 固定。
 */
export function scrollTimeline({
  height, lastBlock, viewHeight = 1080, durationSec, timing = "fit", speed = 120,
  ending = "scroll_out", holdSec = 0, fadeSec = 0,
}) {
  const stop = ending === "stop_last";
  const startY = viewHeight;
  const endY = stop
    ? Math.round(viewHeight / 2 - (lastBlock.top + lastBlock.height / 2))
    : -height;
  const distance = Math.max(0, startY - endY);
  const total = Math.max(0.1, Number(durationSec) || 0);
  const hold = stop ? Math.max(0, holdSec) : 0;
  let move;
  let decel; // 止まる直前の減速区間 (秒)
  let v;
  if (timing === "speed") {
    v = Math.max(1, speed);
    decel = stop ? Math.min(1.2, distance / v) : 0;
    move = distance / v + decel / 2;
  } else {
    // 止める時間が長すぎて流す時間が無くなるのを防ぐ (最低でも半分は流す)。
    move = total - Math.min(hold, total / 2);
    decel = stop ? Math.min(1.2, move) : 0;
    v = distance / (move - decel / 2);
  }
  const end = timing === "speed" ? move + hold : total;
  const at = (t) => {
    if (t < 0) return { y: startY, alpha: 0 };
    let moved;
    if (t >= move) moved = stop ? distance : distance + v * (t - move);
    else if (t <= move - decel) moved = v * t;
    else {
      const left = move - t;
      moved = distance - (v * left * left) / (2 * decel);
    }
    const alpha = !stop ? 1 : fadeSec > 0 ? clamp01((end - t) / fadeSec) : t < end ? 1 : 0;
    return { y: startY - moved, alpha };
  };
  return { at, move, end, velocity: v, distance };
}

/** ページ切り替え: t 秒での { index, alpha }。時間はページ数で等分。範囲外は index = -1。 */
export function pageAt(t, count, durationSec, fadeSec) {
  if (count <= 0 || t < 0 || t >= durationSec) return { index: -1, alpha: 0 };
  const span = durationSec / count;
  const index = Math.min(count - 1, Math.floor(t / span + 1e-9));
  const local = t - index * span;
  const fade = Math.min(Math.max(0, fadeSec), span / 2);
  const alpha = fade > 0 ? clamp01(Math.min(local, span - local) / fade) : 1;
  return { index, alpha };
}

/** 部品を縦 maxH ごとの束 (タイル) に分ける。部品の途中では切らない。 */
export function packTiles(items, maxH = 1024) {
  const tiles = [];
  for (const item of items) {
    const last = tiles[tiles.length - 1];
    if (last && item.y + item.h - last.y <= maxH) {
      last.items.push(item);
      last.h = item.y + item.h - last.y;
    } else {
      tiles.push({ y: item.y, h: item.h, items: [item] });
    }
  }
  return tiles;
}
