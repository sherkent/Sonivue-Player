import * as THREE from 'three';
import quadVert from './shaders/quad.vert.glsl?raw';
import feedbackFrag from './shaders/feedback.frag.glsl?raw';
import brightFrag from './shaders/bright.frag.glsl?raw';
import blurFrag from './shaders/blur.frag.glsl?raw';
import compositeFrag from './shaders/composite.frag.glsl?raw';
import type { MusicParams, EngineSettings } from './types';

function makeRT(w: number, h: number, depth = false): THREE.WebGLRenderTarget {
  const rt = new THREE.WebGLRenderTarget(Math.max(2, w), Math.max(2, h), {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: depth,
    stencilBuffer: false,
  });
  rt.texture.generateMipmaps = false;
  return rt;
}

/**
 * 后处理的按模式参数。三套场景的深度与混合假设不同，共用一套固定参数时
 * 只能迁就其中一个：轨迹要克制的辉光，钢琴要霓虹感的厚光晕。
 */
export interface PostProfile {
  /** 亮部提取阈值：越低进入辉光的范围越广，光晕越厚 */
  bloomThreshold: number;
  /** 辉光强度倍率：只放大 bloom，不影响底色（合成 shader 里 base 与 bloom 分开相加） */
  glowScale: number;
  /** 是否允许屏幕余晖：离散音符场景开拖影只会把画面糊成一片，故强制关闭 */
  allowFeedback: boolean;
}

const BASE_PROFILE: PostProfile = { bloomThreshold: 0.30, glowScale: 1, allowFeedback: true };

/**
 * 后处理链：场景 → 反馈拖影(ping-pong) → 亮部提取 → 双向高斯 → 合成到屏幕
 * 每帧 6 个全屏 pass，几何体只有一个 quad，draw call 极少。
 */
export class PostChain {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  readonly sceneRT: THREE.WebGLRenderTarget;
  private prevRT: THREE.WebGLRenderTarget;
  private nextRT: THREE.WebGLRenderTarget;
  private brightRT: THREE.WebGLRenderTarget;
  private blurRT: THREE.WebGLRenderTarget;

  private feedbackMat: THREE.ShaderMaterial;
  private brightMat: THREE.ShaderMaterial;
  private blurMat: THREE.ShaderMaterial;
  private compositeMat: THREE.ShaderMaterial;

  private bloomW = 1;
  private bloomH = 1;
  private profile: PostProfile = BASE_PROFILE;

  constructor(renderer: THREE.WebGLRenderer, w: number, h: number) {
    this.renderer = renderer;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial());
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);

    this.feedbackMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: feedbackFrag,
      uniforms: {
        uScene: { value: null }, uPrev: { value: null },
        uTime: { value: 0 }, uDecay: { value: 0.93 }, uDt: { value: 0.016 },
        uBass: { value: 0 }, uBeat: { value: 0 }, uFlux: { value: 0 },
        uFeedback: { value: 1 },
      },
      depthTest: false, depthWrite: false,
    });
    this.brightMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: brightFrag,
      uniforms: { uTex: { value: null }, uThreshold: { value: 0.30 } },
      depthTest: false, depthWrite: false,
    });
    this.blurMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: blurFrag,
      uniforms: { uTex: { value: null }, uDir: { value: new THREE.Vector2(0.001, 0) } },
      depthTest: false, depthWrite: false,
    });
    this.compositeMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: compositeFrag,
      uniforms: {
        uBase: { value: null }, uBloom: { value: null },
        uGlow: { value: 1 }, uBloomOn: { value: 1 },
      },
      depthTest: false, depthWrite: false,
    });

    // 只有场景 RT 需要深度：三维场景模式要靠它做遮挡。轨迹模式的材质全部
    // depthTest/depthWrite:false，多一份深度附件对它们没有任何影响，所以这里常开，
    // 不按模式重建 RT（depthBuffer 是创建期属性，按模式切换只能维护两套目标）。
    this.sceneRT = makeRT(w, h, true);
    this.prevRT = makeRT(w, h);
    this.nextRT = makeRT(w, h);
    this.brightRT = makeRT(Math.max(2, w >> 1), Math.max(2, h >> 1));
    this.blurRT = makeRT(Math.max(2, w >> 1), Math.max(2, h >> 1));
    this.bloomW = this.brightRT.width;
    this.bloomH = this.brightRT.height;
  }

  setSize(w: number, h: number): void {
    const halfW = Math.max(2, Math.round(w / 2));
    const halfH = Math.max(2, Math.round(h / 2));
    this.sceneRT.setSize(w, h);
    this.prevRT.setSize(w, h);
    this.nextRT.setSize(w, h);
    this.brightRT.setSize(halfW, halfH);
    this.blurRT.setSize(halfW, halfH);
    this.bloomW = halfW;
    this.bloomH = halfH;
  }

  private run(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quad.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.scene, this.camera);
  }

  /** 切换可视化模式时调用：只换参数，不重建 RT */
  setProfile(p: PostProfile): void { this.profile = p; }

  render(p: MusicParams, s: EngineSettings): void {
    // 屏幕余晖默认关：轨迹本身是持久几何，不需要临时拖影；关掉时直接跳过该 pass
    const useFeedback = s.feedback && this.profile.allowFeedback;
    let base: THREE.Texture = this.sceneRT.texture;
    if (useFeedback) {
      const f = this.feedbackMat.uniforms;
      f.uScene.value = this.sceneRT.texture;
      f.uPrev.value = this.prevRT.texture;
      f.uTime.value = p.time;
      f.uDt.value = p.dt;
      f.uDecay.value = 0.90;
      f.uBass.value = p.bass * s.sensitivity;
      f.uBeat.value = p.beat * s.sensitivity;
      f.uFlux.value = p.flux * s.sensitivity;
      f.uFeedback.value = 1;
      this.run(this.feedbackMat, this.nextRT);
      base = this.nextRT.texture;
    }

    // 亮部提取（关 Bloom 时直接跳过模糊，合成里乘 0）
    this.brightMat.uniforms.uTex.value = base;
    this.brightMat.uniforms.uThreshold.value = this.profile.bloomThreshold;
    if (s.bloom) {
      this.run(this.brightMat, this.brightRT);
      this.blurMat.uniforms.uTex.value = this.brightRT.texture;
      (this.blurMat.uniforms.uDir.value as THREE.Vector2).set(1 / this.bloomW, 0);
      this.run(this.blurMat, this.blurRT);
      this.blurMat.uniforms.uTex.value = this.blurRT.texture;
      (this.blurMat.uniforms.uDir.value as THREE.Vector2).set(0, 1 / this.bloomH);
      this.run(this.blurMat, this.brightRT);
    }

    // 合成到屏幕
    const c = this.compositeMat.uniforms;
    c.uBase.value = base;
    c.uBloom.value = this.brightRT.texture;
    c.uGlow.value = s.glow * this.profile.glowScale;
    c.uBloomOn.value = s.bloom ? 1 : 0;
    this.run(this.compositeMat, null);

    if (useFeedback) {
      const tmp = this.prevRT;
      this.prevRT = this.nextRT;
      this.nextRT = tmp;
    }
  }

  dispose(): void {
    [this.sceneRT, this.prevRT, this.nextRT, this.brightRT, this.blurRT].forEach((rt) => rt.dispose());
    this.quad.geometry.dispose();
    [this.feedbackMat, this.brightMat, this.blurMat, this.compositeMat].forEach((m) => m.dispose());
  }
}
