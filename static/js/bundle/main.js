// まとめ動画の画面 (/bundle)。編集画面とは状態を共有しない独立ページ。
// 並べ替え・設定は自動保存。プロジェクトの中身はここでは持たず、常に最新を読む。
import { initTheme } from "/static/js/theme.js";
import { showToast } from "/static/js/toast.js";
import {
  V2_SUPPORTED_PRESET_CODECS,
  decideTransport,
  defaultPresetOptions,
} from "/static/js/export/export-config.js";
import { api, bundleUrl } from "./api.js";
import { runBundle } from "./runner.js";

const $ = (id) => document.getElementById(id);
const ui = {
  title: $("bundleTitle"), picker: $("bundlePicker"), items: $("bundleItems"), empty: $("bundleEmpty"),
  add: $("bundleAdd"), total: $("bundleTotal"), count: $("bundleCount"), preset: $("bundlePreset"),
  fast: $("bundleFast"), fastWrap: $("bundleFastWrap"), audio: $("bundleAudio"), rate: $("bundleRate"),
  location: $("bundleLocation"), peak: $("bundlePeak"), final: $("bundleFinal"), start: $("bundleStart"),
  fresh: $("bundleFresh"), block: $("bundleBlock"), resume: $("bundleResume"), result: $("bundleResult"),
  settings: $("bundleSettings"), running: $("bundleRunning"), stage: $("bundleStage"),
  percent: $("bundlePercent"), now: $("bundleNow"), bar: $("bundleBar"), stop: $("bundleStop"),
  log: $("bundleLog"), pick: $("bundlePick"), search: $("bundleSearch"), pickList: $("bundlePickList"),
  folder: $("bundleFolder"), places: $("bundlePlaces"), folderUp: $("bundleFolderUp"),
  folderPath: $("bundleFolderPath"), folderList: $("bundleFolderList"), folderNote: $("bundleFolderNote"),
  folderOk: $("bundleFolderOk"), pickOk: $("bundlePickOk"), create: $("bundleNew"), remove: $("bundleDelete"), back: $("bundleBack"),
  home: $("bundleHome"), homeWrap: $("bundleHomeWrap"),
};
const LAST_KEY = "splite_bundle_last";
const FPS = 24;

const view = {
  bundle: null,
  projects: new Map(),
  locations: [],
  folder: null, // 直接選んだ保存先の状態 (保管場所を使うときは null)
  browsing: null,
  presets: [],
  globalConfig: null,
  done: new Set(), // 前回までに描き終えたプロジェクト
  running: false,
  abort: false,
  partStatus: new Map(), // partKey -> { status, ratio }
  order: [],
  picked: [],
  dragId: "",
};

// ---- 小道具 ---------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "class") node.className = value;
    else if (key in node) node[key] = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

const icon = (name) => el("span", { class: "msym", "aria-hidden": "true" }, name);

function iconButton(name, label, onClick, disabled = false) {
  const button = el("button", { type: "button", class: "bundle-icon-button", title: label, disabled }, icon(name));
  button.setAttribute("aria-label", label);
  button.addEventListener("click", onClick);
  return button;
}

function timeText(frames) {
  if (frames == null) return "—";
  const sec = Math.floor(frames / FPS);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const gb = (bytes) => (bytes >= 1e8 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

function log(line, kind = "info") {
  const mark = kind === "warn" ? "⚠ " : kind === "err" ? "✕ " : "";
  ui.log.value += `[${new Date().toLocaleTimeString()}] ${mark}${line}\n`;
  ui.log.scrollTop = ui.log.scrollHeight;
}

function thumb(project) {
  const box = el("div", { class: "bundle-thumb" });
  if (project?.thumbnail) box.append(el("img", { src: project.thumbnail, alt: "", draggable: false }));
  else box.append(icon(project ? "movie" : "help"));
  return box;
}

// ---- 保存 -----------------------------------------------------------------

let saveTimer = 0;
let saveChain = Promise.resolve();

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  const { id, title, items, export: options } = view.bundle;
  const body = structuredClone({ title, items, export: options });
  // 送信を直列にして、古い内容が後から届いて上書きするのを防ぐ。
  saveChain = saveChain.catch(() => {}).then(() => api(bundleUrl(id), { method: "PUT", body }));
  return saveChain;
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNow().catch((err) => showToast(`保存できませんでした: ${err.message}`, "error"));
  }, 400);
}

