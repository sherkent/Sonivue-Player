import * as THREE from 'three';
import quadVert from './shaders/quad.vert.glsl?raw';
import backgroundFrag from './shaders/background.frag.glsl?raw';
import { TrailStream } from './TrailStream';
import { SpaceField } from './SpaceField';
import { CameraRig } from './CameraRig';
import { PostChain } from './PostChain';
import {
  DEFAULT_SETTINGS, QUALITY_LEVELS,
  type EngineSettings, type MusicParams, type ShaderPalette,
} from './types';

export class VisualEngine {
  readonly renderer: THREE.WebGLRenderer;
  readonly settings: EngineSettings = { ...DEFAULT_SETTINGS };
  readonly rig: CameraRig;
  readonly trails: TrailStream;
  onStats?: (fps: number, quality: string) => void;
  /** 帧时间吃紧或软件渲染时通知 UI 关掉毛玻璃，避免合成开销压垮 WebGL 帧 */
  onLowFx?: (low: boolean) => void;
  readonly softwareRenderer: boolean;

  private scene = new THREE.Scene();
  private backgroundMat: THREE.ShaderMaterial;
  private space: SpaceField;
  private post: PostChain;

  private width = 1;
  private height = 1;
  private qIndex = QUALITY_LEVELS.length - 1;
  private emaMs = 16.7;
  private frames = 0;
  private lastQualityChangeFrame = -1000;
  private lowFx = false;

