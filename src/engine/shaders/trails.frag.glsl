uniform float uGlow;
uniform float uBeat;
uniform float uCentroid;
uniform vec3 uCool;
uniform vec3 uWarm;

varying float vSide;
varying float vEnergy;
varying float vLine;
varying float vPulse;

void main(){
  float edge = pow(max(0.0, 1.0 - abs(vSide)), 1.5);
  vec3 col = mix(uCool, uWarm, clamp(vLine / 3.0 + uCentroid * 0.10, 0.0, 1.0));

  // 特效：沿轨迹跑的能量脉冲与节拍闪亮；没有任何沿长度的衰减，
  // 可见范围完全由摄影机视锥决定
  float pulse = pow(vPulse, 3.0);
  col = mix(col, vec3(1.0), pulse * (0.16 + uBeat * 0.32));
  float a = edge * (0.42 + vEnergy * 0.85) * (0.85 + pulse * (0.35 + uBeat * 0.50)) * uGlow;
  gl_FragColor = vec4(col * a, a);
}
