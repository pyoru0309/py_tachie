// =============================================================================
// renderer/text-core.js
//
// テキスト描画のコア層 (グリフ展開・行レイアウト・縁取り・光彩・影)。
//
// 設計の出発点はテロップだが、MV 文字 / タイトルコンポジションでも共通で
// 使うため telop.js から分離した。UI ファイル (telop.js) には描画関数を残さない。
//
// API:
//   drawTextLines(ctx, params)
//     1 行ずつ fontSpec/letterSpacing/opticalKerning/baseline/outline を解決して
//     ctx に直接描く。glow/dropShadow は呼び出し側で silhouette を経由して描く
//     ことを想定し、本関数は fill + stroke だけを担う。
//
//   createTextSilhouetteCanvas(width, height, drawParams)
//   tintSilhouetteCanvas(silCanvas, hex, opacity, slot)
//   releaseTextScratch()
//     scratch canvas プール。glow / dropShadow の中間バッファ。Pillow が
//     描いていた頃と違って GPU 側でブラーをかけるため、bbox + 4σ ぶんの
//     margin だけ確保する (1920×1080 で確保しない)。
//
//   drawCaptionClip(ctx, telop, timelineSec)
//     telops 配列のうち 1 件分を従来の drawTelopsOnCanvas と完全に同じ
//     パラメータ・順序で描く。drawTelopsOnCanvas / drawTextClip(kind=caption)
//     はどちらもこれを呼ぶ。
//
// 既存テロップの見た目を 1px も変えないため、関数の中身は telop.js から
// 機械的に切り出している。state 参照 (telopDefaults / defaultFont) や
// 表示判定 (isTelopActiveAtSec) の依存も残している。
// =============================================================================

import { state } from "../state.js";
import { hexToRgba } from "../utils.js";
import {
  fontFamilyCssStack,
  resolveFontWeightCss,
} from "../font.js";
import { isTelopActiveAtSec } from "../scenario.js";
import {
  layoutTextRun,
  measureTextRunWidth,
  computeOpticalMedianGapForLines,
  sliceCharKerningByLines,
  splitGraphemes,
} from "./text-layout.js";
import {
  normalizeTextSpans,
  sliceTextSpansByLines,
  normalizeLineGaps,
  codePointLength,
} from "./text-spans.js";
import {
  layoutTextColumn,
  getVerticalStore,
  ensureVerticalGlyphs,
  PUNCT_FALLBACK_SHIFT_EM,
  SMALL_KANA_FALLBACK_SHIFT_EM,
} from "./text-vertical.js";

// グリフ列を 1 行ずつ ctx に描画する。
//
// params:
//   textLeft, textTop                  描画原点 (anchor から padding を加味済み)
//   lines                              改行分割済みテキスト
//   baseLineWidths/Ascents/Descents/Heights  layoutTextRun (or measureText) の結果
//   baseW                              最長行の幅 (align 計算用)
//   lineGap                            行間 (extra)
//   outlineWidth                       stroke 半幅 px
//   fontSpec                           ctx.font 用文字列
//   align                              "left" | "center" | "right"
//   fillStyle, strokeStyle             描画色 (silhouette のときは白)
//   useStroke                          outline を描くか
//   letterSpacing                      px (optical OFF のときのみ参照)
//   enableOpticalKerning, opticalKerningHighQuality, fontSize  optical 詰め用
//   glyphTransformFn (任意)            (globalCharIdx, char) => { dx?, dy?, scale?, alpha?, visible? } | null
//                                      enableOpticalKerning=true のときのみ機能。
//                                      pop_per_char のように「グリフ単位 transform」を入れる用途。
//                                      visible:false でそのグリフをスキップ。null/undefined のグリフは通常描画。
//   lineGaps (任意)                    行別行間。[i] = 行 i と行 i+1 の間 (px)。無ければ全行 lineGap。
//   richLines (任意)                   部分書式 (範囲ごとのサイズ・色) つきテロップの行レイアウト。
//                                      [i] = { glyphs: [{ text, x, drawable, fontSpec, color }] }。
//                                      あるときは他の描画経路を使わず、必ずこのグリフ座標で描く。
//   useSpanColors (任意)               true のときだけ richLines / vertical.glyphColors の色で塗る。
//                                      シルエット (光彩・影・アウトライン) は単色で焼くので false のまま。

// 行 i の次の行までの行間 (px)。行別行間が無ければ全行共通の lineGap。
function _lineGapAfter(params, i) {
  const gaps = params.lineGaps;
  return (gaps && gaps[i] != null) ? gaps[i] : params.lineGap;
}

