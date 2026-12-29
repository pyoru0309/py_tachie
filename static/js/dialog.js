// シーン設定ダイアログ・一括反映系ダイアログを担当する。
// ・シーンタイトル / BPM / 呼吸 / videoTrack / BGM トラック編集
// ・キャラ配置／お芝居の「同一キャラ」「文字設定」「文字枠」一括反映
// ・テキスト/テロップ既定値の差分一括反映
// ・promptBulkApply / promptApplyToAllCuts / promptApplyToAllTelops（共通ダイアログ）

import {
  MAX_VISUALIZER_LAYERS,
  addVisualizerLayer,
  anyVisualizerEnabled,
  emptyVisualizerLayer,
  moveVisualizerLayer,
  removeVisualizerLayer,
  visualizerLayers,
} from "./visualizer-layers.js";
import { state } from "./state.js";
import { elements } from "./elements.js";
import { showToast, migrateInDialogToasts } from "./toast.js";
import { recordHistory } from "./history.js";
import { buttonMarkup, opacityToRender } from "./utils.js";
import { fontDisplayName, globalWeightLabel, weightItemsForFamily } from "./font.js";
import { TEXT_DEFAULT_LABELS, TELOP_DEFAULT_LABELS, TELOP_TOP_LEVEL_KEYS } from "./bulk-apply.js";
import { renderPreview, invalidateRendererCachesForConfigChange } from "./playback.js";
import { buildBgmLipSyncSection } from "./lipsync-bgm-ui.js";
import { buildCommentFeedEditor } from "./comment-feed-editor.js";
import { renderTelopTrack, drawTimeline } from "./timeline.js";
import {
  BED_SCOPE_KEYS,
  BED_SCOPE_FIELDS,
  BED_SCOPE_LABELS,
  bedScope,
  isBgmScopeLocked,
  projectSettings,
  resolveSceneBed,
  sceneAtFrame,
} from "./scenario.js";
import { renderTelopEditor } from "./telop.js";
import { buildVideoConvertNotice, ensureFixedVideoSource, ensureVideoLayerMeta } from "./video-layer.js";
import {
  selectedCharacter,
  updateSelectedCharacterFromControls,
  syncBobMidiAvailability,
} from "./character.js";

const deps = {
  saveScenario: async () => {},
  loadCut: async () => {},
  scheduleScenarioSave: () => {},
  updateSelectedCutFromCurrent: () => {},
  activeScene: () => null,
  selectedCutIdSet: () => new Set(),
};

export function bindDialog(injected = {}) {
  Object.assign(deps, injected);
}

// =========================================================================
// シーン設定ダイアログ
// =========================================================================

export function populateAssetSelect(select, items, currentValue, { emptyLabel = "なし" } = {}) {
  if (!select) return;
  select.innerHTML = "";
  const noneOption = document.createElement("option");
  noneOption.value = "";
  noneOption.textContent = emptyLabel;
  select.append(noneOption);
  for (const item of items || []) {
    const opt = document.createElement("option");
    opt.value = item.path || item.id || "";
    opt.textContent = item.name || item.id || opt.value;
    select.append(opt);
  }
  if (currentValue && !Array.from(select.options).some((opt) => opt.value === currentValue)) {
    const opt = document.createElement("option");
    opt.value = currentValue;
    opt.textContent = `${currentValue}（未スキャン）`;
    select.append(opt);
  }
  select.value = currentValue || "";
}

// F5a: ビジュアライザプラグイン一覧 (起動後 1 回だけ取得)
let visualizerPluginsPromise = null;
function loadVisualizerPlugins() {
  if (!visualizerPluginsPromise) {
    visualizerPluginsPromise = fetch("/api/visualizer/plugins")
      .then((r) => r.ok ? r.json() : { plugins: [] })
      .then((data) => Array.isArray(data?.plugins) ? data.plugins : [])
      .catch(() => []);
  }
  return visualizerPluginsPromise;
}

// =============================================================================
// ベッド設定ダイアログ (シーン設定 / プロジェクト設定 の 2 モード)
//
// 同じ <dialog id="sceneDialog"> を 2 つの入口から開く。編集対象は
// state.bedEditTarget が決める:
//   "scene"   → state.scenario.scenes[0]        (シーンごとの設定)
//   "project" → state.scenario.projectSettings  (プロジェクト通しの設定)
// どちらも同じ SceneBed の形なので、フォームの読み書きコードを共有できる。
//
// どちらが実際に再生・書き出しに使われるかは scenario.bedScope が決める
// (項目ごとに独立)。ダイアログ内のスコープ切替はその bedScope を書き換える。
// 詳細は dev_docs/plans/multi-scene.md §2。
// =============================================================================

function isProjectMode() {
  return state.bedEditTarget === "project";
}

// 現在編集中のベッド設定オブジェクト。
function bedTarget() {
  if (isProjectMode()) return projectSettings();
  return selectedScene();
}

// シーン設定の編集対象。タイムラインのシーンレーンで選択中のシーン、
// 未選択なら再生ヘッド位置のシーン、それも無ければ先頭。
function selectedScene() {
  const scenes = state.scenario?.scenes || [];
  if (scenes.length === 0) return null;
  const byId = scenes.find((s) => s.id === state.selectedSceneId);
  if (byId) return byId;
  const frame = Math.round((Number(state.timeline?.currentSec) || 0) * 24);
  return sceneAtFrame(frame) || scenes[0];
}

// スコープ切替 UI (各タブの先頭) を現在値で塗り直す。
// 「今開いているダイアログの側が実際に使われるか」を hint に出す。
function syncBedScopeControls() {
  const scope = bedScope();
  const projectMode = isProjectMode();
  const bgmLocked = isBgmScopeLocked();
  for (const key of BED_SCOPE_KEYS) {
    const row = document.querySelector(`.bed-scope-row[data-bed-scope="${key}"]`);
    if (!row) continue;
    for (const radio of row.querySelectorAll('input[type="radio"]')) {
      radio.checked = radio.value === scope[key];
      radio.disabled = key === "bgm" && bgmLocked && radio.value === "scene";
    }
    const active = projectMode ? scope[key] === "project" : scope[key] === "scene";
    const panel = row.closest(".form-tab-panel");
    if (panel) panel.classList.toggle("bed-scope-inactive", !active);
    const hint = row.querySelector(`[data-bed-scope-hint="${key}"]`);
    if (hint) {
      const label = BED_SCOPE_LABELS[key] || key;
      if (active) {
        hint.textContent = projectMode
          ? `${label}はプロジェクト通しです。ここでの設定が全シーンに適用されます。`
          : `${label}はシーンごとです。ここでの設定はこのシーンにだけ適用されます。`;
      } else {
        hint.textContent = projectMode
          ? `${label}はシーンごとに設定されています。ここでの設定は使われません（データは残ります）。`
          : `${label}はプロジェクト通しに設定されています。ここでの設定は使われません（データは残ります）。`;
      }
      if (key === "bgm" && bgmLocked) {
        hint.textContent += " プロジェクト通しのビジュアライザが BGM を音源にしているため、「シーンごと」は選べません。"
          + "選べるようにするには、プロジェクト設定のビジュアライザで「音源」を「音源なし」にするか、ビジュアライザを「シーンごと」にしてください。";
      }
    }
  }
}

// ビジュアライザの編集 (音源を選んだ / 表示を切り替えた / 消した) のあとに呼ぶ。
// BGM を音源にするプロジェクト通しのビジュアライザができたら BGM も揃え、知らせる。
function enforceBgmScope() {
  const scenario = state.scenario;
  if (!scenario) return;
  const next = bedScope();
  if (scenario.bedScope && scenario.bedScope.bgm !== next.bgm && next.bgm === "project") {
    scenario.bedScope = next;
    showToast("ビジュアライザの音源に合わせて BGM もプロジェクト通しにしました");
  }
  syncBedScopeControls();
}

// 指定項目のスコープを切り替える。無効化される側に実データがあるときだけ確認する。
async function requestBedScopeChange(key, nextScope) {
  const scenario = state.scenario;
  if (!scenario) return;
  const current = bedScope()[key];
  if (current === nextScope) return;
  const label = BED_SCOPE_LABELS[key] || key;
  // 無効化される側に実データがあるか (= 確認を出すべきか)。
  const losing = current === "project"
    ? [{ name: "プロジェクト設定", bed: projectSettings() }]
    : (scenario.scenes || []).map((sc, i) => ({ name: sc.title || `シーン${i + 1}`, bed: sc }));
  const withData = losing.filter((entry) => bedFieldsHaveData(key, entry.bed));
  if (withData.length > 0) {
    const names = withData.map((e) => e.name).join(" / ");
    const toLabel = nextScope === "project" ? "プロジェクト通し" : "シーンごと";
    // 破壊的操作ではない (データは残る) が、「どこの設定が効かなくなるか」を
    // 明示しないと気づけないので確認を挟む。
    const ok = window.confirm(
      `${label}が ${names} に設定されています。\n\n`
      + `「${toLabel}」に切り替えると、これらは再生・書き出しに使われなくなります。\n`
      + `設定自体は残るので、いつでも戻せます。`,
    );
    if (!ok) {
      syncBedScopeControls();
      return;
    }
  }
  scenario.bedScope = { ...bedScope(), [key]: nextScope };
  // 制約: BGM を音源にする viz をプロジェクト通しにするなら BGM も (音源なしなら不要)。
  enforceBgmScope();
  // BGM のスコープが変わると「再生される BGM」= ビジュアライザの音源候補も変わる。
  renderVisualizerAudioOptions();
  deps.scheduleScenarioSave();
  recordHistory();
  renderPreview();
  drawTimeline();
}

// 指定スコープ項目に「実データ」が入っているか。確認ダイアログの要否判定に使う。
function bedFieldsHaveData(key, bed) {
  if (!bed) return false;
  for (const field of BED_SCOPE_FIELDS[key] || []) {
    const value = bed[field];
    if (field === "bgmTracks") {
      if (Array.isArray(value) && value.some((t) => t && t.src)) return true;
    } else if (field === "videoTrack") {
      if (value && value.src) return true;
    } else if (field === "visualizer") {
      if (anyVisualizerEnabled(value)) return true;
    } else if (field === "breath" || field === "bpmBob") {
      if (Number(value?.amplitudePx) > 0) return true;
    } else if (value) {
      return true;
    }
  }
  return false;
}

let bedScopeControlsBound = false;
function ensureBedScopeControlsBound() {
  if (bedScopeControlsBound) return;
  bedScopeControlsBound = true;
  for (const key of BED_SCOPE_KEYS) {
    const row = document.querySelector(`.bed-scope-row[data-bed-scope="${key}"]`);
    if (!row) continue;
    for (const radio of row.querySelectorAll('input[type="radio"]')) {
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        requestBedScopeChange(key, radio.value).catch((err) => {
          console.error(err);
          showToast("適用範囲の切り替えに失敗しました", "error");
        });
      });
    }
  }
}