async function flushSave() {
  if (saveTimer) saveNow();
  await saveChain;
}

function changed() {
  ui.result.hidden = true;
  render();
  scheduleSave();
}

// ---- 並び順 ---------------------------------------------------------------

function moveItem(id, toIndex) {
  const { items } = view.bundle;
  const from = items.findIndex((item) => item.id === id);
  if (from < 0) return;
  const target = Math.max(0, Math.min(items.length - 1, toIndex));
  if (target === from) return;
  items.splice(target, 0, ...items.splice(from, 1));
  changed();
}

function statusCell(item, index) {
  const status = view.partStatus.get(view.order[index])
    || { status: view.done.has(item.projectId) ? "done" : "wait" };
  const text = {
    wait: "待機中", done: "完了", audio: "音声を作成中",
    render: `描画中 ${Math.floor((status.ratio || 0) * 100)}%`,
  }[status.status];
  return el("span", { class: `bundle-status is-${status.status}` }, text);
}

function renderItems() {
  const { items } = view.bundle;
  let start = 0;
  // 並べ替えボタンを続けて押せるよう、描き直しても同じボタンへフォーカスを戻す。
  const focusKey = document.activeElement?.dataset?.focusKey;
  ui.items.replaceChildren(...items.map((item, index) => {
    const project = view.projects.get(item.projectId);
    const missing = !project;
    const row = el("li", { class: `bundle-row${missing ? " is-missing" : ""}` });
    const status = view.running ? view.partStatus.get(view.order[index]) : null;
    if (status?.status === "render" || status?.status === "audio") row.classList.add("is-now");
    row.dataset.id = item.id;
    row.draggable = !view.running;

    const grip = el("span", { class: "bundle-grip" }, icon("drag_indicator"));
    const name = el("div", { class: "bundle-name" }, el("strong", {}, project?.title || item.projectId));
    if (missing) {
      name.append(el("span", { class: "bundle-problem" }, "見つかりません。保管場所が未接続か、削除されています"));
    } else if (status?.status === "render") {
      const fill = el("i");
      fill.style.width = `${(status.ratio || 0) * 100}%`;
      name.append(el("div", { class: "bundle-bar" }, fill));
    } else {
      name.append(el("span", {}, `${project.scenes} シーン・${project.locationName}`));
    }
    const actions = el("div", { class: "bundle-actions" });
    if (view.running) {
      actions.append(statusCell(item, index));
    } else {
      const up = iconButton("arrow_upward", "上へ", () => moveItem(item.id, index - 1), index === 0);
      const down = iconButton("arrow_downward", "下へ", () => moveItem(item.id, index + 1), index === items.length - 1);
      up.dataset.focusKey = `${item.id}:up`;
      down.dataset.focusKey = `${item.id}:down`;
      actions.append(
        up, down,
        iconButton("edit", "編集画面で開く", () => openEditor(item.projectId), missing),
        iconButton("close", "まとめから外す", () => {
          view.bundle.items = view.bundle.items.filter((other) => other.id !== item.id);
          changed();
        }),
      );
    }
    row.append(
      grip, el("span", { class: "num" }, String(index + 1)), thumb(project), name,
      el("span", { class: "num" }, timeText(start)), el("span", { class: "num" }, timeText(project?.frames ?? null)),
      actions,
    );
    start = start == null || project?.frames == null ? null : start + project.frames;
    return row;
  }));
  if (focusKey) {
    const target = ui.items.querySelector(`[data-focus-key="${focusKey}"]`);
    if (target?.disabled) target.parentElement.querySelector("button:not(:disabled)")?.focus();
    else target?.focus();
  }
  ui.empty.hidden = items.length > 0;
}

function clearDropMarks() {
  for (const row of ui.items.children) row.classList.remove("drop-before", "drop-after", "is-dragging");
}

function dropTarget(event) {
  const row = event.target.closest?.(".bundle-row");
  if (!row || !view.dragId || !ui.items.contains(row)) return null;
  const box = row.getBoundingClientRect();
  return { row, after: event.clientY > box.top + box.height / 2 };
}