export function drawTextLines(ctx, params) {
  // 縦書き (params.vertical あり) は専用経路へ。silhouette (glow/影/縁取り) も
  // 同じ params を spread して呼ぶため、この 1 箇所のディスパッチで全効果が縦書き対応になる。
  if (params.vertical) {
    drawTextColumns(ctx, params);
    return;
  }
  const {
    textLeft, textTop, lines, baseLineWidths, baseLineAscents, baseLineHeights,
    baseW, outlineWidth, fontSpec, align,
    fillStyle, strokeStyle, useStroke, letterSpacing,
    enableOpticalKerning = false, opticalKerningHighQuality = false, fontSize = 0,
    glyphTransformFn = null,
    medianGapOverride = null,
    // R8: useRunLayout=true なら optical OFF でも layoutTextRun 経路で描く
    // (個別文字間 charKerningByLine を行ごとに適用するため)。
    useRunLayout = enableOpticalKerning,
    charKerningByLine = null,
    richLines = null,
    useSpanColors = false,
  } = params;
  ctx.save();
  ctx.font = fontSpec;
  // textBaseline = "bottom" で各行の bbox 下端を y に揃える。alphabetic baseline で揃えると
  // 「Latin が em-box の上方にデザインされた日本語フォント」(yawarakadragon 等) で Latin が
  // 浮いて見えるため、Pillow 側の anchor="lb" と挙動を統一しつつ視覚的に下端を揃える。
  ctx.textBaseline = "bottom";
  ctx.fillStyle = fillStyle;
  // ctx.letterSpacing は対応ブラウザ (Chrome 99+, Safari 16.4+) でのみ機能。
  // 未対応時は手動 fallback (1文字ずつ描画) に切り替える。
  const lsPx = Number(letterSpacing) || 0;
  // run layout (optical kerning ON / 個別字間あり) と部分書式つき (richLines) は
  // layoutTextRun の glyph 座標で 1 文字ずつ描くため ctx.letterSpacing は使わない。
  // 設定したままグリフを計測すると measureText の幅に文字間が含まれてしまい、
  // layoutTextRun が足す文字間と二重になる (しかも計測結果は fontSpec 単位で
  // キャッシュされるので、同じ書体の他のテロップにまで波及する)。
  let useNativeLetterSpacing = false;
  if (!useRunLayout && !richLines) {
    try {
      if ("letterSpacing" in ctx) {
        ctx.letterSpacing = `${lsPx}px`;
        useNativeLetterSpacing = true;
      }
    } catch (_e) {
      useNativeLetterSpacing = false;
    }
  }
  const doStroke = useStroke && outlineWidth > 0;
  if (doStroke) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = outlineWidth * 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.miterLimit = 2;
  }
  // ★ アウトラインの「穴」対策 (グリフ間): 全グリフ stroke → 全グリフ fill の 2 パス化。
  //   per-glyph に stroke→fill を交互に描くと、隣接グリフ / 負の行間で重なった隣接行の
  //   stroke が直前グリフの fill を上書きし、塗り内部に縁色のスジ / 穴ができる。
  //   stroke を全部先に敷けば fill より前面に出ないので重なりもきれいに塗り潰される。
  //   ※ strokeText 自体の巻き方向起因の穴 (濁点等) は drawCaptionClip 側の
  //     「塗りシルエット膨張アウトライン」で対処するため、ここは素の strokeText でよい。
  const { baseLineDescents } = params;
  ctx.fillStyle = fillStyle;
  const phases = doStroke ? ["stroke", "fill"] : ["fill"];
  for (const phase of phases) {
    const isStroke = phase === "stroke";
    // 1 グリフ分の stroke or fill を描く小ヘルパ (transform は呼び出し側で適用済み)。
    const paint = (str, px, py) => {
      if (isStroke) ctx.strokeText(str, px, py);
      else ctx.fillText(str, px, py);
    };
    // グリフ 1 個を transform (glyphTransformFn の戻り値) つきで描く。
    const paintGlyph = (str, gx, baselineY, t) => {
      if (t && (t.dx || t.dy || (t.scale != null && t.scale !== 1) || (t.alpha != null && t.alpha !== 1))) {
        ctx.save();
        const dx = Number(t.dx) || 0;
        const dy = Number(t.dy) || 0;
        const sc = (t.scale != null && Number.isFinite(t.scale)) ? Number(t.scale) : 1;
        const al = (t.alpha != null && Number.isFinite(t.alpha)) ? Number(t.alpha) : 1;
        ctx.translate(gx + dx, baselineY + dy);
        if (sc !== 1) ctx.scale(sc, sc);
        if (al !== 1) ctx.globalAlpha = (ctx.globalAlpha ?? 1) * al;
        paint(str, 0, 0);
        ctx.restore();
      } else {
        paint(str, gx, baselineY);
      }
    };
    let glyphTopY = textTop + outlineWidth;
    let globalCharIdx = 0;   // 行をまたいだ通し文字インデックス (glyphTransformFn に渡す)
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] || " ";
      const lineW = baseLineWidths[i];
      let x = textLeft + outlineWidth;
      if (align === "right") x = textLeft + outlineWidth + (baseW - lineW);
      else if (align !== "left") x = textLeft + outlineWidth + (baseW - lineW) / 2;
      const bottomY = glyphTopY + baseLineHeights[i];
      if (richLines) {
        // 部分書式: グリフごとに書体サイズ (と本体 fill では色) を切り替えて描く。
        // サイズの違う文字も同じ alphabetic baseline に載せる (= 行の下端 - 行の descent)。
        ctx.textBaseline = "alphabetic";
        const baselineY = bottomY - (baseLineDescents?.[i] ?? 0);
        let curFont = fontSpec;
        for (const g of richLines[i].glyphs) {
          if (g.drawable === false) {
            globalCharIdx += 1;
            continue;
          }
          const t = glyphTransformFn ? glyphTransformFn(globalCharIdx, g.text) : null;
          if (t && t.visible === false) {
            globalCharIdx += 1;
            continue;
          }
          if (g.fontSpec !== curFont) {
            ctx.font = g.fontSpec;
            curFont = g.fontSpec;
          }
          if (!isStroke && useSpanColors) ctx.fillStyle = g.color || fillStyle;
          paintGlyph(g.text, x + g.x, baselineY, t);
          globalCharIdx += 1;
        }
        if (curFont !== fontSpec) ctx.font = fontSpec;
        if (!isStroke && useSpanColors) ctx.fillStyle = fillStyle;
        ctx.textBaseline = "bottom";
      } else if (useRunLayout) {
        // run layout: layoutTextRun が決めた glyph[].x で 1 文字ずつ。
        // optical OFF + charKerning のみでも同経路で描く (= 個別文字間を反映)。
        // baseline は手動 letter_spacing 経路と同じ理由で alphabetic に揃える。
        ctx.textBaseline = "alphabetic";
        const baselineY = bottomY - (baseLineDescents?.[i] ?? 0);
        const run = layoutTextRun(ctx, line, {
          fontSpec,
          fontSize,
          letterSpacing: lsPx,
          opticalKerning: enableOpticalKerning,
          opticalKerningHighQuality,
          outlineWidth,
          medianGapOverride,
          charKerning: charKerningByLine ? charKerningByLine[i] : null,
        });
        for (const g of run.glyphs) {
          if (g.drawable === false) {
            // drawable=false (空白トークン) は描画スキップだが、グリフ番号は進める
            // (pop_per_char の per-char delay が空白で詰まないようにする)。
            globalCharIdx += 1;
            continue;
          }
          const gx = x + g.x;
          const t = glyphTransformFn ? glyphTransformFn(globalCharIdx, g.text) : null;
          if (t && t.visible === false) {
            globalCharIdx += 1;
            continue;
          }
          paintGlyph(g.text, gx, baselineY, t);
          globalCharIdx += 1;
        }
        ctx.textBaseline = "bottom";
      } else if (useNativeLetterSpacing || lsPx === 0) {
        paint(line, x, bottomY);
      } else {
        // 手動 letterSpacing 経路: 1 文字ずつ描く必要がある。textBaseline="bottom" のまま
        // 描くと各文字の bbox 下端で揃ってしまい (v は baseline、y は descender 底)、
        // v/y が他の文字に対して浮き上がって見える。alphabetic baseline に切り替えて
        // 「全文字共通のベースライン」で並べる。
        ctx.textBaseline = "alphabetic";
        const baselineY = bottomY - (baseLineDescents?.[i] ?? 0);
        let cx = x;
        for (const ch of line) {
          paint(ch, cx, baselineY);
          cx += ctx.measureText(ch).width + lsPx;
        }
        ctx.textBaseline = "bottom";
      }
      glyphTopY += baseLineHeights[i] + _lineGapAfter(params, i) + outlineWidth * 2;
    }
  }
  ctx.restore();
}

// 縦書きの各カラムの左端 X。columns[0] が最右カラム。drawTextColumns と
// _textBodyRects (座布団) の両方がこれを使う (= 片方だけずれない)。
// 行別行間 (vertical.colGaps[i] = カラム i と i+1 の間) があれば左から積み上げる。
function _columnXs(params) {
  const { textLeft, outlineWidth, vertical } = params;
  const { columns, colWidth, colGap, colGaps = null } = vertical;
  const n = columns.length;
  const xs = new Array(n);
  const base = textLeft + outlineWidth;
  if (!colGaps) {
    const colStride = colWidth + colGap + outlineWidth * 2;
    for (let i = 0; i < n; i += 1) xs[i] = base + (n - 1 - i) * colStride;
    return xs;
  }
  if (n > 0) xs[n - 1] = base;
  for (let i = n - 2; i >= 0; i -= 1) {
    xs[i] = xs[i + 1] + colWidth + (colGaps[i] ?? colGap) + outlineWidth * 2;
  }
  return xs;
}

// 縦書き描画。drawTextLines と同じ contract (stroke→fill 2 パス /
// glyphTransformFn / fillStyle / strokeStyle) を守りつつ、カラム (= 横書きの行)
// を右→左に並べて 1 グリフずつ描く。
//
// params.vertical: {
//   columns: [{ glyphs, height }]   layoutTextColumn の結果 (行順 = 右から)
//   colWidth                        カラム幅 (= fontSize)
//   colGap                          カラム間隔 (横書きの lineGap 相当)
//   colGaps (任意)                  行別行間。[i] = カラム i と i+1 の間。無ければ全カラム colGap
//   glyphColors (任意)              部分書式の色。[i][グリフ index] = "#rrggbb" | null
//                                   (params.useSpanColors が true のときだけ使う)
//   baseH                           最長カラム高さ (align 用)
//   emAscentRatio                   baseline 位置 = セル上端 + ratio * fontSize
//   upem                            GSUB vert グリフ (Path2D, フォント座標系) のスケール基準
//   rotatedBaselineShift            回転グリフのベースライン補正 ((asc-desc)/2)
// }
function drawTextColumns(ctx, params) {
  const {
    textLeft, textTop, outlineWidth, fontSpec, align,
    fillStyle, strokeStyle, useStroke,
    fontSize = 0,
    glyphTransformFn = null,
    useSpanColors = false,
    vertical,
  } = params;
  const { columns, colWidth, baseH, emAscentRatio, upem, rotatedBaselineShift } = vertical;
  const glyphColors = useSpanColors ? (vertical.glyphColors || null) : null;
  ctx.save();
  ctx.font = fontSpec;
  // 縦書きは常に per-glyph 描画なので、共通ベースライン (alphabetic) で統一する。
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = fillStyle;
  const doStroke = useStroke && outlineWidth > 0;
  if (doStroke) {
    ctx.strokeStyle = strokeStyle;
    ctx.lineWidth = outlineWidth * 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.miterLimit = 2;
  }
  const nCols = columns.length;
  const colXs = _columnXs(params);
  const pathScale = fontSize / (upem || 1000);
  // 横書きと同じ「全グリフ stroke → 全グリフ fill」の 2 パス (穴/スジ対策)。
  const phases = doStroke ? ["stroke", "fill"] : ["fill"];
  for (const phase of phases) {
    const isStroke = phase === "stroke";
    let globalCharIdx = 0;
    for (let i = 0; i < nCols; i += 1) {
      const col = columns[i];
      // 1 行目 (columns[0]) が最右カラム
      const colX = colXs[i];
      let colTop = textTop + outlineWidth;
      // align は縦書きでは「カラム内の縦位置」: left=上 / center=中央 / right=下
      if (align === "right") colTop += baseH - col.height;
      else if (align !== "left") colTop += (baseH - col.height) / 2;
      const colColors = (!isStroke && glyphColors) ? glyphColors[i] : null;
      for (let gi = 0; gi < col.glyphs.length; gi += 1) {
        const g = col.glyphs[gi];
        if (!g.drawable) {
          globalCharIdx += 1;
          continue;
        }
        const t = glyphTransformFn ? glyphTransformFn(globalCharIdx, g.text) : null;
        if (t && t.visible === false) {
          globalCharIdx += 1;
          continue;
        }
        const dx = t ? Number(t.dx) || 0 : 0;
        const dy = t ? Number(t.dy) || 0 : 0;
        const sc = (t && t.scale != null && Number.isFinite(t.scale)) ? Number(t.scale) : 1;
        const al = (t && t.alpha != null && Number.isFinite(t.alpha)) ? Number(t.alpha) : 1;
        const cellTop = colTop + g.y;
        const baselineY = cellTop + emAscentRatio * fontSize;
        ctx.save();
        if (al !== 1) ctx.globalAlpha = (ctx.globalAlpha ?? 1) * al;
        if (colColors && colColors[gi]) ctx.fillStyle = colColors[gi];
        if (g.entry) {
          // フォント自身の縦書き代替字形 (GSUB vert)。Path2D はフォント座標系
          // (y-up, upem スケール) なので translate + scale(s, -s) で描く。
          const x0 = colX + (colWidth - g.entry.hAdvEm * fontSize) / 2;
          ctx.translate(x0 + dx, baselineY + dy);
          if (sc !== 1) ctx.scale(sc, sc);
          ctx.scale(pathScale, -pathScale);
          if (isStroke) {
            ctx.lineWidth = (outlineWidth * 2) / pathScale;
            ctx.stroke(g.entry.path);
          } else {
            ctx.fill(g.entry.path);
          }
        } else if (g.cls === "rotate") {
          // フォールバック: セル中心 pivot で 90° 時計回り (長音・括弧・欧文)
          ctx.translate(colX + colWidth / 2 + dx, cellTop + g.advance / 2 + dy);
          if (sc !== 1) ctx.scale(sc, sc);
          ctx.rotate(Math.PI / 2);
          if (isStroke) ctx.strokeText(g.text, -g.wPx / 2, rotatedBaselineShift);
          else ctx.fillText(g.text, -g.wPx / 2, rotatedBaselineShift);
        } else {
          // 正立。punct / small はフォールバックの右上シフトを加える
          let gx = colX + (colWidth - g.wPx) / 2;
          let gy = baselineY;
          if (g.cls === "punct") {
            gx += PUNCT_FALLBACK_SHIFT_EM * fontSize;
            gy -= PUNCT_FALLBACK_SHIFT_EM * fontSize;
          } else if (g.cls === "small") {
            gx += SMALL_KANA_FALLBACK_SHIFT_EM * fontSize;
            gy -= SMALL_KANA_FALLBACK_SHIFT_EM * fontSize;
          }
          ctx.translate(gx + dx, gy + dy);
          if (sc !== 1) ctx.scale(sc, sc);
          if (isStroke) ctx.strokeText(g.text, 0, 0);
          else ctx.fillText(g.text, 0, 0);
        }
        ctx.restore();
        globalCharIdx += 1;
      }
    }
  }
  ctx.restore();
}

