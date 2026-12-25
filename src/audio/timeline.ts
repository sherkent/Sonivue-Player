import { computeFeatures, createFeatureState } from './features';
import { PitchTracker } from './pitch';
import type { MusicParams } from '../engine/types';

/**
 * 离线音频时间线：整首歌解码后按固定 60Hz 逐帧做 FFT，得到「跟播放时钟对齐」的特征表。
 *
 * 为什么要离线算：
 *  1. 「速度跟整首歌的音量动态范围走」必须有全曲统计，实时滑动极值只能反映最近十几秒；
 *  2. 暂停 / seek / 换歌 / 多文件并发都不能影响特征，只有按 currentTime 查表才天然一致；
 *  3. 不再需要 Web Audio 实时分析链去接管或旁听 <audio>，从根上避开换歌无声、变速、卡顿。
 */

/** 分析帧率：与渲染帧率解耦，60Hz 足够跟上音量包络 */
const FPS = 60;
/** 与实时分析链保持同样的窗长，频段划分才能对齐 */
const FFT_SIZE = 2048;
const BINS = FFT_SIZE / 2;
/** 每帧存 11 个音乐参数 + 4 个频段 onset + 主旋律音高与置信度 */
const STRIDE = 17;
const SLOT_RMS = 5;
const SLOT_LOUDNESS = 10;
/** 主旋律 MIDI 音高（0 = 该帧无明确主旋律）；音高是离散值，不做插值 */
const SLOT_PITCH = 15;
/** 主旋律置信度 0..255 */
const SLOT_CONF = 16;
/** 与 AnalyserNode 相同的 dB 映射范围，离线特征与实时特征处于同一量纲 */
const MIN_DB = -85;
const MAX_DB = -12;
/** 每处理这么多帧让出一次主线程，避免分析期间卡住界面 */
const CHUNK = 180;

/** 整首歌的分析结果：frames * STRIDE 的量化特征，按时间线性插值取用 */
export interface Timeline {
  fps: number;
  frames: number;
  duration: number;
  data: Uint8Array;
  /** 全曲音量分位区间（dB），仅用于诊断 */
  floorDb: number;
  ceilDb: number;
}

export interface AnalyzeOptions {
  onProgress?: (ratio: number) => void;
  /** 返回 true 时立即放弃（例如已经切歌） */
  canceled?: () => boolean;
}

/** 迭代式 radix-2 FFT，表预先算好，逐帧调用没有额外分配 */
class FFT {
  readonly re: Float32Array;
  readonly im: Float32Array;
  private readonly n: number;
  private readonly rev: Uint32Array;
  private readonly cos: Float32Array;
  private readonly sin: Float32Array;

