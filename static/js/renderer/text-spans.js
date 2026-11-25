// =============================================================================
// renderer/text-spans.js
//
// テロップの「部分書式」(範囲ごとの文字サイズ倍率・色) と「行別行間」のデータ操作。
// DOM / canvas / state を一切参照しない純粋関数だけを置く (node から直接テストできる:
// tools/check_telop_spans.mjs)。
//
// データ形式 (telop.style):
//   textSpans: [{ start, end, scale?, color? }]
//     start / end = 生テキスト上の code point index (改行も 1 文字、end は排他的)。
//     scale       = 文字サイズの倍率 (style.fontSize に掛ける。1 = 変更なしは持たない)。
//     color       = "#rrggbb" (持たなければ style.color)。
//     重なり無し・start 昇順・同じ書式の隣接は結合済み、を正規形とする。
//   lineGaps: { "<行 index>": px }
//     「行 i と行 i+1 の間」の行間に加算する px (style.lineSpacing とは独立に足す)。
//     0 は持たない。行 index は 0 起点 (= i 番目の改行に対応する)。
//
// index の基準を code point にしているのは、編集 UI (textarea の selectionStart を
// Array.from で数える) と揃えるため。描画側は grapheme 単位で組むので、grapheme の
// 先頭 code point の書式をその grapheme 全体に適用する。
// =============================================================================

export const TEXT_SPAN_SCALE_MIN = 0.1;
export const TEXT_SPAN_SCALE_MAX = 10;
export const LINE_GAP_DELTA_MIN = -500;
export const LINE_GAP_DELTA_MAX = 500;

const _HEX6 = /^#[0-9a-f]{6}$/i;
const _HEX3 = /^#[0-9a-f]{3}$/i;

function _normColor(value) {
  if (typeof value !== "string") return null;
  const t = value.trim();
  if (_HEX6.test(t)) return t.toLowerCase();
  if (_HEX3.test(t)) {
    return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toLowerCase();
  }
  return null;
}

function _normScale(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 1/1000 刻みに丸める (fontSpec 文字列 = レイアウトキャッシュのキーが無限に増えない)。
  const clamped = Math.max(TEXT_SPAN_SCALE_MIN, Math.min(TEXT_SPAN_SCALE_MAX, n));
  const rounded = Math.round(clamped * 1000) / 1000;
  return rounded === 1 ? null : rounded;
}

function _sameAttrs(a, b) {
  return (a.scale ?? null) === (b.scale ?? null) && (a.color ?? null) === (b.color ?? null);
}

function _makeSpan(start, end, scale, color) {
  const span = { start, end };
  if (scale != null) span.scale = scale;
  if (color != null) span.color = color;
  return span;
}

export function codePointLength(text) {
  let n = 0;
  // for...of は code point 単位で進む (Array.from より割り当てが少ない)。
  for (const _ch of String(text ?? "")) n += 1;
  return n;
}

// 任意の入力を正規形にする。textLength を渡すと範囲外を切り落とす。
// 重なった指定は「後ろに書かれたものが勝つ」(= 上書き) として解決する。
export function normalizeTextSpans(raw, textLength = null) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const limit = (textLength == null) ? Infinity : Math.max(0, Number(textLength) || 0);
  const items = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    let start = Math.floor(Number(item.start));
    let end = Math.floor(Number(item.end));
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    start = Math.max(0, start);
    end = Math.min(limit, end);
    if (end <= start) continue;
    const scale = _normScale(item.scale);
    const color = _normColor(item.color);
    if (scale == null && color == null) continue;
    items.push({ start, end, scale, color });
  }
  if (items.length === 0) return [];
  // 境界点で区切った各区間について、その区間を覆う最後の指定を採用する。
  const cuts = new Set();
  for (const it of items) { cuts.add(it.start); cuts.add(it.end); }
  const points = [...cuts].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    let hit = null;
    for (const it of items) {
      if (it.start <= a && it.end >= b) hit = it;
    }
    if (!hit) continue;
    const prev = out[out.length - 1];
    if (prev && prev.end === a && _sameAttrs(prev, hit)) prev.end = b;
    else out.push(_makeSpan(a, b, hit.scale, hit.color));
  }
  return out;
}