export function fillSceneDialog() {
  const scene = bedTarget();
  const projectMode = isProjectMode();
  if (elements.sceneTitleField) elements.sceneTitleField.hidden = projectMode;
  if (elements.sceneTitle) elements.sceneTitle.value = projectMode ? "" : (scene.title || "");
  if (elements.sceneDialogTitle) {
    elements.sceneDialogTitle.textContent = projectMode ? "プロジェクト設定" : "シーン設定";
  }
  if (elements.sceneDialogDescription) {
    elements.sceneDialogDescription.textContent = projectMode
      ? "BGM・背景動画・ビジュアライザ・体の揺れを、プロジェクト全体に通して設定します"
      : "背景動画・BGM・テンポ等のシーン全体に対する設定";
  }
  // シーン入りトランジション (Phase 3)。シーン固有なのでプロジェクト設定では隠す。
  if (elements.sceneTransitionField) elements.sceneTransitionField.hidden = projectMode;
  // シーンの結合 (区切りを消す) はシーンモードのときだけ。先頭 / 末尾では
  // 対応する向きのボタンを無効化する。
  if (elements.sceneMergeField) elements.sceneMergeField.hidden = projectMode;
  if (!projectMode) {
    const list = state.scenario?.scenes || [];
    const index = list.findIndex((s) => s.id === scene?.id);
    if (elements.sceneMergePrevButton) {
      elements.sceneMergePrevButton.disabled = index <= 0;
      elements.sceneMergePrevButton.title = index > 0
        ? `「${list[index - 1].title}」と 1 つにまとめます（「${list[index - 1].title}」の設定が残ります）`
        : "先頭のシーンには前のシーンがありません";
    }
    if (elements.sceneMergeNextButton) {
      const hasNext = index >= 0 && index < list.length - 1;
      elements.sceneMergeNextButton.disabled = !hasNext;
      elements.sceneMergeNextButton.title = hasNext
        ? `「${list[index + 1].title}」と 1 つにまとめます（このシーンの設定が残ります）`
        : "最後のシーンには次のシーンがありません";
    }

    const tr = (scene && typeof scene.transition === "object") ? scene.transition : null;
    const type = tr && tr.type ? String(tr.type) : "none";
    if (elements.sceneTransitionType) elements.sceneTransitionType.value = type;
    if (elements.sceneTransitionDuration) {
      const df = tr ? Math.max(0, Math.round(Number(tr.durationFrame) || 0)) : 0;
      elements.sceneTransitionDuration.value = String(df > 0 ? df : 12);
    }
    if (elements.sceneTransitionWipeDir) {
      const dir = tr && tr.wipeDirection ? String(tr.wipeDirection) : "right";
      elements.sceneTransitionWipeDir.value = ["right", "left", "up", "down"].includes(dir) ? dir : "right";
    }
    if (elements.sceneTransitionWipeDirLabel) {
      elements.sceneTransitionWipeDirLabel.hidden = type !== "wipe";
    }
  }
  if (elements.sceneBpmHint) {
    // テンポは排他スコープを持たない「上書き型」。シーン側が空欄ならプロジェクト値。
    elements.sceneBpmHint.textContent = projectMode
      ? "テンポは体の揺れ (BPM ボブ) とビジュアライザの拍同期が参照します。シーン側が空欄のシーンで、ここの値が使われます。"
      : "テンポは体の揺れ (BPM ボブ) とビジュアライザの拍同期が参照します。空欄にすると、プロジェクト設定の値が使われます。";
  }
  if (elements.sceneBpm) elements.sceneBpm.value = scene.bpm == null ? "" : Number(scene.bpm);
  const breath = scene.breath || {};
  if (elements.sceneBreathAmplitude)
    elements.sceneBreathAmplitude.value = Number(breath.amplitudePx ?? 0);
  if (elements.sceneBreathPeriod)
    elements.sceneBreathPeriod.value = Number(breath.periodSec ?? 4);
  const bpmBob = scene.bpmBob || {};
  if (elements.sceneBpmBobAmplitude)
    elements.sceneBpmBobAmplitude.value = Number(bpmBob.amplitudePx ?? 0);
  if (elements.sceneBpmBobStyle) elements.sceneBpmBobStyle.value = bpmBob.style || "wave";
  if (elements.sceneBpmBobTarget) elements.sceneBpmBobTarget.value = bpmBob.target === "stretch" ? "stretch" : "position";
  if (elements.sceneBpmBobHold)
    elements.sceneBpmBobHold.value = String(Math.round((bpmBob.hold == null ? 0.7 : Number(bpmBob.hold)) * 100));
  if (elements.sceneBpmBobRate) elements.sceneBpmBobRate.value = String(Number(bpmBob.rate) || 1);
  if (elements.sceneBpmBobBpmSource) elements.sceneBpmBobBpmSource.value = bpmBob.bpmSource === "midi" ? "midi" : "manual";
  if (elements.sceneBpmBobOnlyWhileSinging) elements.sceneBpmBobOnlyWhileSinging.checked = !!bpmBob.onlyWhileSinging;
  // 「MIDI から自動検出」は、このシーンで実際に鳴る BGM (ベッド解決後) に MIDI があるときだけ。
  const sceneForMidi = isProjectMode() ? (selectedScene() || scene) : scene;
  syncBobMidiAvailability(
    elements.sceneBpmBobBpmSource,
    (resolveSceneBed(sceneForMidi)?.bgmTracks || []).some((t) => t?.lipSyncMidi?.src),
  );
  const video = scene.videoTrack;
  const enabled = !!(video && video.src);
  if (elements.sceneVideoEnabled) elements.sceneVideoEnabled.checked = enabled;
  if (elements.sceneVideoFields) elements.sceneVideoFields.hidden = !enabled;
  populateAssetSelect(elements.sceneVideoSrc, state.manifest?.videos || [], video?.src || "");
  if (elements.sceneVideoFit) elements.sceneVideoFit.value = video?.fit || "cover";
  if (elements.sceneVideoLoop) elements.sceneVideoLoop.value = video?.loop || "loop";
  if (elements.sceneVideoSpeed) elements.sceneVideoSpeed.value = video?.speed ?? 1.0;
  if (elements.sceneVideoTrimStart) elements.sceneVideoTrimStart.value = video?.trimStartSec ?? 0;
  if (elements.sceneVideoTrimEnd) elements.sceneVideoTrimEnd.value = video?.trimEndSec ?? "";
  if (elements.sceneVideoMuted) elements.sceneVideoMuted.checked = video?.muted ?? true;
  refreshSceneVideoConvertNotice();
  renderSceneBgmList();
  fillSceneVisualizerSection();
}

// =============================================================================
// F5a: シーンの「オーディオビジュアライザー」セクション
// =============================================================================

// ビジュアライザの音源候補 = **実際に鳴る BGM** (bedScope 解決後)。
// サーバ (`find_visualizer_audio_track`) は resolve_effective_scene 後の bgmTracks から
// 音源を引くので、候補も同じ集合にする。シーン自身の bgmTracks をそのまま並べると、
// BGM がプロジェクト通しのとき「使われていないシーン側の BGM」(複製元プロジェクトの
// 音源が残っているなど) が並び、実際の BGM は選べなかった。
// selected を省略すると、今 select で選ばれている値を保つ (BGM 編集後の再描画用)。
function renderVisualizerAudioOptions(selected = null) {
  const select = elements.sceneVisualizerAudio;
  if (!select) return;
  const current = selected != null ? selected : String(select.value || "");
  const bed = bedTarget();
  const tracks = isProjectMode() ? (bed?.bgmTracks || []) : (resolveSceneBed(bed)?.bgmTracks || []);
  select.innerHTML = "";
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "音源なし (時間駆動のみ)";
  select.append(noneOpt);
  const seen = new Set();
  for (const track of tracks) {
    if (!track || !track.src || seen.has(track.src)) continue;
    seen.add(track.src);
    const opt = document.createElement("option");
    opt.value = track.src;
    opt.textContent = track.src.split("/").pop() || track.src;
    opt.title = track.src;
    select.append(opt);
  }
  // 候補に無い保存値は黙って消さずに見せる (保存時に "" で上書きされないように)。
  if (current && !seen.has(current)) {
    const opt = document.createElement("option");
    opt.value = current;
    opt.textContent = `${current.split("/").pop() || current}（再生される BGM にありません）`;
    opt.title = current;
    select.append(opt);
  }
  select.value = current;
}

// 重ねがけ: 編集欄 (下のフォーム) は「選択中の 1 枚」だけを映す。
//   vizSelection.owner  = 一覧を出している scene.visualizer (別のシーンを開いたら選択を戻す)
//   vizFormLayer        = いまフォームに値が入っている 1 枚。フォーム → state の書き戻しは
//                         必ずこれに対して行う (選択を切り替えた直後に、前の 1 枚の値を
//                         別の 1 枚へ書き込まないため)。
const vizSelection = { owner: null, index: 0 };
let vizFormLayer = null;

function sceneVisualizer() {
  const bed = bedTarget();
  if (!bed) return null;
  if (!bed.visualizer || typeof bed.visualizer !== "object") bed.visualizer = emptyVisualizerLayer();
  return bed.visualizer;
}

function selectedVizLayer() {
  const viz = sceneVisualizer();
  const layers = visualizerLayers(viz);
  if (vizSelection.owner !== viz) {
    vizSelection.owner = viz;
    vizSelection.index = 0;
  }
  vizSelection.index = Math.max(0, Math.min(vizSelection.index, layers.length - 1));
  return layers[vizSelection.index] || null;
}

// 一覧に対する操作の共通形: フォームの値を確定 → 操作 → 選択を移して描き直し。
// 保存・プレビュー・履歴はダイアログを閉じたときに 1 回 (commitSceneFromDialog)。
function editVizLayers(edit) {
  applySceneFieldsFromDialog();
  const viz = sceneVisualizer();
  if (!viz) return;
  selectedVizLayer();
  vizFormLayer = null; // 並べ替え・削除で「1 枚目」の実体が入れ替わるため、書き戻し先を外す
  const next = edit(viz);
  if (Number.isInteger(next) && next >= 0) vizSelection.index = next;
  enforceBgmScope();
  fillSceneVisualizerSection();
}

export function addSceneVisualizerLayer() {
  editVizLayers((viz) => {
    const layers = visualizerLayers(viz);
    // まだ何も使っていない (1 枚目が無効のまま) なら、それを有効にするだけでよい。
    if (layers.length === 1 && !layers[0].enabled) {
      layers[0].enabled = true;
      return 0;
    }
    const at = addVisualizerLayer(viz);
    if (at < 0) showToast(`重ねられるのは ${MAX_VISUALIZER_LAYERS} 枚までです`, "error");
    return at;
  });
}

function renderVizLayerList(plugins) {
  const list = elements.sceneVisualizerLayerList;
  const viz = sceneVisualizer();
  if (!list || !viz) return;
  const layers = visualizerLayers(viz);
  list.innerHTML = "";
  if (elements.sceneVisualizerAddButton) {
    elements.sceneVisualizerAddButton.disabled = layers.length >= MAX_VISUALIZER_LAYERS;
  }
  const layerLabels = {
    below_bg: "背景の下", above_bg: "背景の上", above_chars: "キャラの上", above_fg: "前景の上",
  };
  // データは奥 → 手前の順。一覧は手前を上に出す (画像編集ソフトのレイヤー欄と同じ)。
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    const selected = i === vizSelection.index;
    const name = plugins.find((p) => p.key === layer.pluginKey)?.name || layer.pluginKey || "(未選択)";
    const row = document.createElement("div");
    row.className = `viz-layer-row${selected ? " is-selected" : ""}${layer.enabled ? "" : " is-off"}`;

    const iconButton = (icon, title, onClick, disabled = false) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "viz-layer-icon-button";
      button.title = title;
      button.setAttribute("aria-label", `${name}: ${title}`);
      button.disabled = disabled;
      const span = document.createElement("span");
      span.className = "msym";
      span.setAttribute("aria-hidden", "true");
      span.textContent = icon;
      button.append(span);
      button.addEventListener("click", onClick);
      return button;
    };

    const select = document.createElement("button");
    select.type = "button";
    select.className = "viz-layer-select";
    select.setAttribute("aria-pressed", String(selected));
    const nameEl = document.createElement("span");
    nameEl.className = "viz-layer-name";
    nameEl.textContent = name;
    const posEl = document.createElement("span");
    posEl.className = "viz-layer-position";
    posEl.textContent = layerLabels[layer.layer] || layerLabels.above_bg;
    select.append(nameEl, posEl);
    select.addEventListener("click", () => editVizLayers(() => i));

    row.append(
      iconButton(layer.enabled ? "visibility" : "visibility_off", layer.enabled ? "隠す" : "表示する",
        () => editVizLayers((v) => {
          const target = visualizerLayers(v)[i];
          target.enabled = !target.enabled;
          return i;
        })),
      select,
      iconButton("arrow_upward", "手前へ", () => editVizLayers((v) => moveVisualizerLayer(v, i, 1)), i === layers.length - 1),
      iconButton("arrow_downward", "奥へ", () => editVizLayers((v) => moveVisualizerLayer(v, i, -1)), i === 0),
      iconButton("content_copy", "複製", () => editVizLayers((v) => addVisualizerLayer(v, { duplicateOf: i })),
        layers.length >= MAX_VISUALIZER_LAYERS),
      iconButton("delete", "削除", () => editVizLayers((v) => removeVisualizerLayer(v, i))),
    );
    list.append(row);
  }
}

