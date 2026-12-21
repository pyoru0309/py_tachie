// ===========================================================================
// 同時に話すキャラ (cut.coSpeakers) の DOM に触れない部分。
// tools/check_co_speakers.mjs が Node から直接 import するので、elements.js など
// DOM 依存のモジュールを import しないこと。
//
// cut.coSpeakers = [{ characterId, audio, audioDelaySec }]
//   characterId   カット内のキャラのインスタンス ID (state.speakerCharacterId と同じ種類)
//   audio         そのキャラの声 (空なら声なし。話者扱い = 暗くしない だけが効く)
//   audioDelaySec そのキャラの声だけを遅らせる秒数 (マイナス = 声の頭を詰める。下限 -10)
// 形はサーバの app/scenario.py: normalize_co_speakers と揃える。
// ===========================================================================

export const CO_SPEAKERS_MAX = 8;
// 発話ディレイの下限 (秒)。サーバの AUDIO_DELAY_MIN_SEC と同じ。
export const AUDIO_DELAY_MIN_SEC = -10;

// 発話ディレイ (秒、ミリ秒に丸める)。+ で声を遅らせ、- で声の頭を詰める (音声の途中から鳴らす)。
export function normalizeAudioDelay(value) {
  const delay = Number(value);
  if (!Number.isFinite(delay) || delay === 0) return 0;
  return Math.round(Math.max(AUDIO_DELAY_MIN_SEC, delay) * 1000) / 1000;
}

export function normalizeCoSpeakers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const characterId = String(item.characterId || "").trim();
    if (!characterId || seen.has(characterId)) continue;
    seen.add(characterId);
    out.push({
      characterId,
      audio: String(item.audio || "").normalize("NFC"),
      audioDelaySec: normalizeAudioDelay(item.audioDelaySec),
    });
    if (out.length >= CO_SPEAKERS_MAX) break;
  }
  return out;
}

// 実際に効いている同時話者: カットに居て、メインの話者ではないキャラだけ。
// characters はカットのキャラ (state.currentCharacters / cut.state.characters)。
export function activeCoSpeakers(cut, characters, speakerId) {
  const present = new Set((characters || []).map((c) => c?.id).filter(Boolean));
  return normalizeCoSpeakers(cut?.coSpeakers).filter(
    (co) => co.characterId !== speakerId && present.has(co.characterId),
  );
}

// ある行のキャラ選択肢: メインの話者と、ほかの行で選ばれているキャラを除く。
// ownId (その行の今のキャラ) は残す。
export function coSpeakerCandidates(characters, speakerId, coSpeakers, ownId = "") {
  const taken = new Set(
    normalizeCoSpeakers(coSpeakers).map((co) => co.characterId).filter((id) => id !== ownId),
  );
  return (characters || []).filter(
    (c) => c?.id && (c.id === ownId || (c.id !== speakerId && !taken.has(c.id))),
  );
}

// 「追加」で入れるキャラ: 選べる中で最初のキャラ。居なければ null。
export function nextCoSpeakerId(characters, speakerId, coSpeakers) {
  if (normalizeCoSpeakers(coSpeakers).length >= CO_SPEAKERS_MAX) return null;
  const candidates = coSpeakerCandidates(characters, speakerId, coSpeakers);
  return candidates.length ? candidates[0].id : null;
}

// 声の長さ (秒) と発話ディレイから、カットに必要なフレーム数 (マイナスのディレイは詰めた分だけ短い)。
export function framesNeededForVoice(durationSec, delaySec, fps) {
  const total = Math.max(0, (Number(durationSec) || 0) + (Number(delaySec) || 0));
  return Math.max(1, Math.ceil(total * fps - 1e-6));
}
