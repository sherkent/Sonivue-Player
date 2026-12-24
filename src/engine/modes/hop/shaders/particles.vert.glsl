attribute float aLife;
attribute float aSize;

uniform float uDpr;

varying float vLife;

void main() {
  vLife = aLife;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  // 按视距衰减点尺寸，远近粒子观感一致
  gl_PointSize = aSize * uDpr * (150.0 / max(0.1, -mv.z));
  gl_Position = projectionMatrix * mv;
}
