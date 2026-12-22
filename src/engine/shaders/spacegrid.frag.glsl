uniform vec3 uCamPos;
uniform float uBass;
uniform float uFlux;
uniform float uBeat;
uniform vec3 uCool;
uniform vec3 uWarm;

varying vec3 vWorld;

void main(){
  // 世界坐标网格：相机前进时网格向后流动，是「跟随前行」的空间参照
  vec2 q = abs(fract(vWorld.xz / 6.0) - 0.5);
  float d = min(q.x, q.y);
  float line = smoothstep(0.44, 0.5, d);

  float dist = length(vWorld - uCamPos);
  float far = 1.0 - smoothstep(28.0, 100.0, dist);

  vec3 col = mix(uCool, uWarm, uBass * 0.45);
  float a = line * far * (0.13 + uBass * 0.16 + uFlux * 0.06 + uBeat * 0.09);
  gl_FragColor = vec4(col * a, a);
}
