// =============================================================================
// visualizers/comment-feed-core.js
//
// 疑似コメント欄 (comment_feed) の純ロジック。DOM / three.js に依存しない
// (tools/check_comment_feed.mjs から直接 import して検証する)。
//
//   - 登録テキストの解析 (視聴者名 / コメント群 / 切り替え表)
//   - 到着列の生成 (シード付き決定的乱数。プロジェクト絶対時刻の固定原点から順に
//     生成するので、どの区間を切り出しても「通しで生成した列」の一部になる)
//   - 時刻 t の積み上げ位置 (前フレームの状態を持たない)
//   - 書記素単位の折り返し
//
// 仕様: dev_docs/plans/comment-feed.md
// =============================================================================

/** 到着アニメ (押し上げ・フェードイン) の秒数。 */
export const ARRIVAL_ANIM_SEC = 0.25;
/** 前詰め: 最初の切り替え行よりこれだけ前から生成を始める。 */
export const PREFILL_SEC = 90;
/** 到着間隔の下限 (秒)。 */
export const MIN_INTERVAL_SEC = 0.15;
/** 1 本の列で生成する件数の上限 (異常値の暴走よけ)。 */
export const MAX_ARRIVALS = 20000;

const FALLBACK_NAMES = Array.from({ length: 26 }, (_, i) => `視聴者${String.fromCharCode(65 + i)}`);

const NAME_COLORS = [
  "#e8507a", "#f08a24", "#d4a017", "#3fa34d", "#1f9e8f",
  "#2f86d6", "#5b6ee1", "#8e5bd6", "#c2509f", "#6d7f8f",
];

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

function nfc(value) {
  return String(value ?? "").normalize("NFC");
}

// ---------------------------------------------------------------------------
// 決定的乱数
// ---------------------------------------------------------------------------

