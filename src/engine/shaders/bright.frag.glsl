uniform sampler2D uTex;
uniform float uThreshold;
varying vec2 vUv;

void main(){
  vec3 c = texture2D(uTex, vUv).rgb;
  float l = max(max(c.r, c.g), c.b);
  float k = max(0.0, l - uThreshold) / max(0.0001, 1.0 - uThreshold);
  gl_FragColor = vec4(c * k * k, 1.0);
}