function bindDrag() {
  ui.items.addEventListener("dragstart", (event) => {
    const row = event.target.closest(".bundle-row");
    if (!row || view.running) { event.preventDefault(); return; }
    view.dragId = row.dataset.id;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", row.dataset.id);
    row.classList.add("is-dragging");
  });
  ui.items.addEventListener("dragover", (event) => {
    const target = dropTarget(event);
    if (!target) return;
    event.preventDefault();
    for (const row of ui.items.children) row.classList.remove("drop-before", "drop-after");
    target.row.classList.add(target.after ? "drop-after" : "drop-before");
  });
  ui.items.addEventListener("drop", (event) => {
    const target = dropTarget(event);
    if (!target) return;
    event.preventDefault();
    const { items } = view.bundle;
    const from = items.findIndex((item) => item.id === view.dragId);
    let to = items.findIndex((item) => item.id === target.row.dataset.id) + (target.after ? 1 : 0);
    if (from < to) to -= 1;
    moveItem(view.dragId, to);
  });
  ui.items.addEventListener("dragend", () => { view.dragId = ""; clearDropMarks(); });
}

// ---- 書き出し設定 ---------------------------------------------------------

const currentPreset = () => view.presets.find((p) => p.id === view.bundle.export.presetId) || null;
const isMov = (preset) => preset?.extension === ".mov";
const canFast = (preset) => preset?.videoCodec === "libx264" && preset?.extension === ".mp4";
const PICK_FOLDER = ":pick";
const CUSTOM_FOLDER = ":folder";
const currentLocation = () => (view.bundle.export.folder
  ? view.folder
  : view.locations.find((l) => l.id === view.bundle.export.locationId) || null);

function audioFromPreset(preset) {
  const codec = isMov(preset) && /^pcm_s(16|24)le$/.test(preset?.audioCodec || "") ? preset.audioCodec : "aac";
  const bitrate = ["128k", "192k", "256k", "320k"].includes(preset?.audioBitrate) ? preset.audioBitrate : "192k";
  return { codec, bitrate, sampleRate: view.bundle.export.audio?.sampleRate || 48000 };
}

function fillSettings() {
  const options = view.bundle.export;
  ui.preset.replaceChildren(...view.presets.map((p) =>
    el("option", { value: p.id, disabled: p.available === false }, p.name + (p.available === false ? "（未対応）" : ""))));
  if (!currentPreset() || currentPreset().available === false) {
    const wanted = view.globalConfig?.config?.videoExport?.defaultPresetId;
    const usable = view.presets.filter((p) => p.available !== false);
    const preset = usable.find((p) => p.id === wanted) || usable[0];
    options.presetId = preset?.id || "";
    options.audio = audioFromPreset(preset);
  }
  if (!view.locations.some((l) => l.id === options.locationId)) {
    // 登録が消えた保存先だけ既定へ戻す。未接続なだけなら選んだまま知らせる。
    options.locationId = (view.locations.find((l) => l.isDefault) || view.locations[0])?.id || "";
  }
  const label = (l) => (l.available ? `${l.name}（空き ${gb(l.freeBytes || 0)}）` : `${l.name}（未接続）`);
  ui.location.replaceChildren(...view.locations.map((l) => el("option", { value: l.id }, label(l))));
  if (options.folder) {
    ui.location.append(el("option", { value: CUSTOM_FOLDER }, label(currentLocation() || { name: options.folder })));
  }
  ui.location.append(el("option", { value: PICK_FOLDER }, "フォルダを選ぶ…"));
  ui.location.title = options.folder || "";
  ui.preset.value = options.presetId;
  ui.location.value = options.folder ? CUSTOM_FOLDER : options.locationId;
  ui.fast.checked = options.fast !== false;
  ui.rate.value = String(options.audio.sampleRate);
  const preset = currentPreset();
  ui.fastWrap.hidden = !canFast(preset);
  const choices = ["128k", "192k", "256k", "320k"].map((b) => [`aac:${b}`, `AAC ${parseInt(b, 10)} kbps`]);
  if (isMov(preset)) choices.push(["pcm_s16le", "リニア PCM 16bit"], ["pcm_s24le", "リニア PCM 24bit"]);
  ui.audio.replaceChildren(...choices.map(([value, label]) => el("option", { value }, label)));
  ui.audio.value = options.audio.codec === "aac" ? `aac:${options.audio.bitrate}` : options.audio.codec;
}

