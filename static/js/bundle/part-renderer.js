// まとめ動画の描画側 (bundle-part.html の iframe 内で動く)。
// 1 プロジェクトを既存の「プロジェクト全体の書き出し」で描き、映像だけを送る。
// 開いているプロジェクトは切り替えず、すべて projectId 指定で読む。
import { state } from "/static/js/state.js";
import { attachScenarioCutsAlias, toDiskScenario } from "/static/js/scenario.js";
import { buildExportConfig } from "/static/js/export/export-config.js";
import { runProjectExportSession } from "/static/js/export/export-session.js";

// index.html の Web フォント。文字範囲ごとに分割配信され、使われて初めて読み込まれるので、
// 新しい iframe では 1 枚目が代替書体になりうる。使う文字を先に読み込んでおく。
const WEB_FONTS = {
  "LINE Seed JP": [400, 700, 800],
  "Noto Sans JP": [300, 400, 500, 700, 900],
  Inter: [400, 700],
};
const WEB_FONT_TIMEOUT_MS = 15_000;

async function preloadWebFonts(scenario, onLog) {
  const chars = Array.from(new Set(JSON.stringify(scenario) + "0123456789:.%")).join("");
  const jobs = Object.entries(WEB_FONTS).flatMap(([family, weights]) =>
    weights.map((weight) => document.fonts.load(`${weight} 40px "${family}"`, chars)));
  let timer = 0;
  const timedOut = await Promise.race([
    Promise.allSettled(jobs).then(() => false),
    new Promise((resolve) => { timer = setTimeout(() => resolve(true), WEB_FONT_TIMEOUT_MS); }),
  ]);
  clearTimeout(timer);
  if (timedOut) onLog("Web フォントの読み込みが終わらないため、このまま続けます", "warn");
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

window.renderBundlePart = async function renderBundlePart({
  projectId, outputPath, settings, bpThresholdMB, onLog, onProgress, shouldAbort,
}) {
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  // 描画コードが参照する「いまのプロジェクト」。この iframe の中だけの state。
  state.activeProjectId = projectId;
  state.scenario = attachScenarioCutsAlias(await fetchJson(`${base}/scenario`));
  await preloadWebFonts(state.scenario, onLog);
  const result = await runProjectExportSession({
    canvas: document.getElementById("partCanvas"),
    scenario: toDiskScenario(state.scenario, { resolveTransitions: true, carryStraddling: true }),
    projectId,
    exportConfig: {
      ...buildExportConfig({
        presetId: settings.presetId,
        presetOptions: settings.presetOptions,
        fps: 24,
        transport: settings.transport,
        bpThresholdMB,
      }),
      outputPath,
    },
    onLog, onProgress, shouldAbort,
  });
  return {
    ffmpegRc: result.done ? result.done.ffmpegRc : null,
    stderr: result.done?.ffmpegStderrTail || "",
    framesRendered: result.framesRendered,
    elapsedSec: result.elapsedSec,
  };
};
window.dispatchEvent(new Event("bundle-part-ready"));
