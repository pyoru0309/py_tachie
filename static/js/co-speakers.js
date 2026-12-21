// お芝居タブ「同時に話すキャラ」欄。
//
// カットのメインの話者 (state.speakerCharacterId) と同時に声を出すキャラを足す。
// データは cut 直下の cut.coSpeakers (形は co-speakers-core.js)。この欄はカットを
// 直接書き換え、確定は onChange (= handleEditorChanged: 作り直し・保存・再描画・履歴)
// に任せる。cutFromCurrent は既存の coSpeakers を引き継ぐので作り直しで消えない。
import { state } from "./state.js";
import { elements } from "./elements.js";
import { option } from "./utils.js";
import { showToast } from "./toast.js";
import { PROJECT_FPS, formatTimecode } from "./timecode.js";
import {
  AUDIO_DELAY_MIN_SEC,
  CO_SPEAKERS_MAX,
  coSpeakerCandidates,
  framesNeededForVoice,
  nextCoSpeakerId,
  normalizeAudioDelay,
  normalizeCoSpeakers,
} from "./co-speakers-core.js";

let onChangeCallback = () => {};

function selectedCut() {
  if (!state.selectedCutId) return null;
  return (state.scenario?.cuts || []).find((cut) => cut && cut.id === state.selectedCutId) || null;
}

function mainSpeakerId() {
  return elements.speakerCharacter?.value || "";
}

function characterLabel(character, index) {
  return `${index + 1}. ${character.name || `キャラクター${index + 1}`}`;
}

// カットの coSpeakers を書き換えて確定する。空ならキーごと消す (既存データの形を保つ)。
function commit(cut, list) {
  const normalized = normalizeCoSpeakers(list);
  if (normalized.length) cut.coSpeakers = normalized;
  else delete cut.coSpeakers;
  onChangeCallback();
  renderCoSpeakers();
}

// 声を選んだら、声 (+ 発話ディレイ) がカットに収まるよう表示時間を延ばす (縮めはしない)。
async function extendDurationForVoice(audioPath, delaySec) {
  if (!audioPath || !elements.duration) return false;
  try {
    const response = await fetch(`/api/audio-duration?path=${encodeURIComponent(audioPath)}`);
    if (!response.ok) return false;
    const result = await response.json();
    const seconds = Number(result.duration ?? result.roundedDuration ?? 0);
    const needed = framesNeededForVoice(seconds, delaySec, PROJECT_FPS);
    const current = Number(elements.duration.dataset.frames) || 0;
    if (needed <= current) return false;
    elements.duration.value = formatTimecode(needed);
    elements.duration.dataset.frames = String(needed);
    showToast(`同時に話すキャラの声に合わせて表示時間を ${formatTimecode(needed)} にしました`);
    return true;
  } catch (_error) {
    return false;
  }
}

