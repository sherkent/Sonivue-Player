attribute float aSeed;

uniform vec3 uCamPos;
uniform float uR;
uniform float uDpr;
uniform float uBass;
uniform float uBeat;

varying float vSeed;
varying float vEnergy;

void main(){
  // 星点在相机周围做周期平铺：世界坐标固定，相机前进时最近星点掠过 → 视差
  vec3 rel = position - uCamPos;
  rel = mod(rel + uR, 2.0 * uR) - uR;
  vec3 world = uCamPos + rel;
  vec4 mv = viewMatrix * vec4(world, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = clamp((0.9 + aSeed * 2.0 + uBass * 1.2) * uDpr * 34.0 / max(1.0, -mv.z), 1.0, 9.0);
  vSeed = aSeed;
  vEnergy = 0.25 + uBeat * 0.55 + uBass * 0.30;
}