async function fillSceneVisualizerSection() {
  const viz = selectedVizLayer();
  if (!viz) return;
  if (elements.sceneVisualizerEnabled) elements.sceneVisualizerEnabled.checked = !!viz.enabled;
  if (elements.sceneVisualizerLayer) {
    const allowed = new Set(["below_bg", "above_bg", "above_chars", "above_fg"]);
    elements.sceneVisualizerLayer.value = allowed.has(viz.layer) ? viz.layer : "above_bg";
  }

  // 音源 BGM トラック select
  renderVisualizerAudioOptions(viz.audioTrackId || "");

  // プラグイン select (非同期で /api 取得)
  const plugins = await loadVisualizerPlugins();
  // 一覧の取得を待つ間に別の 1 枚 / 別のシーンへ移っていたら、新しい側の呼び出しに任せる。
  if (selectedVizLayer() !== viz) return;
  if (elements.sceneVisualizerPlugin) {
    elements.sceneVisualizerPlugin.innerHTML = "";
    if (plugins.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "(プラグインが見つかりません)";
      elements.sceneVisualizerPlugin.append(opt);
    } else {
      for (const p of plugins) {
        const opt = document.createElement("option");
        opt.value = p.key;
        opt.textContent = p.name || p.key;
        elements.sceneVisualizerPlugin.append(opt);
      }
      const desired = viz.pluginKey && plugins.some((p) => p.key === viz.pluginKey)
        ? viz.pluginKey
        : plugins[0].key;
      elements.sceneVisualizerPlugin.value = desired;
      if (!viz.pluginKey) viz.pluginKey = desired;
    }
  }

  renderSceneVisualizerParams(plugins, viz);
  vizFormLayer = viz;
  renderVizLayerList(plugins);
}

function renderSceneVisualizerParams(plugins, viz) {
  const container = elements.sceneVisualizerParams;
  if (!container) return;
  container.innerHTML = "";
  const plugin = plugins.find((p) => p.key === viz.pluginKey);
  if (!plugin) return;
  const params = Array.isArray(plugin.params) ? plugin.params : [];
  if (params.length === 0) {
    const note = document.createElement("p");
    note.className = "asset-hint";
    note.textContent = "このプラグインには調整パラメータがありません";
    container.append(note);
    return;
  }
  for (const spec of params) {
    const value = (viz.params && Object.hasOwn(viz.params, spec.key))
      ? viz.params[spec.key]
      : spec.default;
    if (String(spec.type) === "comment_feed" || String(spec.type) === "textarea") {
      // 専用エディタ (複数の入力を持つので <label> で包まない)。横幅いっぱいに置く。
      const block = document.createElement("div");
      block.className = "visualizer-param visualizer-param-wide";
      const labelText = document.createElement("span");
      labelText.className = "visualizer-param-label";
      labelText.textContent = spec.label || spec.key;
      block.append(labelText, spec.type === "textarea"
        ? buildVizTextareaEditor(spec, value)
        : buildCommentFeedEditor(spec.key, value));
      if (spec.showWhen) block.dataset.showWhen = JSON.stringify(spec.showWhen);
      container.append(block);
      continue;
    }
    const label = document.createElement("label");
    label.className = "visualizer-param";
    const labelText = document.createElement("span");
    labelText.className = "visualizer-param-label";
    labelText.textContent = spec.label || spec.key;
    label.append(labelText);

    let input;
    const type = String(spec.type || "number");
    if (type === "color") {
      const wrap = document.createElement("span");
      wrap.className = "color-control";
      input = document.createElement("input");
      input.type = "color";
      input.value = String(value || "#ffffff");
      const swatch = document.createElement("span");
      swatch.className = "color-value";
      swatch.textContent = input.value;
      swatch.style.setProperty("--color-value", input.value);
      input.addEventListener("input", () => {
        swatch.textContent = input.value;
        swatch.style.setProperty("--color-value", input.value);
      });
      wrap.append(input, swatch);
      label.append(wrap);
    } else if (type === "select") {
      input = document.createElement("select");
      const options = Array.isArray(spec.options) ? spec.options : [];
      for (const opt of options) {
        const optionEl = document.createElement("option");
        if (typeof opt === "string") {
          optionEl.value = opt;
          optionEl.textContent = opt;
        } else {
          optionEl.value = String(opt.value ?? opt.key ?? "");
          optionEl.textContent = String(opt.label ?? opt.value ?? opt.key ?? "");
        }
        input.append(optionEl);
      }
      input.value = String(value ?? "");
      // プラグインを切り替えた直後は、同名キーに前のプラグインの値が残っていることがある。
      // 選択肢に無い値は空欄にせず既定へ戻す。
      if (input.selectedIndex < 0) input.value = String(spec.default ?? "");
      label.append(input);
    } else if (type === "font") {
      // プロジェクトの manifest.config.fonts から自動生成。
      // 空オプション = "(プロジェクト既定)"。
      input = document.createElement("select");
      const empty = document.createElement("option");
      empty.value = "";
      empty.textContent = "(プロジェクト既定)";
      input.append(empty);
      const fonts = (state.manifest?.config?.fonts) || [];
      for (const f of fonts) {
        const opt = document.createElement("option");
        opt.value = String(f.id || "");
        opt.textContent = String(f.name || f.id || "");
        input.append(opt);
      }
      input.value = String(value ?? "");
      label.append(input);
    } else if (type === "text") {
      input = document.createElement("input");
      input.type = "text";
      if (spec.placeholder) input.placeholder = String(spec.placeholder);
      input.value = String(value ?? "");
      label.append(input);
    } else if (type === "project") {
      // 別プロジェクトを 1 つ選ぶ (例: コメント欄の「前のパートから続ける」)。先頭は「(なし)」。
      // 一覧は非同期で足す。保存値は一覧の到着を待たずに足しておく (待つ間に空へ倒れて、
      // ほかのパラメータ編集の保存で「なし」に化けるのを防ぐ)。
      input = document.createElement("select");
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "(なし)";
      input.append(none);
      const current = String(value ?? "");
      if (current) {
        const opt = document.createElement("option");
        opt.value = current;
        opt.textContent = current;
        input.append(opt);
      }
      input.value = current;
      label.append(input);
      _fillVizProjectOptions(input, current);
    } else if (type === "font_weight") {
      // 中身は family が決まってから container 側で再構築する。初期は全 weight。
      input = document.createElement("select");
      _fillVizFontWeightSelect(input, "", String(value ?? ""));
      label.append(input);
    } else if (type === "midi_file") {
      // 固定の選択肢 (spec.options) + プロジェクト / 共通の assets/midi の MIDI。
      // ファイル一覧は非同期で足す。保存値が一覧に無くても消さずに見せる。
      input = document.createElement("select");
      const options = Array.isArray(spec.options) ? spec.options : [];
      for (const opt of options) {
        const optionEl = document.createElement("option");
        optionEl.value = String(opt.value ?? "");
        optionEl.textContent = String(opt.label ?? opt.value ?? "");
        input.append(optionEl);
      }
      const current = String(value ?? "");
      // 保存値のファイルは一覧の到着を待たずに足しておく (待つ間に value が空へ
      // 倒れ、他のパラメータ編集の保存で「MIDI を使わない」に化けるのを防ぐ)。
      if (current && !options.some((opt) => String(opt.value ?? "") === current)) {
        const optionEl = document.createElement("option");
        optionEl.value = current;
        optionEl.textContent = current.split("/").pop() || current;
        optionEl.title = current;
        input.append(optionEl);
      }
      input.value = current;
      label.append(input);
      _fillVizMidiFileOptions(input, current, options.map((opt) => String(opt.value ?? "")));
    } else {
      input = document.createElement("input");
      input.type = "number";
      if (spec.min != null) input.min = String(spec.min);
      if (spec.max != null) input.max = String(spec.max);
      if (spec.step != null) input.step = String(spec.step);
      input.value = String(value ?? spec.default ?? 0);
      label.append(input);
    }
    input.dataset.paramKey = spec.key;
    input.dataset.paramType = type;
    if (spec.showWhen) label.dataset.showWhen = JSON.stringify(spec.showWhen);
    if (spec.hint) {
      const hint = document.createElement("span");
      hint.className = "asset-hint";
      hint.textContent = String(spec.hint);
      label.append(hint);
    }
    // family を変えたら同じ container 内の font_weight セレクタを書体が持つ
     // weight だけに絞る (本体 telop / dialogue と同じ整合)。
    if (type === "font") {
      input.addEventListener("change", () => {
        const familyId = input.value;
        for (const wsel of container.querySelectorAll('select[data-param-type="font_weight"]')) {
          _fillVizFontWeightSelect(wsel, familyId, wsel.value);
        }
      });
    }
    container.append(label);
  }
  // showWhen: {paramKey: [値...]} を満たすときだけ見せる (例: 見出しはチャット欄型だけ)。
  _applyVizParamShowWhen(container);
  if (!container.dataset.showWhenBound) {
    container.dataset.showWhenBound = "1";
    container.addEventListener("change", () => _applyVizParamShowWhen(container));
  }
  // 全 param 描画後、現在の family 値で weight セレクタを絞り込む。
  const fontSel = container.querySelector('select[data-param-type="font"]');
  const familyId = fontSel ? fontSel.value : "";
  for (const wsel of container.querySelectorAll('select[data-param-type="font_weight"]')) {
    _fillVizFontWeightSelect(wsel, familyId, wsel.value);
  }
}

