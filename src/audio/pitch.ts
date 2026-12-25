/**
 * 主旋律音高跟踪：从单帧幅度谱里挑出「最像主旋律」的那一个音高。
 *
 * 为什么不用谱峰直接映射：
 *  一个音会同时产生基频与一串谐波（2f/3f/4f…），逐峰映射会把一个音炸成五六个键。
 *  这里用谐波求和（只留基频），再做八度约束与时间先验，保证「一个音 = 一个键」。
 *
 * 为什么只做单音：
 *  流行歌里人声/主奏通常是单声部，抓准这一条线，画面就有主角；
 *  逐音复音转录是研究级难题，做不准反而满屏乱跳。
 *
 * 时间连续性：
 *  真实旋律相邻帧不会大幅跳动。用「上一帧音高」做先验加分，并加切换滞回，
 *  避免检测抖动导致音符在相邻键上反复横跳。
 */

/** 候选音高范围：C3–E6，覆盖人声与常见主奏，避开贝斯线与极高泛音 */
const MIDI_LO = 48;
const MIDI_HI = 88;
/** 参与求和的谐波数：太低漏掉音色，太高容易落到别的音上 */
const HARMONICS = 6;
/** 能量低于此值视为静音，不做检测（省算力，也避免静音段乱跳） */
const SILENCE_RMS = 0.015;
/** 新候选要超过当前音的这么多倍才允许切换 */
const SWITCH_RATIO = 1.18;
/** 切换后至少保持若干帧，避免帧间抖动 */
const MIN_HOLD = 2;
/** 时间先验强度：越大越倾向于保持音高连续 */
const PRIOR_GAIN = 0.45;
const PRIOR_SCALE = 4;
/** 能量相比上一帧上涨这么多，才算「新音起音」，允许换音高（留一点余量容忍抖动） */
const ONSET_RISE = 1.01;
/** 没有起音时，音高最多保持这么多帧（约 170ms）就必须接受候选，避免卡死 */
const MAX_HOLD = 10;

export interface PitchResult {
  /** MIDI 音高，0 表示无明确主旋律 */
  midi: number;
  /** 0..1，第一名相对第二名的优势 */
  conf: number;
}

export class PitchTracker {
  private binHz: number;
  private bins: number;
  private scores = new Float32Array(MIDI_HI - MIDI_LO + 1);
  private cur = 0;
  private curScore = 0;
  private hold = 0;
  private prevRms = 0;
  private out: PitchResult = { midi: 0, conf: 0 };

  constructor(sampleRate: number, fftSize: number) {
    this.binHz = sampleRate / fftSize;
    this.bins = fftSize >> 1;
  }

  reset(): void {
    this.cur = 0;
    this.curScore = 0;
    this.hold = 0;
  }

  /**
   * 单帧检测。mag 为线性幅度谱（长度 >= bins）。
   * 返回的对象每帧复用，调用方当帧消费。
   */
  update(mag: Float32Array, rms: number): PitchResult {
    // 起音判定：新音开始的那一刻能量抬升，音高才允许改变。
    // 尾音（渐弱）阶段能量在降，此时谐波比例随频率先后衰减而变化，
    // 强行接受候选会让一个长音被拆成十几个音，画面上糊成一片。
    const rising = rms > this.prevRms * ONSET_RISE;
    this.prevRms = rms;

    if (rms < SILENCE_RMS) {
      // 静音：音高归零，但保留 hold 让下一段延续时不至于误判
      this.out.midi = 0;
      this.out.conf = 0;
      this.curScore = 0;
      return this.out;
    }

    const n = this.scores.length;
    let best = -1;
    let second = -1;
    let bestIdx = 0;
    let bestAdj = 0;

    for (let i = 0; i < n; i++) {
      const midi = MIDI_LO + i;
      const raw = this.scoreAt(midi, mag);
      this.scores[i] = raw;
      if (raw > best) {
        second = best;
        best = raw;
        bestIdx = i;
      } else if (raw > second) {
        second = raw;
      }
    }

    if (best <= 1e-6) {
      this.out.midi = 0;
      this.out.conf = 0;
      return this.out;
    }

    // 时间先验：离上一帧音高越近，加分越多。只影响选择，不改变原始分数
    for (let i = 0; i < n; i++) {
      const adj = this.cur > 0 ? this.scores[i] * (1 + PRIOR_GAIN * Math.exp(-Math.abs(MIDI_LO + i - this.cur) / PRIOR_SCALE)) : this.scores[i];
      if (adj > bestAdj) {
        bestAdj = adj;
        bestIdx = i;
      }
    }

    const cand = MIDI_LO + bestIdx;
    const candScore = this.scores[bestIdx];
    // 同帧比较：候选与「当前音高在本帧的分数」才可比。
    // 拿候选去比历史平滑值会因量纲不同而永远慢一拍（旧音高的历史分数偏高）。
    const curRaw = this.cur > 0 ? this.scores[this.cur - MIDI_LO] : 0;

    if (this.cur === 0) {
      this.cur = cand;
      this.curScore = candScore;
      this.hold = 1;
    } else if (cand === this.cur) {
      this.curScore = this.curScore * 0.6 + candScore * 0.4;
      this.hold++;
    } else if ((rising || this.hold >= MAX_HOLD) && this.hold >= MIN_HOLD &&
      candScore > curRaw * this.switchNeed(cand)) {
      // 只有起音时（或保持过久）才换音高，且新音必须明显压过旧音
      this.cur = cand;
      this.curScore = candScore;
      this.hold = 1;
    } else {
      // 尾音衰减中／证据不足：锁定当前音高，并让它的分数向本帧实际值靠拢
      this.curScore = this.curScore * 0.6 + curRaw * 0.4;
      this.hold++;
    }

    const rival = Math.max(0, second);
    this.out.midi = this.cur;
    this.out.conf = Math.min(1, Math.max(0, ((curRaw - rival) / (curRaw + rival + 1e-6)) * 2.2));
    return this.out;
  }

  /** 切换所需的分数倍率：大跳需要更强证据，真实旋律以级进为主 */
  private switchNeed(cand: number): number {
    const jump = Math.abs(cand - this.cur);
    if (jump > 7) return SWITCH_RATIO * 1.7;
    if (jump > 4) return SWITCH_RATIO * 1.25;
    return SWITCH_RATIO;
  }

  /** 候选音高的谐波能量和，除以权重和让不同基频可比 */
  private scoreAt(midi: number, mag: Float32Array): number {
    const f0 = 440 * Math.pow(2, (midi - 69) / 12);
    const b0 = f0 / this.binHz;
    if (b0 < 1) return 0;
    let sum = 0;
    let wsum = 0;
    for (let h = 1; h <= HARMONICS; h++) {
      const b = b0 * h;
      if (b >= this.bins - 1) break;
      const w = 1 / Math.pow(h, 0.9);
      // ±1 bin 取最大：容忍 FFT 泄漏与轻微音高偏移
      const i = Math.round(b);
      let v = mag[i] || 0;
      const l = mag[i - 1] || 0;
      const r = mag[i + 1] || 0;
      if (l > v) v = l;
      if (r > v) v = r;
      sum += v * w;
      wsum += w;
    }
    return wsum > 0 ? sum / wsum : 0;
  }
}
