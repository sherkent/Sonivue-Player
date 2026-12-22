uniform sampler2D uTex;
uniform vec2 uDir;
varying vec2 vUv;

void main(){
  vec3 sum = texture2D(uTex, vUv).rgb * 0.227027;
  sum += (texture2D(uTex, vUv + uDir * 1.3846).rgb + texture2D(uTex, vUv - uDir * 1.3846).rgb) * 0.316216;
  sum += (texture2D(uTex, vUv + uDir * 3.2307).rgb + texture2D(uTex, vUv - uDir * 3.2307).rgb) * 0.070270;
  gl_FragColor = vec4(sum, 1.0);
}