// 複数行テキスト。spec.snippets があれば挿入ボタン、spec.help があれば書き方の一覧を添える。
function buildVizTextareaEditor(spec, value) {
  const wrap = document.createElement("div");
  wrap.className = "viz-textarea-editor";
  const textarea = document.createElement("textarea");
  textarea.rows = Number(spec.rows) || 6;
  textarea.spellcheck = false;
  textarea.value = String(value ?? "");
  textarea.dataset.paramKey = spec.key;
  textarea.dataset.paramType = "textarea";
  textarea.setAttribute("aria-label", spec.label || spec.key);

  const snippets = Array.isArray(spec.snippets) ? spec.snippets : [];
  if (snippets.length) {
    const bar = document.createElement("div");
    bar.className = "viz-textarea-snippets";
    for (const snippet of snippets) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "compact-action-button";
      button.textContent = snippet.label;
      button.title = `${snippet.text} を次の行に入れる`;
      button.addEventListener("click", () => {
        // カーソルのある行の次に 1 行として入れる (空行の上ならその行に入れる)。
        const text = textarea.value;
        const lineStart = text.lastIndexOf("\n", textarea.selectionStart - 1) + 1;
        const nl = text.indexOf("\n", textarea.selectionStart);
        const lineEnd = nl < 0 ? text.length : nl;
        const onBlank = !text.slice(lineStart, lineEnd).trim();
        const from = onBlank ? lineStart : lineEnd;
        const insert = `${onBlank ? "" : "\n"}${snippet.text}`;
        textarea.setRangeText(insert, from, lineEnd, "end");
        textarea.focus();
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      bar.append(button);
    }
    wrap.append(bar);
  }
  wrap.append(textarea);

  const help = Array.isArray(spec.help) ? spec.help : [];
  if (help.length) {
    const details = document.createElement("details");
    details.className = "viz-textarea-help";
    const summary = document.createElement("summary");
    summary.textContent = "書き方";
    const dl = document.createElement("dl");
    for (const [code, text] of help) {
      const dt = document.createElement("dt");
      const codeEl = document.createElement("code");
      codeEl.textContent = code;
      dt.append(codeEl);
      const dd = document.createElement("dd");
      dd.textContent = text;
      dl.append(dt, dd);
    }
    details.append(summary, dl);
    wrap.append(details);
  }
  return wrap;
}

function _applyVizParamShowWhen(container) {
  for (const node of container.querySelectorAll("[data-show-when]")) {
    let cond = null;
    try {
      cond = JSON.parse(node.dataset.showWhen || "null");
    } catch {
      cond = null;
    }
    if (!cond || typeof cond !== "object") continue;
    let visible = true;
    for (const [key, allowed] of Object.entries(cond)) {
      const ctrl = container.querySelector(`[data-param-key="${CSS.escape(key)}"]`);
      const current = ctrl ? String(ctrl.value) : "";
      const list = Array.isArray(allowed) ? allowed.map(String) : [String(allowed)];
      if (!list.includes(current)) visible = false;
    }
    node.hidden = !visible;
  }
}

// midi_file パラメータの select に、プロジェクト → 共通の assets/midi の MIDI を足す。
// 一覧の取得は口パク用 MIDI の候補と同じ API。
async function _fillVizMidiFileOptions(selectEl, current, fixedValues = []) {
  const pid = state.activeProjectId || state.manifest?.projectId || "";
  let files = [];
  if (pid) {
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(pid)}/lipsync-midi`);
      const data = r.ok ? await r.json() : {};
      files = Array.isArray(data?.files) ? data.files : [];
    } catch {
      files = [];
    }
  }
  const known = new Set(Array.from(selectEl.options).map((o) => o.value));
  const listed = new Set();
  for (const file of files) {
    if (!file?.path) continue;
    listed.add(file.path);
    if (known.has(file.path)) continue;
    known.add(file.path);
    const opt = document.createElement("option");
    opt.value = file.path;
    opt.textContent = file.name || file.path.split("/").pop();
    opt.title = file.path;
    selectEl.append(opt);
  }
  // 保存値のファイルが一覧に無い (削除・移動された) ときはそう表示する。
  if (current && !listed.has(current) && !fixedValues.includes(current)) {
    const opt = Array.from(selectEl.options).find((o) => o.value === current);
    if (opt) opt.textContent = `${current.split("/").pop() || current}（見つかりません）`;
  }
}

async function _fillVizProjectOptions(selectEl, current) {
  const selfId = String(state.loadedProjectId || state.activeProjectId || "").normalize("NFC");
  let projects = [];
  try {
    const r = await fetch("/api/projects");
    const data = r.ok ? await r.json() : {};
    projects = Array.isArray(data?.projects) ? data.projects : [];
  } catch {
    projects = [];
  }
  const listed = new Set();
  // 名前順。自分自身は選べない。
  projects
    .filter((proj) => proj?.id && String(proj.id).normalize("NFC") !== selfId)
    .sort((a, b) => String(a.title || a.id).localeCompare(String(b.title || b.id), "ja"))
    .forEach((proj) => {
      const id = String(proj.id);
      listed.add(id.normalize("NFC"));
      let opt = Array.from(selectEl.options).find((o) => o.value.normalize("NFC") === id.normalize("NFC"));
      if (!opt) {
        opt = document.createElement("option");
        opt.value = id;
        selectEl.append(opt);
      }
      const title = String(proj.title || id);
      opt.textContent = title === id ? title : `${title} (${id})`;
    });
  // 保存値のプロジェクトが一覧に無い (削除・保管場所が外れている) ときはそう表示する。
  if (current && !listed.has(current.normalize("NFC"))) {
    const opt = Array.from(selectEl.options).find((o) => o.value === current);
    if (opt) opt.textContent = `${current}（見つかりません）`;
  }
}

// 書体が持つ weight だけを option として詰める。先頭は "(プロジェクト既定)"。
// preferredValue が新リストに無ければ regular → 先頭、空文字の順でフォールバック。
function _fillVizFontWeightSelect(selectEl, familyId, preferredValue) {
  selectEl.innerHTML = "";
  const empty = document.createElement("option");
  empty.value = "";
  empty.textContent = "(プロジェクト既定)";
  selectEl.append(empty);
  // family 未指定 (= プロジェクト既定) のときは全 weight を見せる。指定済なら
  // weightItemsForFamily で絞り込み (= 書体が持つ weight だけ)。
  let items;
  if (!familyId) {
    items = (state.manifest?.config?.fontWeights) || [
      { id: "regular", name: "Regular" },
      { id: "medium", name: "Medium" },
      { id: "bold", name: "Bold" },
      { id: "black", name: "Black" },
    ];
  } else {
    items = weightItemsForFamily(familyId);
  }
  for (const w of items) {
    const opt = document.createElement("option");
    opt.value = String(w.id || "");
    opt.textContent = String(w.name || w.id || "");
    selectEl.append(opt);
  }
  let next = String(preferredValue ?? "");
  const exists = items.some((w) => String(w.id) === next);
  if (!exists) {
    if (items.some((w) => w.id === "regular")) next = "regular";
    else if (items[0]) next = String(items[0].id);
    else next = "";
  }
  selectEl.value = next;
}

function readVisualizerParamsFromControls() {
  const out = {};
  const container = elements.sceneVisualizerParams;
  if (!container) return out;
  for (const el of container.querySelectorAll("[data-param-key]")) {
    const key = el.dataset.paramKey;
    const type = el.dataset.paramType;
    if (type === "color" || type === "select" || type === "font" || type === "font_weight" || type === "midi_file" || type === "project" || type === "text" || type === "textarea") {
      out[key] = el.value;
    } else if (type === "comment_feed") {
      try {
        out[key] = JSON.parse(el.value || "null");
      } catch {
        out[key] = null;
      }
    } else {
      const n = Number(el.value);
      out[key] = Number.isFinite(n) ? n : 0;
    }
  }
  return out;
}

function setSceneVideoSrc(src) {
  populateAssetSelect(elements.sceneVideoSrc, state.manifest?.videos || [], src);
  applySceneFieldsFromDialog();
  refreshSceneVideoConvertNotice();
}

// 背景動画の素材を選び直したとき。そのまま使えない素材は変換後のものに差し替え、
// キャンセルなら元の選択に戻す (動画レイヤーと同じ流れ)。
export async function onSceneVideoSrcChanged() {
  const previous = bedTarget()?.videoTrack?.src || "";
  const ensured = await ensureFixedVideoSource(elements.sceneVideoSrc.value);
  setSceneVideoSrc(ensured === null && elements.sceneVideoSrc.value ? previous : ensured || "");
}

async function refreshSceneVideoConvertNotice() {
  const box = elements.sceneVideoConvertNotice;
  if (!box) return;
  const src = elements.sceneVideoSrc?.value || "";
  box.hidden = true;
  box.replaceChildren();
  const meta = src ? await ensureVideoLayerMeta(src) : null;
  if (meta?.playable !== false || elements.sceneVideoSrc?.value !== src) return;
  box.replaceChildren(buildVideoConvertNotice(src, setSceneVideoSrc));
  box.hidden = false;
}

export function readSceneVideoTrack() {
  if (!elements.sceneVideoEnabled?.checked) return null;
  const src = String(elements.sceneVideoSrc?.value || "").trim();
  if (!src) return null;
  const trimEndRaw = elements.sceneVideoTrimEnd?.value;
  return {
    src,
    fit: elements.sceneVideoFit?.value || "cover",
    loop: elements.sceneVideoLoop?.value || "loop",
    speed: Math.max(0.05, Number(elements.sceneVideoSpeed?.value) || 1.0),
    trimStartSec: Math.max(0, Number(elements.sceneVideoTrimStart?.value) || 0),
    trimEndSec: trimEndRaw === "" ? null : Math.max(0, Number(trimEndRaw) || 0),
    muted: !!elements.sceneVideoMuted?.checked,
  };
}

// シーン設定ダイアログの DOM 値を state.scenario の該当 scene にだけ反映する。
// 副作用 (scheduleScenarioSave / renderPreview / drawTimeline) は **意図的に呼ばない**。
//
// 理由: シーン設定ダイアログはモーダルでプレビューが遮られている。input ごとに
// scene-bundle 取得 + scene rebuild + timeline redraw を走らせると、param 数の多い
// visualizer (bar_spectrum / wave_ribbon / geometric_particles 等) で操作が顕著に
// 重くなる (= 既知バグ報告)。リアルタイムプレビューは見えないので操作中に行う
// 価値がない。重い副作用は ``commitSceneFromDialog()`` (= ダイアログを閉じるとき)
// にまとめて 1 回だけ実行する設計に変更した。
export function applySceneFieldsFromDialog() {
  const scene = bedTarget();
  if (!scene) return;
  // タイトルとトランジションはシーン固有 (プロジェクト設定には無い)。
  if (!isProjectMode()) {
    scene.title = String(elements.sceneTitle?.value || "シーン1");
    const type = String(elements.sceneTransitionType?.value || "none");
    if (type === "none") {
      delete scene.transition;
    } else {
      const df = Math.max(1, Math.round(Number(elements.sceneTransitionDuration?.value) || 12));
      scene.transition = { type, durationFrame: df };
      if (type === "wipe") {
        const dir = String(elements.sceneTransitionWipeDir?.value || "right");
        scene.transition.wipeDirection = ["right", "left", "up", "down"].includes(dir) ? dir : "right";
      }
    }
    if (elements.sceneTransitionWipeDirLabel) {
      elements.sceneTransitionWipeDirLabel.hidden = type !== "wipe";
    }
  }
  const bpmRaw = elements.sceneBpm?.value;
  scene.bpm = bpmRaw === "" ? null : Math.max(0, Number(bpmRaw) || 0);
  scene.videoTrack = readSceneVideoTrack();
  scene.breath = {
    amplitudePx: Math.max(0, Number(elements.sceneBreathAmplitude?.value) || 0),
    periodSec: Math.max(0.5, Number(elements.sceneBreathPeriod?.value) || 4),
  };
  scene.bpmBob = {
    amplitudePx: Math.max(0, Number(elements.sceneBpmBobAmplitude?.value) || 0),
    style: elements.sceneBpmBobStyle?.value || "wave",
    hold: Math.max(0, Math.min(95, Number(elements.sceneBpmBobHold?.value) || 0)) / 100,
    rate: Number(elements.sceneBpmBobRate?.value) || 1,
    bpmSource: elements.sceneBpmBobBpmSource?.value === "midi" ? "midi" : "manual",
    onlyWhileSinging: !!elements.sceneBpmBobOnlyWhileSinging?.checked,
    target: elements.sceneBpmBobTarget?.value === "stretch" ? "stretch" : "position",
  };
  // F5a: ビジュアライザ設定の書き戻し
  // フォームに値が入っている 1 枚だけに書く (まだ埋まっていなければ触らない)。
  const vizLayer = vizFormLayer;
  if (vizLayer && vizLayer === selectedVizLayer()) {
    vizLayer.enabled = !!elements.sceneVisualizerEnabled?.checked;
    vizLayer.pluginKey = String(elements.sceneVisualizerPlugin?.value || "");
    vizLayer.audioTrackId = String(elements.sceneVisualizerAudio?.value || "");
    const layerVal = String(elements.sceneVisualizerLayer?.value || "above_bg");
    vizLayer.layer = ["below_bg", "above_bg", "above_chars", "above_fg"].includes(layerVal) ? layerVal : "above_bg";
    vizLayer.params = readVisualizerParamsFromControls();
  }
  enforceBgmScope();
}

// 「表示」「重なり位置」を変えたとき、一覧の表示も合わせる。
export function refreshSceneVisualizerLayerList() {
  loadVisualizerPlugins().then(renderVizLayerList);
}

// プラグインを切り替えた直後に呼ぶ。コメント欄・エンドロールはキャラより上が普通なので、重ね位置が
// 既定 (背景の上) のままなら前景の上へ寄せる (ユーザーが選び直した値は触らない)。
export function onSceneVisualizerPluginChanged() {
  const viz = selectedVizLayer();
  if (!viz) return;
  // 前のプラグインの値は持ち越さない (speed / fontSize など、同名でも単位や範囲が違う)。
  viz.params = {};
  if (["comment_feed", "endroll"].includes(viz.pluginKey) && (!viz.layer || viz.layer === "above_bg")) {
    viz.layer = "above_fg";
  }
}

export function commitSceneFromDialog() {
  applySceneFieldsFromDialog();
  // ダイアログ内の編集 (ビジュアライザのコメント登録など) を 1 エントリで履歴に積む。
  // 変化が無ければ recordHistory 側の同一判定で積まれない。
  recordHistory();
  deps.scheduleScenarioSave();
  renderPreview();
  // bpm／videoTrack 等はタイムラインの長さ・拍ガイドに直結するので再描画。
  drawTimeline();
}

// アセット管理で素材が増減し、再スキャン (manifest の取り直し) が終わったときに届く。
// シーン設定が開いていれば、素材を選ぶプルダウン (動画背景・BGM の音源と MIDI・
// ビジュアライザ) を新しい一覧で作り直す。閉じていれば次に開いたときに作られる。
document.addEventListener("splite:assets-changed", () => {
  if (!elements.sceneDialog?.open) return;
  const scene = bedTarget();
  if (!scene) return;
  populateAssetSelect(elements.sceneVideoSrc, state.manifest?.videos || [], scene.videoTrack?.src || "");
  renderSceneBgmList();
  fillSceneVisualizerSection();
});

export function renderSceneBgmList() {
  // BGM の追加 / 削除はビジュアライザの音源候補にも効く。
  renderVisualizerAudioOptions();
  if (!elements.sceneBgmList) return;
  const scene = bedTarget();
  if (!Array.isArray(scene.bgmTracks)) scene.bgmTracks = [];
  const tracks = scene.bgmTracks;
  elements.sceneBgmList.innerHTML = "";
  if (tracks.length === 0) {
    const empty = document.createElement("div");
    empty.className = "telop-empty";
    empty.textContent = "BGM 未登録。「BGM を追加」から作成してください。";
    elements.sceneBgmList.append(empty);
    return;
  }
  tracks.forEach((track, index) => {
    const card = document.createElement("div");
    card.className = "telop-card";
    const header = document.createElement("div");
    header.className = "telop-card-header";
    const title = document.createElement("strong");
    title.textContent = `BGM #${index + 1}`;
    header.append(title);
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "compact-action-button";
    removeButton.innerHTML = buttonMarkup("delete", "削除");
    removeButton.addEventListener("click", () => {
      tracks.splice(index, 1);
      renderSceneBgmList();
      deps.scheduleScenarioSave();
      recordHistory();
      renderTelopTrack();
    });
    header.append(removeButton);
    card.append(header);
    const body = document.createElement("div");
    body.className = "telop-card-body";

    const srcSelect = document.createElement("select");
    populateAssetSelect(srcSelect, state.manifest?.audio || [], track.src || "");
    const srcLabel = document.createElement("label");
    srcLabel.append("ソース", srcSelect);
    srcSelect.addEventListener("change", () => {
      track.src = srcSelect.value || "";
      deps.scheduleScenarioSave();
      recordHistory();
      renderTelopTrack();
      renderVisualizerAudioOptions();
      if (track.lipSyncMidi || track.useForLipSync) {
        invalidateRendererCachesForConfigChange().then(() => renderPreview());
      }
    });
    body.append(srcLabel);

    const row = document.createElement("div");
    row.className = "inline-fields";
    const volInput = document.createElement("input");
    volInput.type = "number";
    volInput.min = "0";
    volInput.max = "2";
    volInput.step = "0.05";
    volInput.value = Number(track.volume ?? 1.0);
    const volLabel = document.createElement("label");
    volLabel.append("音量(0〜2)", volInput);
    volInput.addEventListener("change", () => {
      track.volume = Math.max(0, Math.min(2, Number(volInput.value) || 1));
      deps.scheduleScenarioSave();
      recordHistory();
    });
    row.append(volLabel);

    const trimInput = document.createElement("input");
    trimInput.type = "number";
    trimInput.min = "0";
    trimInput.step = "10";
    // 表示・入力は ms、データは従来どおり秒 (trimStartSec)。MIDI のオフセットと単位を揃える。
    trimInput.value = String(Math.round((Number(track.trimStartSec) || 0) * 1000));
    trimInput.title = "音源の頭をこの長さだけ飛ばして鳴らす (ms)。MIDI 口パクはトリム後の音源位置に合わせて動く";
    const trimLabel = document.createElement("label");
    trimLabel.append("トリム (ms)", trimInput);
    trimInput.addEventListener("change", () => {
      const ms = Math.max(0, Math.round(Number(trimInput.value) || 0));
      trimInput.value = String(ms);
      track.trimStartSec = ms / 1000;
      deps.scheduleScenarioSave();
      recordHistory();
      renderTelopTrack();
      // 口パク (MIDI / キャラ専用ボーカル) はトリム位置から時間軸を取るので取り直す。
      if (track.lipSyncMidi || track.useForLipSync) {
        invalidateRendererCachesForConfigChange().then(() => renderPreview());
      }
    });
    row.append(trimLabel);

    const fadeInInput = document.createElement("input");
    fadeInInput.type = "number";
    fadeInInput.min = "0";
    fadeInInput.step = "0.1";
    fadeInInput.value = Number(track.fadeInSec ?? 0);
    const fadeInLabel = document.createElement("label");
    fadeInLabel.append("フェードイン (秒)", fadeInInput);
    fadeInInput.title = "シーン (プロジェクト通しならプロジェクト) の頭で、この秒数をかけて音を大きくする";
    fadeInInput.addEventListener("change", () => {
      track.fadeInSec = Math.max(0, Number(fadeInInput.value) || 0);
      deps.scheduleScenarioSave();
      recordHistory();
    });
    row.append(fadeInLabel);

    const fadeOutInput = document.createElement("input");
    fadeOutInput.type = "number";
    fadeOutInput.min = "0";
    fadeOutInput.step = "0.1";
    fadeOutInput.value = Number(track.fadeOutSec ?? 0);
    const fadeOutLabel = document.createElement("label");
    fadeOutLabel.append("フェードアウト (秒)", fadeOutInput);
    fadeOutInput.title = "シーン (プロジェクト通しならプロジェクト) の終わりに向けて、この秒数をかけて音を消す";
    fadeOutInput.addEventListener("change", () => {
      track.fadeOutSec = Math.max(0, Number(fadeOutInput.value) || 0);
      deps.scheduleScenarioSave();
      recordHistory();
    });
    row.append(fadeOutLabel);
    body.append(row);

    // ループ再生。複数 BGM 同時 ON は排他ではない (それぞれ独立に loop する)。
    const loopRow = document.createElement("label");
    loopRow.className = "checkbox-row";
    loopRow.title = "scene 終端までこのトラックを繰り返し再生する";
    const loopInput = document.createElement("input");
    loopInput.type = "checkbox";
    loopInput.checked = !!track.loop;
    loopInput.addEventListener("change", () => {
      track.loop = !!loopInput.checked;
      deps.scheduleScenarioSave();
      recordHistory();
    });
    const loopText = document.createElement("span");
    loopText.textContent = "このトラックをループする";
    loopRow.append(loopInput, loopText);
    body.append(loopRow);

    // プレビュー下の音量メーターの入力。口パクに使うかどうかとは独立に選べる。
    // ベッド内 1 本まで (ラジオ式)。どれも選ばなければ従来どおり話者の口パク入力を表示。
    const meterRow = document.createElement("label");
    meterRow.className = "checkbox-row";
    meterRow.title = "プレビュー下の音量メーターにこのトラックの音量を表示する (1 本まで)。未選択なら話者の口パク入力 (セリフ音声 / キャラ未割り当ての口パク入力) を表示";
    const meterInput = document.createElement("input");
    meterInput.type = "checkbox";
    meterInput.checked = !!track.showInMeter;
    meterInput.addEventListener("change", () => {
      tracks.forEach((other, idx) => {
        other.showInMeter = idx === index ? !!meterInput.checked : false;
      });
      renderSceneBgmList();
      // タイムラインの波形レーンもメーター対象のトラックに追従させる。
      renderTelopTrack();
      deps.scheduleScenarioSave();
      recordHistory();
    });
    const meterText = document.createElement("span");
    meterText.textContent = "音量メーターに反映する（プレビュー）";
    meterRow.append(meterInput, meterText);
    body.append(meterRow);

    // 口パク入力 (話者用 / キャラ専用) と歌唱判定 MIDI。lipsync-bgm-ui.js 参照。
    body.append(buildBgmLipSyncSection(track, index, tracks, {
      sceneId: isProjectMode() ? null : (selectedScene()?.id || null),
      rerender: () => renderSceneBgmList(),
      commit: () => {
        deps.scheduleScenarioSave();
        recordHistory();
        renderTelopTrack();
        // lipSyncByChar は scene-bundle に載るので、取り置きの bundle / scene を捨てて
        // プレビューを取り直す (token はカット payload しか覆っていない)。
        invalidateRendererCachesForConfigChange().then(() => renderPreview());
        // 体の揺れ (シーン設定・キャラ) の「MIDI から自動検出」の選択可否も追従させる。
        const hasMidi = (resolveSceneBed(isProjectMode() ? selectedScene() : bedTarget())?.bgmTracks || [])
          .some((t) => t?.lipSyncMidi?.src);
        syncBobMidiAvailability(elements.sceneBpmBobBpmSource, hasMidi);
        syncBobMidiAvailability(elements.characterBobBpmSource, hasMidi);
      },
    }));

    card.append(body);
    elements.sceneBgmList.append(card);
  });
}

