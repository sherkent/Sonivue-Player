uniform sampler2D uScene;
uniform sampler2D uPrev;
uniform float uTime;
uniform float uDecay;
uniform float uBass;
uniform float uBeat;
uniform float uFlux;
uniform float uFeedback;
uniform float uDt;
varying vec2 vUv;

void main(){
  // 按 60FPS 归一：低帧率下拖影不会无限累积成噪点
  float step60 = clamp(uDt * 60.0, 0.25, 3.0);
  vec2 c = vUv - 0.5;
  float rot = (sin(uTime * 0.25) * 0.0018 + uFlux * 0.005) * step60;
  float s = sin(rot), co = cos(rot);
  vec2 r = vec2(c.x * co - c.y * s, c.x * s + c.y * co);
  float zoom = 1.0 - (0.0008 + uBass * 0.0022 + uBeat * 0.0025) * step60;
  vec2 puv = r * zoom + 0.5;

  vec3 prev = vec3(0.0);
  if (uFeedback > 0.5) {
    // 低频越强，衰减越快：鼓点会「清屏」，拖影不会堆满画面
    float decay = pow(clamp(uDecay - uBass * 0.08 - uBeat * 0.02 - uFlux * 0.03, 0.5, 0.995), step60);
    vec2 chroma = vec2(0.00004 + uBeat * 0.00012, 0.0);
    prev = texture2D(uPrev, puv).rgb;
    prev.r = texture2D(uPrev, puv + chroma).r;
    prev.b = texture2D(uPrev, puv - chroma).b;
    prev *= decay;
  }
  vec3 cur = texture2D(uScene, vUv).rgb;
  gl_FragColor = vec4(max(prev, cur), 1.0);
}
