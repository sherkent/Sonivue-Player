import * as THREE from 'three';
import type { VisualMode } from '../types';
import type { EngineSettings, MusicParams, QualityLevel, ShaderPalette } from '../../types';
import { PillarField, pillarDir, pillarPos } from './path';
import { Orb } from './orb';
import { HopCamera } from './camera';
import { JumpScheduler, type JumpStart } from './jump';
import { TrailParticles } from './particles';
import { Ripples } from './ripple';

const ORB_R = 0.55;
/** 落地反馈持续时长：球体回弹与柱子闪光在这段时间内收尾 */
const IMPACT_TIME = 0.18;
/** seek 判定阈值（歌曲时间跳变超过它就算 seek） */
const SEEK_JUMP = 0.35;

type Phase = 'idle' | 'anticipate' | 'flight' | 'impact';

/**
 * 浮空柱跳跃模式：球在一条程序化缓弯路径上跳向下一根柱子。
 *
 * 四个驱动力严格分工（对应呈现效果 spec 第三节）：
 *  - beat   → 起跳时机（倒排到下一拍，落地压在拍上）
 *  - bass   → 柱高（临界阻尼弹簧，不是直接抄包络）
 *  - loudness → 起跳弧度与落地力度上限
 *  - rms    → 落地挤压与波纹强度
 *  - high/air → 粒子数量与闪烁
 *
 * 需要真实深度（球被柱子遮挡），所以这个 scene 的材质不开 depthTest:false，
 * 由宿主那个常开深度的 sceneRT 承担。
 */
export class HopMode implements VisualMode {
  readonly scene = new THREE.Scene();
  private cam: HopCamera;
  private field = new PillarField();
  private orb = new Orb(ORB_R);
  private particles = new TrailParticles(1);
  private ripples = new Ripples();
  private jumper = new JumpScheduler();
  private fog: THREE.FogExp2;
  private bg = new THREE.Color();
  private key = new THREE.DirectionalLight(0xffffff, 1.0);
  private amb = new THREE.HemisphereLight(0xffffff, 0x101820, 0.6);

  /** 当前所在柱号（角色已落地的那根） */
  private index = 0;
  /** 正在飞向的柱号 */
  private targetIndex = 0;
  private phase: Phase = 'idle';
  private timer = 0;
  private plan: JumpStart | null = null;
  private squash = 0;
  private lastSong = -1;
  private emitAcc = 0;

  private pos = new THREE.Vector3();
  private from = new THREE.Vector3();
  private dir = new THREE.Vector3(0, 0, 1);
  private anchorTmp = new THREE.Vector3();

  constructor(aspect: number) {
    this.cam = new HopCamera(aspect);

    // 雾密度必须留出「能看到前方七八根柱子」的纵深，太浓会把整条路径糊成背景色
    this.fog = new THREE.FogExp2(0x0b0f12, 0.022);
    this.scene.fog = this.fog;
    this.scene.background = this.bg;

    this.key.position.set(4, 9, 3);
    this.amb.position.set(0, 9, 0);
    this.scene.add(this.field.mesh, this.orb.mesh, this.particles.points, this.ripples.group, this.key, this.amb);

    this.pos.copy(this.anchor(0));
    this.orb.mesh.position.copy(this.pos);
    pillarDir(0, this.dir);
    this.cam.update(1, this.pos, this.dir);
  }

  get camera(): THREE.PerspectiveCamera { return this.cam.camera; }

  setAspect(aspect: number): void {
    this.cam.setAspect(aspect);
  }

  setPalette(p: ShaderPalette): void {
    this.bg.setRGB(p.base[0], p.base[1], p.base[2]);
    this.fog.color.copy(this.bg);
    this.field.setPalette(p);
    this.orb.setPalette(p);
    this.particles.setPalette(p);
    this.ripples.setPalette(p);
    this.key.color.setRGB(p.cool[0] * 0.75 + 0.25, p.cool[1] * 0.75 + 0.25, p.cool[2] * 0.75 + 0.25);
    this.amb.color.setRGB(p.halo[0], p.halo[1], p.halo[2]);
  }

  setQuality(q: QualityLevel): void {
    this.field.setQuality(q);
    this.particles.setQuality(q);
  }

  update(p: MusicParams, s: EngineSettings, dpr: number): void {
    const dt = Math.min(0.05, Math.max(0.001, p.dt));
    const songTime = p.songTime ?? 0;

    // seek / 切歌：位置跳变就吸附重排，不做跨越整首歌的插值
    if (this.lastSong < 0 || Math.abs(songTime - this.lastSong) > SEEK_JUMP) this.resync();
    this.lastSong = songTime;

    this.stepMachine(p, s, dt);
    this.field.update(p, s, dt, this.index);
    this.emitAmbient(p, dt);

    pillarDir(this.phase === 'flight' ? this.targetIndex : this.index, this.dir);
    this.orb.mesh.position.copy(this.pos);
    this.orb.apply(
      dt,
      this.squash,
      1 + Math.sin(p.time * 1.7) * 0.04 + p.bass * 0.05,
      0.8 + p.beat * 0.7 + p.loudness * 0.45,
      0.35 + p.high * 0.6,
    );
    this.cam.update(dt, this.pos, this.dir);
    this.particles.setDpr(dpr);
    this.particles.update(dt);
    this.ripples.update(dt);
  }

