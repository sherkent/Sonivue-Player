import { computeFeatures, createFeatureState, type FeatureState } from './features';
import { emptyParams, type MusicParams } from '../engine/types';

const FFT_SIZE = 2048;
export const SPECTRUM_TEX_SIZE = 512;

/** 分析链取数方式：capture = 旁路捕获；probe = 隐藏元素旁路；element = 老式接管播放 */
export type CaptureMode = 'none' | 'capture' | 'probe' | 'element';

/** captureStream 在各引擎下的名字不一致，单独窄化一次 */
interface CapturableMediaElement extends HTMLMediaElement {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
}

/**
 * 音频分析链：**播放与分析解耦**，Web Audio 绝不接管 <audio> 的播放时钟。
 *
 * 三级取数策略，逐级降级：
 *  1. capture：captureStream() 直接旁路取流（Chromium / Firefox 支持；Windows 的
 *     WebView2 走这一档）。
 *  2. probe：引擎没有 captureStream 时的兜底 —— 用一个隐藏 <audio> 播放同一 src
 *     专职喂 analyser，经 0 增益汇点保持图活跃；主元素仍由原生解码器外放，状态由
 *     syncProbe() 镜像。
 *  3. element：都失败才用 createMediaElementSource 接管播放（老行为）。
 *
 * 这条链只在「整曲离线分析失败、退回实时分析」时才启用：正常播放走 timeline.ts
 * 的离线特征时间线，完全不建 Web Audio 播放图。
 */
export class AudioEngine {
  el: HTMLAudioElement;
  ctx: AudioContext | null = null;
  analyser: AnalyserNode | null = null;
  /** 仅 element 模式存在：元素音量被接管后由这个节点控制外放 */
  gain: GainNode | null = null;
  mode: CaptureMode = 'none';
  sampleRate = 48000;
  fftSize = FFT_SIZE;

  private freq = new Uint8Array(FFT_SIZE / 2);
  private wave = new Uint8Array(FFT_SIZE);
  private featureState: FeatureState = createFeatureState(FFT_SIZE / 2);
  private texData = new Uint8Array(SPECTRUM_TEX_SIZE * 4); // RGBA，shader 取 .r
  /** probe 模式下的隐藏元素：只负责把同一份音频喂给 analyser，不外放 */
  private probe: HTMLAudioElement | null = null;

  constructor(el: HTMLAudioElement) {
    this.el = el;
    for (let i = 0; i < SPECTRUM_TEX_SIZE; i++) this.texData[i * 4 + 3] = 255;
    this.attach(el);
  }

  /**
   * 绑定/重绑主播放元素。元素在播放器生命周期内不变（切歌只换 src），但重绑仍保留：
   * 一旦换了元素，隐藏分析元素要立刻镜像过去才能继续喂 analyser。
   */
  attach(el: HTMLAudioElement): void {
    this.el = el;
    // 主元素的状态变化全部镜像到隐藏分析元素，保证 FFT 跟得上正在听的那一段
    for (const ev of ['play', 'pause', 'seeked', 'timeupdate', 'loadedmetadata']) {
      el.addEventListener(ev, () => { if (this.el === el) this.syncProbe(); });
    }
    // 已在 probe 模式时立刻把新元素当前的状态同步过去
    if (this.probe) this.syncProbe();
  }