// glow / dropShadow 用 scratch canvas プール。
//
// 旧実装は telop ごとに silhouette / shadowTinted / glowTinted を `document.createElement`
// して 1920×1080 (= 8.3MB) を 3 枚ずつ確保していた。dj2 (4 分尺・glow blurPx=20 +
// dropShadow blurPx=50 のテロップ 41 個) の書き出しで Canvas backing store が
// 累積し、2010 frame 付近で落ちる現象の主因。対策:
//   1. scratch はモジュールスコープに 1 セットだけ持って telop 間で使い回す。
//   2. サイズは visible bbox + blur margin (4σ ぶん) に縮める (1920×1080 ではない)。
//   3. drawTextClip ループ終了時に width=height=0 で backing store を解放する。
const _textScratch = {
  silhouette: null,
  shadowTinted: null,
  glowTinted: null,
  outlineTinted: null,
};

// 塗りシルエット img を半径 radius のディスク状に密スタンプして「膨張 (dilation)」する。
// strokeText の巻き方向起因の穴を避けるアウトライン描画用。img は solid な塗り
// シルエットなので、重ねても巻き方向で打ち消されず、union がそのまま膨張形になる。
function _stampDilate(ctx, img, x, y, radius) {
  const r = Math.max(0, Number(radius) || 0);
  if (r < 0.6) { ctx.drawImage(img, x, y); return; }
  // グリッド刻み (<= 2px) でディスク内部を埋める → 内部に塗り残しが出ない。
  const step = Math.max(1, Math.min(2, r / 6));
  for (let dy = -r; dy <= r + 1e-6; dy += step) {
    const span = Math.sqrt(Math.max(0, r * r - dy * dy));
    for (let dx = -span; dx <= span + 1e-6; dx += step) {
      ctx.drawImage(img, x + dx, y + dy);
    }
  }
  // 外周リングを一周してグリッド端の欠け (円弧の取りこぼし) を埋める。
  const ringN = Math.max(8, Math.ceil((2 * Math.PI * r) / step));
  for (let k = 0; k < ringN; k += 1) {
    const a = (2 * Math.PI * k) / ringN;
    ctx.drawImage(img, x + Math.cos(a) * r, y + Math.sin(a) * r);
  }
}

function _acquireTextScratch(slot, width, height) {
  let c = _textScratch[slot];
  if (!c) {
    c = document.createElement("canvas");
    _textScratch[slot] = c;
  }
  if (c.width !== width || c.height !== height) {
    c.width = width;
    c.height = height;
  } else {
    c.getContext("2d").clearRect(0, 0, width, height);
  }
  const ctx = c.getContext("2d");
  // 前回 tintSilhouetteCanvas が "destination-in" のまま return しているので戻す。
  ctx.globalCompositeOperation = "source-over";
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return c;
}

// ぼかし済みの halo / 影を strength 回スタック合成して密度を上げる。
// strength=1 で 1 回 (= 従来)。小数は端数を globalAlpha で 1 回足す (連続調整用)。
// 呼び出し側で ctx.filter (blur) / globalCompositeOperation を設定済みの前提。
function _stackDrawImage(ctx, img, dx, dy, strength) {
  const reps = Math.max(1, Number(strength) || 1);
  const full = Math.floor(reps);
  const frac = reps - full;
  for (let k = 0; k < full; k += 1) ctx.drawImage(img, dx, dy);
  if (frac > 0.001) {
    const prevAlpha = ctx.globalAlpha == null ? 1 : ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * frac;
    ctx.drawImage(img, dx, dy);
    ctx.globalAlpha = prevAlpha;
  }
}

export function releaseTextScratch() {
  for (const slot of Object.keys(_textScratch)) {
    const c = _textScratch[slot];
    if (c && (c.width !== 0 || c.height !== 0)) {
      c.width = 0;
      c.height = 0;
    }
  }
}

// glowSource: "both" (既定) / "stroke" / "fill"
//   "stroke" → silhouette を stroke だけ (= 中身透明、halo は輪郭の周りだけ広がる、ネオン管風)
//   "fill"   → silhouette を fill だけ (= stroke なし、面で halo を出す)
//   "both"   → fill + stroke 両方 (= 既存の塗り潰し文字 + 縁取りベースの halo)
export function createTextSilhouetteCanvas(width, height, drawParams, glowSource = "both") {
  const off = _acquireTextScratch("silhouette", width, height);
  const ox = off.getContext("2d");
  if (glowSource === "stroke") {
    // fill を抜いて stroke だけで halo source を作る。outlineWidth が 0 だと描かれないので
    // 最小 1 を強制 (= 「stroke 由来 halo」を明示指定したのに silhouette が空になる事故を防ぐ)。
    const effectiveOutline = Math.max(1, Number(drawParams.outlineWidth) || 1);
    drawTextLines(ox, {
      ...drawParams,
      outlineWidth: effectiveOutline,
      fillStyle: "rgba(0,0,0,0)",
      strokeStyle: "#ffffff",
      useStroke: true,
    });
  } else if (glowSource === "fill") {
    drawTextLines(ox, {
      ...drawParams,
      fillStyle: "#ffffff",
      strokeStyle: "rgba(0,0,0,0)",
      useStroke: false,
    });
  } else {
    drawTextLines(ox, {
      ...drawParams,
      fillStyle: "#ffffff",
      strokeStyle: "#ffffff",
      useStroke: drawParams.outlineWidth > 0,
    });
  }
  return off;
}

export function tintSilhouetteCanvas(silCanvas, hexColor, opacity, slot) {
  const out = _acquireTextScratch(slot, silCanvas.width, silCanvas.height);
  const cx = out.getContext("2d");
  cx.drawImage(silCanvas, 0, 0);
  cx.globalCompositeOperation = "source-in";
  cx.fillStyle = hexColor;
  cx.fillRect(0, 0, out.width, out.height);
  const op = Math.max(0, Math.min(1, Number(opacity)));
  if (op < 1) {
    cx.globalCompositeOperation = "destination-in";
    cx.fillStyle = `rgba(0, 0, 0, ${op})`;
    cx.fillRect(0, 0, out.width, out.height);
  }
  return out;
}