  constructor(n: number) {
    this.n = n;
    this.re = new Float32Array(n);
    this.im = new Float32Array(n);
    const bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
      this.rev[i] = r;
    }
    this.cos = new Float32Array(n / 2);
    this.sin = new Float32Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      this.cos[k] = Math.cos((2 * Math.PI * k) / n);
      this.sin[k] = Math.sin((2 * Math.PI * k) / n);
    }
  }

  forward(input: Float32Array, window: Float32Array): void {
    const { n, re, im, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      re[j] = input[i] * window[i];
      im[j] = 0;
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let base = 0; base < n; base += len) {
        for (let j = 0; j < half; j++) {
          const k = j * step;
          const c = cos[k];
          const s = sin[k];
          const a = base + j;
          const b = a + half;
          const br = re[b];
          const bi = im[b];
          const tr = br * c + bi * s;
          const ti = bi * c - br * s;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
}

/** Blackman 窗：与 AnalyserNode 内部使用的窗函数一致，保证幅值量纲可比 */
function blackman(n: number): Float32Array {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (2 * Math.PI * i) / n;
    w[i] = 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
  }
  return w;
}

/** 离线解码上下文只建一次：优先 OfflineAudioContext，拿不到再退回普通 AudioContext */
let decodeCtx: BaseAudioContext | null = null;
function decodeContext(): BaseAudioContext | null {
  if (decodeCtx) return decodeCtx;
  const w = window as unknown as {
    OfflineAudioContext?: typeof OfflineAudioContext;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const OAC = w.OfflineAudioContext || w.webkitOfflineAudioContext;
  if (OAC) {
    try {
      decodeCtx = new OAC(1, 1, 44100);
      return decodeCtx;
    } catch { /* 某些实现不接受 1 帧长度的离线上下文，继续尝试普通上下文 */ }
  }
  const AC = w.AudioContext || w.webkitAudioContext;
  if (!AC) return null;
  try { decodeCtx = new AC({ latencyHint: 'playback' }); } catch { decodeCtx = new AC(); }
  return decodeCtx;
}

/** 兼容两种 decodeAudioData：返回 Promise 的新实现 / 只吃回调的旧实现 */
function decodeBuffer(ctx: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise<AudioBuffer>((resolve, reject) => {
    const ret = ctx.decodeAudioData(data, resolve, reject);
    if (ret && typeof ret.then === 'function') ret.then(resolve, reject);
  });
}

async function decodeAudio(data: ArrayBuffer): Promise<AudioBuffer | null> {
  const ctx = decodeContext();
  if (!ctx) return null;
  try {
    // decodeAudioData 会 detach 传入的 ArrayBuffer，失败重试必须用副本
    return await decodeBuffer(ctx, data);
  } catch {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    try {
      const fallback = new AC({ latencyHint: 'playback' });
      const buf = await decodeBuffer(fallback, data.slice(0));
      void fallback.close();
      return buf;
    } catch {
      return null;
    }
  }
}

function yieldMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 分析整首歌，返回按时钟索引的特征表。
 * 解码或格式不支持时返回 null，由调用方退回实时分析。
 */
export async function analyzeAudio(
  data: ArrayBuffer,
  opts: AnalyzeOptions = {},
): Promise<Timeline | null> {
  const audio = await decodeAudio(data);
  if (!audio) return null;
  if (audio.duration <= 0) return null;

  // 双声道直接取前两路做平均，不额外分配整首 mono，省一半内存
  const left = audio.getChannelData(0);
  const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : null;
  const mixGain = right ? 0.5 : 1;
  const total = audio.length;
  const sampleRate = audio.sampleRate;
  const duration = audio.duration;

  const frames = Math.max(1, Math.ceil(duration * FPS));
  const hop = sampleRate / FPS;
  const data8 = new Uint8Array(frames * STRIDE);

  const fft = new FFT(FFT_SIZE);
  const window = blackman(FFT_SIZE);
  const frameBuf = new Float32Array(FFT_SIZE);
  const freq = new Uint8Array(BINS);
  const wave = new Uint8Array(FFT_SIZE);
  const prevMag = new Float32Array(BINS);
  const state = createFeatureState(BINS);
  const pitch = new PitchTracker(sampleRate, FFT_SIZE);

  const quant = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : (v * 255 + 0.5) | 0);

  /* ── 第一遍：逐帧 FFT → 复用实时链的同一套特征算法 ── */
  for (let f = 0; f < frames; f++) {
    if (opts.canceled && opts.canceled()) return null;

    // 以帧中心对齐分析窗，让第 f 帧恰好代表 t = f / FPS 附近的音频
    const center = Math.floor(f * hop + hop / 2);
    const from = center - (FFT_SIZE >> 1);
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = from + i;
      let s = 0;
      if (idx >= 0 && idx < total) s = right ? (left[idx] + right[idx]) * mixGain : left[idx];
      frameBuf[i] = s;
      // 时域字节与 getByteTimeDomainData 同量纲，RMS 才能和实时链一致
      const b = 128 + s * 127;
      wave[i] = b <= 0 ? 0 : b >= 255 ? 255 : b | 0;
    }

    fft.forward(frameBuf, window);
    const re = fft.re;
    const im = fft.im;
    for (let k = 0; k < BINS; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / FFT_SIZE;
      // 对齐 AnalyserNode 的 smoothingTimeConstant = 0.2
      const sm = prevMag[k] * 0.2 + mag * 0.8;
      prevMag[k] = sm;
      const db = 20 * Math.log10(sm > 1e-7 ? sm : 1e-7);
      const v = ((db - MIN_DB) / (MAX_DB - MIN_DB)) * 255;
      freq[k] = v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
    }

    const p = computeFeatures(freq, wave, sampleRate, FFT_SIZE, state, f / FPS, 1 / FPS);
    const o = f * STRIDE;
    data8[o] = quant(p.bass);
    data8[o + 1] = quant(p.lowMid);
    data8[o + 2] = quant(p.mid);
    data8[o + 3] = quant(p.high);
    data8[o + 4] = quant(p.air);
    data8[o + SLOT_RMS] = quant(p.rms);
    data8[o + 6] = quant(p.peak);
    data8[o + 7] = quant(p.flux);
    data8[o + 8] = quant(p.beat);
    data8[o + 9] = quant(p.centroid);
    // 先占位，第二遍用全曲分位覆盖
    data8[o + SLOT_LOUDNESS] = quant(p.loudness);
    data8[o + 11] = quant(p.bandBeat[0]);
    data8[o + 12] = quant(p.bandBeat[1]);
    data8[o + 13] = quant(p.bandBeat[2]);
    data8[o + 14] = quant(p.bandBeat[3]);
    // 主旋律音高：谐波求和 + 时间先验，输出单音高与置信度
    const pr = pitch.update(prevMag, p.rms);
    data8[o + SLOT_PITCH] = pr.midi;
    data8[o + SLOT_CONF] = quant(pr.conf);

    if ((f + 1) % CHUNK === 0) {
      if (opts.onProgress) opts.onProgress((f + 1) / frames);
      await yieldMain();
    }
  }

  /* ── 第二遍：按整首歌的 RMS 分位定义「最静 / 最响」 ── */
  // 不用滑动极值：那种做法会让同一段副歌在不同时刻落到不同速度。
  const dbs = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    const r = data8[f * STRIDE + SLOT_RMS] / 255;
    dbs[f] = 20 * Math.log10(r > 1e-4 ? r : 1e-4);
  }
  // 静音/空白段（前奏、间奏、淡出尾巴）不参与分位：否则它们会把「最静」拉到 -80dB，
  // 真正的弱段与副歌会被一起压到很小的差值上。
  const SILENT = 4;
  let voiced = 0;
  for (let f = 0; f < frames; f++) if (data8[f * STRIDE + SLOT_RMS] > SILENT) voiced++;
  const useAll = voiced < frames * 0.02;
  const pool = new Float32Array(useAll ? frames : voiced);
  let k = 0;
  for (let f = 0; f < frames; f++) {
    if (useAll || data8[f * STRIDE + SLOT_RMS] > SILENT) pool[k++] = dbs[f];
  }
  pool.sort();
  const q10 = pool[Math.min(pool.length - 1, Math.floor(pool.length * 0.10))];
  const q90 = pool[Math.min(pool.length - 1, Math.floor(pool.length * 0.90))];
  // 动态范围极小的歌也留出至少 10dB 的映射跨度，速度仍有可感知变化
  const mid = (q10 + q90) * 0.5;
  const span = Math.max(10, q90 - q10);
  const floorDb = mid - span * 0.5;
  const ceilDb = mid + span * 0.5;

  const dt = 1 / FPS;
  let loud = clamp01((dbs[0] - floorDb) / (ceilDb - floorDb));
  for (let f = 0; f < frames; f++) {
    if (opts.canceled && opts.canceled()) return null;
    const target = clamp01((dbs[f] - floorDb) / (ceilDb - floorDb));
    // 快起慢落：响起来跟得紧，安静下来不抖，但不会跨段记忆
    const tau = target > loud ? 0.11 : 0.30;
    loud += (target - loud) * (1 - Math.exp(-dt / tau));
    data8[f * STRIDE + SLOT_LOUDNESS] = Math.round(loud * 255);
    if ((f + 1) % 4096 === 0) await yieldMain();
  }

  return { fps: FPS, frames, duration, data: data8, floorDb, ceilDb };
}