  /* ── 跳跃状态机：蓄力 → 腾空 → 落地 → 待机 ── */
  private stepMachine(p: MusicParams, s: EngineSettings, dt: number): void {
    if (this.phase === 'idle') {
      this.squash *= Math.exp(-dt * 10);
      this.pos.copy(this.anchor(this.index));
      if (p.playing !== false) {
        const plan = this.jumper.poll(p);
        if (plan) {
          this.plan = plan;
          this.phase = 'anticipate';
          this.timer = 0;
        }
      }
      return;
    }

    if (this.phase === 'anticipate') {
      this.timer += dt;
      const plan = this.plan;
      const dur = plan ? Math.max(0.04, plan.anticipate) : 0.1;
      const u = Math.min(1, this.timer / dur);
      // 蓄力：向下压缩，底部光效增强由 squash 带来的球体压扁表现
      this.squash = 0.45 * u * u;
      this.pos.copy(this.anchor(this.index));
      this.pos.y -= 0.1 * u;
      if (u >= 1) {
        this.phase = 'flight';
        this.timer = 0;
        this.from.copy(this.pos);
        this.targetIndex = this.index + 1;
      }
      return;
    }

    if (this.phase === 'flight') {
      const plan = this.plan;
      this.timer += dt;
      const dur = plan ? Math.max(0.12, plan.flight) : 0.5;
      const u = Math.min(1, this.timer / dur);
      const to = this.anchor(this.targetIndex);
      this.pos.lerpVectors(this.from, to, u);
      // 抛物线：弧高由全曲相对音量决定（越响跳得越高），落点仍是柱顶
      const arc = 0.55 + p.loudness * s.sensitivity * 1.15;
      this.pos.y += arc * Math.sin(Math.PI * u);
      this.squash = -0.16 * Math.sin(Math.PI * u);
      this.emitAcc += (16 + p.high * 110 + p.air * 55) * dt;
      while (this.emitAcc >= 1) {
        this.emitAcc -= 1;
        this.emitTrail(p);
      }
      if (u >= 1) {
        this.phase = 'impact';
        this.timer = 0;
        // 落地挤压与波纹强度主要由整体音量决定，但封顶，避免爆音段把球压扁成饼
        this.squash = 0.45 + Math.min(0.35, p.rms * 0.5);
        this.field.flashAt(this.targetIndex);
        this.ripples.spawn(this.anchor(this.targetIndex), 0.7 + p.rms * 0.9);
        this.emitBurst(p);
        this.index = this.targetIndex;
        this.field.advance(1);
      }
      return;
    }

    // impact：回弹 + 收尾
    this.timer += dt;
    this.squash *= Math.exp(-dt * 9);
    this.pos.copy(this.anchor(this.index));
    if (this.timer >= IMPACT_TIME) {
      this.phase = 'idle';
      this.plan = null;
    }
  }

  private anchor(i: number): THREE.Vector3 {
    pillarPos(i, this.anchorTmp);
    this.anchorTmp.y = this.field.topY(i) + ORB_R;
    return this.anchorTmp;
  }

  /** seek / 换歌：全部状态吸附到当前柱，柱高直接对齐，粒子清空 */
  private resync(): void {
    this.phase = 'idle';
    this.plan = null;
    this.timer = 0;
    this.squash = 0;
    this.emitAcc = 0;
    this.jumper.reset();
    this.field.snap();
    this.particles.clear();
    this.pos.copy(this.anchor(this.index));
    this.orb.mesh.position.copy(this.pos);
    this.cam.reset();
  }

  /** 腾空拖尾：向后方喷射，逐粒衰减 */
  private emitTrail(p: MusicParams): void {
    const spread = 0.22;
    this.particles.emit(
      this.pos.x + (Math.random() - 0.5) * spread,
      this.pos.y + (Math.random() - 0.5) * spread,
      this.pos.z + (Math.random() - 0.5) * spread,
      (Math.random() - 0.5) * 0.9 - this.dir.x * 1.6,
      (Math.random() - 0.5) * 0.9,
      (Math.random() - 0.5) * 0.9 - this.dir.z * 1.6,
      0.55 + p.high * 0.45,
      1.6 + p.high * 2.2,
    );
  }

  /** 待机也保留少量缓慢漂浮的粒子，场景不会完全静止 */
  private emitAmbient(p: MusicParams, dt: number): void {
    this.emitAcc += (3 + p.high * 10) * dt;
    while (this.emitAcc >= 1) {
      this.emitAcc -= 1;
      this.particles.emit(
        this.pos.x + (Math.random() - 0.5) * 3.2,
        this.pos.y + (Math.random() - 0.2) * 1.8,
        this.pos.z + (Math.random() - 0.5) * 3.2,
        (Math.random() - 0.5) * 0.25,
        0.12 + Math.random() * 0.2,
        (Math.random() - 0.5) * 0.25,
        1.2 + Math.random() * 0.9,
        1.1 + Math.random() * 1.1,
      );
    }
  }

  /** 落地冲击：一圈向四周扩散的粒子 */
  private emitBurst(p: MusicParams): void {
    const n = Math.round(10 + p.rms * 20);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.4;
      const sp = 1.4 + Math.random() * 1.8;
      this.particles.emit(
        this.pos.x, this.pos.y - ORB_R * 0.8, this.pos.z,
        Math.cos(a) * sp, 0.7 + Math.random() * 1.1, Math.sin(a) * sp,
        0.7 + Math.random() * 0.4,
        1.8 + Math.random() * 1.6,
      );
    }
  }

  dispose(): void {
    this.field.dispose();
    this.orb.dispose();
    this.particles.dispose();
    this.ripples.dispose();
  }
}