// 目安の計算はサーバ (app/bundles.py estimate_bytes) と同じ式。実際の判定はサーバが行う。
function estimate(frames, remaining) {
  const preset = currentPreset();
  let rate = 2e6;
  if (preset?.videoCodec === "prores_ks") {
    const args = preset.videoArgs || [];
    const at = args.indexOf("-profile:v");
    rate = { 0: 6e6, 1: 13e6, 2: 18.5e6 }[at >= 0 ? args[at + 1] : "3"] || 27.5e6;
  }
  const { codec } = view.bundle.export.audio;
  const pcm = 48000 * 2 * (codec === "pcm_s24le" ? 3 : 2);
  const final = (frames / FPS) * (rate + (codec === "aac" ? 40_000 : pcm));
  return { final, peak: final + (remaining / FPS) * (rate + pcm) };
}

function blockReason() {
  const { items } = view.bundle;
  if (items.length === 0) return "プロジェクトを追加してください。";
  const missing = items.flatMap((item, i) => (view.projects.has(item.projectId) ? [] : [i + 1]));
  if (missing.length) return `${missing.join("・")} 番のプロジェクトを接続するか、まとめから外すと書き出せます。`;
  if (!currentPreset()) return "使える書き出し形式がありません。全体設定を確認してください。";
  if (!currentLocation()?.available) return "保存先が未接続です。接続するか、別の保存先を選んでください。";
  return "";
}

function renderSide() {
  const { items } = view.bundle;
  const known = items.map((item) => view.projects.get(item.projectId));
  const frames = known.reduce((sum, p) => sum + (p?.frames || 0), 0);
  const missing = known.filter((p) => !p).length;
  const unique = new Map(items.map((item) => [item.projectId, view.projects.get(item.projectId)]));
  const remaining = [...unique].reduce((sum, [id, p]) => sum + (view.done.has(id) ? 0 : p?.frames || 0), 0);
  ui.total.textContent = timeText(frames);
  ui.count.textContent = `${items.length} 本${missing ? `（${missing} 本 見つかりません）` : ""}`;
  const need = estimate(frames, remaining);
  ui.peak.textContent = frames ? `最大 約 ${gb(need.peak)}` : "—";
  ui.final.textContent = frames ? `最大 約 ${gb(need.final)}` : "—";
  const reason = blockReason();
  ui.block.textContent = reason;
  ui.block.hidden = !reason || items.length === 0;
  ui.start.disabled = !!reason;
  const reusable = [...unique.keys()].filter((id) => view.done.has(id)).length;
  ui.start.textContent = reusable ? "続きから書き出す" : "まとめて書き出す";
  ui.fresh.hidden = !reusable;
  ui.fresh.disabled = !!reason;
  ui.resume.hidden = !reusable;
  ui.resume.textContent = `前回描き終えた ${reusable} 本を使います。中身や形式を変えたものは描き直します。`;
}

function render() {
  renderItems();
  renderSide();
  // まとめの情報を置く保管場所。1 か所しか無いときは選ぶものが無いので出さない。
  ui.homeWrap.hidden = view.locations.length < 2;
  ui.home.replaceChildren(...view.locations.map((l) =>
    el("option", { value: l.id, disabled: !l.available }, l.available ? l.name : `${l.name}（未接続）`)));
  ui.home.value = view.bundle.locationId;
  ui.settings.hidden = view.running;
  ui.running.hidden = !view.running;
  for (const node of [ui.title, ui.picker, ui.create, ui.remove, ui.add, ui.home]) node.disabled = view.running;
}

function bindSettings() {
  const options = () => view.bundle.export;
  const on = (node, apply) => node.addEventListener("change", () => { apply(); fillSettings(); changed(); });
  on(ui.preset, () => { options().presetId = ui.preset.value; options().audio = audioFromPreset(currentPreset()); });
  on(ui.fast, () => { options().fast = ui.fast.checked; });
  ui.location.addEventListener("change", () => {
    const { value } = ui.location;
    if (value === PICK_FOLDER) {
      fillSettings(); // 選び終わるまでは元の保存先を表示しておく
      openFolderDialog();
    } else if (value !== CUSTOM_FOLDER) {
      Object.assign(options(), { locationId: value, folder: "" });
      view.folder = null;
      fillSettings();
      changed();
    }
  });
  on(ui.rate, () => { options().audio.sampleRate = Number(ui.rate.value); });
  on(ui.audio, () => {
    const [codec, bitrate] = ui.audio.value.split(":");
    options().audio = { ...options().audio, codec, bitrate: bitrate || options().audio.bitrate };
  });
  ui.title.addEventListener("input", () => {
    view.bundle.title = ui.title.value;
    const option = ui.picker.selectedOptions[0];
    if (option) option.textContent = ui.title.value || "まとめ動画";
    scheduleSave();
  });
}