// [start, end) に書式を当てる。attrs のキーごとに:
//   undefined (キー無し) = その属性は触らない / null = その属性を解除 / 値 = 設定
export function applyTextSpanAttrs(spans, start, end, attrs = {}) {
  const base = normalizeTextSpans(spans);
  const s = Math.max(0, Math.floor(Number(start) || 0));
  const e = Math.floor(Number(end) || 0);
  if (e <= s) return base;
  const touchScale = Object.prototype.hasOwnProperty.call(attrs, "scale");
  const touchColor = Object.prototype.hasOwnProperty.call(attrs, "color");
  if (!touchScale && !touchColor) return base;
  const newScale = touchScale ? _normScale(attrs.scale) : null;
  const newColor = touchColor ? _normColor(attrs.color) : null;

  const cuts = new Set([s, e]);
  for (const sp of base) { cuts.add(sp.start); cuts.add(sp.end); }
  const points = [...cuts].sort((a, b) => a - b);
  const pieces = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    const cover = base.find((sp) => sp.start <= a && sp.end >= b) || null;
    let scale = cover?.scale ?? null;
    let color = cover?.color ?? null;
    if (a >= s && b <= e) {
      if (touchScale) scale = newScale;
      if (touchColor) color = newColor;
    }
    if (scale == null && color == null) continue;
    pieces.push({ start: a, end: b, scale, color });
  }
  return normalizeTextSpans(pieces);
}

// [start, end) の部分書式をすべて解除する。
export function clearTextSpanRange(spans, start, end) {
  return applyTextSpanAttrs(spans, start, end, { scale: null, color: null });
}

// テキスト編集 (changeStart から removed 文字を消して inserted 文字を入れた) に追従させる。
// 挿入された文字がどの書式になるかはワープロと同じ規則にする:
//   ・置き換え (removed > 0): 消した先頭の文字の書式を引き継ぐ
//     (書式付きの語を選択して打ち直しても書式が残る。IME の変換中は入力のたびに
//      「置き換え」が飛んでくるので、この規則でないと変換のたびに書式が剥がれる)
//   ・挿入のみ (removed = 0): 左隣の文字の書式を引き継ぐ
//     (範囲の途中・直後に打った文字は引き継ぐ / 範囲の直前に打った文字は引き継がない)
//   ・削除で空になった範囲は消える
export function shiftTextSpansForEdit(spans, changeStart, removed, inserted) {
  const base = normalizeTextSpans(spans);
  if (base.length === 0) return base;
  const p = Math.max(0, Math.floor(Number(changeStart) || 0));
  const r = Math.max(0, Math.floor(Number(removed) || 0));
  const n = Math.max(0, Math.floor(Number(inserted) || 0));
  if (r === 0 && n === 0) return base;
  const removedEnd = p + r;
  const delta = n - r;
  const out = [];
  for (const sp of base) {
    let start;
    if (sp.start < p) start = sp.start;
    else if (sp.start === p) start = (r > 0) ? p : p + n;
    else if (sp.start < removedEnd) start = p + n;
    else start = sp.start + delta;
    let end;
    if (sp.end < p) end = sp.end;
    else if (sp.end === p) end = (r === 0) ? p + n : p;
    else if (sp.end <= removedEnd) end = p + n;
    else end = sp.end + delta;
    if (end > start) out.push(_makeSpan(start, end, sp.scale ?? null, sp.color ?? null));
  }
  return normalizeTextSpans(out);
}

// "\n" で分割した各行について、行内 code point index に直した span 配列を返す。
// 書式の無い行は null。
export function sliceTextSpansByLines(spans, lineTexts) {
  const lines = Array.isArray(lineTexts) ? lineTexts : [];
  const base = normalizeTextSpans(spans);
  if (base.length === 0) return lines.map(() => null);
  const out = [];
  let offset = 0;
  for (const line of lines) {
    const len = codePointLength(line);
    const lineEnd = offset + len;
    let list = null;
    for (const sp of base) {
      const a = Math.max(sp.start, offset);
      const b = Math.min(sp.end, lineEnd);
      if (b <= a) continue;
      if (!list) list = [];
      list.push(_makeSpan(a - offset, b - offset, sp.scale ?? null, sp.color ?? null));
    }
    out.push(list);
    offset = lineEnd + 1; // +1 = "\n"
  }
  return out;
}