/** 拍点判定阈值（0..255 量化后的 beat 包络），约对应 0.38 */
const BEAT_PEAK = 96;
/** 相邻两个拍点最小间隔，防止同一拍的上升沿与峰顶被算成两次 */
const BEAT_MIN_GAP = 0.18;

/**
 * 前瞻拍点：把 [songTime, songTime + span] 内的 beat 包络局部峰按歌曲时间写进 out。
 * 视觉侧靠它把起跳时刻倒排到「下一拍 − 腾空时长」，而不是等拍子到了再反应。
 */
export function peekBeats(tl: Timeline, songTime: number, span: number, out: number[]): void {
  out.length = 0;
  const from = Math.max(1, Math.floor(songTime * tl.fps));
  const to = Math.min(tl.frames - 2, Math.ceil((songTime + span) * tl.fps));
  const d = tl.data;
  let last = -10;
  for (let f = from; f <= to; f++) {
    const v = d[f * STRIDE + 8];
    if (v < BEAT_PEAK) continue;
    // 局部峰：比前后都高才算一次拍，避免把整段包络的斜坡全当成拍点
    if (v < d[(f - 1) * STRIDE + 8] || v < d[(f + 1) * STRIDE + 8]) continue;
    const t = f / tl.fps;
    if (t - last < BEAT_MIN_GAP) continue;
    last = t;
    out.push(t);
    if (out.length >= 4) break;
  }
}

/** 按播放位置取一帧（相邻帧线性插值），写入复用的 out，避免每帧分配对象 */
export function sampleTimeline(
  tl: Timeline,
  songTime: number,
  renderTime: number,
  dt: number,
  out: MusicParams,
): void {
  const pos = songTime > 0 ? songTime * tl.fps : 0;
  let i0 = Math.floor(pos);
  if (i0 >= tl.frames) i0 = tl.frames - 1;
  const i1 = i0 + 1 < tl.frames ? i0 + 1 : i0;
  const m = i1 === i0 ? 0 : clamp01(pos - i0);
  const d = tl.data;
  const a = i0 * STRIDE;
  const b = i1 * STRIDE;
  const mix = (k: number): number => (d[a + k] + (d[b + k] - d[a + k]) * m) / 255;

  out.bass = mix(0);
  out.lowMid = mix(1);
  out.mid = mix(2);
  out.high = mix(3);
  out.air = mix(4);
  out.rms = mix(SLOT_RMS);
  out.peak = mix(6);
  out.flux = mix(7);
  out.beat = mix(8);
  out.centroid = mix(9);
  out.loudness = mix(SLOT_LOUDNESS);
  out.bandBeat[0] = mix(11);
  out.bandBeat[1] = mix(12);
  out.bandBeat[2] = mix(13);
  out.bandBeat[3] = mix(14);
  // 音高不能插值（会得到不存在的中间音），取离当前时刻更近的那一帧
  out.pitch = d[m < 0.5 ? a + SLOT_PITCH : b + SLOT_PITCH];
  out.pitchConf = mix(SLOT_CONF);
  out.time = renderTime;
  out.dt = dt;
}
