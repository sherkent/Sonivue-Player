import type { MusicParams } from '../engine/types';

/** 单频段的自适应 onset 状态：短时基线、冷却、包络、触发边沿 */
interface BandOnset {
  recent: number;
  prev: number;
  cooldown: number;
  env: number;
  armed: boolean;
}

/** 特征提取的可变状态：上一帧频谱、低频历史、节拍冷却、各参数包络 */
export interface FeatureState {
  prev: Uint8Array;
  bassHist: Float32Array;
  histIdx: number;
  histFilled: number;
  beatCooldown: number;
  beatEnv: number;
  /** 顺序同 STREAM_BANDS：high / mid / lowMid / bass */
  bandOnsets: BandOnset[];
  env: {
    bass: number; lowMid: number; mid: number; high: number; air: number;
    rms: number; peak: number; flux: number; centroid: number;
  };
  /** 整首歌的音量动态范围：慢速学习的谷值/峰值，以及归一化后的相对音量 */
  dyn: {
    floor: number;
    ceil: number;
    loudness: number;
  };
}

export function createFeatureState(bins: number): FeatureState {
  return {
    prev: new Uint8Array(bins),
    bassHist: new Float32Array(43),
    histIdx: 0,
    histFilled: 0,
    beatCooldown: 0,
    beatEnv: 0,
    bandOnsets: Array.from({ length: 4 }, () => ({ recent: 0, prev: 0, cooldown: 0, env: 0, armed: true })),
    env: {
      bass: 0, lowMid: 0, mid: 0, high: 0, air: 0,
      rms: 0, peak: 0, flux: 0, centroid: 0,
    },
    // 从「全曲最响」与「全曲最静」起算：起始几秒快速吸收真实范围，之后按整首歌尺度缓慢漂移
    dyn: { floor: 1, ceil: 0, loudness: 0 },
  };
}

function bandEnergy(freq: Uint8Array, sampleRate: number, bins: number, lo: number, hi: number): number {
  const nyq = sampleRate / 2;
  const a = Math.max(0, Math.floor((lo / nyq) * bins));
  const b = Math.min(bins - 1, Math.ceil((hi / nyq) * bins));
  let sum = 0;
  for (let i = a; i <= b; i++) sum += freq[i];
  return sum / ((b - a + 1) * 255);
}

/** 频带内峰值：窄带高频瞬态不会被「按带宽平均」稀释，专供 onset 判定 */
function bandPeak(freq: Uint8Array, sampleRate: number, bins: number, lo: number, hi: number): number {
  const nyq = sampleRate / 2;
  const a = Math.max(0, Math.floor((lo / nyq) * bins));
  const b = Math.min(bins - 1, Math.ceil((hi / nyq) * bins));
  let m = 0;
  for (let i = a; i <= b; i++) if (freq[i] > m) m = freq[i];
  return m / 255;
}

/** 快起慢落包络，tau 单位秒，与帧率无关 */
function envelope(cur: number, target: number, dt: number, attackTau = 0.045, releaseTau = 0.22): number {
  const tau = target > cur ? attackTau : releaseTau;
  const k = 1 - Math.exp(-dt / tau);
  return cur + (target - cur) * k;
}

