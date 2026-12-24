import type { MusicParams } from '../../types';

/** 一次跳跃的时间安排；落地时刻是倒排出来的目标拍点 */
export interface JumpStart {
  /** 蓄力时长（秒） */
  anticipate: number;
  /** 腾空时长（秒），由拍间隔驱动，不是常数 */
  flight: number;
  /** 本次落地应对齐的歌曲时刻 */
  landAt: number;
}

const MIN_INTERVAL = 0.3;
const MAX_INTERVAL = 1.5;
/** onset 上升沿判定阈值：beat 是自适应低频包络，这里只取「明显起拍」 */
const ONSET_EDGE = 0.55;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 跳跃调度器。核心是把起跳时刻倒排到「下一拍 − 蓄力 − 腾空」，让落地压在拍上，
 * 而不是听到拍子再跳（那样落地必然晚半拍到一拍）。
 *
 * 两条数据来源：
 *  1. 有离线时间线：直接用 `p.futureBeats`（未来 2 秒的真实拍点），精度最好；
 *  2. 只有实时兜底链：没有未来数据，改用最近测得的拍间隔预测下一拍，仍然倒排；
 *     预测不到时立刻起跳并接受一次偏晚的落地。
 *
 * 腾空时长始终 `拍间隔 × 0.62` 并夹在 [0.35, 0.80]：慢歌自然腾空更久。
 */
export class JumpScheduler {
  private interval = 0.62;
  private lastOnset = 0;
  private prevBeat = 0;
  private nextLand = -1;

  reset(): void {
    this.nextLand = -1;
    this.prevBeat = 0;
    this.lastOnset = 0;
  }

  /** 空闲时每帧轮询；返回非 null 表示「现在开始蓄力」 */
  poll(p: MusicParams): JumpStart | null {
    const t = p.songTime ?? 0;
    if (p.playing === false) {
      this.reset();
      return null;
    }
    this.trackInterval(p);
    if (this.nextLand < 0) this.plan(p, t);

    const flight = this.flight();
    const anticipate = Math.min(0.12, flight * 0.28);
    if (t < this.nextLand - flight - anticipate) return null;

    // 迟到时压缩腾空，落点仍然压在目标拍上
    const used = Math.max(0.26, Math.min(flight, this.nextLand - t - anticipate));
    const start: JumpStart = { anticipate, flight: used, landAt: this.nextLand };
    this.nextLand = -1;
    return start;
  }

  private flight(): number {
    return clamp(this.interval * 0.62, 0.35, 0.8);
  }

  private trackInterval(p: MusicParams): void {
    const beats = p.futureBeats;
    if (beats && beats.length >= 2) {
      const d = beats[1] - beats[0];
      if (d > MIN_INTERVAL && d < MAX_INTERVAL) this.interval = this.interval * 0.4 + d * 0.6;
      return;
    }
    // 没有前瞻时才靠 onset 上升沿量间隔，缓存下来供下一拍预测
    const b = p.beat;
    if (b > ONSET_EDGE && this.prevBeat <= ONSET_EDGE) {
      const t = p.songTime ?? 0;
      if (this.lastOnset > 0) {
        const d = t - this.lastOnset;
        if (d > MIN_INTERVAL && d < MAX_INTERVAL) this.interval = this.interval * 0.5 + d * 0.5;
      }
      this.lastOnset = t;
    }
    this.prevBeat = b;
  }

  private plan(p: MusicParams, t: number): void {
    const lead = this.flight() + Math.min(0.12, this.flight() * 0.28);
    const beats = p.futureBeats;
    if (beats && beats.length) {
      for (const b of beats) {
        if (b - lead >= t - 0.02) {
          this.nextLand = b;
          return;
        }
      }
      // 未来 2 秒内的拍都已经来不及：接受一次晚落地，下一拍再对齐
      this.nextLand = beats[0];
      return;
    }
    const predicted = this.lastOnset > 0 ? this.lastOnset + this.interval : 0;
    this.nextLand = predicted > t + 0.05 ? predicted : t + 0.05;
  }
}