// =============================================================================
// 座布団 (text plate)
//
// 文字の「仮想ボディ」矩形に XY マージンを足した矩形を、文字の下に敷く装飾。
// セリフ枠 (dialogue box) との違い:
//   ・基準が **文字の仮想ボディ** (= フォント固有の fontBoundingBox 由来の行高 ×
//     行の advance 幅)。ink bbox ではないので、同じ書体・サイズなら本文が変わっても
//     座布団の厚みが行ごとに揺れない。
//   ・marginX / marginY は任意の数値。負値も許容する (= 文字に食い込ませる)。
//   ・mode="block" で複数行を包む 1 枚、mode="line" で行 (縦書きなら列) ごとに
//     独立した矩形を敷ける。
//   ・**テキストの配置には一切影響しない**。セリフ枠の padding は帯の大きさ =
//     折り返し幅を決めるが、座布団はレイアウト確定後に敷くだけの装飾レイヤー。
//
// 描画順は「座布団 → ドロップシャドウ → 光彩 → アウトライン → 本体 fill」。
// 影と光彩が座布団の上に乗るので、座布団に落ちる影という自然な見え方になる。
// =============================================================================

export const TEXT_PLATE_DEFAULT = {
  enabled: false,
  // "block" = 全行を包む 1 枚 / "line" = 行 (縦書きなら列) ごとに 1 枚
  mode: "block",
  // mode="line" のときのみ: "fit" = 行ごとの実寸幅 / "uniform" = 最長行に揃える
  lineWidthMode: "fit",
  marginX: 24,
  marginY: 12,
  // 仮想ボディの上下左右の余りは書体ごとに非対称 (fontBoundingBoxAscent/Descent が
  // 実際のインク位置と一致しない)。その視覚的なズレを手で補正するための平行移動 px。
  offsetX: 0,
  offsetY: 0,
  fillColor: "#000000",
  fillOpacity: 0.6,
  borderColor: "#ffffff",
  borderWidth: 0,
  borderOpacity: 1,
  radius: 0,
};

// style.textPlate を描画用に正規化する。描くものが何も無ければ null。
// bbox 見積り (title-editor/bbox.js) からも使うので export する。
export function resolveTextPlate(style) {
  const raw = (style && typeof style.textPlate === "object") ? style.textPlate : null;
  if (!raw || !raw.enabled) return null;
  // null / undefined / "" は「未指定」= 既定値。Number(null) === 0 に落ちて
  // 「余白 0」になってしまうのを避ける。
  const num = (v, fallback) => {
    if (v === null || v === undefined || v === "") return fallback;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const plate = {
    mode: String(raw.mode || TEXT_PLATE_DEFAULT.mode).toLowerCase() === "line" ? "line" : "block",
    lineWidthMode:
      String(raw.lineWidthMode || TEXT_PLATE_DEFAULT.lineWidthMode).toLowerCase() === "uniform"
        ? "uniform" : "fit",
    // マージンは負値可 (= 仮想ボディより内側に食い込ませる)。
    marginX: num(raw.marginX, TEXT_PLATE_DEFAULT.marginX),
    marginY: num(raw.marginY, TEXT_PLATE_DEFAULT.marginY),
    // 位置だけずらす (大きさは変えない)。marginY と組み合わせると上下の縁を独立に決められる。
    offsetX: num(raw.offsetX, TEXT_PLATE_DEFAULT.offsetX),
    offsetY: num(raw.offsetY, TEXT_PLATE_DEFAULT.offsetY),
    fillColor: raw.fillColor || TEXT_PLATE_DEFAULT.fillColor,
    fillOpacity: Math.max(0, Math.min(1, num(raw.fillOpacity, TEXT_PLATE_DEFAULT.fillOpacity))),
    borderColor: raw.borderColor || TEXT_PLATE_DEFAULT.borderColor,
    borderWidth: Math.max(0, num(raw.borderWidth, TEXT_PLATE_DEFAULT.borderWidth)),
    borderOpacity: Math.max(0, Math.min(1, num(raw.borderOpacity, TEXT_PLATE_DEFAULT.borderOpacity))),
    radius: Math.max(0, num(raw.radius, TEXT_PLATE_DEFAULT.radius)),
  };
  const paintsFill = plate.fillOpacity > 0;
  const paintsBorder = plate.borderWidth > 0 && plate.borderOpacity > 0;
  if (!paintsFill && !paintsBorder) return null;
  return plate;
}

// 行 (縦書きなら列) ごとの仮想ボディ矩形。座標系・進み方は drawTextLines /
// drawTextColumns の実装と 1:1 で対応させること (ずれると座布団だけ浮く)。
function _textBodyRects(params) {
  const {
    textLeft, textTop, lines, baseLineWidths, baseLineHeights,
    baseW, outlineWidth, align, vertical,
  } = params;
  const rects = [];
  const lineIsEmpty = (i) => !String(lines?.[i] ?? "").trim();
  if (vertical) {
    // 縦書き: 1 行 = 1 カラム。columns[0] が最右カラム (drawTextColumns と同じ)。
    const { columns, colWidth, baseH } = vertical;
    const nCols = columns.length;
    const colXs = _columnXs(params);
    const blockY = textTop + outlineWidth;
    for (let i = 0; i < nCols; i += 1) {
      const col = columns[i];
      const colX = colXs[i];
      let colTop = blockY;
      if (align === "right") colTop += baseH - col.height;
      else if (align !== "left") colTop += (baseH - col.height) / 2;
      rects.push({
        x: colX, y: colTop, w: colWidth, h: col.height,
        // uniform 時に使う「行送り軸方向のブロック全長」
        uniformY: blockY, uniformH: baseH,
        empty: lineIsEmpty(i),
      });
    }
    return rects;
  }
  const blockX = textLeft + outlineWidth;
  let top = textTop + outlineWidth;
  for (let i = 0; i < lines.length; i += 1) {
    const lineW = baseLineWidths[i];
    let x = blockX;
    if (align === "right") x += baseW - lineW;
    else if (align !== "left") x += (baseW - lineW) / 2;
    rects.push({
      x, y: top, w: lineW, h: baseLineHeights[i],
      uniformX: blockX, uniformW: baseW,
      empty: lineIsEmpty(i),
    });
    top += baseLineHeights[i] + _lineGapAfter(params, i) + outlineWidth * 2;
  }
  return rects;
}

function _inflateRect(x, y, w, h, plate) {
  return {
    x: x - plate.marginX + plate.offsetX,
    y: y - plate.marginY + plate.offsetY,
    w: w + plate.marginX * 2,
    h: h + plate.marginY * 2,
  };
}

// 仮想ボディ矩形 → 実際に塗る矩形の配列。
export function computeTextPlateRects(plate, params) {
  const bodies = _textBodyRects(params);
  if (bodies.length === 0) return [];
  const isVertical = !!params.vertical;
  if (plate.mode === "line") {
    const out = [];
    for (const b of bodies) {
      // 空行に座布団は敷かない (改行だけの行に板が出るのを避ける)。
      if (b.empty) continue;
      let { x, y, w, h } = b;
      if (plate.lineWidthMode === "uniform") {
        // 行送りと直交する軸をブロック全長に揃える (横書き=幅、縦書き=高さ)。
        if (isVertical) { y = b.uniformY; h = b.uniformH; }
        else { x = b.uniformX; w = b.uniformW; }
      }
      out.push(_inflateRect(x, y, w, h, plate));
    }
    return out;
  }
  // block: 全行の仮想ボディを包む 1 枚 (空行も行送りぶんは含める)。
  let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
  for (const b of bodies) {
    left = Math.min(left, b.x);
    top = Math.min(top, b.y);
    right = Math.max(right, b.x + b.w);
    bottom = Math.max(bottom, b.y + b.h);
  }
  if (!Number.isFinite(left) || !Number.isFinite(top)) return [];
  return [_inflateRect(left, top, right - left, bottom - top, plate)];
}

// 時計回りの角丸矩形 subpath。巻き方向を揃えることで、mode="line" で行が
// 重なっても nonzero fill が union になり、半透明の濃度ムラが出ない。
// Path2D.roundRect はブラウザ間で可用性がまちまちなので arcTo で自前実装する。
function _roundRectSubpath(path, x, y, w, h, radius) {
  const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2));
  if (r <= 0) {
    path.rect(x, y, w, h);
    return;
  }
  const right = x + w;
  const bottom = y + h;
  path.moveTo(x + r, y);
  path.lineTo(right - r, y);
  path.arcTo(right, y, right, y + r, r);
  path.lineTo(right, bottom - r);
  path.arcTo(right, bottom, right - r, bottom, r);
  path.lineTo(x + r, bottom);
  path.arcTo(x, bottom, x, bottom - r, r);
  path.lineTo(x, y + r);
  path.arcTo(x, y, x + r, y, r);
  path.closePath();
}

