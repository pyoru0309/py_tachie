// =============================================================================
// bgm-fade.js — BGM のフェードイン / フェードアウトの音量計算 (プレビュー用。DOM 非依存)
//
// 書き出し (app/export_video.py `_build_audio_amix_segments` の afade) と同じ形にする:
//   - フェードは「ベッド」(BGM がシーンごと = そのシーン、プロジェクト通し = プロジェクト
//     全体) の頭と終わりに掛かる。曲の終わりやループの継ぎ目には掛けない。
//   - 直線。頭と終わりが重なるときは掛け合わせる。
// =============================================================================

import { bedScope, sceneSpans, projectLengthSec } from "./scenario.js";
import { PROJECT_FPS } from "./timecode.js";

/** ベッドの長さ (秒)。書き出しと同じく、最後はテロップのはみ出し分まで含める。 */
export function bgmBedLengthSec(sceneId, scenario) {
  const spans = sceneSpans(scenario);
  if (spans.length === 0) return 0;
  const last = spans[spans.length - 1];
  const projectEndSec = projectLengthSec(scenario);
  if (bedScope(scenario).bgm === "project") return projectEndSec;
  const span = spans.find((s) => s.id === sceneId) || last;
  if (span === last) return projectEndSec - span.startFrame / PROJECT_FPS;
  return (span.endFrame - span.startFrame) / PROJECT_FPS;
}

/** ベッド先頭から sec 秒の時点の音量係数 (0〜1)。 */
export function bgmFadeGain(track, sec, lengthSec) {
  const fadeIn = Math.max(0, Number(track?.fadeInSec) || 0);
  const fadeOut = Math.max(0, Number(track?.fadeOutSec) || 0);
  let gain = 1;
  if (fadeIn > 0) gain *= Math.min(1, Math.max(0, sec / fadeIn));
  if (fadeOut > 0) {
    const start = Math.max(0, lengthSec - fadeOut);
    gain *= Math.min(1, Math.max(0, 1 - (sec - start) / fadeOut));
  }
  return gain;
}
