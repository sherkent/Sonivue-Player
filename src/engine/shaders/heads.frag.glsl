uniform float uGlow;
uniform vec3 uCool;
uniform vec3 uWarm;

varying float vLine;
varying float vBeat;

void main(){
  vec2 c = gl_PointCoord - 0.5;
  float d = length(c);
  float core = smoothstep(0.16, 0.0, d);
  float halo = pow(max(0.0, 1.0 - d * 2.0), 2.2) * 0.6;

  vec3 col = mix(uCool, uWarm, vLine / 3.0);

  float a = (core * 1.8 + halo) * uGlow * (1.0 + vBeat * 0.8);
  gl_FragColor = vec4(col * a, a);
}