// ctx の filter / globalCompositeOperation / globalAlpha は触らない。
// fade 系アニメの globalAlpha をそのまま継承させて、文字と一緒に座布団も
// フェードさせるため (= 装飾は本体と同じ透明度で動くのが自然)。
export function paintTextPlate(ctx, rects, plate) {
  if (!Array.isArray(rects) || rects.length === 0) return;
  const path = new Path2D();
  let any = false;
  for (const r of rects) {
    if (!(r.w > 0) || !(r.h > 0)) continue;  // 負マージンで潰れた矩形は捨てる
    _roundRectSubpath(path, r.x, r.y, r.w, r.h, plate.radius);
    any = true;
  }
  if (!any) return;
  ctx.save();
  if (plate.fillOpacity > 0) {
    ctx.fillStyle = hexToRgba(plate.fillColor, plate.fillOpacity);
    ctx.fill(path);
  }
  if (plate.borderWidth > 0 && plate.borderOpacity > 0) {
    ctx.strokeStyle = hexToRgba(plate.borderColor, plate.borderOpacity);
    ctx.lineWidth = plate.borderWidth;
    // 角丸 0 のときに外側の角を丸められたくないので miter で留める
    // (90° の join は miter 比 1.41 なので既定の miterLimit=10 で十分)。
    ctx.lineJoin = "miter";
    ctx.miterLimit = 10;
    ctx.stroke(path);
  }
  ctx.restore();
}

// telop 1 件を ctx に描画。drawTelopsOnCanvas / drawTextClip(kind=caption) の
// どちらからも呼ばれる。
//
// 戻り値 false: telop が `timelineSec` 範囲外、または text が空。呼び出し側で
// active set 計算済みのときは active 配列を渡せばこのチェックはスキップされる
// (ただし内部の二重判定は維持: §10.1 で書いたとおり既存挙動互換のため)。
// 行内容に依存しない font 固有の行メトリクス (ascent / descent)。
// actualBoundingBoxAscent は「その行に含まれる文字のうち最も高いグリフの上端」を返す
// ため、Latin だけの行と漢字を含む行で ascent が変わってしまい、行ごとに baseline 位置が
// ぶれる。Pillow 側 (font.getmetrics) は font 固有値を使うので、Canvas 側も
// fontBoundingBoxAscent/Descent に揃える (Safari 11.1+ / Chrome 87+ / Firefox 116+)。
function _fontBoxMetrics(m, fontSize) {
  const ascent = Number.isFinite(m.fontBoundingBoxAscent)
    ? m.fontBoundingBoxAscent
    : Number.isFinite(m.actualBoundingBoxAscent)
      ? m.actualBoundingBoxAscent
      : fontSize * 0.8;
  const descent = Number.isFinite(m.fontBoundingBoxDescent)
    ? m.fontBoundingBoxDescent
    : Number.isFinite(m.actualBoundingBoxDescent)
      ? m.actualBoundingBoxDescent
      : fontSize * 0.2;
  return { ascent, descent };
}

// 行の各 grapheme にかかる部分書式 ({scale, color} | null) を返す。
// spans は行内 code point index (sliceTextSpansByLines の結果)。grapheme の先頭
// code point の書式を、その grapheme 全体の書式とする。
function _graphemeSpanAttrs(graphemes, spans) {
  const out = new Array(graphemes.length).fill(null);
  if (!spans || spans.length === 0) return out;
  let cp = 0;
  let si = 0;
  for (let i = 0; i < graphemes.length; i += 1) {
    while (si < spans.length && spans[si].end <= cp) si += 1;
    if (si >= spans.length) break;
    if (spans[si].start <= cp) out[i] = spans[si];
    cp += codePointLength(graphemes[i]);
  }
  return out;
}

// 部分書式つきの 1 行を組む。
//
// 同じサイズが続く区間 (セグメント) ごとに layoutTextRun で組み、左から連結する。
// 色はレイアウトに影響しないのでセグメントを分けない (= 色だけの指定なら 1 行 1 セグメントで、
// 字送りは部分書式なしの run layout と同じになる)。
//   ・セグメント内の字送り (オプティカル詰め・文字間・個別字間) は、そのセグメントの
//     サイズを em として従来どおり計算する。
//   ・セグメントの境界ではオプティカル詰めをしない (サイズの違う字形同士は
//     プロファイル比較の前提が崩れる)。文字間と個別字間は左側の文字のサイズ基準で足す。
//   ・行の ascent / descent は行内の最大サイズで決まる (全サイズを同じベースラインに載せる)。
//
// 返り値: { glyphs: [{ text, x, drawable, fontSpec, color }], width, ascent, descent }
function _layoutRichLine(ctx, line, spans, o) {
  const {
    fontSize, fontSpec, fontWeightCss, fontFamily, letterSpacingEm,
    enableOpticalKerning, opticalKerningHighQuality, outlineWidth,
    medianGap, charKerning,
  } = o;
  // 空行は従来経路と同じく " " 1 文字ぶんとして扱う (行高・グリフ番号の進み方を揃える)。
  const graphemes = splitGraphemes(line || " ");
  const attrs = _graphemeSpanAttrs(graphemes, line ? spans : null);
  const segments = [];
  for (let i = 0; i < graphemes.length; i += 1) {
    const scale = (attrs[i] && attrs[i].scale != null) ? Number(attrs[i].scale) : 1;
    const last = segments[segments.length - 1];
    if (last && last.scale === scale) last.end = i + 1;
    else segments.push({ scale, start: i, end: i + 1 });
  }
  const glyphs = [];
  let cursor = 0;
  let ascent = 0;
  let descent = 0;
  let prevSize = fontSize;
  for (let k = 0; k < segments.length; k += 1) {
    const seg = segments[k];
    // 0.01px 刻みに丸める (fontSpec がレイアウトキャッシュのキーになる)。
    const segSize = seg.scale === 1 ? fontSize : Math.max(1, Math.round(fontSize * seg.scale * 100) / 100);
    const segFontSpec = seg.scale === 1 ? fontSpec : `${fontWeightCss} ${segSize}px ${fontFamily}`;
    const segText = graphemes.slice(seg.start, seg.end).join("");
    ctx.font = segFontSpec;
    const fm = _fontBoxMetrics(ctx.measureText(segText || " "), segSize);
    if (fm.ascent > ascent) ascent = fm.ascent;
    if (fm.descent > descent) descent = fm.descent;
    let segKerning = null;
    if (charKerning) {
      for (let g = seg.start; g < seg.end - 1; g += 1) {
        const dk = Number(charKerning[g]);
        if (dk) {
          if (!segKerning) segKerning = {};
          segKerning[g - seg.start] = dk;
        }
      }
    }
    const run = layoutTextRun(ctx, segText, {
      fontSpec: segFontSpec,
      fontSize: segSize,
      letterSpacing: letterSpacingEm * segSize,
      opticalKerning: enableOpticalKerning,
      opticalKerningHighQuality,
      outlineWidth,
      // 本文全体の中央値は基準サイズの px なので、セグメントのサイズへ比例換算する。
      medianGapOverride: (medianGap != null && Number.isFinite(medianGap))
        ? medianGap * (segSize / fontSize) : null,
      charKerning: segKerning,
    });
    if (k > 0 && run.glyphs.length > 0 && glyphs.length > 0) {
      const left = glyphs[glyphs.length - 1];
      const right = run.glyphs[0];
      // layoutTextRun と同じ規則: 空白の左右には文字間を足さない。
      if (left.drawable !== false && right.drawable !== false) cursor += letterSpacingEm * prevSize;
      const dk = charKerning ? Number(charKerning[seg.start - 1]) : 0;
      if (dk) cursor += (dk / 1000) * prevSize;
    }
    for (let j = 0; j < run.glyphs.length; j += 1) {
      const g = run.glyphs[j];
      const a = attrs[seg.start + j];
      glyphs.push({
        text: g.text,
        x: cursor + g.x,
        drawable: g.drawable,
        fontSpec: segFontSpec,
        color: (a && a.color) ? a.color : null,
      });
    }
    cursor += run.width;
    prevSize = segSize;
  }
  return { glyphs, width: cursor, ascent, descent };
}

