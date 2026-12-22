uniform float uGlow;
uniform vec3 uCool;
uniform vec3 uWarm;

varying float vSeed;
varying float vEnergy;

void main(){
  float d = length(gl_PointCoord - vec2(0.5));
  float a = smoothstep(0.5, 0.0, d);
  a *= a;
  vec3 col = mix(uCool, uWarm, step(0.86, vSeed));
  gl_FragColor = vec4(col * a * (0.16 + vEnergy * 0.42) * uGlow, a);
}