function buildRow(cut, list, index, characters, audioItems) {
  const co = list[index];
  const row = document.createElement("div");
  row.className = "co-speaker-row";

  const charLabel = document.createElement("label");
  charLabel.textContent = "キャラ";
  const charSelect = document.createElement("select");
  const candidates = coSpeakerCandidates(characters, mainSpeakerId(), list, co.characterId);
  for (const character of candidates) {
    const idx = characters.indexOf(character);
    charSelect.append(option(characterLabel(character, idx), character.id));
  }
  if (!candidates.some((c) => c.id === co.characterId)) {
    // カットから外れたキャラ / メインの話者に選ばれたキャラ。消さずに見せる (効かない)。
    charSelect.prepend(option("（このカットでは効きません）", co.characterId));
  }
  charSelect.value = co.characterId;
  charSelect.addEventListener("change", () => {
    const next = list.map((item) => ({ ...item }));
    next[index].characterId = charSelect.value;
    commit(cut, next);
  });
  charLabel.append(charSelect);

  const audioLabel = document.createElement("label");
  audioLabel.textContent = "音声";
  const audioSelect = document.createElement("select");
  audioSelect.append(option("なし", ""));
  for (const item of audioItems) audioSelect.append(option(item.name, item.path ?? item.id));
  if (co.audio && !audioItems.some((item) => (item.path ?? item.id) === co.audio)) {
    audioSelect.append(option(`${co.audio}（見つかりません）`, co.audio));
  }
  audioSelect.value = co.audio || "";
  audioSelect.title = co.audio || "音声未選択";
  audioSelect.addEventListener("change", async () => {
    const next = list.map((item) => ({ ...item }));
    next[index].audio = audioSelect.value;
    await extendDurationForVoice(audioSelect.value, next[index].audioDelaySec);
    commit(cut, next);
  });
  audioLabel.append(audioSelect);

  const delayLabel = document.createElement("label");
  delayLabel.textContent = "ディレイ(秒)";
  const delayInput = document.createElement("input");
  delayInput.type = "number";
  delayInput.min = String(AUDIO_DELAY_MIN_SEC);
  delayInput.max = "10";
  delayInput.step = "0.05";
  delayInput.value = co.audioDelaySec ? String(co.audioDelaySec) : "0";
  delayInput.title = "このキャラの声だけを、カットの頭から指定秒だけ遅らせます (マイナスで声の頭を詰め、音声の途中から鳴らします)";
  delayInput.addEventListener("change", () => {
    const next = list.map((item) => ({ ...item }));
    next[index].audioDelaySec = normalizeAudioDelay(delayInput.value);
    commit(cut, next);
  });
  delayLabel.append(delayInput);

  const removeButton = document.createElement("button");
  removeButton.type = "button";
  removeButton.className = "compact-action-button";
  removeButton.title = "このキャラを同時に話すキャラから外します";
  removeButton.innerHTML = '<span class="msym button-icon" aria-hidden="true">delete</span>';
  removeButton.addEventListener("click", () => {
    commit(cut, list.filter((_, i) => i !== index));
  });

  row.append(charLabel, audioLabel, delayLabel, removeButton);
  return row;
}

// 選択中カットの内容で欄を描き直す。カットの読み込み・キャラの増減・話者の変更・
// 音声素材一覧の更新のたびに呼ぶ (データは書き換えない)。
export function renderCoSpeakers() {
  const listEl = elements.coSpeakersList;
  if (!listEl) return;
  listEl.innerHTML = "";
  const cut = selectedCut();
  const characters = state.currentCharacters || [];
  const list = normalizeCoSpeakers(cut?.coSpeakers);
  const audioItems = state.manifest?.audio || [];
  if (cut) {
    list.forEach((_, index) => {
      listEl.append(buildRow(cut, list, index, characters, audioItems));
    });
  }
  if (elements.coSpeakersHint) elements.coSpeakersHint.hidden = list.length === 0;
  if (elements.addCoSpeakerButton) {
    const canAdd = !!cut && nextCoSpeakerId(characters, mainSpeakerId(), list) != null;
    elements.addCoSpeakerButton.disabled = !canAdd;
    elements.addCoSpeakerButton.title = canAdd
      ? "このカットで話者と同時に声を出すキャラを足します"
      : list.length >= CO_SPEAKERS_MAX
        ? `同時に話すキャラは ${CO_SPEAKERS_MAX} 人までです`
        : "話者のほかにカットに居るキャラがいません";
  }
}

export function initCoSpeakers({ onChange } = {}) {
  if (typeof onChange === "function") onChangeCallback = onChange;
  elements.addCoSpeakerButton?.addEventListener("click", () => {
    const cut = selectedCut();
    if (!cut) return;
    const list = normalizeCoSpeakers(cut.coSpeakers);
    const id = nextCoSpeakerId(state.currentCharacters || [], mainSpeakerId(), list);
    if (!id) return;
    commit(cut, [...list, { characterId: id, audio: "", audioDelaySec: 0 }]);
  });
  // メインの話者を変えたら選択肢が変わる (話者は同時話者に選べない)。
  elements.speakerCharacter?.addEventListener("change", () => renderCoSpeakers());
}
