attribute float aLine;

uniform float uDpr;
uniform float uBeat;
uniform float uBass;
uniform float uGlow;

varying float vLine;
varying float vBeat;

void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  // 透视缩放：远处的头点自然变小，而不是恒定的屏幕像素
  gl_PointSize = clamp((220.0 + uBeat * 90.0 + uBass * 40.0) * uDpr * (0.85 + uGlow * 0.15)
    / max(1.0, -mv.z), 4.0, 64.0);
  vLine = aLine;
  vBeat = uBeat;
}