export function computeFeatures(
  freq: Uint8Array,
  wave: Uint8Array,
  sampleRate: number,
  fftSize: number,
  state: FeatureState,
  time: number,
  dt: number,
): MusicParams {
  const bins = freq.length;
  const nyq = sampleRate / 2;
  const binHz = sampleRate / fftSize;

  const raw = {
    bass: bandEnergy(freq, sampleRate, bins, 20, 160),
    lowMid: bandEnergy(freq, sampleRate, bins, 160, 500),
    mid: bandEnergy(freq, sampleRate, bins, 500, 2000),
    high: bandEnergy(freq, sampleRate, bins, 2000, 8000),
    air: bandEnergy(freq, sampleRate, bins, 8000, 16000),
  };

  let sq = 0;
  for (let i = 0; i < wave.length; i++) {
    const v = (wave[i] - 128) / 128;
    sq += v * v;
  }
  const rms = Math.min(1, Math.sqrt(sq / wave.length) * 2.4);

  let peak = 0, flux = 0, wsum = 0, msum = 0;
  for (let i = 1; i < bins; i++) {
    const m = freq[i] / 255;
    if (m > peak) peak = m;
    const d = freq[i] - state.prev[i];
    if (d > 0) flux += d;
    const w = m * m;
    wsum += w * (i * binHz);
    msum += w;
  }
  state.prev.set(freq);
  flux = Math.min(1, (flux / (bins * 255)) * 14);
  const centroid = msum > 0 ? Math.min(1, (wsum / msum) / (nyq * 0.5)) : 0;

  // 自适应节拍：低频超过近期均值的一个倍数才触发，不是固定阈值模型
  const hist = state.bassHist;
  hist[state.histIdx] = raw.bass;
  state.histIdx = (state.histIdx + 1) % hist.length;
  state.histFilled = Math.min(hist.length, state.histFilled + 1);
  let avg = 0;
  for (let i = 0; i < state.histFilled; i++) avg += hist[i];
  avg /= Math.max(1, state.histFilled);
  state.beatCooldown = Math.max(0, state.beatCooldown - dt);
  if (raw.bass > avg * 1.35 + 0.015 && raw.bass > 0.06 && state.beatCooldown <= 0) {
    state.beatEnv = 1;
    state.beatCooldown = 0.17;
  }
  state.beatEnv *= Math.exp(-dt / 0.16);

  // 四频段各自的节奏：用频带内峰值与短时基线/帧间抬升做自适应 onset，
  // 不用平滑后的包络，避免把不同频段的节拍糊成同一个低频节拍。
  const bandPeaks = [
    bandPeak(freq, sampleRate, bins, 2000, 8000),
    bandPeak(freq, sampleRate, bins, 500, 2000),
    bandPeak(freq, sampleRate, bins, 160, 500),
    bandPeak(freq, sampleRate, bins, 20, 160),
  ];
  // 高频节奏密、低频节奏疏：基线与不应期按频段分层
  const TAU = [0.07, 0.09, 0.12, 0.16];
  const REFRACTORY = [0.055, 0.065, 0.08, 0.11];
  const bandBeat: [number, number, number, number] = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    const o = state.bandOnsets[i];
    const v = bandPeaks[i];
    o.recent += (v - o.recent) * (1 - Math.exp(-dt / TAU[i]));
    o.cooldown = Math.max(0, o.cooldown - dt);
    const rise = v - o.recent;
    const impulse = v - o.prev;
    o.prev = v;
    if (o.armed && o.cooldown <= 0 && v > 0.10 &&
      (rise > Math.max(0.045, o.recent * 0.22) || impulse > 0.11)) {
      o.env = Math.min(1, 0.6 + Math.max(rise, impulse) * 2.6);
      o.cooldown = REFRACTORY[i];
      o.armed = false;
    }
    // 回落才重新武装，避免一次鼓点连发
    if (rise < Math.max(0.008, o.recent * 0.06)) o.armed = true;
    o.env *= Math.exp(-dt / 0.10);
    bandBeat[i] = o.env;
  }

  const e = state.env;
  e.bass = envelope(e.bass, raw.bass, dt);
  e.lowMid = envelope(e.lowMid, raw.lowMid, dt);
  e.mid = envelope(e.mid, raw.mid, dt);
  e.high = envelope(e.high, raw.high, dt);
  e.air = envelope(e.air, raw.air, dt);
  e.rms = envelope(e.rms, rms, dt);
  e.peak = envelope(e.peak, peak, dt, 0.03, 0.3);
  e.flux = envelope(e.flux, flux, dt, 0.02, 0.25);
  e.centroid = envelope(e.centroid, centroid, dt, 0.08, 0.35);

  // 整首歌的音量动态范围：当前音量落在「全曲最静 → 全曲最响」的哪个位置。
  // 峰值/谷值用非对称时间常数：变大时迅速纳入，回落时按整首歌尺度慢慢松，
  // 这样一首歌里的强弱段落不会被局部归一化抹平，音量越大 loudness 越接近 1。
  const level = Math.min(1, rms * 0.82 + peak * 0.18);
  const d = state.dyn;
  if (level > d.ceil) d.ceil += (level - d.ceil) * (1 - Math.exp(-dt / 0.35));
  else d.ceil += (level - d.ceil) * (1 - Math.exp(-dt / 26));
  if (level < d.floor) d.floor += (level - d.floor) * (1 - Math.exp(-dt / 0.5));
  else d.floor += (level - d.floor) * (1 - Math.exp(-dt / 18));
  const span = Math.max(0.055, d.ceil - d.floor);
  const norm = Math.min(1, Math.max(0, (level - d.floor) / span));
  // 只做很轻的快起慢落，保证「实时变化」又不抖
  d.loudness = envelope(d.loudness, norm, dt, 0.11, 0.3);

  return {
    bass: e.bass,
    lowMid: e.lowMid,
    mid: e.mid,
    high: e.high,
    air: e.air,
    rms: e.rms,
    peak: e.peak,
    flux: e.flux,
    beat: state.beatEnv,
    centroid: e.centroid,
    loudness: d.loudness,
    bandBeat,
    // 实时链不做音高检测（2048 窗 + 逐帧谐波求和太贵，且实时本就不求准确）；
    // 需要主旋律时由离线时间线产出，见 pitch.ts
    pitch: 0,
    pitchConf: 0,
    time,
    dt,
  };
}
