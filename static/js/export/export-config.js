// 書き出し設定の組み立て。編集画面の書き出しダイアログ (export.js / export-ui.js) と
// まとめ動画 (bundle/) の両方が使う。DOM には依存しない。
import { isWebcodecsH264Supported, probeH264Accel } from "./webcodecs-encoder.js";

// ---- v2 GL pipeline 経路で扱える preset の whitelist ----------------------
// v1 BUILTIN_VIDEO_PRESETS の videoCodec を v2 _build_ffmpeg_cmd_from_preset で
// 受けるためには、ffmpeg 側でその codec が利用可能 + GL 出力 (RGBA pipe) と
// 整合する必要がある。下記コーデックは preset 経由でそのまま使える。
// (FFV1 は preset から削除済。)
export const V2_SUPPORTED_PRESET_CODECS = new Set([
  "libx264",
  "libx265",
  "prores_ks",
  "png",
]);

export const ENCODER_PROFILE = {
  libx264: { crf: true, preset: true, maxrate: true, defaultCrf: 20 },
  libx265: { crf: true, preset: true, maxrate: true, defaultCrf: 22 },
};

export function presetEncoderInfo(preset) {
  const codec = String(preset?.videoCodec || "");
  return ENCODER_PROFILE[codec] || { crf: false, preset: false, maxrate: false };
}

export function readPresetVideoArg(preset, key) {
  const list = Array.isArray(preset?.videoArgs) ? preset.videoArgs : [];
  for (let i = 0; i < list.length - 1; i += 1) {
    if (list[i] === key) return String(list[i + 1] ?? "");
  }
  return "";
}

// preset.alternateEncoders から「デフォルト推奨 HW」を 1 つ選ぶ。
// 環境別の優先順 (NVIDIA / Apple / Intel / Linux) で available なものを採択。
// 全て unavailable なら "" (= ソフトウェアを既定) を返す。
const _HW_PREFER_ORDER = [
  "h264_nvenc", "h264_videotoolbox", "h264_qsv", "h264_vaapi",
  "hevc_nvenc", "hevc_videotoolbox",
];
export function pickDefaultHwEngine(alternates) {
  if (!Array.isArray(alternates)) return "";
  const availableById = new Map();
  for (const alt of alternates) {
    if (alt && alt.available !== false) {
      availableById.set(String(alt.id || ""), true);
    }
  }
  for (const id of _HW_PREFER_ORDER) {
    if (availableById.has(id)) return id;
  }
  // 優先順表に無い (= 将来追加 HW) も拾う
  for (const alt of alternates) {
    if (alt && alt.available !== false) return String(alt.id || "");
  }
  return "";
}

// ダイアログを開いたときの初期値と同じ presetOptions。
// まとめ動画のように細かい欄を出さない画面は、これをそのまま使う。
export function defaultPresetOptions(preset) {
  const options = {};
  const engine = pickDefaultHwEngine(preset?.alternateEncoders);
  if (engine) options.videoEncoder = engine;
  const info = presetEncoderInfo(preset);
  if (info.crf) options.crf = Number(readPresetVideoArg(preset, "-crf") || info.defaultCrf || 20);
  const speed = info.preset ? readPresetVideoArg(preset, "-preset") : "";
  if (speed) options.encoderPreset = speed;
  const maxrate = info.maxrate ? readPresetVideoArg(preset, "-maxrate") : "";
  if (maxrate) options.maxrate = maxrate;
  return options;
}

// WebCodecs 高速経路を使う transport を決める。H.264 mp4 preset かつ「高速書き出し」
// ON かつブラウザが H.264 エンコード対応のときだけ "webcodecs-h264"。それ以外
// (透過/ProRes/PNG, H.265, 非対応ブラウザ, トグル OFF) は従来の "rawrgba"。
// フォールバック理由は onLog に出して切り分けやすくする。
export async function decideTransport(formValues, width, height, onLog) {
  if (formValues.fastWebcodecs === false) {
    onLog("高速書き出し OFF: 従来方式 (生 RGBA) で書き出します");
    return "rawrgba";
  }
  const preset = formValues.preset || {};
  const isH264Mp4 =
    String(preset.videoCodec || "") === "libx264"
    && !preset.alpha
    && String(preset.extension || ".mp4").toLowerCase() === ".mp4";
  if (!isH264Mp4) {
    onLog("このプリセットは高速書き出し非対応 (H.264 mp4 以外): 従来方式で書き出します");
    return "rawrgba";
  }
  const supported = await isWebcodecsH264Supported(width, height);
  if (!supported) {
    onLog("このブラウザは WebCodecs H.264 エンコード非対応: 従来方式で書き出します");
    return "rawrgba";
  }
  // HW/SW 対応状況を診断ログに出す (Windows の encode 律速の原因切り分け用)。
  try {
    const accel = await probeH264Accel(width, height);
    onLog(`WebCodecs H.264 accel 対応: ${accel}`);
  } catch (_) { /* 診断は best-effort */ }
  return "webcodecs-h264";
}

// export-session に渡す設定 (出力は 1920x1080 固定)。
export function buildExportConfig({ presetId, presetOptions, fps, transport, bpThresholdMB }) {
  // 書き出し canvas の表示サイズはCSS、drawing buffer は 1920x1080 (HTML 属性)。
  // initRenderer が cooperate して setSize する。
  return {
    width: 1920,
    height: 1080,
    fps,
    // encoder は preset 経路でサーバ側に無視されるが、Pydantic Literal を通すため
    // デフォルト値を一応載せる (handshake validation を通す)。
    encoder: "h264_videotoolbox",
    // フレーム転送方式 ("rawrgba" or "webcodecs-h264")。webcodecs はサーバで
    // ffmpeg copy になり preset codec は無視される。
    transport,
    // 本線 UI では bg / videoTrack は常に描く (v1 互換)。alpha プリセットで GL 透過
    // を抜きたい場合はカット側の背景を外す。export-session 内の transparent フラグは
    // false 固定 (= layerData.background を消さない、hasVideoTrack を残す)。
    transparent: false,
    // 透過 codec で readback を高速化する PBO (WebGL2)。fallback は sync。
    // /v2-export 開発ページの既定 (= 完走実績ある組合せ) に合わせる。pbo3 は GPU 側
    // バッファ depth が深く writeback が後ろにずれる分、bpThresholdMB=0 と組むと
    // WS bufferedAmount が前進せず Chromium の送信キューに RGBA 8.29MB/frame が
    // 詰まり続け、長尺 (例: dj2 約 5500 frame) で 2000 frame 過ぎにタブが落ちる。
    readbackMode: "pbo2",
    vflipMode: "ffmpeg",
    // 全体設定から取得 (= 16/32/64 で速度を試せる)。default 16 は完走実績ある安全側。
    bpThresholdMB: Number(bpThresholdMB) >= 1 ? Math.min(1024, Number(bpThresholdMB)) : 16,
    includeVisualizer: true,
    // v1 互換: alpha プリセット (QT PNG / ProRes 4444) でも bg / videoTrack はそのまま描く。
    includeVideoTrack: true,
    leadInSec: 0,
    videoPresetId: presetId,
    presetOptions,
  };
}
