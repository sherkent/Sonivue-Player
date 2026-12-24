precision mediump float;

uniform vec3 uCool;
uniform vec3 uWarm;

varying float vLife;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d);
  if (r > 0.5) discard;
  // 逐粒寿命控制「逐渐消散」而不是整批突然消失
  float a = smoothstep(0.5, 0.04, r) * clamp(vLife, 0.0, 1.0);
  gl_FragColor = vec4(mix(uWarm, uCool, vLife), a * 0.85);
}
