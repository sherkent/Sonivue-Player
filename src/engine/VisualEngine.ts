import * as THREE from 'three';
import { PostChain } from './PostChain';
import { TrailMode } from './modes/TrailMode';
import { SpectrumMode } from './modes/SpectrumMode';
import { PianoMode } from './modes/piano/PianoMode';
import type { PostProfile } from './PostChain';

/**
 * 每套场景的后处理参数。共用一套参数只能迁就一个模式：
 * 轨迹是细线，辉光太重会糊成雾；钢琴是霓虹琴键，需要更厚的辉光才立得住。
 * 离散音符场景开屏幕余晖只会拖出残影，所以钢琴强制关闭。
 */
const POST_PROFILES: Record<VisualModeId, PostProfile> = {
  spectrum: { bloomThreshold: 0.36, glowScale: 0.80, allowFeedback: false },
  trails: { bloomThreshold: 0.34, glowScale: 0.78, allowFeedback: true },
  piano: { bloomThreshold: 0.30, glowScale: 1.05, allowFeedback: false },
};
import type { VisualMode, VisualModeId } from './modes/types';
import {
  DEFAULT_SETTINGS, MAX_EFFECTIVE_DPR, MIN_EFFECTIVE_DPR, QUALITY_LEVELS,
  type EngineSettings, type MusicParams, type QualityLevel, type ShaderPalette,
} from './types';

/**
 * 渲染宿主：canvas / renderer / DPR / 三档画质自适应 / 后处理 / 采样统计。
 * 「画什么」全部交给 VisualMode，宿主不假设任何场景结构。
 */
export class VisualEngine {
  readonly renderer: THREE.WebGLRenderer;
  readonly settings: EngineSettings = { ...DEFAULT_SETTINGS };
  onStats?: (fps: number, quality: string, qualityCap: string) => void;
  /** 帧时间吃紧或软件渲染时通知 UI 关掉毛玻璃，避免合成开销压垮 WebGL 帧 */
  onLowFx?: (low: boolean) => void;
  readonly softwareRenderer: boolean;

  /** 活动场景 */
  private mode: VisualMode;
  private modeId: VisualModeId = 'spectrum';
  /** 已经创建过的场景全部常驻：轨迹模式切开后要重烧 150 帧预热，重建等于切回必空场 */
  private modes = new Map<VisualModeId, VisualMode>();
  /** 主题可能在模式创建之前就推过调色板，这里缓存一份用于新场景初始化 */
  private palette: ShaderPalette | null = null;
  private post: PostChain;

  private width = 1;
  private height = 1;
  private qIndex = QUALITY_LEVELS.length - 1;
  /** 画质上限档位（0 低 / 1 中 / 2 高）：自动降档后可回升的上限，默认最高档 */
  private qualityCap = QUALITY_LEVELS.length - 1;
  private emaMs = 16.7;
  /** 当前目标帧预算（毫秒）：限帧/暂停降帧时按它校准掉帧阈值，避免把跳帧误判成卡顿 */
  private frameBudgetMs = 1000 / 60;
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
    const dpr = this.resolveDpr(q);
    const rw = Math.round(this.width * dpr * q.rtScale);
    const rh = Math.round(this.height * dpr * q.rtScale);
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
    const created: VisualMode = id === 'piano'
      ? new PianoMode(this.width / this.height)
      : id === 'trails'
        ? new TrailMode(this.width / this.height)
        : new SpectrumMode(this.width / this.height);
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

  /**
   * 设置画质上限档位（0 低 / 1 中 / 2 高）并立即从该档开始：
   * 自动降档仍可低于上限，性能恢复后最多升回上限，不会越过用户选择。
   */
  setQualityCap(cap: number): void {
    const next = Math.min(QUALITY_LEVELS.length - 1, Math.max(0, Math.round(Number.isFinite(cap) ? cap : QUALITY_LEVELS.length - 1)));
    const changed = next !== this.qualityCap || this.qIndex !== next;
    this.qualityCap = next;
    this.qIndex = next;
    if (changed) this.applyQuality();
  }

  /** 主题联动：缓存一份并转发给活动场景，后来创建的场景用同一份初始化 */
  setPalette(p: ShaderPalette): void {
    this.palette = p;
    this.mode.setPalette(p);
  }

  /**
   * 有效像素比：保留物理 DPR 清晰度，同时用像素预算限制超采样。
   *  - 上限：min(maxDpr × 屏幕 DPR, 2)，高分屏不再出现 3× CSS 像素的夸张缓冲；
   *  - 预算：按 CSS 面积缩到不超过 pixelBudget；高画质保底为屏幕原生物理 DPR（不糊），
   *    中/低档允许低于原生以换取性能；
   *  - 下限 MIN_EFFECTIVE_DPR，避免超大窗口把低档压到不可用。
   */
  private resolveDpr(q: QualityLevel): number {
    const native = this.screenDpr();
    const budgetDpr = Math.sqrt(q.pixelBudget / Math.max(1, this.width * this.height));
    let dpr = Math.min(q.maxDpr * native, MAX_EFFECTIVE_DPR, budgetDpr);
    if (q.nativeFloor) dpr = Math.max(dpr, native);
    return Math.max(MIN_EFFECTIVE_DPR, dpr);
  }

  private applyQuality(): void {
    const q = QUALITY_LEVELS[this.qIndex];
    const dpr = this.resolveDpr(q);
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(this.width, this.height, false);
    const rw = Math.round(this.width * dpr * q.rtScale);
    const rh = Math.round(this.height * dpr * q.rtScale);
    this.post.setSize(rw, rh);
    this.mode.setQuality(q);
    this.lastQualityChangeFrame = this.frames;
  }

  /** 每帧调用前由宿主设定当前帧预算；限帧到 30fps 时预算为 33.3ms，自适应画质按比例判断 */
  setFrameBudget(ms: number): void {
    const next = Math.min(100, Math.max(1000 / 240, Number.isFinite(ms) ? ms : 1000 / 60));
    this.frameBudgetMs = next;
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
    // 掉帧与毛玻璃降级阈值随目标帧预算缩放：60fps 时与原阈值基本一致
    const slowMs = this.frameBudgetMs * 1.25;
    const lowFxOn = this.frameBudgetMs * 1.8;
    const lowFxOff = this.frameBudgetMs * 1.15;
    if (this.frames % 60 === 0) {
      if (this.emaMs > slowMs && this.qIndex > 0) {
        this.qIndex--;
        this.applyQuality();
      } else if (
        this.frameBudgetMs <= 18.5 &&
        this.emaMs < 17.6 && this.qIndex < this.qualityCap &&
        this.frames - this.lastQualityChangeFrame > 180
      ) {
        this.qIndex++;
        this.applyQuality();
      }
    }
    if (this.frames % 20 === 0 && this.onStats) {
      this.onStats(1000 / Math.max(1, this.emaMs), QUALITY_LEVELS[this.qIndex].name, QUALITY_LEVELS[this.qualityCap].name);
    }
    // 毛玻璃降级带滞后：软件渲染恒开，硬件渲染只在确实吃紧时开，回到上限档后恢复
    if (!this.lowFx && this.emaMs > lowFxOn) this.updateLowFx(true);
    else if (this.lowFx && !this.softwareRenderer && this.emaMs < lowFxOff && this.qIndex >= this.qualityCap) this.updateLowFx(false);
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