// ---- プロジェクトを追加 ---------------------------------------------------

function renderPick() {
  const words = ui.search.value.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean);
  const used = new Set(view.bundle.items.map((item) => item.projectId));
  const rows = [...view.projects.values()]
    .filter((p) => words.every((word) => `${p.title} ${p.id}`.normalize("NFC").toLowerCase().includes(word)))
    .map((project) => {
      const order = view.picked.indexOf(project.id);
      const row = el(
        "button", { type: "button", class: "bundle-pick-row" },
        el("span", { class: `bundle-order${order >= 0 ? " is-on" : ""}` }, order >= 0 ? String(order + 1) : ""),
        thumb(project),
        el("span", { class: "bundle-name" }, el("strong", {}, project.title),
          el("span", {}, project.locationName + (used.has(project.id) ? "・追加済み" : ""))),
        el("span", { class: "num" }, timeText(project.frames)),
      );
      row.setAttribute("aria-pressed", String(order >= 0));
      row.dataset.id = project.id;
      row.addEventListener("click", () => {
        if (order >= 0) view.picked.splice(order, 1);
        else view.picked.push(project.id);
        const top = ui.pickList.scrollTop;
        renderPick();
        ui.pickList.scrollTop = top;
        [...ui.pickList.children].find((node) => node.dataset.id === project.id)?.focus({ preventScroll: true });
      });
      return row;
    });
  ui.pickList.replaceChildren(...(rows.length ? rows : [el("p", { class: "bundle-empty" }, "見つかりません。")]));
  ui.pickOk.disabled = view.picked.length === 0;
  ui.pickOk.textContent = view.picked.length ? `${view.picked.length} 本を追加` : "追加";
}

function bindPick() {
  ui.add.addEventListener("click", async () => {
    try { await loadSources(); } catch (err) { showToast(err.message, "error"); return; }
    render();
    view.picked = [];
    ui.search.value = "";
    renderPick();
    ui.pick.showModal();
    ui.search.focus();
  });
  ui.search.addEventListener("input", renderPick);
  $("bundlePickCancel").addEventListener("click", () => ui.pick.close());
  ui.pickOk.addEventListener("click", () => {
    for (const projectId of view.picked) {
      view.bundle.items.push({ id: `i_${crypto.getRandomValues(new Uint32Array(2)).join("")}`, projectId });
    }
    ui.pick.close();
    changed();
  });
}

// ---- 保存先のフォルダ -----------------------------------------------------

const fetchFolder = (path) => api(`/api/bundle-folder?path=${encodeURIComponent(path)}`);

// 直接選んだ保存先が今も使えるか・空き容量を取り直す。
async function refreshFolder() {
  const { folder } = view.bundle.export;
  if (!folder) { view.folder = null; return; }
  const info = await fetchFolder(folder).catch(() => null);
  if (view.bundle.export.folder !== folder) return;
  view.folder = { name: folder, available: !!info, freeBytes: info?.freeBytes || 0 };
}

async function browse(path) {
  let info;
  try { info = await fetchFolder(path); } catch (err) { showToast(err.message, "error"); return false; }
  view.browsing = info;
  ui.folderPath.value = info.path;
  ui.folderUp.disabled = !info.parent;
  ui.places.replaceChildren(...info.places.map((place) => {
    const button = el("button", { type: "button" }, icon(place.name === "ホーム" ? "home" : "hard_drive"), place.name);
    button.addEventListener("click", () => browse(place.path));
    return button;
  }));
  ui.folderList.replaceChildren(...(info.folders.length ? info.folders.map((folder) => {
    const row = el("button", { type: "button", class: "bundle-folder-row" }, icon("folder"), folder.name);
    row.addEventListener("click", () => browse(folder.path));
    return row;
  }) : [el("p", { class: "bundle-empty" }, "中にフォルダはありません。")]));
  ui.folderList.scrollTop = 0;
  ui.folderNote.textContent = info.writable
    ? `空き ${gb(info.freeBytes)}`
    : "このフォルダには書き込めません。別のフォルダを選んでください。";
  ui.folderNote.classList.toggle("bundle-problem", !info.writable);
  ui.folderOk.disabled = !info.writable;
  return true;
}

