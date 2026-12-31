// まとめ動画の書き出しの進行役: パートを順に iframe で描き、最後に 1 本へつなぐ。
import { api, bundleUrl } from "./api.js";

const MAX_EDIT_RETRIES = 2;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

class Cancelled extends Error {
  constructor() { super("中止しました"); this.code = "CANCELLED"; }
}

async function openPartFrame(stage) {
  const frame = document.createElement("iframe");
  frame.title = "いま描いている絵";
  frame.src = "/bundle-part";
  const ready = new Promise((resolve, reject) => {
    frame.addEventListener("load", () => {
      const win = frame.contentWindow;
      if (win.renderBundlePart) { resolve(); return; }
      win.addEventListener("bundle-part-ready", () => resolve(), { once: true });
      setTimeout(() => reject(new Error("描画の準備ができませんでした")), 30_000);
    }, { once: true });
  });
  stage.replaceChildren(frame);
  await ready;
  return frame;
}

// サーバの裏の処理 (音声作成 / 連結) が終わるまで待つ。
async function waitJob(bundleId, shouldAbort, onProgress) {
  let asked = false;
  for (;;) {
    if (shouldAbort() && !asked) {
      asked = true;
      await api(bundleUrl(bundleId, "/cancel"), { method: "POST" });
    }
    const { job } = await api(bundleUrl(bundleId, "/run"));
    if (!job) throw new Error("処理の状態が分からなくなりました。もう一度書き出してください");
    if (job.state === "done") return job.result;
    if (job.state === "error") throw Object.assign(new Error(job.error.message), { code: job.error.code });
    onProgress(job.progress);
    await wait(400);
  }
}

/**
 * @param {Object} o
 * @param {Object} o.bundle
 * @param {Object} o.settings   presetId / presetOptions / transport / audio
 * @param {(e: Object) => void} o.onUpdate  { partKey, status, ratio } / { overall, now }
 */
export async function runBundle({
  bundle, settings, fresh, force, bpThresholdMB, stage, onUpdate, onLog, shouldAbort,
}) {
  const run = await api(bundleUrl(bundle.id, "/run"), { method: "POST", body: { settings, fresh, force } });
  const keys = [...new Set(run.order)];
  const runUrl = bundleUrl(bundle.id, `/run/${run.runId}`);
  const frames = Object.fromEntries(keys.map((key) => [key, run.parts[key].frames]));
  let finished = 0;
  // 連結は描画よりずっと短いので、全体の最後の 3% に割り当てる。
  const overall = (partial = 0) => {
    const all = keys.reduce((sum, key) => sum + frames[key], 0) || 1;
    onUpdate({ overall: Math.min(0.97, ((finished + partial) / all) * 0.97) });
  };
  onUpdate({ order: run.order });
  for (const key of keys) onUpdate({ partKey: key, status: run.parts[key].done ? "done" : "wait" });

  try {
    for (const [index, key] of keys.entries()) {
      if (run.parts[key].done) {
        finished += frames[key];
        onLog(`${run.parts[key].projectId}: 前回のパートを使います`);
        overall();
        continue;
      }
      for (let attempt = 0; ; attempt += 1) {
        if (shouldAbort()) throw new Cancelled();
        const part = await api(`${runUrl}/parts/${key}/begin`, { method: "POST" });
        frames[key] = part.frames;
        onLog(`${part.projectId}: 描画開始 (${part.frames} フレーム)`);
        onUpdate({ partKey: key, status: "render", ratio: 0, now: `${index + 1} / ${keys.length} 本目を描画中` });
        const frame = await openPartFrame(stage);
        const result = await frame.contentWindow.renderBundlePart({
          projectId: part.projectId,
          outputPath: part.outputPath,
          settings: run.settings,
          bpThresholdMB,
          onLog: (line, kind) => onLog(`${part.projectId}: ${line}`, kind),
          onProgress: (p) => {
            const ratio = p.totalFrames ? p.framesSent / p.totalFrames : 0;
            onUpdate({ partKey: key, status: "render", ratio });
            overall(ratio * frames[key]);
          },
          shouldAbort,
        });
        frame.remove(); // 書体・画像・GPU のキャッシュごと捨てる
        if (shouldAbort()) throw new Cancelled();
        if (result.ffmpegRc !== 0) {
          throw new Error(`「${part.projectId}」の映像を書き出せませんでした: ${result.stderr || "ffmpeg が応答しません"}`);
        }
        onLog(`${part.projectId}: 描画 ${result.elapsedSec.toFixed(1)} 秒`);
        onUpdate({ partKey: key, status: "audio", now: "音声を作成中" });
        await api(`${runUrl}/parts/${key}/finish`, { method: "POST" });
        const checked = await waitJob(bundle.id, shouldAbort, () => {});
        if (!checked.changed) break;
        if (attempt >= MAX_EDIT_RETRIES) {
          throw new Error(`「${part.projectId}」が書き出し中に編集され続けています。編集を終えてから、続きから書き出してください`);
        }
        onLog(`${part.projectId}: 描画中に編集されたので描き直します`, "warn");
      }
      finished += frames[key];
      onUpdate({ partKey: key, status: "done" });
      overall();
    }
    onUpdate({ now: "1 本につないでいます" });
    await api(`${runUrl}/concat`, { method: "POST" });
    return await waitJob(bundle.id, shouldAbort, (p) => onUpdate({ overall: 0.97 + p * 0.03 }));
  } finally {
    stage.replaceChildren();
  }
}
