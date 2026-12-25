import type { EngineSettings, MusicParams } from '../../types';
import { MIDI_MIN, MIDI_MAX } from './keyboard';

export interface NoteEvent {
  midi: number;
  velocity: number;
  /** 主旋律音符：更亮、更宽、寿命更长；伴奏只是衬托 */
  hero: boolean;
}

/** C 大调五声音阶：相邻键连续或同时响都不刺耳，用来给伴奏选音 */
const PENTA = [0, 2, 4, 7, 9];
const ONSET_TH = 0.45;
/** 单帧最多发几个伴奏音，避免密集段落糊成一片 */
const MAX_ACCOMP = 2;
/** 连续这么多帧（约 2 秒）没有主旋律，就把最强伴奏升格为主角，避免纯音乐画面全暗 */
const PROMOTE_AFTER = 120;
/** 升格伴奏还要求当前段落足够响，否则安静段会凭空冒出主角 */
const PROMOTE_LOUDNESS = 0.35;
const ACCOMP_GAIN = 0.42;
/** 同一键在这个间隔内不重复触发主角：尾音抖动会造成同键反复重触发，画面上糊成一片 */
const HERO_GAP = 0.09;

type BandName = 'bass' | 'lowMid' | 'mid' | 'high';

interface Lane {
  band: BandName;
  keys: number[];
  cursor: number;
  home: number;
  lastEnv: number;
}

function pentaKeys(center: number, span: number): number[] {
  const out: number[] = [];
  const lo = Math.max(MIDI_MIN, center - span);
  const hi = Math.min(MIDI_MAX, center + span);
  for (let m = lo; m <= hi; m++) if (PENTA.includes(m % 12)) out.push(m);
  return out.length ? out : [center];
}

/**
 * 音符来源：主旋律优先，伴奏点缀。
 *
 * 主角来自离线时间线的主旋律音高（pitch.ts 的单音跟踪），音高变化才触发一次，
 * 天然形成「一条旋律线在上面走」的观感。
 *
 * 伴奏来自四路频段 onset，力度压到主角的四成左右，并且主动避开主角所在键附近，
 * 避免伴奏抢镜或与主角同键叠亮。
 *
 * 实时兜底链没有音高数据（pitch 恒为 0），此时连续 PROMOTE_AFTER 帧后把最强伴奏
 * 升格为主角，画面仍有主体，只是不那么准——降级但不空。
 */
export class NoteMapper {
  private lanes: Lane[];
  private events: NoteEvent[] = [];
  private lastPitch = 0;
  private heroIdle = 0;
  private lastHeroTime = -10;
  private lastHeroMidi = 0;
  private center = 60;

  constructor() {
    // bandBeat 顺序与 STREAM_BANDS 一致：high / mid / lowMid / bass
    const defs: Array<{ band: BandName; center: number; span: number }> = [
      { band: 'high', center: 72, span: 9 },
      { band: 'mid', center: 60, span: 9 },
      { band: 'lowMid', center: 48, span: 8 },
      { band: 'bass', center: 36, span: 8 },
    ];
    this.lanes = defs.map((d) => {
      const keys = pentaKeys(d.center, d.span);
      const home = Math.floor(keys.length / 2);
      return { band: d.band, keys, cursor: home, home, lastEnv: 0 };
    });
  }

  /** 供相机跟随的活跃音区中心 */
  get followMidi(): number { return Math.round(this.center); }

  reset(): void {
    for (const l of this.lanes) {
      l.cursor = l.home;
      l.lastEnv = 0;
    }
    this.events.length = 0;
    this.lastPitch = 0;
    this.heroIdle = 0;
    this.lastHeroTime = -10;
    this.lastHeroMidi = 0;
    this.center = 60;
  }

  /** 返回本帧事件；内部数组复用，调用方当帧消费、不要持有 */
  update(p: MusicParams, s: EngineSettings): NoteEvent[] {
    this.events.length = 0;
    const promote = this.heroIdle > PROMOTE_AFTER && p.loudness > PROMOTE_LOUDNESS;
    const t = p.songTime ?? 0;

    /* ── 主角：主旋律音高变化时触发 ── */
    const pm = p.pitch;
    const repeatGuard = pm === this.lastHeroMidi && t - this.lastHeroTime < HERO_GAP;
    if (pm > 0 && pm >= MIDI_MIN && pm <= MIDI_MAX && pm !== this.lastPitch && !repeatGuard) {
      // 力度反映真实强弱：安静段的主旋律就该是弱光，而不是固定亮度
      const vel = Math.min(1, Math.max(0.1, 0.18 + p.pitchConf * 0.37 + p.loudness * 0.45));
      this.events.push({ midi: pm, velocity: vel, hero: true });
      // 主角权重更高：相机更快地把视野带到旋律所在音区
      this.center += (pm - this.center) * 0.55;
      this.lastPitch = pm;
      this.lastHeroTime = t;
      this.lastHeroMidi = pm;
      this.heroIdle = 0;
    } else {
      if (pm === 0) this.lastPitch = 0;
      this.heroIdle++;
    }

    /* ── 伴奏：频段 onset，力度压低并避开主角 ── */
    const heroMidi = this.events.length > 0 ? this.events[0].midi : -1;
    let accomp = 0;
    for (let i = 0; i < this.lanes.length && accomp < MAX_ACCOMP && this.events.length < 3; i++) {
      const lane = this.lanes[i];
      const env = p.bandBeat[i] ?? 0;
      const rising = env > ONSET_TH && lane.lastEnv <= ONSET_TH;
      lane.lastEnv = env;
      if (!rising) continue;

      let step = Math.random() < 0.5 ? -1 : 1;
      if (Math.random() < 0.3) step *= 2;
      let next = lane.cursor + step;
      if (next < 0 || next >= lane.keys.length) next = lane.cursor - step;
      lane.cursor = Math.min(lane.keys.length - 1, Math.max(0, next));

      let midi = lane.keys[lane.cursor];
      // 与主角同键或贴太近就再跳一格，避免两个音在同一根光柱上叠加
      if (heroMidi > 0 && Math.abs(midi - heroMidi) < 2) {
        const away = lane.cursor + (midi <= heroMidi ? -2 : 2);
        midi = lane.keys[Math.min(lane.keys.length - 1, Math.max(0, away))];
        if (Math.abs(midi - heroMidi) < 2) continue;
      }

      const power = Math.max(0.12, p[lane.band] * s.sensitivity);
      // 降级模式：没有主旋律时，第一颗伴奏临时顶上主角位
      const isHero = promote && accomp === 0 && heroMidi < 0;
      this.events.push({
        midi,
        velocity: isHero ? Math.max(0.35, power * 0.8) : power * ACCOMP_GAIN,
        hero: isHero,
      });
      if (isHero) this.heroIdle = 0;
      accomp++;
    }

    return this.events;
  }
}
