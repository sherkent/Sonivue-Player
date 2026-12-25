import {
  SLOT_CONF, SLOT_LOUDNESS, SLOT_PITCH, SLOT_RMS, STRIDE,
  type AnalyzeRequest, type AnalyzeResponse, type Timeline,
} from './timelineCore';
import type { MusicParams } from '../engine/types';

/**
 * 离线音频时间线（对外入口）：整首歌解码后按固定 60Hz 逐帧做 FFT，
 * 得到「跟播放时钟对齐」的特征表。
 *
 * 为什么要离线算：
 *  1. 「速度跟整首歌的音量动态范围走」必须有全曲统计，实时滑动极值只能反映最近十几秒；
 *  2. 暂停 / seek / 换歌 / 多文件并发都不能影响特征，只有按 currentTime 查表才天然一致；
 *  3. 不再需要 Web Audio 实时分析链去接管或旁听 <audio>，从根上避开换歌无声、变速、卡顿。
 *
 * 为什么计算放在 Worker：
 *  解码只能用主线程的 OfflineAudioContext；逐帧 FFT、音高跟踪与两遍统计都在
 *  timeline.worker.ts 里连续跑完，不需要 setTimeout 让出，页面被隐藏时也不会被
 *  Chromium 的定时器节流拖慢（后台自动切歌依赖这条路保持低延迟）。
 */

export type { Timeline };

export interface AnalyzeOptions {
  onProgress?: (ratio: number) => void;
  /** 返回 true 时立即放弃（例如已经切歌） */
  canceled?: () => boolean;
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

/**
 * 解码整首歌并把前两路混成 mono → 交给 Worker 分析。
 * 内核只需要单声道，先混再传可以少搬一半数据；AudioBuffer 在本函数返回后即可释放。
 */
async function decodeMono(data: ArrayBuffer): Promise<AnalyzeRequest | null> {
  const audio = await decodeAudio(data);
  if (!audio || audio.duration <= 0) return null;
  const left = audio.getChannelData(0);
  const right = audio.numberOfChannels > 1 ? audio.getChannelData(1) : null;
  const mono = new Float32Array(audio.length);
  if (right) for (let i = 0; i < mono.length; i++) mono[i] = (left[i] + right[i]) * 0.5;
  else mono.set(left);
  return { mono, sampleRate: audio.sampleRate, duration: audio.duration };
}

/**
 * 把 PCM 移交给 Worker 并等结果。取消只能落到 Worker 上：进度消息是唯一的回传时机，
 * 主线程不对它做定时轮询——页面隐藏时定时器本身也会被节流，靠不住。
 */
function analyzeInWorker(pcm: AnalyzeRequest, opts: AnalyzeOptions): Promise<Timeline | null> {
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./timeline.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      // Worker 不可用时返回 null，由调用方退回实时分析链
      resolve(null);
      return;
    }
    let settled = false;
    const finish = (tl: Timeline | null): void => {
      if (settled) return;
      settled = true;
      worker.terminate();
      resolve(tl);
    };
    worker.onmessage = (event: MessageEvent<AnalyzeResponse>) => {
      const m = event.data;
      if (m.type === 'progress') {
        if (opts.canceled && opts.canceled()) { finish(null); return; }
        if (opts.onProgress) opts.onProgress(m.ratio);
        return;
      }
      if (m.type !== 'done') { finish(null); return; }
      if (opts.canceled && opts.canceled()) { finish(null); return; }
      finish({
        fps: m.fps, frames: m.frames, duration: m.duration,
        data: new Uint8Array(m.data), floorDb: m.floorDb, ceilDb: m.ceilDb,
      });
    };
    worker.onerror = () => finish(null);
    worker.onmessageerror = () => finish(null);
    worker.postMessage(pcm, [pcm.mono.buffer as ArrayBuffer]);
  });
}

/**
 * 分析整首歌，返回按时钟索引的特征表。
 * 解码或格式不支持时返回 null，由调用方退回实时分析。
 */
export async function analyzeAudio(
  data: ArrayBuffer,
  opts: AnalyzeOptions = {},
): Promise<Timeline | null> {
  if (opts.canceled && opts.canceled()) return null;
  const pcm = await decodeMono(data);
  if (!pcm) return null;
  if (opts.canceled && opts.canceled()) return null;
  return analyzeInWorker(pcm, opts);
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

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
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