function mix32(h) {
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

/** (seed, a, b) から [0, 1) の一様乱数。同じ引数なら必ず同じ値。 */
export function hashRand(seed, a, b = 0) {
  let h = mix32((Number(seed) | 0) ^ 0x9e3779b9);
  h = mix32(h ^ Math.imul((a | 0) + 0x7f4a7c15, 0x27d4eb2d));
  h = mix32(h ^ Math.imul((b | 0) + 0x165667b1, 0x61c88647));
  return h / 4294967296;
}

/** 文字列の 32bit ハッシュ (名前の色・群 ID の塩に使う)。 */
export function stringHash(text) {
  let h = 2166136261;
  const s = nfc(text);
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return mix32(h >>> 0);
}

export function autoNameColor(name) {
  return NAME_COLORS[stringHash(name) % NAME_COLORS.length];
}

// ---------------------------------------------------------------------------
// 書記素
// ---------------------------------------------------------------------------

let _segmenter = null;
export function graphemes(text) {
  const s = nfc(text);
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    if (!_segmenter) _segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
    return Array.from(_segmenter.segment(s), (seg) => seg.segment);
  }
  return Array.from(s);
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;
export function isEmojiGrapheme(g) {
  return EMOJI_RE.test(String(g || ""));
}

// ---------------------------------------------------------------------------
// テキスト解析
// ---------------------------------------------------------------------------

function splitPipe(line) {
  const m = /[|｜]/.exec(line);
  if (!m) return null;
  return [line.slice(0, m.index).trim(), line.slice(m.index + 1).trim()];
}

/** アイコン指定 (絵文字 / 画像ファイル名) を解釈する。空なら自動。 */
export function parseIcon(raw) {
  const s = nfc(raw).trim();
  if (!s) return { kind: "auto", value: "" };
  if (IMAGE_EXT_RE.test(s) && !/[\\/]/.test(s)) return { kind: "image", value: s };
  const g = graphemes(s);
  return { kind: "emoji", value: g[0] || "" };
}

/** 視聴者名リスト: 1 行 1 名、`名前 | アイコン`。 */
export function parseNames(text) {
  const out = [];
  for (const rawLine of nfc(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = splitPipe(line);
    if (parts) {
      if (!parts[0]) continue;
      out.push({ name: parts[0], icon: parseIcon(parts[1]) });
    } else {
      out.push({ name: line, icon: { kind: "auto", value: "" } });
    }
  }
  return out;
}

/** コメント群の本文: 1 行 1 件。`名前 | 本文` で名前固定、`\n` (2 文字) で改行。 */
export function parseComments(text) {
  const out = [];
  for (const rawLine of nfc(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = splitPipe(line);
    let name = null;
    let body = line;
    if (parts && parts[0] && parts[1]) {
      name = parts[0];
      body = parts[1];
    }
    body = body.replace(/\\n/g, "\n");
    if (!body.trim()) continue;
    out.push({ text: body, name });
  }
  return out;
}

/** `m:ss` / `m:ss.f` / `h:mm:ss` / 秒数 → 秒。解釈できなければ null。 */
export function parseTimeSec(value) {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  const s = nfc(value).trim().replace(/：/g, ":").replace(/[０-９．]/g,
    (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (!s) return null;
  const parts = s.split(":");
  if (parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i].trim();
    if (!/^\d+(\.\d+)?$/.test(p)) return null;
    total = total * 60 + Number(p);
  }
  return Number.isFinite(total) ? total : null;
}

/** 秒 → `m:ss` (小数があれば `m:ss.f`)。 */
export function formatTimeSec(sec) {
  const v = Math.max(0, Number(sec) || 0);
  const tenths = Math.round(v * 10);
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const ss = String(whole % 60).padStart(2, "0");
  const head = h > 0 ? `${h}:${String(m).padStart(2, "0")}` : String(m);
  return frac ? `${head}:${ss}.${frac}` : `${head}:${ss}`;
}

/**
 * コメント群の出す順番。
 *   random: 全件を一巡するまで同じコメントを出さないランダム (既定)
 *   loop:   入力順。最後まで出したら最初から
 *   once:   入力順に 1 回だけ。出し切ったら、その群の区間は新しいコメントが来ない
 * 入力順のとき、群に戻ってきたら続きから出す (最初からやり直さない)。
 */
export const COMMENT_ORDERS = ["random", "loop", "once"];
export function normalizeOrder(value) {
  const v = String(value || "");
  return COMMENT_ORDERS.includes(v) ? v : "random";
}

/** params.feed を扱いやすい形へ。壊れた値・欠損は既定に倒す。 */
export function normalizeFeed(feed) {
  const raw = feed && typeof feed === "object" ? feed : {};
  const names = parseNames(raw.names);
  const groups = [];
  const seenIds = new Set();
  for (const [i, g] of (Array.isArray(raw.groups) ? raw.groups : []).entries()) {
    if (!g || typeof g !== "object") continue;
    let id = nfc(g.id).trim() || `g${i + 1}`;
    while (seenIds.has(id)) id = `${id}_`;
    seenIds.add(id);
    const rate = Number(g.rate);
    groups.push({
      id,
      name: nfc(g.name).trim() || `群 ${i + 1}`,
      rate: Number.isFinite(rate) ? Math.max(1, Math.min(600, rate)) : 30,
      order: normalizeOrder(g.order),
      comments: parseComments(g.comments),
    });
  }
  const schedule = [];
  for (const [i, row] of (Array.isArray(raw.schedule) ? raw.schedule : []).entries()) {
    if (!row || typeof row !== "object") continue;
    const at = parseTimeSec(row.at);
    if (at == null) continue;
    schedule.push({ atSec: at, groupId: nfc(row.groupId).trim(), order: i });
  }
  // 同時刻は後に書いた行を優先 (安定ソート + 後勝ち)。
  schedule.sort((a, b) => a.atSec - b.atSec || a.order - b.order);
  const dedup = [];
  for (const row of schedule) {
    if (dedup.length && dedup[dedup.length - 1].atSec === row.atSec) dedup[dedup.length - 1] = row;
    else dedup.push(row);
  }
  if (dedup.length === 0 && groups.length > 0) dedup.push({ atSec: 0, groupId: groups[0].id, order: 0 });
  return { names, groups, schedule: dedup.map(({ atSec, groupId }) => ({ atSec, groupId })) };
}

// ---------------------------------------------------------------------------
// 到着列の生成
// ---------------------------------------------------------------------------

function groupAt(schedule, groupsById, t) {
  // 戻り値 { group|null, rowIdx }。最初の行より前は最初の行の群 (前詰め区間)。
  let idx = 0;
  for (let i = 0; i < schedule.length; i += 1) {
    if (schedule[i].atSec <= t) idx = i;
    else break;
  }
  const row = schedule[idx];
  return { group: row ? (groupsById.get(row.groupId) || null) : null, rowIdx: idx };
}

/**
 * 到着列を生成する。列は params (feed / seed / jitter / burst / blendSec / prefill) だけで
 * 決まり、endSec はどこまで作るかだけを決める (同じ params なら endSec が違っても
 * 共通部分は同一 = 区間ごとに作り直しても見た目が揃う)。
 *
 * @returns {{ arrivals: Array<{t:number, name:string, icon:object, text:string, groupId:string, index:number}>, originSec:number }}
 */
export function buildArrivals(feedRaw, options = {}) {
  const feed = feedRaw && feedRaw.schedule && feedRaw.groups && Array.isArray(feedRaw.names)
    ? feedRaw : normalizeFeed(feedRaw);
  const seed = Math.round(Number(options.seed) || 1);
  const jitter = clamp01(options.jitter ?? 0.7);
  const burst = clamp01(options.burst ?? 0.3);
  const blendSec = Math.max(0, Number(options.blendSec ?? 3) || 0);
  const prefill = options.prefill !== false && options.prefill !== "off";
  const endSec = Math.max(0, Number(options.endSec) || 0);

  const arrivals = [];
  const schedule = feed.schedule;
  if (!schedule.length || !feed.groups.length) return { arrivals, originSec: 0 };
  const groupsById = new Map(feed.groups.map((g) => [g.id, g]));
  const names = feed.names.length
    ? feed.names
    : FALLBACK_NAMES.map((name) => ({ name, icon: { kind: "auto", value: "" } }));
  const iconByName = new Map(names.map((n) => [n.name, n.icon]));

  const originSec = schedule[0].atSec - (prefill ? PREFILL_SEC : 0);
  // 群ごとのシャッフル袋
  const bags = new Map();
  const recentNames = [];
  const avoidRecent = names.length >= 4 ? 3 : Math.max(0, names.length - 1);

  const drawComment = (group, k) => {
    let bag = bags.get(group.id);
    if (!bag) {
      bag = { order: [], pos: 0, round: 0, last: -1, salt: stringHash(group.id) };
      bags.set(group.id, bag);
    }
    const n = group.comments.length;
    if (group.order === "loop" || group.order === "once") {
      // 入力順: bag.pos を通し番号として使う。
      if (group.order === "once" && bag.pos >= n) return null;
      const idx = bag.pos % n;
      bag.pos += 1;
      bag.last = idx;
      return group.comments[idx];
    }
    if (bag.pos >= bag.order.length) {
      // Fisher–Yates を決定的乱数で
      const order = Array.from({ length: n }, (_, i) => i);
      for (let i = n - 1; i > 0; i -= 1) {
        const j = Math.floor(hashRand(seed ^ bag.salt, bag.round, i) * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      // 袋の継ぎ目で同じ本文が続かないように
      if (n > 1 && order[0] === bag.last) [order[0], order[1]] = [order[1], order[0]];
      bag.order = order;
      bag.pos = 0;
      bag.round += 1;
    }
    const idx = bag.order[bag.pos];
    bag.pos += 1;
    bag.last = idx;
    return group.comments[idx];
  };

  const nameIndex = new Map(names.map((n, i) => [n.name, i]));
  const rememberName = (idx) => {
    if (idx == null || idx < 0) return;
    recentNames.push(idx);
    if (recentNames.length > 8) recentNames.shift();
  };
  const drawName = (k) => {
    const recent = avoidRecent > 0 ? recentNames.slice(-avoidRecent) : [];
    let pick = Math.floor(hashRand(seed, k, 7) * names.length);
    for (let attempt = 1; attempt < 6 && recent.includes(pick); attempt += 1) {
      pick = Math.floor(hashRand(seed, k, 7 + attempt) * names.length);
    }
    // それでも直近と重なるなら、そこから順に空いている人を探す (決定的)。
    for (let step = 0; step < names.length && recent.includes(pick); step += 1) {
      pick = (pick + 1) % names.length;
    }
    rememberName(pick);
    return names[pick];
  };

  let t = originSec;
  let k = 0;
  while (t <= endSec && arrivals.length < MAX_ARRIVALS) {
    const { group, rowIdx } = groupAt(schedule, groupsById, t);
    if (!group || group.comments.length === 0) {
      // 「止める」区間 (または空の群): 次の行の時刻まで飛ぶ。
      const next = schedule[rowIdx + 1];
      if (!next) break;
      t = next.atSec + hashRand(seed, k, 3) * (60 / 30);
      k += 1;
      continue;
    }
    const mean = 60 / group.rate;
    const u = hashRand(seed, k, 1);
    const expo = -Math.log(1 - u) * mean;
    let interval = mean + (expo - mean) * jitter;
    if (hashRand(seed, k, 2) < burst * 0.35) interval = mean * (0.08 + 0.22 * hashRand(seed, k, 4));
    interval = Math.max(MIN_INTERVAL_SEC, Math.min(interval, mean * 4));
    // 群の切り替え時刻をまたぐ到着は、切り替え時刻から新しい群の間隔で取り直す。
    const nextRow = schedule[rowIdx + 1];
    if (nextRow && t + interval > nextRow.atSec && t < nextRow.atSec) {
      const nextGroup = groupsById.get(nextRow.groupId);
      if (nextGroup && nextGroup.comments.length > 0) {
        t = nextRow.atSec + Math.min(interval, 60 / nextGroup.rate) * hashRand(seed, k, 5);
      } else {
        t = nextRow.atSec;
      }
      k += 1;
      continue;
    }
    t += interval;
    if (t > endSec) break;
    // 到着時刻 t の群 (なじませ: 切り替え直後は前の群が確率を下げながら混ざる)
    const at = groupAt(schedule, groupsById, t);
    let useGroup = at.group;
    if (!useGroup || useGroup.comments.length === 0) {
      k += 1;
      continue;
    }
    const row = schedule[at.rowIdx];
    const prevRow = schedule[at.rowIdx - 1];
    if (blendSec > 0 && prevRow && t >= row.atSec && t - row.atSec < blendSec) {
      const prevGroup = groupsById.get(prevRow.groupId);
      if (prevGroup && prevGroup.comments.length > 0 && prevGroup !== useGroup) {
        const pOld = 0.85 * (1 - (t - row.atSec) / blendSec);
        if (hashRand(seed, k, 6) < pOld) useGroup = prevGroup;
      }
    }
    const comment = drawComment(useGroup, k);
    if (!comment) {
      // 「入力順に 1 回だけ」を出し切った群: この到着は無し (止める区間と同じ扱い)。
      k += 1;
      continue;
    }
    let viewer;
    if (comment.name) {
      viewer = { name: comment.name, icon: iconByName.get(comment.name) || { kind: "auto", value: "" } };
      rememberName(nameIndex.get(comment.name));
    } else {
      viewer = drawName(k);
    }
    arrivals.push({
      t,
      name: viewer.name,
      icon: viewer.icon,
      text: comment.text,
      groupId: useGroup.id,
      index: arrivals.length,
    });
    k += 1;
  }
  return { arrivals, originSec };
}

/** 前のパートから次のパートへ持ち越す到着の数の上限 (欄に見えうる件数より十分多く)。 */
export const MAX_CARRY = 300;

/**
 * 「前のパートから続ける」: 前のパートたち (古い順) の終わりに見えていたコメントを、
 * 時刻を負にずらして自分の到着列の手前に積む。
 *
 * 各パートの到着列は、そのパート自身の params とプロジェクト内の時刻だけで決まる
 * (前のパートがあるパートは前詰めしない = 持ち越した分が最初から欄を埋めている)。
 * 持ち越すのは「パートの長さより前に来た」分だけで、次のパートの 0 秒 = 前のパートの長さ。
 * つまり次のパートの 0 秒の欄 = 前のパートの最後のフレームの直後の欄。
 *
 * @param previous [{ lengthSec, params: { feed, seed, jitter, burst, blendSec, prefill } }] 古い順
 * @param own { feed, seed, jitter, burst, blendSec, prefill, endSec } 自分の分
 * @returns {{ arrivals, carried:number }} arrivals は t 昇順で index を振り直したもの
 */
export function buildChainedArrivals(previous, own) {
  let carried = [];
  let hasPrevious = false;
  for (const part of Array.isArray(previous) ? previous : []) {
    const p = part?.params || {};
    const lengthSec = Math.max(0, Number(part?.lengthSec) || 0);
    const mine = buildArrivals(p.feed, {
      seed: p.seed, jitter: p.jitter, burst: p.burst, blendSec: p.blendSec,
      prefill: hasPrevious ? false : p.prefill,
      endSec: lengthSec,
    }).arrivals;
    const upToEnd = mergeByTime(carried, mine).filter((a) => a.t < lengthSec);
    carried = upToEnd.slice(-MAX_CARRY).map((a) => ({ ...a, t: a.t - lengthSec }));
    hasPrevious = true;
  }
  const mine = buildArrivals(own?.feed, {
    ...own,
    prefill: hasPrevious ? false : own?.prefill,
  }).arrivals;
  const arrivals = mergeByTime(carried, mine).map((a, index) => ({ ...a, index }));
  return { arrivals, carried: carried.length };
}

function mergeByTime(a, b) {
  // 安定: 同時刻は前のパートの分を先に。
  return [...a, ...b].map((x, i) => ({ x, i })).sort((p, q) => p.x.t - q.x.t || p.i - q.i).map((p) => p.x);
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

// ---------------------------------------------------------------------------
// 積み上げ位置
// ---------------------------------------------------------------------------

function easeOutCubic(x) {
  const v = 1 - clamp01(x);
  return 1 - v * v * v;
}

/** arrivals (t 昇順) のうち t 以前に来た最後の index (無ければ -1)。 */
export function lastArrivedIndex(arrivals, t) {
  let lo = 0;
  let hi = arrivals.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arrivals[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 時刻 t に見えている項目と位置。
 * @param heightOf (arrival) => 項目の高さ px
 * @returns {{ items: Array<{arrival, bottom:number, height:number, enter:number, alpha:number}>, animating:boolean, newest:number }}
 *   bottom は欄の下端からの距離 (0 = 一番下)。enter は到着アニメの進み具合 0..1。
 */
export function layoutAt(arrivals, t, { heightOf, gap = 12, areaHeight = 1000, fadeBand = 80 } = {}) {
  const newest = lastArrivedIndex(arrivals, t);
  const items = [];
  let offset = 0;
  let animating = false;
  for (let i = newest; i >= 0; i -= 1) {
    const a = arrivals[i];
    const enter = easeOutCubic((t - a.t) / ARRIVAL_ANIM_SEC);
    if (enter < 1) animating = true;
    const h = Math.max(1, Number(heightOf(a)) || 1);
    const bottom = offset;
    const top = bottom + h; // 下端からの上端位置
    if (bottom > areaHeight) break;
    const distToTop = areaHeight - top; // 欄の上端までの余り
    let alpha = enter;
    if (distToTop < fadeBand) alpha *= clamp01((distToTop + h * 0.5) / (fadeBand + h * 0.5));
    if (alpha > 0.001) items.push({ arrival: a, bottom, height: h, enter, alpha });
    offset += (h + gap) * enter;
  }
  return { items, animating, newest };
}

// ---------------------------------------------------------------------------
// 折り返し
// ---------------------------------------------------------------------------

const NO_LINE_START = new Set(Array.from("、。，．,.！？!?」』）)]】〉》ーぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ…‥～〜・：；:;"));

/**
 * 書記素単位で折り返す。ZWJ 絵文字・肌色修飾・国旗は割らない。
 * @param measure (string) => 幅 px
 * @returns string[] (maxLines を超える分は最後の行を「…」で省略)
 */
export function wrapText(text, maxWidth, measure, maxLines = 3) {
  const lines = [];
  const limit = Math.max(1, Math.round(Number(maxLines) || 1));
  const width = Math.max(1, Number(maxWidth) || 1);
  const paragraphs = nfc(text).split("\n");
  let truncated = false;
  for (let pi = 0; pi < paragraphs.length; pi += 1) {
    const gs = graphemes(paragraphs[pi]);
    let cur = [];
    for (let i = 0; i < gs.length; i += 1) {
      const g = gs[i];
      const trial = cur.join("") + g;
      if (cur.length > 0 && measure(trial) > width) {
        // 行頭禁則: 次の行頭に来る文字が禁則なら前の 1 文字を一緒に送る
        let carry = [];
        if (NO_LINE_START.has(g) && cur.length > 1) carry = [cur.pop()];
        // 英数字の単語途中なら、行内に空白があればそこで切る
        if (!carry.length && /[A-Za-z0-9]/.test(g) && /[A-Za-z0-9]/.test(cur[cur.length - 1] || "")) {
          const sp = cur.lastIndexOf(" ");
          if (sp > 0) carry = cur.splice(sp + 1);
        }
        lines.push(cur.join("").replace(/\s+$/, ""));
        cur = [...carry, g];
        if (lines.length >= limit) {
          truncated = true;
          break;
        }
      } else {
        cur.push(g);
      }
    }
    if (truncated) break;
    lines.push(cur.join(""));
    if (lines.length >= limit) {
      truncated = pi < paragraphs.length - 1;
      break;
    }
  }
  if (lines.length > limit) lines.length = limit;
  if (truncated && lines.length) {
    const last = graphemes(lines[lines.length - 1]);
    while (last.length > 0 && measure(last.join("") + "…") > width) last.pop();
    lines[lines.length - 1] = `${last.join("")}…`;
  }
  return lines.length ? lines : [""];
}
