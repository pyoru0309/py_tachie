// =============================================================================
// timeline-waveform.js — タイムライン波形レーンの位置と表示倍率 (DOM 非依存)
// =============================================================================

import { bedScope, sceneSpans } from "./scenario.js";
import { PROJECT_FPS } from "./timecode.js";

// 無音に近い素材のノイズまで大きく見せないための上限。
const MAX_DISPLAY_GAIN = 10;

/**
 * BGM の波形を置くタイムライン上の範囲 (秒)。再生 (playback.js) と同じく、
 * 「シーンごと」ならシーンの先頭から、「プロジェクト通し」なら 0 秒から始まる。
 * 最後のシーンとプロジェクト通しは、カットを足す目安に曲の終わりまで見せるので
 * endSec = Infinity。途中のシーンは次のシーンの手前で切る。
 */
export function waveformPlacement(sceneId, scenario) {
  const whole = { startSec: 0, endSec: Infinity };
  if (bedScope(scenario).bgm === "project") return whole;
  const spans = sceneSpans(scenario);
  const index = spans.findIndex((span) => span.id === sceneId);
  if (index < 0) return whole;
  return {
    startSec: spans[index].startFrame / PROJECT_FPS,
    endSec: index === spans.length - 1 ? Infinity : spans[index].endFrame / PROJECT_FPS,
  };
}

/** トリム後の最大振幅がレーンいっぱいになる表示倍率。peaks は [min, max, ...]。 */
export function waveformDisplayGain(peaks, msResolution, trimStartSec) {
  let peak = 0;
  const first = Math.max(0, Math.floor((trimStartSec * 1000) / msResolution)) * 2;
  for (let i = first; i < peaks.length; i += 1) {
    const v = Math.abs(peaks[i]);
    if (v > peak) peak = v;
  }
  return peak > 0 ? Math.min(MAX_DISPLAY_GAIN, 1 / peak) : 1;
}
