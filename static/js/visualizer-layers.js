// =============================================================================
// visualizer-layers.js
//
// ビジュアライザの重ねがけ (1 シーンに複数枚) のデータ操作。純関数だけ (DOM / state 非依存)。
//
// データ形: `visualizer` 自身が 1 枚目、2 枚目以降は `visualizer.extraLayers[]` に同じ形で入る。
//   { enabled, pluginKey, audioTrackId, layer, params, extraLayers?: [{ enabled, pluginKey, … }] }
// 1 枚だけのときは extraLayers を持たない (= 従来のデータと完全に同じ形)。bedScope / undo /
// scene-bundle の sceneOverride / token は `visualizer` を丸ごと扱うので、追加対応が要らない。
//
// 重なり順: 「重なり位置」(layer) が同じもの同士は、並びの後ろほど手前。
// サーバ側の対: app/scenario.py `_normalize_scene_visualizer` / `visualizer_layer_specs`。
// =============================================================================

export const MAX_VISUALIZER_LAYERS = 8;
const FIELDS = ["enabled", "pluginKey", "audioTrackId", "layer", "params"];

export function emptyVisualizerLayer() {
  return { enabled: false, pluginKey: "", audioTrackId: "", layer: "above_bg", params: {} };
}

/** 1 枚目から順に、実体への参照の配列を返す (書き換えるとそのまま反映される)。 */
export function visualizerLayers(viz) {
  if (!viz || typeof viz !== "object") return [];
  const extra = Array.isArray(viz.extraLayers) ? viz.extraLayers : [];
  return [viz, ...extra.filter((l) => l && typeof l === "object")];
}

export function anyVisualizerEnabled(viz) {
  return visualizerLayers(viz).some((l) => !!l.enabled);
}

/**
 * BGM を音源にしている有効な 1 枚があるか。音源は audioTrackId だけで決まる (空 =
 * 「音源なし」なら、どのプラグインでも BGM は解析されない)。
 * サーバ側の対: app/scenario.py `visualizer_uses_bgm`。
 */
export function visualizerUsesBgm(viz) {
  return visualizerLayers(viz).some((l) => !!l.enabled && !!String(l.audioTrackId || "").trim());
}

/** layers (1 枚目から順) を viz へ書き戻す。viz オブジェクト自体は差し替えない。 */
export function writeVisualizerLayers(viz, layers) {
  const plain = (layers.length ? layers : [emptyVisualizerLayer()])
    .slice(0, MAX_VISUALIZER_LAYERS)
    .map((layer) => {
      const out = emptyVisualizerLayer();
      for (const key of FIELDS) if (layer[key] !== undefined) out[key] = layer[key];
      return out;
    });
  Object.assign(viz, plain[0]);
  if (plain.length > 1) viz.extraLayers = plain.slice(1);
  else delete viz.extraLayers;
  return viz;
}

/** index の直後に追加する。duplicate なら index の複製。追加した位置を返す (上限なら -1)。 */
export function addVisualizerLayer(viz, { duplicateOf = null } = {}) {
  const layers = visualizerLayers(viz);
  if (layers.length >= MAX_VISUALIZER_LAYERS) return -1;
  const at = duplicateOf != null ? duplicateOf + 1 : layers.length;
  const source = duplicateOf != null ? layers[duplicateOf] : null;
  const created = source
    ? { ...source, params: JSON.parse(JSON.stringify(source.params || {})) }
    : { ...emptyVisualizerLayer(), enabled: true };
  layers.splice(at, 0, created);
  writeVisualizerLayers(viz, layers);
  return at;
}

/** 削除後に選ぶべき位置を返す。最後の 1 枚を消すと空の 1 枚目に戻る。 */
export function removeVisualizerLayer(viz, index) {
  const layers = visualizerLayers(viz);
  layers.splice(index, 1);
  writeVisualizerLayers(viz, layers);
  return Math.max(0, Math.min(index, layers.length - 1));
}

/** delta (+1 = 手前 / -1 = 奥) だけ動かし、動かした後の位置を返す。 */
export function moveVisualizerLayer(viz, index, delta) {
  const layers = visualizerLayers(viz);
  const to = index + delta;
  if (index < 0 || index >= layers.length || to < 0 || to >= layers.length) return index;
  const [moved] = layers.splice(index, 1);
  layers.splice(to, 0, moved);
  writeVisualizerLayers(viz, layers);
  return to;
}
