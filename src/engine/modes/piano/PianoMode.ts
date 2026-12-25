import * as THREE from 'three';
import type { VisualMode } from '../types';
import type { EngineSettings, MusicParams, QualityLevel, ShaderPalette } from '../../types';
import { Keyboard, keyCenterX, strikeZ, glowY } from './keyboard';
import { PianoBody } from './body';
import { RisingNotes } from './rising';
import { PianoCamera } from './camera';
import { NoteMapper } from './notes';
import { TrailParticles } from '../hop/particles';

/** seek 判定阈值（歌曲时间跳变超过它就算 seek） */
const SEEK_JUMP = 0.35;

/**
 * 虚拟钢琴模式：88 键琴床横在画面下方，音符从被触发的键面升起，
 * 视野只取约 4 个八度并跟随活跃音区平移。
 *
 * 驱动力（阶段 1 占位，接口与阶段 3 真音高一致）：
 *  - bandBeat 四路 onset → 四个音区的按键触发（NoteMapper）
 *  - 频段能量 → 力度，决定发光强度、光柱寿命与粒子数量
 *  - bass / loudness → 背景轻微呼吸
 *  - high → 环境漂浮星尘密度
 *
 * 辉光完全交给共享 PostChain 的 bloom：发光面与光柱用加色 Basic，亮度可超 1。
 */
export class PianoMode implements VisualMode {
  readonly scene = new THREE.Scene();
  private cam: PianoCamera;
  private keyboard = new Keyboard();
  private body = new PianoBody();
  private rising = new RisingNotes();
  private particles = new TrailParticles(1);
  private mapper = new NoteMapper();
  private base = new THREE.Color();
  private bg = new THREE.Color();
  private fog: THREE.FogExp2;
  private keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
  private amb = new THREE.HemisphereLight(0xffffff, 0x0a0d12, 0.8);
  private lastSong = -1;
  private emitAcc = 0;

  constructor(aspect: number) {
    this.cam = new PianoCamera(aspect);
    this.fog = new THREE.FogExp2(0x0b0f12, 0.016);
    this.scene.fog = this.fog;
    this.scene.background = this.bg;
    this.keyLight.position.set(-6, 14, 10);
    this.amb.position.set(0, 12, 0);
    this.scene.add(this.keyboard.group, this.body.group, this.rising.mesh, this.particles.points, this.keyLight, this.amb);
    this.cam.update(0.016, 60);
  }

  get camera(): THREE.PerspectiveCamera { return this.cam.camera; }

  setAspect(aspect: number): void { this.cam.setAspect(aspect); }

  /** 设置里的「视野远近」：0 特写 4 个八度，1 完整 88 键 + 琴身 */
  setZoom(zoom: number): void {
    this.cam.setZoom(zoom);
    // 琴身在 0.3–0.8 之间渐显：特写时保持纯粹键盘，全景时给出完整钢琴轮廓
    const t = Math.min(1, Math.max(0, (zoom - 0.3) / 0.5));
    this.body.setReveal(t * t * (3 - 2 * t));
  }

  setPalette(p: ShaderPalette): void {
    this.base.setRGB(p.base[0], p.base[1], p.base[2]);
    this.bg.copy(this.base);
    this.fog.color.copy(this.base);
    this.keyboard.setPalette(p);
    this.body.setPalette(p);
    this.rising.setPalette(p);
    this.particles.setPalette(p);
    this.keyLight.color.setRGB(0.6 + p.cool[0] * 0.4, 0.6 + p.cool[1] * 0.4, 0.6 + p.cool[2] * 0.4);
    this.amb.color.setRGB(p.halo[0], p.halo[1], p.halo[2]);
  }

  setQuality(q: QualityLevel): void {
    this.particles.setQuality(q);
  }

  update(p: MusicParams, s: EngineSettings, dpr: number): void {
    const dt = Math.min(0.05, Math.max(0.001, p.dt));
    const songTime = p.songTime ?? 0;
    // seek / 切歌：清空在场光柱与粒子，不做跨越整首歌的插值
    if (this.lastSong < 0 || Math.abs(songTime - this.lastSong) > SEEK_JUMP) this.resync();
    this.lastSong = songTime;

    this.bg.copy(this.base).multiplyScalar(1 + p.bass * 0.25 + p.loudness * 0.1);

    if (p.playing !== false) {
      const events = this.mapper.update(p, s);
      for (const e of events) {
        this.keyboard.strike(e.midi, e.velocity, e.hero);
        this.rising.spawn(e.midi, e.velocity, e.hero);
        this.emitBurst(e.midi, e.velocity, e.hero);
      }
    }
    this.keyboard.update(dt);
    this.rising.update(dt);
    this.particles.setDpr(dpr);
    this.particles.update(dt);
    this.emitAmbient(p, dt);
    this.cam.update(dt, this.mapper.followMidi);
  }

  /** 按键触发：一小簇向上扩散的粒子，力度越大越多越快；主角粒子更密更急 */
  private emitBurst(midi: number, velocity: number, hero: boolean): void {
    const x = keyCenterX(midi);
    const y = glowY(midi) + 0.1;
    const z = strikeZ(midi);
    const n = Math.round((hero ? 5 : 3) + velocity * (hero ? 7 : 6));
    const spread = hero ? 1.6 : 1;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = (0.3 + Math.random() * 0.7) * spread;
      this.particles.emit(
        x, y, z,
        Math.cos(a) * sp * 0.4,
        (1.1 + velocity * 2.2 + Math.random() * 0.6) * (hero ? 1.35 : 1),
        Math.sin(a) * sp * 0.4,
        0.7 + velocity * 0.6,
        1.4 + velocity * 1.6,
      );
    }
  }

  /** 环境星尘：跟随视窗附近缓慢上浮，静止时也保留一点生气 */
  private emitAmbient(p: MusicParams, dt: number): void {
    this.emitAcc += (2 + p.high * 8) * dt;
    while (this.emitAcc >= 1) {
      this.emitAcc -= 1;
      const cx = keyCenterX(this.mapper.followMidi);
      this.particles.emit(
        cx + (Math.random() - 0.5) * 26,
        Math.random() * 5,
        (Math.random() - 0.5) * 6,
        (Math.random() - 0.5) * 0.15,
        0.25 + Math.random() * 0.35,
        (Math.random() - 0.5) * 0.15,
        2.2 + Math.random() * 1.5,
        0.9 + Math.random() * 0.8,
      );
    }
  }

  private resync(): void {
    this.mapper.reset();
    this.rising.clear();
    this.particles.clear();
    this.keyboard.reset();
    this.cam.reset();
    this.emitAcc = 0;
  }

  dispose(): void {
    this.keyboard.dispose();
    this.body.dispose();
    this.rising.dispose();
    this.particles.dispose();
  }
}
