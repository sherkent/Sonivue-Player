import { computeFeatures, createFeatureState } from './features';
import { PitchTracker } from './pitch';

/**
 * 离线时间线分析内核：纯计算，不碰 DOM，由 timeline.worker.ts 在 Worker 里跑。
 *
 * 为什么要把这段搬进 Worker：
 *  主线程跑整曲分析时只能靠 setTimeout 分片让出，页面一旦被标成 hidden（最小化、
 *  隐藏到托盘），Chromium 会把定时器节流到 1 秒甚至 1 分钟一次，后台切歌会被拖成
 *  长时间静音。Worker 里连续跑完全曲不需要任何定时器，天然不受可见性节流影响。
 */

/** 分析帧率：与渲染帧率解耦，60Hz 足够跟上音量包络 */
const FPS = 60;
/** 与实时分析链保持同样的窗长，频段划分才能对齐 */
const FFT_SIZE = 2048;
const BINS = FFT_SIZE / 2;
/** 每帧存 11 个音乐参数 + 4 个频段 onset + 主旋律音高与置信度 */
export const STRIDE = 17;
export const SLOT_RMS = 5;
export const SLOT_LOUDNESS = 10;
/** 主旋律 MIDI 音高（0 = 该帧无明确主旋律）；音高是离散值，不做插值 */
export const SLOT_PITCH = 15;
/** 主旋律置信度 0..255 */
export const SLOT_CONF = 16;
/** 与 AnalyserNode 相同的 dB 映射范围，离线特征与实时特征处于同一量纲 */
const MIN_DB = -85;
const MAX_DB = -12;
/** 每处理这么多帧上报一次进度；主线程也只在这些消息点上检查取消 */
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

/** 主线程 → 分析 Worker：解码后混成单声道的 PCM 与元信息 */
export interface AnalyzeRequest {
  mono: Float32Array;
  sampleRate: number;
  duration: number;
}

/** 分析 Worker → 主线程 */
export type AnalyzeResponse =
  | { type: 'progress'; ratio: number }
  | {
    type: 'done'; fps: number; frames: number; duration: number;
    floorDb: number; ceilDb: number; data: ArrayBuffer;
  }
  | { type: 'error' };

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

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/**
 * 分析整首单声道 PCM，返回按时钟索引的特征表。
 * 连续跑完不主动让出：调用方在 Worker 里，主线程不会被卡。
 */
export function analyzeMono(
  mono: Float32Array,
  sampleRate: number,
  duration: number,
  onProgress?: (ratio: number) => void,
): Timeline {
  const total = mono.length;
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
    // 以帧中心对齐分析窗，让第 f 帧恰好代表 t = f / FPS 附近的音频
    const center = Math.floor(f * hop + hop / 2);
    const from = center - (FFT_SIZE >> 1);
    for (let i = 0; i < FFT_SIZE; i++) {
      const idx = from + i;
      const s = idx >= 0 && idx < total ? mono[idx] : 0;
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

    if ((f + 1) % CHUNK === 0 && onProgress) onProgress((f + 1) / frames);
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
    const target = clamp01((dbs[f] - floorDb) / (ceilDb - floorDb));
    // 快起慢落：响起来跟得紧，安静下来不抖，但不会跨段记忆
    const tau = target > loud ? 0.11 : 0.30;
    loud += (target - loud) * (1 - Math.exp(-dt / tau));
    data8[f * STRIDE + SLOT_LOUDNESS] = Math.round(loud * 255);
  }

  return { fps: FPS, frames, duration, data: data8, floorDb, ceilDb };
}