export function addSceneBgmTrack() {
  const scene = bedTarget();
  if (!Array.isArray(scene.bgmTracks)) scene.bgmTracks = [];
  scene.bgmTracks.push({
    src: "",
    volume: 0.6,
    trimStartSec: 0,
    fadeInSec: 0,
    fadeOutSec: 0,
    useForLipSync: false,
    lipSyncCharacterIds: [],
    lipSyncMidi: null,
    lipSyncMidiExtra: [],
    showInMeter: false,
    loop: false,
  });
  renderSceneBgmList();
  deps.scheduleScenarioSave();
  recordHistory();
}

function setSceneDialogTab(tabId) {
  for (const tab of elements.sceneDialogTabs || []) {
    const active = tab.dataset.sceneTab === tabId;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const panel of elements.sceneDialogTabPanels || []) {
    panel.classList.toggle("hidden", panel.dataset.sceneTabPanel !== tabId);
  }
}

let sceneDialogTabsBound = false;
function ensureSceneDialogTabsBound() {
  if (sceneDialogTabsBound) return;
  sceneDialogTabsBound = true;
  for (const tab of elements.sceneDialogTabs || []) {
    tab.addEventListener("click", () => {
      if (tab.disabled) return;
      setSceneDialogTab(tab.dataset.sceneTab);
    });
  }
}

export function openProjectSettingsDialog() {
  openBedDialog("project");
}

export function openSceneDialog() {
  openBedDialog("scene");
}

function openBedDialog(mode) {
  if (!elements.sceneDialog) return;
  state.bedEditTarget = mode === "project" ? "project" : "scene";
  // シーンモードでは編集対象を確定させておく (未選択なら再生ヘッド位置のシーン)。
  if (state.bedEditTarget === "scene") {
    const scene = selectedScene();
    state.selectedSceneId = scene?.id || null;
  }
  ensureSceneDialogTabsBound();
  ensureBedScopeControlsBound();
  setSceneDialogTab("basic");
  fillSceneDialog();
  syncBedScopeControls();
  if (typeof elements.sceneDialog.showModal === "function") {
    elements.sceneDialog.showModal();
  } else {
    elements.sceneDialog.setAttribute("open", "");
  }
}

export function closeSceneDialog() {
  if (!elements.sceneDialog) return;
  if (typeof elements.sceneDialog.close === "function") {
    elements.sceneDialog.close();
  } else {
    elements.sceneDialog.removeAttribute("open");
  }
}

// =========================================================================
// 一括反映ダイアログ／キャラ配置・お芝居の一括適用
// =========================================================================

// =========================================================================
// 適用範囲スコープ (R1/R5): 複数選択時に「全部 / 選択中のみ」を尋ねる
// =========================================================================

// 返り値 "all" | "selected" | null(キャンセル)。動的に dialog を生成する。
export function promptApplyScope({ kind = "カット", selectedCount = 0 } = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "apply-scope-dialog";
    const h = document.createElement("h2");
    h.textContent = "適用範囲を選択";
    const p = document.createElement("p");
    p.className = "apply-scope-desc";
    p.textContent = `${kind}を ${selectedCount} 件選択しています。どの範囲に適用しますか？`;
    const actions = document.createElement("div");
    actions.className = "apply-scope-actions";
    const selectedBtn = document.createElement("button");
    selectedBtn.type = "button";
    selectedBtn.className = "primary-button";
    selectedBtn.textContent = `選択中の${kind}にのみ適用`;
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "ghost-button";
    allBtn.textContent = `全${kind}に適用`;
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ghost-button";
    cancelBtn.textContent = "キャンセル";
    actions.append(selectedBtn, allBtn, cancelBtn);
    dialog.append(h, p, actions);
    document.body.append(dialog);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(val);
    };
    selectedBtn.addEventListener("click", () => finish("selected"));
    allBtn.addEventListener("click", () => finish("all"));
    cancelBtn.addEventListener("click", () => finish(null));
    dialog.addEventListener("close", () => finish(null));
    dialog.showModal();
    migrateInDialogToasts();
  });
}