  /** 首次用户手势时才建图，符合浏览器自动播放策略 */
  ensure(): boolean {
    if (this.ctx) return true;
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return false;

    // 播放类场景用较大的缓冲，减少 Web Audio 渲染线程欠流；不指定 sampleRate，
    // 由设备决定，旁路重采样只影响分析数据，不影响元素实际播放速率。
    const ctx = new AC({ latencyHint: 'playback' });
    const analyser = ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    // 轻平滑：频段 onset 需要保留瞬态抬升，参数面板的抖动由 features 的包络吸收
    analyser.smoothingTimeConstant = 0.2;
    analyser.minDecibels = -85;
    analyser.maxDecibels = -12;

    // 任何来源都不该让播放速率偏离 1x：速率一变，元素时钟与 FFT 采样就错位
    if (this.el.playbackRate !== 1) this.el.playbackRate = 1;
    if (this.el.defaultPlaybackRate !== 1) this.el.defaultPlaybackRate = 1;

    let mode: CaptureMode = 'none';
    let gain: GainNode | null = null;

    const cap = this.el as CapturableMediaElement;
    const capture = cap.captureStream || cap.mozCaptureStream;
    if (typeof capture === 'function') {
      try {
        const stream = capture.call(this.el);
        if (stream && typeof stream.getAudioTracks === 'function' && stream.getAudioTracks().length) {
          const src = ctx.createMediaStreamSource(stream);
          src.connect(analyser);
          // Web Audio 只处理「连到 destination」的图；用 0 增益汇点让分析链保持活跃，
          // 又不产生第二份声音（元素本身仍原生外放）。
          const silent = ctx.createGain();
          silent.gain.value = 0;
          analyser.connect(silent);
          silent.connect(ctx.destination);
          mode = 'capture';
        }
      } catch (e) {
        console.warn('[audio] captureStream 旁路不可用，回退 MediaElementSource', e);
      }
    }

    // 兜底：没有 captureStream 的引擎用一个隐藏元素专职喂 analyser，主元素继续原生外放。
    // 这样 <audio> 的播放时钟完全由原生解码器决定，Web Audio 不接管播放。
    if (mode === 'none') {
      try {
        const probe = document.createElement('audio');
        probe.preload = 'auto';
        // 用 muted 而不是 volume=0：0 音量可能被引擎优化成不产生可分析的数据
        probe.muted = true;
        probe.setAttribute('aria-hidden', 'true');
        // 必须挂进文档：脱离文档树的媒体元素在部分引擎里不会真正解码
        probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
        document.body.appendChild(probe);
        const src = ctx.createMediaElementSource(probe);
        src.connect(analyser);
        // 0 增益汇点让分析图保持活跃，又不产生第二份声音
        const silent = ctx.createGain();
        silent.gain.value = 0;
        analyser.connect(silent);
        silent.connect(ctx.destination);
        this.probe = probe;
        mode = 'probe';
        this.syncProbe();
      } catch (e) {
        console.warn('[audio] 隐藏元素旁路不可用，回退 MediaElementSource', e);
      }
    }

    if (mode === 'none') {
      gain = ctx.createGain();
      gain.gain.value = this.el.volume;
      const src = ctx.createMediaElementSource(this.el);
      src.connect(analyser);
      analyser.connect(gain);
      gain.connect(ctx.destination);
      mode = 'element';
    }

    this.ctx = ctx;
    this.analyser = analyser;
    this.gain = gain;
    this.mode = mode;
    this.sampleRate = ctx.sampleRate;
    this.freq = new Uint8Array(analyser.frequencyBinCount);
    this.wave = new Uint8Array(analyser.fftSize);
    this.featureState = createFeatureState(analyser.frequencyBinCount);
    return true;
  }

  /** 把主元素的 src / 播放状态 / 进度镜像到隐藏分析元素 */
  private syncProbe(): void {
    const p = this.probe;
    if (!p) return;
    const src = this.el.src || this.el.currentSrc;
    if (!src) return;
    if (p.src !== src) {
      p.src = src;
      // 元数据就绪后再对齐进度，太早 seek 会被忽略且打断解码
      p.addEventListener('loadedmetadata', () => {
        try { p.currentTime = this.el.currentTime || 0; } catch { /* 忽略 */ }
      }, { once: true });
    }
    const want = this.el.currentTime || 0;
    // 阈值放宽到 0.5s：seek 会让 analyser 短暂断流，太频繁就是「卡顿」的来源
    if (Math.abs(p.currentTime - want) > 0.5) {
      try { p.currentTime = want; } catch { /* 元数据未就绪，下次事件再试 */ }
    }
    if (this.el.paused || this.el.ended) {
      if (!p.paused) p.pause();
    } else if (p.paused) {
      // 隐藏元素已 muted，可以随时播放；被策略拒绝时等下一次事件自动重试
      void p.play().catch(() => { /* 等待下一次手势 */ });
    }
  }

  resume(): void {
    if (this.ctx && this.ctx.state === 'suspended') void this.ctx.resume();
  }

  setVolume(v: number): void {
    this.el.volume = v;
    // capture 模式由元素原生外放（el.volume 生效）；element 模式音量由 gain 接管
    if (this.gain) this.gain.gain.value = v;
  }

  /** 切歌时清空特征状态，尤其是「整首歌音量动态范围」不能沿用上一首的统计 */
  resetFeatures(): void {
    const bins = this.analyser ? this.analyser.frequencyBinCount : FFT_SIZE / 2;
    this.featureState = createFeatureState(bins);
  }

  /** 每帧一次：拉频谱/时域 → 算九组参数 → 更新频谱纹理数据 */
  read(time: number, dt: number): MusicParams {
    if (!this.ctx || !this.analyser) return { ...emptyParams(), time, dt };
    this.analyser.getByteFrequencyData(this.freq);
    this.analyser.getByteTimeDomainData(this.wave);

    const usable = Math.min(this.freq.length, Math.floor(this.freq.length * 0.75));
    for (let i = 0; i < SPECTRUM_TEX_SIZE; i++) {
      // 二次映射：低频占更多纹理像素，高频压缩
      const bin = Math.min(usable - 1, Math.floor(Math.pow(i / SPECTRUM_TEX_SIZE, 1.8) * usable));
      const v = this.freq[bin];
      const o = i * 4;
      this.texData[o] = v;
      this.texData[o + 1] = v;
      this.texData[o + 2] = v;
    }
    return computeFeatures(this.freq, this.wave, this.sampleRate, this.fftSize, this.featureState, time, dt);
  }

  get spectrumData(): Uint8Array {
    return this.texData;
  }
}