  constructor(canvas: HTMLCanvasElement) {
    // ?capture=1 只用于无头浏览器取证：保留绘制缓冲，便于 toDataURL 导出 GPU 帧
    const capture = typeof location !== 'undefined' && new URLSearchParams(location.search).has('capture');
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: false, alpha: false, stencil: false, depth: false,
      powerPreference: 'high-performance', preserveDrawingBuffer: capture,
    });
    this.renderer.setClearColor(0x0b0f12, 1);
    const gl = this.renderer.getContext();
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const gpuName = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '';
    // WARP / Basic Render Driver 是 Windows 在无独显或驱动受限时回退的软件光栅化器
    this.softwareRenderer = /llvmpipe|swiftshader|software|softpipe|mesa offscreen|basic render driver|warp/i.test(gpuName);
    this.lowFx = this.softwareRenderer;

    this.width = Math.max(2, window.innerWidth);
    this.height = Math.max(2, window.innerHeight);
    this.rig = new CameraRig(this.width / this.height);

    this.backgroundMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: backgroundFrag,
      uniforms: {
        uBass: { value: 0 }, uBeat: { value: 0 },
        uFlux: { value: 0 }, uCentroid: { value: 0 },
        uBase: { value: new THREE.Vector3(0.043, 0.059, 0.071) },
        uHaloCool: { value: new THREE.Vector3(0.20, 0.72, 0.62) },
        uHaloWarm: { value: new THREE.Vector3(0.72, 0.58, 0.32) },
      },
      depthTest: false, depthWrite: false,
    });
    const bg = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.backgroundMat);
    bg.frustumCulled = false;
    bg.renderOrder = -10;
    this.scene.add(bg);

    this.space = new SpaceField();
    this.trails = new TrailStream();
    this.scene.add(this.space.group, this.trails.group);

    const q = QUALITY_LEVELS[this.qIndex];
    const rw = Math.round(this.width * q.dpr * q.rtScale);
    const rh = Math.round(this.height * q.dpr * q.rtScale);
    this.post = new PostChain(this.renderer, rw, rh);
    this.applyQuality();

    window.addEventListener('resize', () => {
      this.width = Math.max(2, window.innerWidth);
      this.height = Math.max(2, window.innerHeight);
      this.rig.setAspect(this.width / this.height);
      this.applyQuality();
    });
    this.watchDpr();
  }

  /** 显示器像素比：Windows 上 125% / 150% 缩放很常见，跨屏拖动时还会变 */
  private screenDpr(): number {
    return Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  }

  /**
   * 跨显示器拖动会改 devicePixelRatio，但不一定触发 resize；
   * 监听像素比变化并重建 render target，否则画面会被拉伸糊掉。
   */
  private watchDpr(): void {
    const mql = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    mql.addEventListener('change', () => { this.applyQuality(); this.watchDpr(); }, { once: true });
  }

  get dpr(): number { return this.renderer.getPixelRatio(); }
  get qualityName(): string { return QUALITY_LEVELS[this.qIndex].name; }

  /** 主题联动：一次更新背景光晕、轨迹/头点、星尘与网格的配色 */
  setPalette(p: ShaderPalette): void {
    const b = this.backgroundMat.uniforms;
    (b.uBase.value as THREE.Vector3).set(p.base[0], p.base[1], p.base[2]);
    (b.uHaloCool.value as THREE.Vector3).set(p.halo[0], p.halo[1], p.halo[2]);
    (b.uHaloWarm.value as THREE.Vector3).set(
      p.warm[0] * 0.78, p.warm[1] * 0.88, p.warm[2] * 0.90,
    );
    this.trails.setPalette(p.cool, p.warm);
    this.space.setPalette(p.cool, p.warm);
  }

  private applyQuality(): void {
    const q = QUALITY_LEVELS[this.qIndex];
    // 画质档位是相对倍数，真正的像素比还要乘显示器缩放
    const dpr = q.dpr * this.screenDpr();
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(this.width, this.height, false);
    const rw = Math.round(this.width * dpr * q.rtScale);
    const rh = Math.round(this.height * dpr * q.rtScale);
    this.post.setSize(rw, rh);
    this.space.setQuality(q.particleScale);
    this.lastQualityChangeFrame = this.frames;
  }

  private updateUniforms(p: MusicParams): void {
    const s = this.settings;
    const b = this.backgroundMat.uniforms;
    b.uBass.value = p.bass * s.sensitivity;
    b.uBeat.value = p.beat * s.sensitivity;
    b.uFlux.value = p.flux * s.sensitivity;
    b.uCentroid.value = p.centroid;

    // 顺序要紧：先推进头点，再让摄影机跟上，用新视锥裁掉出画的轨迹，最后更新空间参照层
    this.trails.update(p, s, this.dpr);
    this.rig.update(
      this.trails.heads, this.trails.forward, Math.min(0.05, Math.max(0.001, p.dt)), s.camLag,
      this.trails.viewCenter,
    );
    this.trails.cull(this.rig.camera);
    this.space.update(p, s, this.dpr, this.rig.camera.position, this.rig.centroidPos);
    this.trails.visible = s.lines;
    this.space.visible = s.particles;
  }

  /** 每帧调用；dtMs 是真实 rAF 间隔，用于自适应画质与 FPS 统计 */
  render(p: MusicParams, dtMs: number): void {
    this.updateUniforms(p);
    this.renderer.setRenderTarget(this.post.sceneRT);
    this.renderer.render(this.scene, this.rig.camera);
    this.post.render(p, this.settings);
    this.adapt(dtMs);
  }

  private adapt(dtMs: number): void {
    // 掐掉标签页切回来时的巨大间隔，避免误判掉帧
    const dt = Math.min(100, Math.max(1, dtMs));
    this.emaMs += (dt - this.emaMs) * 0.06;
    this.frames++;
    if (this.frames % 60 === 0) {
      if (this.emaMs > 20.5 && this.qIndex > 0) {
        this.qIndex--;
        this.applyQuality();
      } else if (
        this.emaMs < 17.6 && this.qIndex < QUALITY_LEVELS.length - 1 &&
        this.frames - this.lastQualityChangeFrame > 180
      ) {
        this.qIndex++;
        this.applyQuality();
      }
    }
    if (this.frames % 20 === 0 && this.onStats) {
      this.onStats(1000 / Math.max(1, this.emaMs), QUALITY_LEVELS[this.qIndex].name);
    }
    // 毛玻璃降级带滞后：软件渲染恒开，硬件渲染只在确实吃紧时开，恢复后关
    if (!this.lowFx && this.emaMs > 30) this.updateLowFx(true);
    else if (this.lowFx && !this.softwareRenderer && this.emaMs < 19 && this.qIndex >= 2) this.updateLowFx(false);
  }

  private updateLowFx(v: boolean): void {
    this.lowFx = v;
    if (this.onLowFx) this.onLowFx(v);
  }
}