// 汎用の確認モーダル (window.confirm の代替)。promptApplyScope と同じ見た目で、
// 呼び出し元をブロックせず Promise で返す。Esc / キャンセルは false。
//   promptConfirm({ title, message, note?, confirmLabel?, cancelLabel? }) -> Promise<boolean>
export function promptConfirm({
  title = "確認",
  message = "",
  note = "",
  confirmLabel = "OK",
  cancelLabel = "キャンセル",
} = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "apply-scope-dialog";
    const h = document.createElement("h2");
    h.textContent = title;
    const p = document.createElement("p");
    p.className = "apply-scope-desc";
    p.textContent = message;
    dialog.append(h, p);
    if (note) {
      const n = document.createElement("p");
      n.className = "apply-scope-desc";
      n.textContent = note;
      dialog.append(n);
    }
    const actions = document.createElement("div");
    actions.className = "apply-scope-actions";
    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "primary-button";
    okBtn.textContent = confirmLabel;
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "ghost-button";
    cancelBtn.textContent = cancelLabel;
    actions.append(okBtn, cancelBtn);
    dialog.append(actions);
    document.body.append(dialog);
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(val);
    };
    okBtn.addEventListener("click", () => finish(true));
    cancelBtn.addEventListener("click", () => finish(false));
    dialog.addEventListener("close", () => finish(false));
    dialog.showModal();
    migrateInDialogToasts();
  });
}

// カット一括適用のスコープを解決する。2 件以上選択時のみ尋ねる。
//   { scope: "all" | "selected" | null, ids: Set<string> | null }
//   scope=null はキャンセル。ids は scope="selected" のときの対象カット ID 集合。
async function resolveCutApplyScope() {
  const ids = new Set(deps.selectedCutIdSet() || []);
  if (ids.size < 2) return { scope: "all", ids: null };
  const choice = await promptApplyScope({ kind: "カット", selectedCount: ids.size });
  if (!choice) return { scope: null, ids: null };
  if (choice === "selected") return { scope: "selected", ids };
  return { scope: "all", ids: null };
}

// scope/ids を踏まえて「このカットが適用対象か」を判定する。
//   - 現在のカット (source) は常に対象外
//   - scope="selected" のときは ids に含まれるカットのみ
function _isCutInApplyScope(cutId, scope, ids) {
  if (cutId === state.selectedCutId) return false;
  if (scope === "selected") return ids ? ids.has(cutId) : false;
  return true;
}

// ===== キャラ配置「同一キャラに一括適用」 =====
export async function applyCharacterToAllCuts() {
  updateSelectedCharacterFromControls();
  deps.updateSelectedCutFromCurrent();
  const character = selectedCharacter();
  if (!character) {
    showToast("キャラクターが選択されていません");
    return;
  }
  const characterId = character.characterId;
  if (!characterId) {
    showToast("対象キャラのIDが解決できません");
    return;
  }
  // R5: 複数カット選択時は適用範囲を尋ねる。
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return; // キャンセル
  const cuts = state.scenario?.cuts || [];
  // スコープ内かつ同じ characterId を持つキャラがいるカット数を数える
  let targetCount = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    const list = (cut.state?.characters || []);
    if (list.some((c) => c && c.characterId === characterId)) targetCount += 1;
  }
  if (targetCount === 0) {
    showToast("対象カットに同じキャラがいません");
    return;
  }
  // R6: ベース〜振幅まで含む拡張ソース。
  const src = {
    baseId: character.baseId ?? "",
    cheekId: character.cheekId ?? "",
    eyeId: character.eyeId ?? "",
    mouthId: character.mouthId ?? "",
    hairstylePresetId: character.hairstylePresetId ?? "",
    eyeAboveBangs: Boolean(character.eyeAboveBangs),
    frontIds: Array.isArray(character.frontIds) ? [...character.frontIds] : [],
    motion: character.motion ? JSON.parse(JSON.stringify(character.motion)) : null,
    bobBpm: Number(character.bob?.bpm ?? 0),
    bobAmplitudePx: Number(character.bob?.amplitudePx ?? 0),
    bobPattern: {
      style: character.bob?.style || "wave",
      hold: character.bob?.hold ?? 0.7,
      rate: Number(character.bob?.rate) || 1,
      bpmSource: character.bob?.bpmSource === "midi" ? "midi" : "manual",
      onlyWhileSinging: !!character.bob?.onlyWhileSinging,
      target: character.bob?.target === "stretch" ? "stretch" : "position",
    },
    x: Number(character.character?.x ?? 0),
    y: Number(character.character?.y ?? 0),
    scale: Number(character.character?.scale ?? 1),
    removeWhite: Boolean(character.removeWhite),
  };
  const items = [
    { key: "baseId", label: "ベース", valueText: src.baseId || "未設定" },
    { key: "expression", label: "表情プリセット（頬・目・口）", valueText: `${src.cheekId || "-"} / ${src.eyeId || "-"} / ${src.mouthId || "-"}` },
    { key: "cheekId", label: "頬", valueText: src.cheekId || "未設定" },
    { key: "eyeId", label: "目", valueText: src.eyeId || "未設定" },
    { key: "mouthId", label: "口", valueText: src.mouthId || "未設定" },
    { key: "hairstylePresetId", label: "髪型", valueText: src.hairstylePresetId || "未設定" },
    { key: "eyeAboveBangs", label: "目を前髪より前に出す", valueText: src.eyeAboveBangs ? "ON" : "OFF" },
    { key: "frontIds", label: "前面オブジェクト", valueText: src.frontIds.length ? `${src.frontIds.length}個` : "なし" },
    { key: "motion", label: "モーション", valueText: src.motion?.type && src.motion.type !== "none" ? src.motion.type : "なし" },
    { key: "bobBpm", label: "BPM", valueText: `${src.bobBpm}` },
    { key: "bobAmplitudePx", label: "振幅", valueText: `${src.bobAmplitudePx}px` },
    {
      key: "bobPattern",
      label: "揺れの動き・溜め・リズム・BPM 取得・口パク連動",
      valueText: `${src.bobPattern.style} / ${Math.round(src.bobPattern.hold * 100)}% / ×${src.bobPattern.rate}`
        + ` / ${src.bobPattern.bpmSource === "midi" ? "MIDI" : "手入力"}${src.bobPattern.onlyWhileSinging ? " / 口パク時のみ" : ""}`,
    },
    { key: "x", label: "X 座標", valueText: `${src.x}` },
    { key: "y", label: "Y 座標", valueText: `${src.y}` },
    { key: "scale", label: "拡大率", valueText: src.scale.toFixed(2) },
    { key: "removeWhite", label: "白背景を透過扱いにする", valueText: src.removeWhite ? "ON" : "OFF" },
  ];
  const charLabel = character.name || characterId;
  const scopeText = scope === "selected" ? "選択中の" : "他の";
  const result = await promptBulkApply({
    title: "同一キャラに一括適用",
    description: `「${charLabel}」と同じキャラ（characterId=${characterId}）が登場する${scopeText} ${targetCount} カットに、チェックを入れた項目を反映します。「個別文字間」など一部の設定は対象外です。`,
    items,
    // 項目が多く、全 ON 既定は事故になりやすいので既定は OFF。
    defaultChecked: false,
  });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  const keys = result.selectedKeys;
  let appliedCount = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    const list = (cut.state?.characters || []);
    let touched = false;
    for (const target of list) {
      if (!target || target.characterId !== characterId) continue;
      if (keys.has("baseId")) target.baseId = src.baseId;
      if (keys.has("expression")) {
        target.cheekId = src.cheekId;
        target.eyeId = src.eyeId;
        target.mouthId = src.mouthId;
      }
      if (keys.has("cheekId")) target.cheekId = src.cheekId;
      if (keys.has("eyeId")) target.eyeId = src.eyeId;
      if (keys.has("mouthId")) target.mouthId = src.mouthId;
      if (keys.has("hairstylePresetId")) target.hairstylePresetId = src.hairstylePresetId;
      if (keys.has("eyeAboveBangs")) target.eyeAboveBangs = src.eyeAboveBangs;
      if (keys.has("frontIds")) target.frontIds = [...src.frontIds];
      if (keys.has("motion")) target.motion = src.motion ? JSON.parse(JSON.stringify(src.motion)) : null;
      if (keys.has("bobBpm") || keys.has("bobAmplitudePx") || keys.has("bobPattern")) {
        target.bob = { ...(target.bob || {}) };
        if (keys.has("bobBpm")) target.bob.bpm = src.bobBpm;
        if (keys.has("bobAmplitudePx")) target.bob.amplitudePx = src.bobAmplitudePx;
        if (keys.has("bobPattern")) Object.assign(target.bob, src.bobPattern);
      }
      target.character = { ...(target.character || {}) };
      if (keys.has("x")) target.character.x = src.x;
      if (keys.has("y")) target.character.y = src.y;
      if (keys.has("scale")) target.character.scale = src.scale;
      if (keys.has("removeWhite")) target.removeWhite = src.removeWhite;
      touched = true;
    }
    if (touched) appliedCount += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${appliedCount} 件のカットの「${charLabel}」に反映しました`);
}

// ===== お芝居「文字設定を一括反映」 =====
// scope = "all" → 全カット、scope = "same-speaker" → 同一 characterId の話者を持つカットのみ。
// 同一話者反映は「セリフ枠 (showSpeechBox / boxBorder*) は対象外、文字スタイル + glow/dropShadow のみ」を反映。
export async function applyDialogTextStyleToAllCuts(textStyleScope = "all") {
  // 入力欄の値で payload() が更新されるため一度呼ぶ
  deps.updateSelectedCutFromCurrent();
  const cuts = state.scenario?.cuts || [];
  if (cuts.length <= 1) {
    showToast("他のカットがありません");
    return;
  }
  // R5: 複数カット選択時は適用範囲を尋ねる。
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return;
  const currentCut = cuts.find((c) => c.id === state.selectedCutId);
  const ts = currentCut?.state?.textStyle || {};
  const sourceSpeakerCharId = String(currentCut?.state?.speakerCharacterId || "");
  // 同一話者モードのとき、対象カットを事前に絞り込む。話者キャラ自体の characterId
  // (= state.currentCharacters の中で id === speakerCharacterId のものの characterId) を
  // 比較する。manifest 上のキャラ素材 ID 単位で「同じ人物」を判定。
  const speakerCharacterIdOf = (cut) => {
    if (!cut?.state?.speakerCharacterId) return "";
    const speaker = (cut.state.characters || []).find(
      (c) => c && c.id === cut.state.speakerCharacterId,
    );
    return String(speaker?.characterId || "");
  };
  const sourceCharacterId = speakerCharacterIdOf(currentCut);
  let targetCuts = cuts.filter((c) => c.id !== state.selectedCutId);
  // R5: 選択範囲スコープで対象カットを絞る (引数 scope = 関数引数の scope とは別物)。
  if (scope === "selected") {
    targetCuts = targetCuts.filter((c) => ids.has(c.id));
    if (targetCuts.length === 0) {
      showToast("選択中の他カットがありません");
      return;
    }
  }
  if (textStyleScope === "same-speaker") {
    if (!sourceCharacterId) {
      showToast("現在のカットに話者が設定されていません");
      return;
    }
    targetCuts = targetCuts.filter((c) => speakerCharacterIdOf(c) === sourceCharacterId);
    if (targetCuts.length === 0) {
      showToast("同じ話者のカットが他にありません");
      return;
    }
  }
  const source = {
    fontSize: Number(ts.fontSize ?? 0),
    fontFamily: String(ts.fontFamily ?? ""),
    fontWeight: String(ts.fontWeight ?? "regular"),
    textColor: String(ts.textColor ?? "#ffffff"),
    textOutlineWidth: Number(ts.textOutlineWidth ?? 0),
    textOutlineColor: String(ts.textOutlineColor ?? "#666666"),
    align: String(ts.align ?? "left"),
    letterSpacing: Number(ts.letterSpacing ?? 0),
    dialogueGlow: ts.dialogueGlow ? { ...ts.dialogueGlow } : null,
    dialogueDropShadow: ts.dialogueDropShadow ? { ...ts.dialogueDropShadow } : null,
  };
  const otherCount = targetCuts.length;
  const onOff = (v) => (v ? "ON" : "OFF");
  const items = [
    { key: "fontSize", label: "文字サイズ", valueText: `${source.fontSize}px` },
    { key: "fontFamily", label: "書体", valueText: fontDisplayName(source.fontFamily) || source.fontFamily },
    { key: "fontWeight", label: "太さ", valueText: globalWeightLabel(source.fontWeight) },
    { key: "textColor", label: "文字色", valueText: source.textColor },
    { key: "textOutlineWidth", label: "アウトライン", valueText: `${source.textOutlineWidth}px` },
    { key: "textOutlineColor", label: "アウトライン色", valueText: source.textOutlineColor },
    { key: "align", label: "文字揃え", valueText: source.align === "center" ? "中央揃え" : "左揃え" },
    { key: "letterSpacing", label: "文字間", valueText: `${source.letterSpacing} (1/1000em)` },
    { key: "dialogueGlow", label: "セリフ光彩", valueText: onOff(source.dialogueGlow?.enabled) },
    { key: "dialogueDropShadow", label: "セリフドロップシャドウ", valueText: onOff(source.dialogueDropShadow?.enabled) },
  ];
  const title = textStyleScope === "same-speaker"
    ? "同一話者の文字設定を一括反映"
    : "セリフの文字設定を一括反映";
  const description = textStyleScope === "same-speaker"
    ? `現在のカットと同じ話者 (characterId=${sourceCharacterId}) を持つ ${otherCount} カットに、チェックを入れた項目を反映します。セリフ枠は対象外です。`
    : `現在のカットのセリフ文字設定を、${otherCount} カットに反映します。チェックを入れた項目だけが反映されます。`;
  const result = await promptBulkApply({ title, description, items });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  let count = 0;
  for (const cut of targetCuts) {
    cut.state = cut.state || {};
    cut.state.textStyle = { ...(cut.state.textStyle || {}) };
    for (const k of result.selectedKeys) {
      const v = source[k];
      cut.state.textStyle[k] = (v && typeof v === "object") ? { ...v } : v;
    }
    count += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${count} 件のカットに反映しました`);
}

