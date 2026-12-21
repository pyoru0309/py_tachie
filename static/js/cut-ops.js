// ===========================================================================
// カット操作のうち DOM に触れない部分。
// tools/check_cut_split.mjs が Node から直接 import して検証するので、
// elements.js / playback.js など DOM・WebGL に依存するモジュールを import しないこと。
// ===========================================================================

import { cutDurationFrame } from "./scenario.js";

// カットを先頭から splitOffset フレームの位置で 2 つに割る。cuts をその場で書き換え、
// 後半 (複製) を返す。割れない位置 (先頭 / 末尾 / 範囲外) なら何もせず null。
//   前半 = 元カット。先頭側を維持し audio / セリフを残す。
//   後半 = 複製。見た目 (キャラ・背景・効果) を引き継ぎ、audio / セリフ / 同時に話すキャラは空にする。
// 2 つの長さの合計は元の長さと必ず一致する (後続カットの開始位置は動かない)。
export function splitCutAtOffset(cuts, targetIndex, splitOffset, newId) {
  const target = Array.isArray(cuts) ? cuts[targetIndex] : null;
  if (!target) return null;
  const dur = cutDurationFrame(target);
  const offset = Math.round(Number(splitOffset) || 0);
  if (offset <= 0 || offset >= dur) return null;
  const clone = JSON.parse(JSON.stringify(target));
  clone.id = newId;
  clone.audio = "";
  delete clone.coSpeakers;
  if (clone.state && typeof clone.state === "object") {
    clone.state.text = "";
  }
  splitLightTransitions(target, clone);
  target.durationFrame = offset;
  clone.durationFrame = dur - offset;
  cuts.splice(targetIndex + 1, 0, clone);
  return clone;
}

// 光の登場・退場 (lightTransition) は両方に複製すると 2 回出るので、前半には登場 (in) だけ、
// 後半には退場 (out) だけを残す。見た目 (色・粒など) は両方に残す。どちらも無効になったら null。
function splitLightTransitions(first, second) {
  const pick = (cut, keep) => {
    for (const ch of cut?.state?.characters || []) {
      const lt = ch?.lightTransition;
      if (!lt || typeof lt !== "object") continue;
      const drop = keep === "in" ? "out" : "in";
      lt[drop] = { ...(lt[drop] || {}), enabled: false };
      if (!lt[keep]?.enabled) ch.lightTransition = null;
    }
  };
  pick(first, "in");
  pick(second, "out");
}

// 右パネルの「表示時間」欄の値 (formFrames) と、カット本体の長さ (existingFrames) の
// どちらをカットの長さとして採るかを決める。
//
// 編集のたびにカットは「フォームの値」から作り直される (scenario-actions.js の
// cutFromCurrent)。ところが分割・終端トリムなどはカット本体の長さを直接書き換えるので、
// 欄には書き換え前の長さが残る。それを無条件に採ると、次に何か編集した瞬間に
// カットの長さが書き換え前へ巻き戻る (分割直後にキャラ設定を触ると前半カットが
// 分割前の長さに戻る不具合の原因だった)。
//
// そこで「欄とカット本体が最後に一致していた時点の値」(syncedFrames) を覚えておき、
//   - 欄がそこから動いていない → ユーザーは長さを触っていない → カット本体を採る
//   - 欄が動いている           → ユーザー (または音声長の自動反映) が変えた → 欄を採る
// とする。カット本体が無い (新規) ときは欄、欄も無効なら fallbackFrames。
export function resolveCutDurationFrame({ formFrames, syncedFrames, existingFrames, fallbackFrames }) {
  const form = Number(formFrames);
  const formValid = Number.isFinite(form) && form > 0;
  const existing = Number(existingFrames);
  const existingValid = Number.isFinite(existing) && existing > 0;
  if (existingValid && (!formValid || form === Number(syncedFrames))) {
    return Math.max(1, Math.round(existing));
  }
  if (formValid) return Math.max(1, form);
  return Math.max(1, Number(fallbackFrames) || 1);
}