async function openFolderDialog() {
  const { folder } = view.bundle.export;
  const start = folder && currentLocation()?.available ? folder : "";
  if (await browse(start)) ui.folder.showModal();
}

function bindFolder() {
  ui.folderUp.addEventListener("click", () => browse(view.browsing.parent));
  ui.folderPath.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    browse(ui.folderPath.value.trim());
  });
  $("bundleFolderCancel").addEventListener("click", () => ui.folder.close());
  ui.folderOk.addEventListener("click", async () => {
    // 入力欄を書き換えたまま Enter を押していないときも、見えている場所を使う。
    const typed = ui.folderPath.value.trim();
    if (typed !== view.browsing.path && !(await browse(typed))) return;
    const { path, freeBytes, writable } = view.browsing;
    if (!writable) return;
    view.bundle.export.folder = path;
    view.folder = { name: path, available: true, freeBytes };
    ui.folder.close();
    fillSettings();
    changed();
  });
}

// ---- 読み込み・切り替え ---------------------------------------------------

async function loadSources() {
  const data = await api("/api/bundle-sources");
  view.projects = new Map(data.projects.map((p) => [p.id, p]));
  view.locations = data.locations;
  if (view.bundle) await refreshFolder();
}

async function refreshRunStatus() {
  const { doneProjects } = await api(bundleUrl(view.bundle.id, "/run"));
  view.done = new Set(doneProjects);
}

async function openBundle(id) {
  view.bundle = await api(bundleUrl(id));
  localStorage.setItem(LAST_KEY, id);
  history.replaceState(null, "", `/bundle?id=${encodeURIComponent(id)}`);
  await Promise.all([refreshRunStatus(), refreshFolder()]);
  const { bundles } = await api("/api/bundles");
  ui.picker.replaceChildren(...bundles.map((b) => el("option", { value: b.id, title: b.locationName }, b.title)));
  ui.picker.value = id;
  ui.title.value = view.bundle.title;
  ui.result.hidden = true;
  fillSettings();
  render();
}

async function createAndOpen() {
  const bundle = await api("/api/bundles", { method: "POST", body: { title: "まとめ動画" } });
  await openBundle(bundle.id);
}

async function openEditor(projectId) {
  try {
    await flushSave();
    location.href = `/?project=${encodeURIComponent(projectId)}`;
  } catch (err) {
    showToast(`保存できませんでした: ${err.message}`, "error");
  }
}

function bindHeader() {
  const guard = (task) => async (event) => {
    event?.preventDefault?.();
    try { await flushSave(); await task(event); } catch (err) { showToast(err.message, "error"); }
  };
  ui.picker.addEventListener("change", guard(() => openBundle(ui.picker.value)));
  ui.home.addEventListener("change", async () => {
    try {
      await flushSave();
      const { locationId } = await api(bundleUrl(view.bundle.id, "/move"), {
        method: "POST", body: { locationId: ui.home.value },
      });
      view.bundle.locationId = locationId;
      showToast(`まとめを「${ui.home.selectedOptions[0].textContent}」へ移しました`);
    } catch (err) {
      showToast(err.message, "error");
    }
    render();
  });
  ui.create.addEventListener("click", guard(async () => { await createAndOpen(); ui.title.select(); }));
  ui.remove.addEventListener("click", guard(async () => {
    if (!confirm(`まとめ「${view.bundle.title}」を削除しますか？\nプロジェクトと、書き出した動画は消えません。`)) return;
    await api(bundleUrl(view.bundle.id), { method: "DELETE" });
    const { bundles } = await api("/api/bundles");
    if (bundles.length) await openBundle(bundles[0].id);
    else await createAndOpen();
  }));
  ui.back.addEventListener("click", guard(() => {
    if (view.running) { showToast("書き出しを中止してから戻ってください", "error"); return; }
    location.href = "/";
  }));
}

// ---- 書き出し -------------------------------------------------------------