// ===== 演出「背景・場面を一括適用」 =====
// 一括適用ダイアログ用の拡大率フォールバック (空欄 / 不正値は 1.0)。
function _scaleOrOneForBulk(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !(n > 0)) return 1;
  return Math.min(4, Math.max(0.05, n));
}

// ケンバーンズ設定を他カットへ一括反映する。
export async function applyKenBurnsToAllCuts() {
  const cuts = state.scenario?.cuts || [];
  if (cuts.length <= 1) {
    showToast("他のカットがありません", "error");
    return;
  }
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return;
  const currentCut = cuts.find((c) => c.id === state.selectedCutId);
  const raw = currentCut?.state?.kenBurns;
  const source = (raw && typeof raw === "object") ? { ...raw } : null;
  const otherCount = cuts.filter((c) => _isCutInApplyScope(c.id, scope, ids)).length;
  const valueText = source && source.enabled
    ? `拡大率 ${source.startScale ?? 1} → ${source.endScale ?? 1} / X ${source.startX ?? 0} → ${source.endX ?? 0} / Y ${source.startY ?? 0} → ${source.endY ?? 0}`
    : "無効";
  const result = await promptBulkApply({
    title: "ケンバーンズを一括適用",
    description: `現在のカットのケンバーンズ設定を、他の ${otherCount} カットに反映します。`,
    items: [{ key: "kenBurns", label: "ケンバーンズ", valueText }],
  });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  let count = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    cut.state = cut.state || {};
    if (source) cut.state.kenBurns = { ...source };
    else delete cut.state.kenBurns;
    count += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${count} カットに反映しました`);
}

export async function applyEffectSceneToAllCuts() {
  deps.updateSelectedCutFromCurrent();
  const cuts = state.scenario?.cuts || [];
  if (cuts.length <= 1) {
    showToast("他のカットがありません");
    return;
  }
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return;
  const currentCut = cuts.find((c) => c.id === state.selectedCutId);
  const cs = currentCut?.state || {};
  const source = {
    background: String(cs.background ?? ""),
    backgroundBlurPx: Math.max(0, Number(cs.backgroundBlurPx) || 0),
    backgroundColor: String(cs.backgroundColor || "#000000"),
    backgroundColorOpacity: Math.max(0, Math.min(1, Number(cs.backgroundColorOpacity) || 0)),
    foreground: String(cs.foreground ?? ""),
    // 前景の表示位置 (null = 中央)。前景アセットと一緒に反映する。
    foregroundX: Number.isFinite(Number(cs.foregroundX)) && cs.foregroundX != null ? Number(cs.foregroundX) : null,
    foregroundY: Number.isFinite(Number(cs.foregroundY)) && cs.foregroundY != null ? Number(cs.foregroundY) : null,
    foregroundScale: _scaleOrOneForBulk(cs.foregroundScale),
    // 背景の表示位置 / 拡大率。背景アセットと一緒に反映する。
    backgroundX: Number.isFinite(Number(cs.backgroundX)) && cs.backgroundX != null ? Number(cs.backgroundX) : null,
    backgroundY: Number.isFinite(Number(cs.backgroundY)) && cs.backgroundY != null ? Number(cs.backgroundY) : null,
    backgroundScale: _scaleOrOneForBulk(cs.backgroundScale),
  };
  // M-1 で motion は per-character へ移行したため、この「背景・場面の一括適用」
  // からは motion を扱わない (= 各キャラのモーションは「同一キャラに一括適用」
  // 経由でコピーされる)。
  const bgItem = (state.manifest?.backgrounds || []).find((b) => (b.path ?? b.id) === source.background);
  const fgItem = (state.manifest?.foregrounds || []).find((b) => (b.path ?? b.id) === source.foreground);
  const otherCount = cuts.filter((c) => _isCutInApplyScope(c.id, scope, ids)).length;
  // 背景色+不透明度はセットで適用 (片方だけ反映する意味がほぼ無いので 1 項目に集約)。
  const bgColorText = source.backgroundColorOpacity > 0
    ? `${source.backgroundColor} (${Math.round(source.backgroundColorOpacity * 100)}%)`
    : "なし（透過）";
  // 前景は反映時にアセットと表示位置 (X/Y) をセットで適用する (dialog 下部参照)。
  // 値テキストにも X/Y を出して「位置も一緒に反映される」ことが分かるようにする。
  // null = 中央寄せ (= 座標未指定)。
  const _posText = (x, y) => ((x == null && y == null)
    ? "中央"
    : `X ${x == null ? "中央" : Math.round(x)} / Y ${y == null ? "中央" : Math.round(y)}`);
  const fgPosText = `${_posText(source.foregroundX, source.foregroundY)} / ×${source.foregroundScale}`;
  const bgPosText = `${_posText(source.backgroundX, source.backgroundY)} / ×${source.backgroundScale}`;
  const items = [
    { key: "background", label: "背景", valueText: source.background ? (bgItem?.name || source.background) : "なし（透過）" },
    { key: "backgroundGeometry", label: "背景の表示位置 / 拡大率", valueText: bgPosText },
    { key: "backgroundBlurPx", label: "背景ぼかし", valueText: `${source.backgroundBlurPx}px` },
    { key: "backgroundColorPair", label: "背景色 / 不透明度", valueText: bgColorText },
    {
      key: "foreground",
      label: "前景 / 表示位置 / 拡大率",
      valueText: source.foreground
        ? `${fgItem?.name || source.foreground}（位置: ${fgPosText}）`
        : "なし",
    },
  ];
  const result = await promptBulkApply({
    title: "背景・場面を一括適用",
    description: `現在のカットの背景・場面設定を、他の ${otherCount} カットに反映します。チェックを入れた項目だけが反映されます。`,
    items,
  });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  let count = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    cut.state = cut.state || {};
    for (const k of result.selectedKeys) {
      if (k === "backgroundColorPair") {
        // 色 + 不透明度はペアで反映 (片方だけ反映すると意味が崩れる)
        cut.state.backgroundColor = source.backgroundColor;
        cut.state.backgroundColorOpacity = source.backgroundColorOpacity;
      } else if (k === "foreground") {
        // 前景アセットと表示位置 (X/Y) / 拡大率はセットで反映する。
        cut.state.foreground = source.foreground;
        cut.state.foregroundX = source.foregroundX;
        cut.state.foregroundY = source.foregroundY;
        cut.state.foregroundScale = source.foregroundScale;
      } else if (k === "backgroundGeometry") {
        cut.state.backgroundX = source.backgroundX;
        cut.state.backgroundY = source.backgroundY;
        cut.state.backgroundScale = source.backgroundScale;
      } else {
        cut.state[k] = source[k];
      }
    }
    count += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${count} 件のカットに反映しました`);
}

