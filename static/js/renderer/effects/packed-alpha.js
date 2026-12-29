// ===========================================================================
// renderer/effects/packed-alpha.js
//
// 透過つき動画 `<name>.fixed.alpha.mp4` の表示。上半分 = 色 (アルファ乗算済み) /
// 下半分 = アルファ の 1 本の H.264 を、描画時に 1 枚の透過画像へ戻す。
// 作る側と、この形にしている理由は app/video_compat.py。
// ===========================================================================

export function isPackedAlphaSrc(src) {
  return /\.alpha\.mp4$/i.test(String(src || ""));
}

// MeshBasicMaterial の map 読み取りだけを差し替える (opacity / 色空間 / 合成はそのまま)。
// texture.offset / repeat は「色の半分」の中の座標として効く。
const MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec2 paTexel = 1.0 / vec2( textureSize( map, 0 ) );
  // 半分の境目で色とアルファが補間で混ざらないよう 1 texel 内側に留める。
  float paY = clamp( vMapUv.y * 0.5, paTexel.y, 0.5 - paTexel.y );
  vec3 paColor = texture2D( map, vec2( vMapUv.x, paY ) ).rgb;
  vec3 paMatte = texture2D( map, vec2( vMapUv.x, paY + 0.5 ) ).rgb;
  #ifndef DECODE_VIDEO_TEXTURE
    // sampler が linear に直した値を、動画に入っている元の値 (sRGB) へ戻す。
    paColor = paEncode( paColor );
    paMatte = paEncode( paMatte );
  #endif
  // 圧縮ノイズで「完全に透明 / 不透明」がわずかにずれるのを吸収する。
  float paAlpha = clamp( ( paMatte.g - 0.012 ) / 0.976, 0.0, 1.0 );
  vec3 paStraight = paAlpha > 0.0 ? min( paColor / paAlpha, vec3( 1.0 ) ) : vec3( 0.0 );
  diffuseColor *= vec4( paDecode( paStraight ), paAlpha );
#endif
`;

const FUNCTIONS = /* glsl */ `
vec3 paEncode( vec3 c ) {
  return mix( pow( c, vec3( 0.41666 ) ) * 1.055 - vec3( 0.055 ), c * 12.92, vec3( lessThanEqual( c, vec3( 0.0031308 ) ) ) );
}
vec3 paDecode( vec3 c ) {
  return mix( pow( c * 0.9478672986 + vec3( 0.0521327014 ), vec3( 2.4 ) ), c * 0.0773993808, vec3( lessThanEqual( c, vec3( 0.04045 ) ) ) );
}
void main() {`;

export function applyPackedAlpha(material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", FUNCTIONS)
      .replace("#include <map_fragment>", MAP_FRAGMENT);
  };
  material.customProgramCacheKey = () => "packed-alpha";
}