async function start({ fresh = false, force = false } = {}) {
  if (view.running) return;
  view.running = true;
  view.abort = false;
  view.partStatus = new Map();
  view.order = [];
  ui.log.value = "";
  ui.result.hidden = true;
  ui.percent.textContent = "0%";
  ui.bar.style.width = "0%";
  ui.now.textContent = "準備中";
  ui.stop.disabled = false;
  render();
  let retryWithForce = false;
  try {
    await flushSave();
    const preset = currentPreset();
    if (!V2_SUPPORTED_PRESET_CODECS.has(preset.videoCodec)) throw new Error("この形式には対応していません");
    // 形式は最初に 1 回だけ決め、全パートで同じにする (違うと再エンコードなしでつなげない)。
    const transport = await decideTransport(
      { preset, fastWebcodecs: view.bundle.export.fast !== false }, 1920, 1080, log,
    );
    const result = await runBundle({
      bundle: view.bundle,
      settings: {
        presetId: preset.id, presetOptions: defaultPresetOptions(preset), transport, audio: view.bundle.export.audio,
      },
      fresh, force,
      bpThresholdMB: view.globalConfig?.config?.videoExport?.bpThresholdMB,
      stage: ui.stage,
      onLog: log,
      shouldAbort: () => view.abort,
      onUpdate: (update) => {
        if (update.order) view.order = update.order;
        if (update.partKey) view.partStatus.set(update.partKey, { status: update.status, ratio: update.ratio || 0 });
        if (update.overall != null) {
          ui.percent.textContent = `${Math.floor(update.overall * 100)}%`;
          ui.bar.style.width = `${update.overall * 100}%`;
        }
        if (update.now) ui.now.textContent = update.now;
        if (update.partKey || update.order) renderItems();
      },
    });
    log(`完成: ${result.outputPath}`);
    ui.result.replaceChildren(
      el("strong", {}, "書き出しが終わりました"),
      el("span", {}, `${timeText(result.frames)}・${gb(result.bytes)}`),
      el("code", {}, result.outputPath),
    );
    ui.result.hidden = false;
    showToast("まとめ動画の書き出しが終わりました");
  } catch (err) {
    if (err.code === "CANCELLED") {
      log("中止しました", "warn");
      showToast("書き出しを中止しました");
    } else if (err.code === "LOW_SPACE") {
      retryWithForce = confirm(`${err.message}\n\nそれでも書き出しますか？`);
    } else {
      log(err.message, "err");
      ui.result.replaceChildren(
        el("strong", { class: "bundle-problem" }, "書き出しが止まりました"), el("span", {}, err.message),
      );
      ui.result.hidden = false;
    }
  } finally {
    view.running = false;
    await Promise.allSettled([refreshRunStatus(), loadSources()]);
    fillSettings();
    render();
  }
  if (retryWithForce) await start({ fresh, force: true });
}

function bindRun() {
  ui.start.addEventListener("click", () => start());
  ui.fresh.addEventListener("click", () => {
    if (confirm("描き終えたパートを捨てて、最初から書き出しますか？")) start({ fresh: true });
  });
  ui.stop.addEventListener("click", () => {
    view.abort = true;
    ui.stop.disabled = true;
    ui.now.textContent = "中止しています";
  });
  window.addEventListener("beforeunload", (event) => {
    if (!view.running && !saveTimer) return;
    event.preventDefault();
    event.returnValue = "";
  });
  // 編集画面や外付けの抜き差しから戻ってきたら、尺・未接続・空き容量を取り直す。
  window.addEventListener("focus", async () => {
    if (view.running || !view.bundle || ui.pick.open || ui.folder.open) return;
    try { await loadSources(); } catch { return; }
    if (view.running) return;
    fillSettings();
    render();
  });
}

async function init() {
  initTheme();
  bindDrag();
  bindSettings();
  bindPick();
  bindFolder();
  bindHeader();
  bindRun();
  const [, config, { bundles }] = await Promise.all([loadSources(), api("/api/global-config"), api("/api/bundles")]);
  view.globalConfig = config;
  view.presets = (config.videoPresets || []).filter((p) => !p.alpha && V2_SUPPORTED_PRESET_CODECS.has(p.videoCodec));
  const wanted = [new URLSearchParams(location.search).get("id"), localStorage.getItem(LAST_KEY)]
    .find((id) => bundles.some((b) => b.id === id)) || bundles[0]?.id;
  if (wanted) await openBundle(wanted);
  else await createAndOpen();
  const away = view.locations.filter((l) => !l.available).map((l) => l.name);
  if (away.length) showToast(`「${away.join("」「")}」が未接続のため、そこにあるまとめは表示していません`);
}

init().catch((err) => {
  console.error(err);
  showToast(`画面を開けませんでした: ${err.message}`, "error");
});