// [start, end) にかかっている書式の要約 (UI の現在値表示用)。
//   scale / color: 範囲全体で同じ値ならその値、書式なしなら null、混在なら "mixed"。
export function summarizeTextSpanRange(spans, start, end) {
  const base = normalizeTextSpans(spans);
  const s = Math.max(0, Math.floor(Number(start) || 0));
  const e = Math.floor(Number(end) || 0);
  if (e <= s) return { scale: null, color: null, any: false };
  const scales = new Set();
  const colors = new Set();
  let covered = 0;
  for (const sp of base) {
    const a = Math.max(sp.start, s);
    const b = Math.min(sp.end, e);
    if (b <= a) continue;
    covered += b - a;
    scales.add(sp.scale ?? null);
    colors.add(sp.color ?? null);
  }
  // 書式の付いていない文字が範囲内に残っていれば「なし」も候補に入れる。
  if (covered < e - s) { scales.add(null); colors.add(null); }
  const pick = (set) => (set.size === 1 ? [...set][0] : "mixed");
  return { scale: pick(scales), color: pick(colors), any: covered > 0 };
}

export function hasTextSpanScale(spans) {
  return Array.isArray(spans) && spans.some((sp) => sp && sp.scale != null && Number(sp.scale) !== 1);
}

export function maxTextSpanScale(spans) {
  let max = 1;
  if (Array.isArray(spans)) {
    for (const sp of spans) {
      const n = Number(sp?.scale);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return max;
}

// ---------------------------------------------------------------------------
// 行別行間
// ---------------------------------------------------------------------------

// lineCount を渡すと「存在しない行間」(= 最終行より後ろ) を落とす。
export function normalizeLineGaps(raw, lineCount = null) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const maxIdx = (lineCount == null) ? Infinity : Math.max(0, Number(lineCount) || 0) - 2;
  for (const [key, value] of Object.entries(raw)) {
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx > maxIdx) continue;
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n === 0) continue;
    out[idx] = Math.max(LINE_GAP_DELTA_MIN, Math.min(LINE_GAP_DELTA_MAX, n));
  }
  return out;
}

// テキスト編集に追従させる。行間 i は「i 番目の改行」に紐づくので、
//   newlinesBefore   = 変更位置より前にある改行の数
//   removedNewlines  = 削除された文字に含まれていた改行の数
//   insertedNewlines = 挿入された文字に含まれる改行の数
// で決まる。消えた改行の行間は破棄、後続は (inserted - removed) だけずらす。
export function shiftLineGapsForEdit(lineGaps, newlinesBefore, removedNewlines, insertedNewlines) {
  const base = normalizeLineGaps(lineGaps);
  const first = Math.max(0, Math.floor(Number(newlinesBefore) || 0));
  const r = Math.max(0, Math.floor(Number(removedNewlines) || 0));
  const n = Math.max(0, Math.floor(Number(insertedNewlines) || 0));
  if (r === 0 && n === 0) return base;
  const out = {};
  for (const [key, value] of Object.entries(base)) {
    const idx = Number(key);
    if (idx < first) out[idx] = value;
    else if (idx >= first + r) out[idx + n - r] = value;
  }
  return out;
}

// 編集前後のテキストから「どこが何文字変わったか」を共通接頭辞 / 接尾辞で推定する。
// (textarea の input イベントは差分をくれないため。個別字間の追従と同じ方式)
export function diffTextEdit(oldText, newText) {
  const oldArr = Array.from(String(oldText ?? ""));
  const newArr = Array.from(String(newText ?? ""));
  let p = 0;
  while (p < oldArr.length && p < newArr.length && oldArr[p] === newArr[p]) p += 1;
  let s = 0;
  while (s < oldArr.length - p && s < newArr.length - p
    && oldArr[oldArr.length - 1 - s] === newArr[newArr.length - 1 - s]) s += 1;
  const removed = oldArr.length - p - s;
  const inserted = newArr.length - p - s;
  const countNl = (arr, from, count) => {
    let c = 0;
    for (let i = from; i < from + count; i += 1) if (arr[i] === "\n") c += 1;
    return c;
  };
  return {
    start: p,
    removed,
    inserted,
    newlinesBefore: countNl(oldArr, 0, p),
    removedNewlines: countNl(oldArr, p, removed),
    insertedNewlines: countNl(newArr, p, inserted),
  };
}
