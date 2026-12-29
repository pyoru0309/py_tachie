// ===========================================================================
// renderer/video-layer-time.js
//
// 動画レイヤー (videoLayers) の時間マッピング。
//
// scene の videoTrack 用 mapSceneSecToVideoSec とは別物。videoLayer は:
//   - シーン頭から連続再生する背景動画ではなく、startFrame で配置される短いクリップ
//   - 速度は speed 倍。loop なら trim 範囲を loopDurationFrame の長さまで繰り返す
//   - 長さを越えたら freeze + 非表示
//
// タイムライン上の長さはここの videoLayerSpanSec が唯一の定義。書き出しの音声側は
// app/export_video.py の video_layer_span_sec が同じ式を持つ。
//
// 呼び出し側は /api/video-duration から解決した videoDurationSec を必ず渡す。
// duration 未解決時は呼び出し側で skip (= state="inactive" として扱う) する。
// ===========================================================================

export const VIDEO_LAYER_SPEED_MIN = 0.25;
export const VIDEO_LAYER_SPEED_MAX = 4;

export function videoLayerSpeed(layer) {
  const v = Number(layer?.speed);
  if (!Number.isFinite(v) || v <= 0) return 1;
  return Math.min(VIDEO_LAYER_SPEED_MAX, Math.max(VIDEO_LAYER_SPEED_MIN, v));
}

// 素材を 1 回通したときの長さ segSec (素材の秒) から、タイムライン上の長さ (秒)。
export function videoLayerSpanSec(layer, segSec, fps = 24) {
  if (layer?.loop && Number(layer.loopDurationFrame) > 0) {
    return Number(layer.loopDurationFrame) / fps;
  }
  return Math.max(0, Number(segSec) || 0) / videoLayerSpeed(layer);
}

// 配置開始から localSec 秒後の、素材の使用範囲の先頭からの秒。
// iteration は何周目か (0 起点、loop でなければ常に 0)。
export function videoLayerSegmentPos(layer, localSec, segSec) {
  const pos = localSec * videoLayerSpeed(layer);
  if (!layer?.loop || !(segSec > 0)) return { pos, iteration: 0 };
  // 1e-6: ちょうど 1 周した瞬間が、浮動小数の誤差で前の周の末尾に落ちるのを防ぐ
  const total = pos + Math.max(0, Number(layer.loopOffsetSec) || 0) + 1e-6;
  const iteration = Math.floor(total / segSec);
  return { pos: Math.max(0, total - iteration * segSec - 1e-6), iteration };
}

/**
 * @param {object} layer videoLayer のスキーマ
 *   - startFrame: number  シーン頭からの配置フレーム (前シーンから張り出したものは負)
 *   - trimStartSec: number  動画ファイル内の使用開始秒
 *   - trimEndSec: number|null  使用終了秒 (null=ファイル末尾)
 *   - speed: number  再生速度の倍率
 *   - loop / loopDurationFrame / loopOffsetSec: 繰り返し・その長さ・頭出し (使用範囲の先頭からの秒)
 * @param {number} sceneSec 評価する scene 内通算秒
 * @param {number} fps PROJECT_FPS (24)
 * @param {number} videoDurationSec /api/video-duration で取得した素材の長さ
 * @returns {{ state: "inactive"|"active"|"ended", videoSec: number, localSec: number, spanSec: number, iteration: number }}
 *   - inactive: sceneSec が startFrame より前。video は pause、mesh.visible=false
 *   - active:   sceneSec が trim 範囲内。video.currentTime=videoSec
 *   - ended:    sceneSec が trim 範囲を越えた。video は trimEnd で freeze、mesh.visible=false
 *   - localSec: 配置開始 (startSec) からの経過秒。inactive のとき負、ended のとき >= spanSec
 *   - spanSec: タイムライン上のレイヤー長 (秒)
 */
export function mapVideoLayerSec(layer, sceneSec, fps, videoDurationSec) {
  const f = Number(fps) > 0 ? Number(fps) : 24;
  const dur = Number(videoDurationSec);
  const totalDuration = Number.isFinite(dur) && dur > 0 ? dur : 0;
  // ★ 負の startFrame を許す: 前のシーンから張り出した動画レイヤーは、
  //   張り出し先のシーンでは「シーン頭より前に始まった」ものとして渡される
  //   (scenario.js toDiskScenario の carryStraddling)。0 に丸めると素材の頭から
  //   再生し直してしまう。
  const startSec = (Number(layer?.startFrame) || 0) / f;
  const trimStart = Math.max(0, Number(layer?.trimStartSec) || 0);
  // 終端は trimEndSec があればそれ、無ければ素材末尾。両者を duration でクランプ。
  const rawTrimEnd = layer?.trimEndSec != null ? Number(layer.trimEndSec) : totalDuration;
  const trimEnd = totalDuration > 0
    ? Math.min(totalDuration, Math.max(trimStart, rawTrimEnd))
    : Math.max(trimStart, rawTrimEnd);
  const seg = Math.max(0, trimEnd - trimStart);
  const span = seg > 0 ? videoLayerSpanSec(layer, seg, f) : 0;
  const localSec = Number(sceneSec) - startSec;
  if (!Number.isFinite(localSec) || localSec < 0 || span <= 0) {
    return { state: "inactive", videoSec: trimStart, localSec: Number.isFinite(localSec) ? localSec : 0, spanSec: span, iteration: 0 };
  }
  if (localSec >= span) {
    // 末尾 frame で freeze、非表示
    return { state: "ended", videoSec: Math.max(0, trimEnd - 1e-3), localSec, spanSec: span, iteration: 0 };
  }
  const { pos, iteration } = videoLayerSegmentPos(layer, localSec, seg);
  return { state: "active", videoSec: trimStart + pos, localSec, spanSec: span, iteration };
}
