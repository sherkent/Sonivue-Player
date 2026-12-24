precision mediump float;

uniform vec3 uCore;
uniform vec3 uRim;
uniform float uGlow;

varying vec3 vNormal;
varying vec3 vView;

void main() {
  // 菲涅尔边缘光伪造玻璃/能量球质感：中心偏暗、边缘发亮。
  // 不用环境贴图与折射 —— 那是 WebView2 集成显卡上最容易压垮帧率的做法。
  float f = 1.0 - max(dot(normalize(vNormal), normalize(vView)), 0.0);
  float rim = pow(f, 2.4);
  vec3 col = uCore * (0.26 + 0.24 * uGlow) + uRim * rim * (0.55 + 0.45 * uGlow);
  gl_FragColor = vec4(col, 0.88);
}
