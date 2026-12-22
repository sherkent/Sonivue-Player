uniform sampler2D uBase;
uniform sampler2D uBloom;
uniform float uGlow;
uniform float uBloomOn;
varying vec2 vUv;

void main(){
  vec3 base = texture2D(uBase, vUv).rgb;
  vec3 bl = texture2D(uBloom, vUv).rgb * uBloomOn;
  vec3 col = base + bl * (0.85 + uGlow * 0.9);

  float r = length(vUv - 0.5);
  col *= 1.0 - smoothstep(0.35, 0.85, r) * 0.35;
  col = col / (col + vec3(0.85)) * 1.85;
  gl_FragColor = vec4(col, 1.0);
}
