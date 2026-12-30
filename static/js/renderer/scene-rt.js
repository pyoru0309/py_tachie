// =============================================================================
// renderer/scene-rt.js
//
// シーンを「canvas に描いたときと同じ色」で焼くための RenderTarget。
// トランジションの合成・前後カットの最終コマの保持に使う。
//
// ★ texture.colorSpace = SRGB だけの RenderTarget を使わないこと。three.js はそれを
//   GL の SRGB8_ALPHA8 で作り、GL は半透明の合成を linear 空間で行う。canvas は
//   sRGB の値のまま合成するので、光・透過動画の縁・影など半透明の部分だけ明るさが変わる
//   (クロスフェード中だけ淡い光が浮き、終わった瞬間に消える)。
//
// isXRRenderTarget は three.js が「canvas と同じ出力変換を行い、RGBA8 に書く」ための
// 目印で、これにより合成が canvas と同じになる。中身は sRGB の値なので、読む側は
// SAMPLE_ENCODED_GLSL の sampleEncoded() で linear に直して使う。
// =============================================================================
import * as THREE from "three";

export function createSceneRenderTarget(width, height) {
  const rt = new THREE.WebGLRenderTarget(width, height, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
  });
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  rt.isXRRenderTarget = true;
  rt.texture.userData = { srgbEncoded: true };
  return rt;
}

// 中身が sRGB の値のままのテクスチャか (false なら GL が読むときに linear へ直す)。
export function isEncodedTexture(texture) {
  return !!texture?.userData?.srgbEncoded;
}

export const SAMPLE_ENCODED_GLSL = /* glsl */ `
  vec4 sampleEncoded(sampler2D tex, vec2 uv) {
    vec4 c = texture2D(tex, uv);
    vec3 hi = pow(c.rgb * 0.9478672986 + vec3(0.0521327014), vec3(2.4));
    return vec4(mix(hi, c.rgb * 0.0773993808, vec3(lessThanEqual(c.rgb, vec3(0.04045)))), c.a);
  }
`;
