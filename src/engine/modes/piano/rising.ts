import * as THREE from 'three';
import type { ShaderPalette } from '../../types';
import { MIDI_MIN, MIDI_MAX, keyCenterX, strikeZ, glowY } from './keyboard';

/** 光柱最大高度与上升速度：边演边长，不需要预知音符长度 */
const MAX_H = 7;
const RISE_SPEED = 5.2;
const GAIN = 2.0;

/**
 * 上升光柱：每个 MIDI 键一根，单 InstancedMesh。
 * 几何原点移到柱底，scale.y 即向上生长的高度；寿命到顶后颜色衰减为 0，
 * 在加色混合下自然隐去，不做实体销毁。
 */
export class RisingNotes {
  readonly mesh: THREE.InstancedMesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>;

  /** <0 表示该键当前没有光柱 */
  private age = new Float32Array(MIDI_MAX + 1).fill(-1);
  private ttl = new Float32Array(MIDI_MAX + 1);
  private vel = new Float32Array(MIDI_MAX + 1);
  private hero = new Uint8Array(MIDI_MAX + 1);
  private dummy = new THREE.Object3D();
  private tint = new THREE.Color();
  private cool = new THREE.Color(0.5, 0.8, 1);
  private warm = new THREE.Color(1, 0.8, 0.5);

  constructor() {
    const geo = new THREE.BoxGeometry(0.4, 1, 0.14);
    geo.translate(0, 0.5, 0);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    this.mesh = new THREE.InstancedMesh(geo, mat, MIDI_MAX - MIDI_MIN + 1);
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.renderOrder = 4;
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) this.hide(m);
    this.flush();
  }

  private slot(midi: number): number { return midi - MIDI_MIN; }

  private hide(midi: number): void {
    this.dummy.position.set(keyCenterX(midi), glowY(midi), strikeZ(midi));
    this.dummy.scale.set(1, 0, 1);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(this.slot(midi), this.dummy.matrix);
    this.mesh.setColorAt(this.slot(midi), this.tint.setRGB(0, 0, 0));
  }

  spawn(midi: number, velocity: number, hero = false): void {
    if (midi < MIDI_MIN || midi > MIDI_MAX) return;
    if (hero) {
      // 主角唯一：同时只允许一根主角柱。否则检测抖动会让相邻键一起亮成宽光带，
      // 画面上就糊成「一片」而不是清晰的一根根光柱。
      // 只缩短旧主角的剩余寿命让它快速淡出，不直接改标志，避免暖→冷突变。
      for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
        if (m === midi || this.hero[m] === 0 || this.age[m] < 0) continue;
        this.ttl[m] = Math.min(this.ttl[m], this.age[m] + 0.22);
      }
    }
    this.vel[midi] = Math.min(1, Math.max(0, velocity));
    this.hero[midi] = hero ? 1 : 0;
    this.ttl[midi] = (hero ? 1.1 : 0.9) + this.vel[midi] * (hero ? 0.9 : 0.7);
    this.age[midi] = 0;
  }

  clear(): void {
    this.age.fill(-1);
    this.hero.fill(0);
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) this.hide(m);
    this.flush();
  }

  setPalette(p: ShaderPalette): void {
    this.cool.setRGB(p.cool[0], p.cool[1], p.cool[2]);
    this.warm.setRGB(p.warm[0], p.warm[1], p.warm[2]);
  }

  update(dt: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
      if (this.age[m] < 0) continue;
      const a = this.age[m] + step;
      if (a >= this.ttl[m]) {
        this.age[m] = -1;
        this.hide(m);
        continue;
      }
      this.age[m] = a;
      const isHero = this.hero[m] === 1;
      const h = Math.min(MAX_H, (isHero ? 0.45 : 0.2) + a * RISE_SPEED * (isHero ? 1.3 : 1));
      const alpha = 1 - a / this.ttl[m];
      this.dummy.position.set(keyCenterX(m), glowY(m), strikeZ(m));
      // 主角柱更宽、更厚、更亮：强度差距不靠颜色区分也能一眼看出主角
      this.dummy.scale.set(isHero ? 1.9 : 1, h, isHero ? 1.5 : 1);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(this.slot(m), this.dummy.matrix);
      const g = alpha * (0.7 + this.vel[m] * 1.1) * GAIN * (isHero ? 1.6 : 0.6);
      this.mesh.setColorAt(this.slot(m), this.tint.copy(isHero ? this.warm : this.cool).multiplyScalar(g));
    }
    this.flush();
  }

  private flush(): void {
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}