export function drawCaptionClip(ctx, telop, timelineSec) {
  if (!telop || typeof telop !== "object") return false;
  const canvasW = 1920;
  const canvasH = 1080;
  if (!isTelopActiveAtSec(telop, timelineSec)) return false;
  const text = String(telop.text || "");
  if (!text) return false;
  const style = telop.style || {};
  const fontSize = Math.max(12, Number(style.fontSize) || 48);
  const fontWeightId = String(style.fontWeight || "regular").toLowerCase();
  // 書体が持たない weight で synthetic bold を起こさせないため、resolve 経由。
  const familyId = style.fontFamily || state.manifest?.config?.defaultFont || "";
  const fontWeightCss = resolveFontWeightCss(familyId, fontWeightId);
  const fontFamily = fontFamilyCssStack(familyId);
  const color = style.color || "#ffffff";
  const outlineColor = style.outlineColor || "#000000";
  // 0 は明示的に「アウトラインなし」を意味するので、|| ではなく未定義時のみフォールバック。
  const outlineWidthRaw = Number(style.outlineWidth);
  const outlineWidth = Math.max(0, Number.isFinite(outlineWidthRaw) ? outlineWidthRaw : 4);
  const align = String(style.align || "center").toLowerCase();
  const lines = text.split("\n");
  const fontSpec = `${fontWeightCss} ${fontSize}px ${fontFamily}`;
  // style.letterSpacing は 1/1000 em で保存される。下流 (描画 / 行幅計測) は
  // px 単位で受け取る前提なので、ここで一度だけ px へ変換する。
  const letterSpacing = (Number(style.letterSpacing) || 0) / 1000 * fontSize;
  const lineSpacingExtra = Number(style.lineSpacing) || 0;
  // 行別行間 (行 i と i+1 の間に足す px)。無ければ空で、以降は従来と同じ計算になる。
  const lineGapDeltas = style.lineGaps ? normalizeLineGaps(style.lineGaps, lines.length) : {};
  const hasLineGapDeltas = Object.keys(lineGapDeltas).length > 0;
  // 部分書式 (範囲ごとのサイズ倍率・色)。行ごとの行内 index に切り分けておく。
  const textSpans = Array.isArray(style.textSpans) && style.textSpans.length > 0
    ? normalizeTextSpans(style.textSpans, codePointLength(text)) : [];
  const lineSpans = textSpans.length > 0 ? sliceTextSpansByLines(textSpans, lines) : null;
  // neon_glow / rgb_shift のように塗り色そのものを差し替える効果は、部分書式の色で
  // 上書きされると効果が壊れるので、描画中だけ telop._ignoreSpanColors を立てる。
  const useSpanColors = !!lineSpans && !telop._ignoreSpanColors;
  // ★ 縦書きモード。"vertical" のとき行 = カラム (右→左) として組む。
  //   optical kerning は横方向の bearing / プロファイル前提のため縦書きでは無効化する。
  const isVertical = String(style.writingMode || "horizontal").toLowerCase() === "vertical";
  // textDefaults と telop 個別 style の両方を許容する (一括反映 / per-telop の
  // 切り替えに対応)。優先順は per-telop > telopDefaults。
  const enableOpticalKerning = !isVertical && (() => {
    if (style.enableOpticalKerning != null) return !!style.enableOpticalKerning;
    const td = state.manifest?.config?.telopDefaults || {};
    return !!td.enableOpticalKerning;
  })();
  const opticalKerningHighQuality = !isVertical && (() => {
    if (style.opticalKerningHighQuality != null) return !!style.opticalKerningHighQuality;
    const td = state.manifest?.config?.telopDefaults || {};
    return !!td.opticalKerningHighQuality;
  })();

  // R8: 個別文字間カーニング。生テキストの gap マップを行ごとに切り分ける。
  // charKerning があるときは optical OFF でも layoutTextRun 経路で描く (= run layout)。
  const charKerningMap = (style.charKerning && typeof style.charKerning === "object" && Object.keys(style.charKerning).length > 0)
    ? style.charKerning : null;
  const lineCharKerning = charKerningMap ? sliceCharKerningByLines(charKerningMap, lines) : null;
  const hasCharKerning = !!(lineCharKerning && lineCharKerning.some((m) => m && Object.keys(m).length > 0));
  const useRunLayout = enableOpticalKerning || hasCharKerning;
  // 部分書式つき (横書き) は常にグリフ単位で組む。
  const useRichLayout = !isVertical && !!lineSpans;

  // 可視グリフ寸法を Pillow の textbbox(anchor="lt") に揃えるため alphabetic baseline で計測する。
  ctx.save();
  ctx.font = fontSpec;
  ctx.textBaseline = "alphabetic";
  // グリフ単位で組む経路 (run layout / 部分書式) は layoutTextRun が文字間を加算するので、
  // ネイティブ letterSpacing は使わない。設定したままだとグリフの計測幅に文字間が
  // 含まれて二重加算になり、その計測値が fontSpec 単位のキャッシュに残って
  // 同じ書体の他のテロップの字送りまで変えてしまう (描画順で結果が変わる)。
  let supportsNativeLs = false;
  if (!useRunLayout && !useRichLayout) {
    try {
      if ("letterSpacing" in ctx) {
        ctx.letterSpacing = `${letterSpacing}px`;
        supportsNativeLs = true;
      }
    } catch (_e) {}
  }

  // 行幅計測も描画と同じ「テロップ全体の中央値」を使う (センタリングがずれないように)。
  const opticalMedianGap = enableOpticalKerning
    ? computeOpticalMedianGapForLines(lines, {
        fontSpec, fontSize, opticalKerning: true, opticalKerningHighQuality,
      })
    : null;

  let baseW = 0;
  const baseLineWidths = [];
  const baseLineAscents = [];
  const baseLineDescents = [];
  const baseLineHeights = [];
  const richLines = useRichLayout ? [] : null;
  for (let lineIdx = 0; useRichLayout && lineIdx < lines.length; lineIdx += 1) {
    const rich = _layoutRichLine(ctx, lines[lineIdx], lineSpans[lineIdx], {
      fontSize, fontSpec, fontWeightCss, fontFamily,
      letterSpacingEm: (Number(style.letterSpacing) || 0) / 1000,
      enableOpticalKerning, opticalKerningHighQuality, outlineWidth,
      medianGap: opticalMedianGap,
      charKerning: lineCharKerning ? lineCharKerning[lineIdx] : null,
    });
    richLines.push(rich);
    baseLineWidths.push(rich.width);
    baseLineAscents.push(rich.ascent);
    baseLineDescents.push(rich.descent);
    baseLineHeights.push(rich.ascent + rich.descent);
    baseW = Math.max(baseW, rich.width);
  }
  for (let lineIdx = 0; !isVertical && !useRichLayout && lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    let lineW;
    if (useRunLayout) {
      lineW = measureTextRunWidth(ctx, line || " ", {
        fontSpec,
        fontSize,
        letterSpacing,
        opticalKerning: enableOpticalKerning,
        opticalKerningHighQuality,
        outlineWidth,
        medianGapOverride: opticalMedianGap,
        charKerning: lineCharKerning ? lineCharKerning[lineIdx] : null,
      });
    } else if (supportsNativeLs || letterSpacing === 0) {
      lineW = ctx.measureText(line || " ").width;
    } else {
      // 手動 fallback: Σ(各文字幅) + (n-1)*letterSpacing
      let w = 0;
      const chars = Array.from(line || " ");
      for (const ch of chars) w += ctx.measureText(ch).width;
      if (chars.length > 1) w += letterSpacing * (chars.length - 1);
      lineW = w;
    }
    // 行内容に依存しない font 固有のメトリクスを使う (_fontBoxMetrics の注記参照)。
    const { ascent, descent } = _fontBoxMetrics(ctx.measureText(line || " "), fontSize);
    const lineH = ascent + descent;
    baseLineWidths.push(lineW);
    baseLineAscents.push(ascent);
    baseLineDescents.push(descent);
    baseLineHeights.push(lineH);
    baseW = Math.max(baseW, lineW);
  }
  ctx.restore();

  // ★ 縦書きの計測: 行 = カラムとして layoutTextColumn で組む。
  //   GSUB vert グリフはストアにあるぶんだけ使い、足りない文字は背景で取得を
  //   仕掛ける (完了で verticalGlyphsEpoch が進み、静的キャッシュが焼き直される)。
  let verticalData = null;
  if (isVertical) {
    const store = getVerticalStore(familyId, fontWeightId);
    ensureVerticalGlyphs(familyId, fontWeightId, text);
    ctx.save();
    ctx.font = fontSpec;
    ctx.textBaseline = "alphabetic";
    const m = ctx.measureText("永");
    const fbAsc = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : fontSize * 0.8;
    const fbDesc = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : fontSize * 0.2;
    // baseline 位置: フォントの em ボックス比率 (サーバ由来)。未取得時は
    // fontBoundingBox の比率で近似する (fillText と Path2D の基準を一致させる)。
    const emAscentRatio = (store && store.status === "ready")
      ? store.emAscent
      : fbAsc / Math.max(1, fbAsc + fbDesc);
    const columns = lines.map((line, idx) =>
      layoutTextColumn(ctx, line || "　", {
        fontSize,
        letterSpacing,
        charKerning: lineCharKerning ? lineCharKerning[idx] : null,
        store,
      }),
    );
    ctx.restore();
    // 部分書式の色 (縦書きはサイズ倍率に未対応。色だけ反映する)。
    // layoutTextColumn は grapheme 1 個 = glyph 1 個で組むので index がそのまま対応する。
    const glyphColors = lineSpans
      ? lines.map((line, idx) => _graphemeSpanAttrs(splitGraphemes(line || ""), lineSpans[idx])
        .map((a) => ((a && a.color) ? a.color : null)))
      : null;
    verticalData = {
      columns,
      glyphColors,
      colWidth: fontSize,
      colGap: 0, // 後段で lineGap 確定後に代入
      colGaps: null,
      baseH: Math.max(1, ...columns.map((c) => c.height)),
      emAscentRatio,
      upem: store?.upem || 1000,
      rotatedBaselineShift: (fbAsc - fbDesc) / 2,
    };
  }
  // lineSpacingExtra は負値を許容する (= 行間を詰める / 行を重ねる)。大きい
  // フォントサイズでは既定 gap (fontSize/6) が大きく、従来の `Math.max(0, ...)`
  // だと負の行間を指定しても gap=0 止まりで詰められなかった。下限はベース行高の
  // 全否定 (= 行順の反転) を避けるため `-baseLineHeight` 付近までに留める。
  const baseGap = Math.max(2, Math.floor(fontSize / 6));
  const maxBaseLineHeight = baseLineHeights.length ? Math.max(...baseLineHeights) : fontSize;
  const lineGap = Math.max(-maxBaseLineHeight, baseGap + lineSpacingExtra);

  const nLines = Math.max(1, lines.length);
  // 行別行間があるときだけ行ごとの配列を作る。[i] = 行 i と i+1 の間 (px)。
  // 下限 (-maxBaseLineHeight) は全体の行間と同じ規則を行ごとに掛ける。
  // 無いときは null のままにして、従来の「lineGap × (行数 - 1)」の式をそのまま通す
  // (= 既存テロップの座標が浮動小数の足し順で 1px も動かないように)。
  const lineGapList = hasLineGapDeltas
    ? lines.map((_line, i) => Math.max(
      -maxBaseLineHeight, baseGap + lineSpacingExtra + (lineGapDeltas[i] || 0),
    ))
    : null;
  let lineGapTotal = lineGap * (nLines - 1);
  if (lineGapList) {
    lineGapTotal = 0;
    for (let i = 0; i < nLines - 1; i += 1) lineGapTotal += lineGapList[i];
  }
  let visibleW;
  let visibleH;
  if (isVertical) {
    // カラム間隔は横書きの行間 (lineGap) と同じ規則を使う
    verticalData.colGap = lineGap;
    verticalData.colGaps = lineGapList;
    visibleW = verticalData.colWidth * nLines
      + lineGapTotal
      + outlineWidth * 2 * nLines;
    visibleH = verticalData.baseH + outlineWidth * 2;
  } else {
    visibleW = baseW + outlineWidth * 2;
    visibleH = baseLineHeights.reduce((a, b) => a + b, 0)
      + lineGapTotal
      + outlineWidth * 2 * nLines;
  }

  const padX = Math.max(0, Number(style.boxPaddingX) || 24);
  const padY = Math.max(0, Number(style.boxPaddingY) || 16);
  const boxColor = style.boxBackgroundColor;
  const boxOpacityRaw = style.boxOpacity;
  const boxOpacity = boxOpacityRaw !== undefined && boxOpacityRaw !== null && boxOpacityRaw !== ""
    ? Math.max(0, Math.min(255, Number(boxOpacityRaw) || 0))
    : 0;
  const drawBox = boxOpacity > 0 && boxColor;
  const boxW = visibleW + (drawBox ? padX * 2 : 0);
  const boxH = visibleH + (drawBox ? padY * 2 : 0);

  // ★ align は「box 自体の画面 X 位置」+「box 内の複数行の alignment」の両方に効く。
  //   1 行テロップでも左右揃えが見た目に出るのが直感的 (= dialogue 側の text_align と
  //   揃える)。position="custom" は telop.x が明示指定なので box 位置は触らない。
  //   ALIGN_MARGIN_X = 画面端からのマージン (Pillow 側 speech_offset_x と概念同じ)。
  const ALIGN_MARGIN_X = 80;
  function _alignAnchorX() {
    if (align === "left") return ALIGN_MARGIN_X;
    if (align === "right") return canvasW - boxW - ALIGN_MARGIN_X;
    return Math.round((canvasW - boxW) / 2);
  }
  const position = String(telop.position || "bottom");
  let anchorX;
  let anchorY;
  if (isVertical) {
    // ★ 縦書きは行 (カラム) が右→左に進むため、横書きと軸が入れ替わる:
    //   - 「位置」= ブロックの X (行を置き始める側): top=右 / center=中央 / bottom=左
    //   - 「文字揃え」= ブロックの Y (行内の揃えと同軸): left=上 / center=中央 / right=下
    //   文字揃えはカラム内の縦揃え (drawTextColumns) と box の Y 位置の両方に効く
    //   (横書きで align が「行の揃え + box X 位置」の両方に効くのと対称)。
    const ALIGN_MARGIN_Y = 80;
    const alignAnchorY = () => {
      if (align === "left") return ALIGN_MARGIN_Y;
      if (align === "right") return canvasH - boxH - ALIGN_MARGIN_Y;
      return Math.round((canvasH - boxH) / 2);
    };
    if (position === "custom") {
      anchorX = telop.x != null ? Number(telop.x) : canvasW - boxW - ALIGN_MARGIN_X;
      anchorY = telop.y != null ? Number(telop.y) : alignAnchorY();
    } else if (position === "top") {
      anchorX = canvasW - boxW - ALIGN_MARGIN_X; // 右
      anchorY = alignAnchorY();
    } else if (position === "center") {
      anchorX = Math.round((canvasW - boxW) / 2);
      anchorY = alignAnchorY();
    } else {
      anchorX = ALIGN_MARGIN_X; // 左
      anchorY = alignAnchorY();
    }
  } else if (position === "custom") {
    anchorX = telop.x != null ? Number(telop.x) : _alignAnchorX();
    anchorY = telop.y != null ? Number(telop.y) : canvasH - boxH - 80;
  } else if (position === "top") {
    anchorX = _alignAnchorX();
    anchorY = 80;
  } else if (position === "center") {
    anchorX = _alignAnchorX();
    anchorY = Math.round((canvasH - boxH) / 2);
  } else {
    anchorX = _alignAnchorX();
    anchorY = canvasH - boxH - 80;
  }

  // ★ Phase 4: style.rotation (deg)。box 中心を pivot に ctx.rotate する。
  //   rotation = 0 のときは ctx.save/restore コストすら払いたくないので分岐する。
  //   pop_per_char などのグリフ単位 transform は座標系が「rotated frame 内」になるので、
  //   ユーザー目線では rotation との組み合わせが直感的に効く。
  const rotationDeg = Number(style.rotation) || 0;
  const rotationActive = Math.abs(rotationDeg) > 0.0001;
  if (rotationActive) {
    const pivotX = anchorX + boxW / 2;
    const pivotY = anchorY + boxH / 2;
    ctx.save();
    ctx.translate(pivotX, pivotY);
    ctx.rotate(rotationDeg * Math.PI / 180);
    ctx.translate(-pivotX, -pivotY);
  }

  if (drawBox) {
    ctx.fillStyle = hexToRgba(boxColor, boxOpacity / 255);
    ctx.fillRect(anchorX, anchorY, boxW, boxH);
  }

  const textLeft = anchorX + (drawBox ? padX : 0);
  const textTop = anchorY + (drawBox ? padY : 0);

  // pop_per_char 等のグリフ単位 transform: プリセット側で clip._glyphTransform に
  // (idx, char) => { dx?, dy?, scale?, alpha?, visible? } を載せて渡す。
  // optical kerning 経路でのみ効く (= 行全体描画パスでは無視)。プリセット側で
  // enableOpticalKerning を強制 true にする責任を持つ。
  const glyphTransformFn = (typeof telop._glyphTransform === "function") ? telop._glyphTransform : null;

  const drawParams = {
    textLeft, textTop, lines,
    baseLineWidths, baseLineAscents, baseLineDescents, baseLineHeights,
    baseW, lineGap, outlineWidth, fontSpec, align,
    letterSpacing,
    enableOpticalKerning, opticalKerningHighQuality, fontSize,
    glyphTransformFn,
    // 行幅計測 (baseLineWidths) と同じ全体中央値を描画にも渡してセンタリングを揃える。
    medianGapOverride: opticalMedianGap,
    // R8: 個別文字間。useRunLayout のとき layoutTextRun 経路で行ごとに適用。
    useRunLayout,
    charKerningByLine: lineCharKerning,
    // 行別行間 (無ければ null = 全行 lineGap)。
    lineGaps: lineGapList,
    // 部分書式つきの行レイアウト (無ければ null = 従来経路)。色は本体 fill でだけ使う。
    richLines,
    // 縦書き: drawTextLines 冒頭で drawTextColumns へディスパッチされる。
    vertical: verticalData,
  };

  // ★ 座布団 (text plate): 文字の仮想ボディ + マージンの矩形を本体より下に敷く。
  //   ここで描くことで、以降のドロップシャドウ / 光彩 / アウトライン / 本体 fill が
  //   すべて座布団の上に乗る。anchor / textLeft / textTop は既に確定済みなので、
  //   座布団を有効にしても文字位置は 1px も動かない (= セリフ枠との決定的な違い)。
  const textPlate = resolveTextPlate(style);
  if (textPlate) {
    paintTextPlate(ctx, computeTextPlateRects(textPlate, drawParams), textPlate);
  }

  const glow = style.glow && typeof style.glow === "object" ? style.glow : null;
  const shadow = style.dropShadow && typeof style.dropShadow === "object" ? style.dropShadow : null;
  const glowEnabled = !!(glow && glow.enabled);
  const shadowEnabled = !!(shadow && shadow.enabled);

  if (glowEnabled || shadowEnabled || outlineWidth > 0) {
    const gBlur = glowEnabled ? Math.max(0, Number(glow.blurPx) || 0) : 0;
    const sBlur = shadowEnabled ? Math.max(0, Number(shadow.blurPx) || 0) : 0;
    const sOx = shadowEnabled ? (Number(shadow.offsetX) || 0) : 0;
    const sOy = shadowEnabled ? (Number(shadow.offsetY) || 0) : 0;
    // ★ 強さ (intensity): ぼかしを大きくすると alpha が拡散して薄くなる問題への対策。
    //   ぼかし済みの halo / 影を intensity 回スタック合成して密度を上げる
    //   (alpha_out = 1-(1-a)^n 的に濃くなる)。Photoshop の「スプレッド/強さ」相当。
    //   既定 1 = 従来と完全同一。1 未満は 1 にクランプ。
    const gIntensity = glowEnabled ? Math.max(1, Number(glow.intensity) || 1) : 1;
    const sIntensity = shadowEnabled ? Math.max(1, Number(shadow.intensity) || 1) : 1;
    // ★ glow.passes (任意): 多段発光のパス配列 [{ blurMult, opacityMult }, ...]。
    //   未指定なら 1 パス (= 既存テロップの 1 段 glow と完全互換)。
    //   neon_glow プリセットが指定して「内側くっきり + 外側広く + 加算重ね」のネオン感を出す。
    const glowPasses = (glowEnabled && Array.isArray(glow.passes) && glow.passes.length > 0)
      ? glow.passes
      : [{ blurMult: 1, opacityMult: 1 }];
    // 多段 glow の最大 blur に合わせて bbox margin を広げる (= halo が切れないように)。
    let gBlurMaxEff = 0;
    if (glowEnabled) {
      for (const p of glowPasses) {
        const m = Number(p.blurMult);
        gBlurMaxEff = Math.max(gBlurMaxEff, gBlur * (Number.isFinite(m) ? m : 1));
      }
    }
    // bbox は visible text + blur halo を全部包む大きさ。ガウシアン blur の有効半径は
    // 3σ なので 1σ 余裕を見て 4σ ぶんの margin を取る。silhouette/tinted を全面
    // 1920×1080 で確保していた旧実装より backing store は概ね 20-50 倍小さくなる。
    //   アウトライン (= 塗りシルエット膨張) ぶんの余白も確保する。
    const outlineMargin = outlineWidth > 0 ? Math.ceil(outlineWidth) + 2 : 0;
    const blurMargin = Math.max(outlineMargin, Math.ceil(4 * Math.max(gBlurMaxEff, sBlur)));
    const bboxX = Math.floor(textLeft - blurMargin);
    const bboxY = Math.floor(textTop - blurMargin);
    const bboxW = Math.max(1, Math.ceil(visibleW + blurMargin * 2));
    const bboxH = Math.max(1, Math.ceil(visibleH + blurMargin * 2));
    // bbox 相対座標で silhouette を描く。drawTextLines は textLeft/textTop を
    // 起点にレイアウトを組むので、原点を bbox 内側に平行移動するだけで済む。
    const localDrawParams = {
      ...drawParams,
      textLeft: textLeft - bboxX,
      textTop: textTop - bboxY,
    };
    // glow の silhouette source は glowSource で切替 (stroke 由来 / fill 由来 / 両方)。
    // shadow は常に "both" (= 影は塗り全体の輪郭が出る方が自然)。
    // ★ silhouette scratch は 1 枚しかないので、shadow → glow の順で「焼いて即 tint で退避」する。
    //   glow を焼くと shadow 用 silhouette が上書きされる可能性があるため、shadowTinted を先に確保。
    const glowSource = (glowEnabled && typeof glow.glowSource === "string") ? glow.glowSource : "both";
    let shadowTinted = null;
    if (shadowEnabled) {
      const shadowSilhouette = createTextSilhouetteCanvas(bboxW, bboxH, localDrawParams, "both");
      shadowTinted = tintSilhouetteCanvas(
        shadowSilhouette,
        shadow.color || "#000000",
        shadow.opacity != null ? Number(shadow.opacity) : 0.7,
        "shadowTinted",
      );
    }
    let silhouette = null;
    if (glowEnabled) {
      silhouette = createTextSilhouetteCanvas(bboxW, bboxH, localDrawParams, glowSource);
    }
    if (shadowEnabled && shadowTinted) {
      ctx.save();
      if (sBlur > 0) ctx.filter = `blur(${sBlur}px)`;
      _stackDrawImage(ctx, shadowTinted, bboxX + sOx, bboxY + sOy, sIntensity);
      ctx.restore();
    }
    if (glowEnabled) {
      const baseOpacity = glow.opacity != null ? Number(glow.opacity) : 0.8;
      const glowColor = glow.color || "#ffffff";
      for (let i = 0; i < glowPasses.length; i += 1) {
        const pass = glowPasses[i] || {};
        const blurMult = Number.isFinite(Number(pass.blurMult)) ? Number(pass.blurMult) : 1;
        const opacityMult = Number.isFinite(Number(pass.opacityMult)) ? Number(pass.opacityMult) : 1;
        const passOpacity = Math.max(0, Math.min(1, baseOpacity * opacityMult));
        if (passOpacity <= 0) continue;
        const passBlur = Math.max(0, gBlur * blurMult);
        // ★ Phase 5: per-pass color を許容。pass.color が無ければ glow.color 既定。
        //   neon_glow が「暗色の遠ハロー + 明色の中ブルーム」を 1 回の baseDraw で
        //   出すために使う (= 多段の各 pass で色を切り替えられる)。
        //   pass.color 未指定の既存呼び出しは glowColor 単色のまま完全互換。
        const passColor = (typeof pass.color === "string" && pass.color.trim() !== "")
          ? pass.color
          : glowColor;
        // ★ pass.compositeOperation を許容: 未指定なら 2 段目以降 "lighter" (加算) 既定。
        //   neon_glow の大ハローは加算ではなく source-over で「下に敷く」描画にしたい
        //   ので "source-over" を明示できる経路を用意する。
        const passOp = (typeof pass.compositeOperation === "string" && pass.compositeOperation)
          ? pass.compositeOperation
          : (i === 0 ? "source-over" : "lighter");
        // tintSilhouetteCanvas は scratch の "glowTinted" を上書きするが、
        // すぐ drawImage で消費するので問題なし。
        const tinted = tintSilhouetteCanvas(silhouette, passColor, passOpacity, "glowTinted");
        ctx.save();
        if (passBlur > 0) ctx.filter = `blur(${passBlur}px)`;
        ctx.globalCompositeOperation = passOp;
        _stackDrawImage(ctx, tinted, bboxX, bboxY, gIntensity);
        ctx.restore();
      }
    }
    // ★ アウトライン本体: strokeText は 1 回の nonzero 塗りで全輪郭をまとめるため、
    //   フォントの巻き方向が不揃いだと重なったストロークが打ち消し合って穴になる
    //   (濁点・拗音で顕著、サイズが大きいほど悪化)。代わりに「塗りシルエット (fill 由来=
    //   solid・巻き方向に依存しない) を outline 色で着色し、outlineWidth ぶん密スタンプ
    //   して膨張」させる。union 合成なので穴が原理的に出ない。本体 fill はこの上に重ねる。
    if (outlineWidth > 0) {
      const outlineSil = createTextSilhouetteCanvas(bboxW, bboxH, localDrawParams, "fill");
      const outlineTinted = tintSilhouetteCanvas(outlineSil, outlineColor, 1, "outlineTinted");
      ctx.save();
      ctx.filter = "none";
      ctx.globalCompositeOperation = "source-over";
      _stampDilate(ctx, outlineTinted, bboxX, bboxY, outlineWidth);
      ctx.restore();
    }
  }

  // 本体 fill。アウトラインは上のシルエット膨張で描いたので、ここでは stroke しない
  // (strokeText 由来の穴を避ける)。outlineWidth=0 のときも従来どおり fill のみ。
  drawTextLines(ctx, {
    ...drawParams,
    fillStyle: color,
    strokeStyle: outlineColor,
    useStroke: false,
    useSpanColors,
  });
  if (rotationActive) ctx.restore();
  return true;
}
