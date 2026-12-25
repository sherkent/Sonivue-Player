import * as THREE from 'three';
import { PostChain } from './PostChain';
import { TrailMode } from './modes/TrailMode';
import { HopMode } from './modes/hop/HopMode';
import { PianoMode } from './modes/piano/PianoMode';
import type { PostProfile } from './PostChain';

/**
 * 每套场景的后处理参数。共用一套参数只能迁就一个模式：
 * 轨迹是细线，辉光太重会糊成雾；钢琴是霓虹琴键，需要更厚的辉光才立得住；
 * 离散音符场景开屏幕余晖只会拖出残影，所以钢琴强制关闭。
 */
const POST_PROFILES: Record<VisualModeId, PostProfile> = {
  trails: { bloomThreshold: 0.30, glowScale: 1.0, allowFeedback: true },
  hop: { bloomThreshold: 0.28, glowScale: 1.1, allowFeedback: true },
  piano: { bloomThreshold: 0.26, glowScale: 1.45, allowFeedback: false },
};
import type { VisualMode, VisualModeId } from './modes/types';
import {
  DEFAULT_SETTINGS, QUALITY_LEVELS,
  type EngineSettings, type MusicParams, type ShaderPalette,
} from './types';

/**
 * 渲染宿主：canvas / renderer / DPR / 三档画质自适应 / 后处理 / 采样统计。
 * 「画什么」全部交给 VisualMode，宿主不假设任何场景结构。
 */
export class VisualEngine {
  readonly renderer: THREE.WebGLRenderer;
  readonly settings: EngineSettings = { ...DEFAULT_SETTINGS };
  onStats?: (fps: number, quality: string) => void;
  /** 帧时间吃紧或软件渲染时通知 UI 关掉毛玻璃，避免合成开销压垮 WebGL 帧 */
  onLowFx?: (low: boolean) => void;
  readonly softwareRenderer: boolean;

  /** 活动场景 */
  private mode: VisualMode;
  private modeId: VisualModeId = 'trails';
  /** 已经创建过的场景全部常驻：轨迹模式切开后要重烧 150 帧预热，重建等于切回必空场 */
  private modes = new Map<VisualModeId, VisualMode>();
  /** 主题可能在模式创建之前就推过调色板，这里缓存一份用于新场景初始化 */
  private palette: ShaderPalette | null = null;
  private post: PostChain;

  private width = 1;
  private height = 1;
  private qIndex = QUALITY_LEVELS.length - 1;
  private emaMs = 16.7;
  private frames = 0;
  private lastQualityChangeFrame = -1000;
  private lowFx = false;
  /** 钢琴视野远近，场景创建时与切换时都要用，所以存在引擎层 */
  private pianoZoom = 0;

  constructor(canvas: HTMLCanvasElement) {
    // ?capture=1 只用于无头浏览器取证：保留绘制缓冲，便于 toDataURL 导出 GPU 帧
    const capture = typeof location !== 'undefined' && new URLSearchParams(location.search).has('capture');
    // 这里的 depth 只作用于默认帧缓冲：最终画面是 PostChain 用全屏 quad 合成到屏幕的，
    // 不需要深度；场景深度由 sceneRT 自己的深度附件提供。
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
    this.mode = this.ensureMode(this.modeId);

    const q = QUALITY_LEVELS[this.qIndex];
    const rw = Math.round(this.width * q.dpr * q.rtScale);
    const rh = Math.round(this.height * q.dpr * q.rtScale);
    this.post = new PostChain(this.renderer, rw, rh);
    this.applyPostProfile(this.modeId);
    this.applyQuality();

    window.addEventListener('resize', () => {
      this.width = Math.max(2, window.innerWidth);
      this.height = Math.max(2, window.innerHeight);
      // 常驻的非活动场景也要跟着改宽高比，切回来时不会是被拉伸的旧画面
      const aspect = this.width / this.height;
      this.modes.forEach((m) => m.setAspect(aspect));
      this.applyQuality();
    });
    this.watchDpr();
  }

  /** 惰性创建并常驻：每个场景一生只建一次，切开再切回不重置状态 */
  private ensureMode(id: VisualModeId): VisualMode {
    const cached = this.modes.get(id);
    if (cached) return cached;
    const created: VisualMode = id === 'hop'
      ? new HopMode(this.width / this.height)
      : id === 'piano'
        ? new PianoMode(this.width / this.height)
        : new TrailMode(this.width / this.height);
    if (this.palette) created.setPalette(this.palette);
    created.setQuality(QUALITY_LEVELS[this.qIndex]);
    if (id === 'piano') (created as PianoMode).setZoom(this.pianoZoom);
    this.modes.set(id, created);
    return created;
  }

  get currentMode(): VisualModeId { return this.modeId; }

  /** 切换可视化模式：只换渲染目标场景，renderer / 后处理 / 画质档位都不重建 */
  setMode(id: VisualModeId): void {
    if (id === this.modeId && this.modes.has(id)) return;
    this.mode = this.ensureMode(id);
    this.modeId = id;
    this.applyPostProfile(id);
  }

  /** 后处理参数跟着模式走，与场景一起切换，避免两个模式抢同一套辉光强度 */
  private applyPostProfile(id: VisualModeId): void {
    this.post.setProfile(POST_PROFILES[id]);
  }

  /** 钢琴视野远近（0 特写 / 1 完整键盘）。场景尚未创建时先存着，创建后补上 */
  setPianoZoom(zoom: number): void {
    this.pianoZoom = Math.min(1, Math.max(0, zoom));
    const m = this.modes.get('piano');
    if (m) (m as PianoMode).setZoom(this.pianoZoom);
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

  /** 主题联动：缓存一份并转发给活动场景，后来创建的场景用同一份初始化 */
  setPalette(p: ShaderPalette): void {
    this.palette = p;
    this.mode.setPalette(p);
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
    this.mode.setQuality(q);
    this.lastQualityChangeFrame = this.frames;
  }

  /** 每帧调用；dtMs 是真实 rAF 间隔，用于自适应画质与 FPS 统计 */
  render(p: MusicParams, dtMs: number): void {
    this.mode.update(p, this.settings, this.dpr);
    this.renderer.setRenderTarget(this.post.sceneRT);
    this.renderer.render(this.mode.scene, this.mode.camera);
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

  /** 完整销毁链：后处理 → 所有常驻场景 → renderer。模式切换与将来的热更新都依赖它 */
  dispose(): void {
    this.post.dispose();
    this.modes.forEach((m) => m.dispose());
    this.modes.clear();
    this.renderer.dispose();
  }
}