// ===== 演出「キャラクター効果を一括適用」 =====
export async function applyEffectCharacterToAllCuts() {
  deps.updateSelectedCutFromCurrent();
  const cuts = state.scenario?.cuts || [];
  if (cuts.length <= 1) {
    showToast("他のカットがありません");
    return;
  }
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return;
  const currentCut = cuts.find((c) => c.id === state.selectedCutId);
  const eff = (currentCut?.state?.characterEffects && typeof currentCut.state.characterEffects === "object")
    ? currentCut.state.characterEffects
    : {};
  const source = {
    colorFilter: { ...(eff.colorFilter || {}) },
    glow: { ...(eff.glow || {}) },
    dropShadow: { ...(eff.dropShadow || {}) },
  };
  const onOff = (v) => (v ? "ON" : "OFF");
  const otherCount = cuts.filter((c) => _isCutInApplyScope(c.id, scope, ids)).length;
  const items = [
    { key: "colorFilter", label: "色フィルター（乗算）", valueText: onOff(source.colorFilter.enabled) },
    { key: "glow", label: "光彩", valueText: onOff(source.glow.enabled) },
    { key: "dropShadow", label: "ドロップシャドウ", valueText: onOff(source.dropShadow.enabled) },
  ];
  const result = await promptBulkApply({
    title: "キャラクター効果を一括適用",
    description: `現在のカットのキャラクター効果（有効/無効・色・強度・オフセットなど）を、他の ${otherCount} カットに反映します。チェックを入れた項目だけが反映されます。`,
    items,
  });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  let count = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    cut.state = cut.state || {};
    cut.state.characterEffects = { ...(cut.state.characterEffects || {}) };
    for (const k of result.selectedKeys) {
      // 効果ブロックごと丸ごと差し替え (enabled / color / blurPx / opacity / offsetX / offsetY を含む)
      cut.state.characterEffects[k] = { ...source[k] };
    }
    count += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${count} 件のカットに反映しました`);
}

// ===== お芝居「文字枠を一括設定」 =====
export async function applyDialogBoxStyleToAllCuts() {
  deps.updateSelectedCutFromCurrent();
  const cuts = state.scenario?.cuts || [];
  if (cuts.length <= 1) {
    showToast("他のカットがありません");
    return;
  }
  const { scope, ids } = await resolveCutApplyScope();
  if (scope === null) return;
  const currentCut = cuts.find((c) => c.id === state.selectedCutId);
  const ts = currentCut?.state?.textStyle || {};
  const source = {
    speechPlacement: String(ts.speechPlacement || "bottom"),
    lineGap: Number(ts.lineGap ?? 16),
    lines: Number(ts.lines ?? 2),
    showSpeechBox: Boolean(currentCut?.state?.showSpeechBox ?? true),
    showSpeakerName: Boolean(ts.showSpeakerName ?? true),
  };
  const otherCount = cuts.filter((c) => _isCutInApplyScope(c.id, scope, ids)).length;
  const placementLabel = ({ bottom: "下", top: "上", left: "左", right: "右", center: "中央" }[source.speechPlacement] || source.speechPlacement);
  const items = [
    { key: "speechPlacement", label: "枠位置", valueText: placementLabel },
    { key: "lineGap", label: "行間", valueText: `${source.lineGap}px` },
    { key: "lines", label: "帯の高さ（行数）", valueText: `${source.lines}段` },
    { key: "showSpeechBox", label: "セリフ枠を表示", valueText: source.showSpeechBox ? "ON" : "OFF" },
    { key: "showSpeakerName", label: "話者名を表示", valueText: source.showSpeakerName ? "ON" : "OFF" },
  ];
  const result = await promptBulkApply({
    title: "セリフの文字枠を一括設定",
    description: `現在のカットの文字枠設定を、他の ${otherCount} カットに反映します。チェックを入れた項目だけが反映されます。`,
    items,
  });
  if (!result.confirmed || result.selectedKeys.size === 0) return;
  let count = 0;
  for (const cut of cuts) {
    if (!_isCutInApplyScope(cut.id, scope, ids)) continue;
    cut.state = cut.state || {};
    cut.state.textStyle = { ...(cut.state.textStyle || {}) };
    if (result.selectedKeys.has("speechPlacement")) cut.state.textStyle.speechPlacement = source.speechPlacement;
    if (result.selectedKeys.has("lineGap")) cut.state.textStyle.lineGap = source.lineGap;
    if (result.selectedKeys.has("lines")) cut.state.textStyle.lines = source.lines;
    if (result.selectedKeys.has("showSpeechBox")) cut.state.showSpeechBox = source.showSpeechBox;
    if (result.selectedKeys.has("showSpeakerName")) cut.state.textStyle.showSpeakerName = source.showSpeakerName;
    count += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  await renderPreview();
  showToast(`${count} 件のカットに反映しました`);
}

export async function applyTextDefaultsToAllCuts(diff) {
  const cuts = state.scenario?.cuts || [];
  if (cuts.length === 0 || Object.keys(diff).length === 0) return;
  const update = { ...diff };
  if ("boxOpacity" in update) {
    update.boxOpacity = opacityToRender(update.boxOpacity);
  }
  for (const cut of cuts) {
    cut.state = cut.state || {};
    cut.state.textStyle = { ...(cut.state.textStyle || {}), ...update };
  }
  await deps.saveScenario({ silent: true, projectId: state.activeProjectId });
  const targetId = state.selectedCutId || state.scenario.cuts[0]?.id || null;
  if (targetId) {
    const cut = state.scenario.cuts.find((c) => c.id === targetId);
    if (cut) {
      state.isLoadingCut = true;
      try {
        await deps.loadCut(cut);
      } catch (error) {
        console.error(error);
      } finally {
        state.isLoadingCut = false;
      }
    }
  }
  const labels = Object.keys(diff).map((key) => TEXT_DEFAULT_LABELS[key] || key).join("・");
  showToast(`${cuts.length} 件のカットに ${labels} を反映しました`);
}

// options.ids: Set<string> | null。指定時はその ID のテロップにのみ反映 (R1 選択スコープ)。
export async function applyTelopDefaultsToAllTelops(diff, options = {}) {
  const scene = deps.activeScene();
  const telops = scene?.telops || [];
  if (!Array.isArray(scene?.telops) || telops.length === 0 || Object.keys(diff).length === 0) return;
  // diff.__sourceKind が指定されていれば、それと kind が一致するテロップのみ反映先にする
  // (= caption の effect 設定を mv_text にコピーしない、Phase 3 仕様)。
  const sourceKind = diff.__sourceKind || null;
  const scopeIds = options && options.ids instanceof Set ? options.ids : null;
  let appliedCount = 0;
  for (const telop of telops) {
    if (!telop || typeof telop !== "object") continue;
    if (sourceKind && String(telop.kind || "caption") !== sourceKind) continue;
    if (scopeIds && !scopeIds.has(telop.id)) continue;
    telop.style = telop.style || {};
    for (const [key, value] of Object.entries(diff)) {
      if (key === "__sourceKind") continue;
      if (TELOP_TOP_LEVEL_KEYS.has(key)) {
        // top-level (renderLayer / effectPreset / effectParams / animation) は telop 直下に書く。
        // object は deep copy (= 参照共有を避ける、別 telop の編集が源に波及しないように)。
        telop[key] = (value && typeof value === "object")
          ? JSON.parse(JSON.stringify(value))
          : value;
      } else if (key === "glow" || key === "dropShadow" || key === "textPlate") {
        telop.style[key] = { ...(telop.style[key] || {}), ...(value || {}) };
      } else if (key === "opticalKerning") {
        // 仮想キー: enable + highQuality をペアで反映。"inherit"/null は両キー削除 (= 全体設定に従う)。
        if (!value || value === "inherit") {
          delete telop.style.enableOpticalKerning;
          delete telop.style.opticalKerningHighQuality;
        } else {
          telop.style.enableOpticalKerning = !!value.enable;
          telop.style.opticalKerningHighQuality = !!value.highQuality;
        }
      } else {
        telop.style[key] = value;
      }
    }
    appliedCount += 1;
  }
  deps.scheduleScenarioSave();
  recordHistory();
  if (state.editorTarget === "telop") renderTelopEditor();
  renderTelopTrack();
  await renderPreview();
  const labelKeys = Object.keys(diff).filter((k) => k !== "__sourceKind");
  const labels = labelKeys.map((key) => TELOP_DEFAULT_LABELS[key] || key).join("・");
  showToast(`${appliedCount} 件のテロップに ${labels} を反映しました`);
}

export function promptApplyToAllTelops({ description } = {}) {
  return new Promise((resolve) => {
    const dialog = elements.applyToAllTelopsDialog;
    const scene = deps.activeScene();
    const telops = scene?.telops || [];
    if (!dialog || telops.length === 0) {
      resolve(false);
      return;
    }
    if (elements.applyToAllTelopsDescription) {
      elements.applyToAllTelopsDescription.textContent =
        description || `プロジェクト内 ${telops.length} 件のテロップに反映しますか？（個別の値を上書きします）`;
    }
    let resolved = false;
    const cleanup = (decision) => {
      if (resolved) return;
      resolved = true;
      elements.applyToAllTelopsConfirmButton.removeEventListener("click", onConfirm);
      elements.applyToAllTelopsCancelButton.removeEventListener("click", onCancel);
      dialog.removeEventListener("close", onClose);
      if (dialog.open) dialog.close();
      resolve(decision);
    };
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onClose = () => cleanup(false);
    elements.applyToAllTelopsConfirmButton.addEventListener("click", onConfirm);
    elements.applyToAllTelopsCancelButton.addEventListener("click", onCancel);
    dialog.addEventListener("close", onClose);
    dialog.showModal();
    // 設定ダイアログのトーストを最前面に移す（最前面ダイアログが入れ替わるため）
    migrateInDialogToasts();
  });
}

// 共通バルク反映ダイアログ。
// items: [{ key, label, valueText }] / すべてチェック ON でスタート。
// 戻り値: { confirmed: boolean, selectedKeys: Set<string> }
export function promptBulkApply({ title, description, items, applyLabel, defaultChecked = true } = {}) {
  return new Promise((resolve) => {
    const dialog = elements.bulkApplyDialog;
    if (!dialog || !Array.isArray(items) || items.length === 0) {
      resolve({ confirmed: false, selectedKeys: new Set() });
      return;
    }
    if (elements.bulkApplyTitle) elements.bulkApplyTitle.textContent = title || "一括反映";
    if (elements.bulkApplyDescription) {
      elements.bulkApplyDescription.textContent =
        description || "反映する項目にチェックを入れて、すべてに適用します。";
    }
    if (elements.bulkApplyConfirmButton) {
      const span = elements.bulkApplyConfirmButton.querySelector("span:last-child");
      if (span) span.textContent = applyLabel || "選択した項目を反映";
    }
    const list = elements.bulkApplyList;
    list.innerHTML = "";
    const checkboxes = new Map();
    for (const item of items) {
      const row = document.createElement("label");
      row.className = "bulk-apply-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = defaultChecked;
      cb.dataset.key = item.key;
      const labelSpan = document.createElement("span");
      labelSpan.className = "bulk-apply-item-label";
      labelSpan.textContent = item.label || item.key;
      const valueSpan = document.createElement("span");
      valueSpan.className = "bulk-apply-item-value";
      valueSpan.textContent = item.valueText != null ? String(item.valueText) : "";
      row.append(cb, labelSpan, valueSpan);
      list.append(row);
      checkboxes.set(item.key, cb);
    }
    let resolved = false;
    const cleanup = (decision) => {
      if (resolved) return;
      resolved = true;
      elements.bulkApplyConfirmButton.removeEventListener("click", onConfirm);
      elements.bulkApplyCancelButton.removeEventListener("click", onCancel);
      elements.bulkApplyCheckAllButton.removeEventListener("click", onCheckAll);
      elements.bulkApplyUncheckAllButton.removeEventListener("click", onUncheckAll);
      dialog.removeEventListener("close", onClose);
      if (dialog.open) dialog.close();
      if (!decision) {
        resolve({ confirmed: false, selectedKeys: new Set() });
        return;
      }
      const selected = new Set();
      for (const [key, cb] of checkboxes) {
        if (cb.checked) selected.add(key);
      }
      resolve({ confirmed: true, selectedKeys: selected });
    };
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onClose = () => cleanup(false);
    const onCheckAll = (event) => {
      event.preventDefault();
      for (const cb of checkboxes.values()) cb.checked = true;
    };
    const onUncheckAll = (event) => {
      event.preventDefault();
      for (const cb of checkboxes.values()) cb.checked = false;
    };
    elements.bulkApplyConfirmButton.addEventListener("click", onConfirm);
    elements.bulkApplyCancelButton.addEventListener("click", onCancel);
    elements.bulkApplyCheckAllButton.addEventListener("click", onCheckAll);
    elements.bulkApplyUncheckAllButton.addEventListener("click", onUncheckAll);
    dialog.addEventListener("close", onClose);
    dialog.showModal();
    migrateInDialogToasts();
  });
}

export function promptApplyToAllCuts(diff) {
  return new Promise((resolve) => {
    const cuts = state.scenario?.cuts || [];
    const dialog = elements.applyToAllCutsDialog;
    if (!dialog || cuts.length === 0) {
      resolve(false);
      return;
    }
    const labels = diff && typeof diff === "object"
      ? Object.keys(diff).map((key) => TEXT_DEFAULT_LABELS[key] || key)
      : [];
    const labelText = labels.length > 0 ? labels.join("・") : "デフォルト設定";
    elements.applyToAllCutsDescription.textContent =
      `${labelText} を、プロジェクト内 ${cuts.length} 件のカットに反映しますか？（カット個別の値を上書きします）`;
    let resolved = false;
    const cleanup = (decision) => {
      if (resolved) return;
      resolved = true;
      elements.applyToAllCutsConfirmButton.removeEventListener("click", onConfirm);
      elements.applyToAllCutsCancelButton.removeEventListener("click", onCancel);
      dialog.removeEventListener("close", onClose);
      if (dialog.open) dialog.close();
      resolve(decision);
    };
    const onConfirm = () => cleanup(true);
    const onCancel = () => cleanup(false);
    const onClose = () => cleanup(false);
    elements.applyToAllCutsConfirmButton.addEventListener("click", onConfirm);
    elements.applyToAllCutsCancelButton.addEventListener("click", onCancel);
    dialog.addEventListener("close", onClose);
    dialog.showModal();
    // 既に下層ダイアログ（設定ダイアログ等）に乗っていたトーストを最前面に移す
    migrateInDialogToasts();
  });
}

export async function applyDefaultsToAllCuts() {
  const cfg = state.manifest?.config?.textDefaults;
  if (!cfg || !state.scenario?.cuts || state.scenario.cuts.length === 0) return;
  const newTextStyle = {
    fontFamily: cfg.fontFamily,
    fontWeight: cfg.fontWeight,
    fontSize: cfg.fontSize,
    boxOpacity: opacityToRender(cfg.boxOpacity),
    speechPlacement: cfg.speechPlacement,
    boxBorderWidth: cfg.boxBorderWidth,
    boxBorderColor: cfg.boxBorderColor,
    boxBackgroundColor: cfg.boxBackgroundColor,
    textColor: cfg.textColor,
    textOutlineWidth: cfg.textOutlineWidth,
    textOutlineColor: cfg.textOutlineColor,
    boxOverlayImage: cfg.boxOverlayImage,
    speechOffsetX: cfg.speechOffsetX,
    speechOffsetY: cfg.speechOffsetY,
    speechPaddingX: cfg.speechPaddingX,
    speechPaddingY: cfg.speechPaddingY,
    lineGap: cfg.lineGap,
    speakerNameFontSize: cfg.speakerNameFontSize,
    showSpeakerName: cfg.showSpeakerName ?? true,
    inactiveCharacterOpacity: cfg.inactiveCharacterOpacity,
    dialogueGlow: cfg.dialogueGlow ? { ...cfg.dialogueGlow } : null,
    dialogueDropShadow: cfg.dialogueDropShadow ? { ...cfg.dialogueDropShadow } : null,
  };
  for (const cut of state.scenario.cuts) {
    cut.state = cut.state || {};
    cut.state.textStyle = { ...(cut.state.textStyle || {}), ...newTextStyle };
  }
  await deps.saveScenario({ silent: true, projectId: state.activeProjectId });
  if (state.selectedCutId) {
    const cut = state.scenario.cuts.find((c) => c.id === state.selectedCutId);
    if (cut) {
      state.isLoadingCut = true;
      try {
        await deps.loadCut(cut);
      } finally {
        state.isLoadingCut = false;
      }
    }
  } else {
    await renderPreview();
  }
  recordHistory();
  showToast(`${state.scenario.cuts.length} 件のカットに反映しました`);
}
