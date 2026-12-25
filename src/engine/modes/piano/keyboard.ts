import * as THREE from 'three';
import type { ShaderPalette } from '../../types';

/** 88 键标准 MIDI 范围（A0–C8） */
export const MIDI_MIN = 21;
export const MIDI_MAX = 108;
const KEY_COUNT = MIDI_MAX - MIDI_MIN + 1;

/** 白键尺寸（世界单位）：白键宽是整条键盘的布局基准 */
const WHITE_W = 1;
const WHITE_D = 4.4;
/** 键盘纵深：琴身建模必须按同一比例尺对齐，否则挡木与前板会错位 */
export const KEY_DEPTH = WHITE_D;
const KEY_H = 0.22;
/** 黑键更窄、更短、抬高并靠后，与白键后缘对齐 */
const BLACK_W = 0.58;
const BLACK_D = 2.8;
const BLACK_H = 0.24;
const BLACK_Y = 0.16;
const BLACK_Z = -(WHITE_D - BLACK_D) / 2;
/** 按下时的下沉行程 */
const SINK = 0.1;

const WHITE_COUNT = 52;
const BLACK_COUNT = 36;
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);

export function isBlackKey(midi: number): boolean { return BLACK_PCS.has(midi % 12); }

/** midi → 世界坐标与实例槽位的静态表，模块加载时算一次 */
const keyX = new Float32Array(MIDI_MAX + 1);
const whiteSlot = new Int16Array(MIDI_MAX + 1).fill(-1);
const blackSlot = new Int16Array(MIDI_MAX + 1).fill(-1);
(function layout(): void {
  let w = 0;
  let b = 0;
  for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
    if (isBlackKey(m)) {
      blackSlot[m] = b++;
      // 黑键左侧必是白键，黑键中心落在左白键右缘
      keyX[m] = keyX[m - 1] + WHITE_W / 2;
    } else {
      whiteSlot[m] = w;
      keyX[m] = w * WHITE_W;
      w++;
    }
  }
})();

export function keyCenterX(midi: number): number { return keyX[midi]; }
export function firstWhiteX(): number { return 0; }
export function lastWhiteX(): number { return (WHITE_COUNT - 1) * WHITE_W; }
/** 光柱起点：从键面前缘附近升起 */
export function strikeZ(midi: number): number {
  return isBlackKey(midi) ? BLACK_Z + BLACK_D * 0.3 : WHITE_D * 0.3;
}
/** 发光面高度（贴键面上方一点点） */
export function glowY(midi: number): number {
  return isBlackKey(midi) ? BLACK_Y + BLACK_H / 2 + 0.015 : KEY_H / 2 + 0.015;
}

/**
 * 88 键琴床：白键 / 黑键 / 各自的发光面共 4 个 InstancedMesh + 一块底座。
 * 键体用 Lambert 拿立体感，发光面用加色 Basic，亮度交给 PostChain 的 bloom 出辉光。
 * 每个键只有 press（0..1）一个状态：strike 置 1，随后指数衰减，光效慢慢散去。
 */
export class Keyboard {
  readonly group = new THREE.Group();

  private whiteBody: THREE.InstancedMesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>;
  private blackBody: THREE.InstancedMesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>;
  private whiteGlow: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private blackGlow: THREE.InstancedMesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  private baseBoard: THREE.Mesh<THREE.BoxGeometry, THREE.MeshLambertMaterial>;

  private press = new Float32Array(MIDI_MAX + 1);
  private level = new Float32Array(MIDI_MAX + 1);
  private hero = new Uint8Array(MIDI_MAX + 1);
  private dummy = new THREE.Object3D();
  private tint = new THREE.Color();
  private cool = new THREE.Color(0.4, 0.8, 1);
  private warm = new THREE.Color(1, 0.8, 0.5);
  private whiteBase = new THREE.Color(0.62, 0.66, 0.7);
  private blackBase = new THREE.Color(0.05, 0.06, 0.08);

  constructor() {
    const whiteGeo = new THREE.BoxGeometry(WHITE_W * 0.92, KEY_H, WHITE_D);
    const blackGeo = new THREE.BoxGeometry(BLACK_W, BLACK_H, BLACK_D);
    const whiteGlowGeo = new THREE.PlaneGeometry(WHITE_W * 0.92, WHITE_D);
    whiteGlowGeo.rotateX(-Math.PI / 2);
    const blackGlowGeo = new THREE.PlaneGeometry(BLACK_W, BLACK_D);
    blackGlowGeo.rotateX(-Math.PI / 2);

    this.whiteBody = new THREE.InstancedMesh(whiteGeo, new THREE.MeshLambertMaterial({ color: 0xffffff }), WHITE_COUNT);
    this.blackBody = new THREE.InstancedMesh(blackGeo, new THREE.MeshLambertMaterial({ color: 0xffffff }), BLACK_COUNT);
    const glowMat = (): THREE.MeshBasicMaterial => new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false,
    });
    this.whiteGlow = new THREE.InstancedMesh(whiteGlowGeo, glowMat(), WHITE_COUNT);
    this.blackGlow = new THREE.InstancedMesh(blackGlowGeo, glowMat(), BLACK_COUNT);
    for (const m of [this.whiteBody, this.blackBody, this.whiteGlow, this.blackGlow]) {
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
    }
    this.whiteGlow.renderOrder = 2;
    this.blackGlow.renderOrder = 2;

    // 底座：衬托键盘、遮住键体下方的空隙
    const boardGeo = new THREE.BoxGeometry(lastWhiteX() + WHITE_W + 0.6, 0.3, WHITE_D + 0.4);
    this.baseBoard = new THREE.Mesh(boardGeo, new THREE.MeshLambertMaterial({ color: 0xffffff }));
    this.baseBoard.position.set(lastWhiteX() / 2, -KEY_H / 2 - 0.15, 0);

    this.group.add(this.baseBoard, this.whiteBody, this.blackBody, this.whiteGlow, this.blackGlow);
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) this.apply(m);
    this.flush();
  }

  /** 触发一个键：press 置满，力度决定发光上限；hero 为主旋律，用暖色且更亮 */
  strike(midi: number, velocity: number, hero = false): void {
    if (midi < MIDI_MIN || midi > MIDI_MAX) return;
    if (hero) {
      // 主角唯一：让上一个主角键快速暗下去而不是突然变色，避免相邻键同时暖亮连成一片
      for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
        if (m !== midi && this.hero[m] === 1) this.press[m] *= 0.55;
      }
    }
    this.press[midi] = 1;
    this.level[midi] = Math.min(1, Math.max(0, velocity));
    this.hero[midi] = hero ? 1 : 0;
  }

  reset(): void {
    this.press.fill(0);
    this.level.fill(0);
    this.hero.fill(0);
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) this.apply(m);
    this.flush();
  }

  setPalette(p: ShaderPalette): void {
    this.cool.setRGB(p.cool[0], p.cool[1], p.cool[2]);
    this.warm.setRGB(p.warm[0], p.warm[1], p.warm[2]);
    this.whiteBase.setRGB(0.58 + p.warm[0] * 0.1, 0.62 + p.warm[1] * 0.06, 0.66 + p.warm[2] * 0.04);
    this.blackBase.setRGB(p.base[0] * 0.6 + 0.02, p.base[1] * 0.6 + 0.025, p.base[2] * 0.6 + 0.03);
    (this.baseBoard.material as THREE.MeshLambertMaterial).color.copy(this.blackBase);
  }

  /** 同步单个键的键体 / 发光面矩阵与颜色 */
  private apply(midi: number): void {
    const black = isBlackKey(midi);
    const press = this.press[midi];
    const sink = press * SINK;
    const body = black ? this.blackBody : this.whiteBody;
    const glow = black ? this.blackGlow : this.whiteGlow;
    const slot = black ? blackSlot[midi] : whiteSlot[midi];
    const x = keyX[midi];
    const z = black ? BLACK_Z : 0;

    this.dummy.position.set(x, (black ? BLACK_Y : 0) - sink, z);
    this.dummy.scale.set(1, 1, 1);
    this.dummy.updateMatrix();
    body.setMatrixAt(slot, this.dummy.matrix);
    const isHero = this.hero[midi] === 1;
    const lit = isHero ? this.warm : this.cool;
    const base = black ? this.blackBase : this.whiteBase;
    this.tint.copy(base).lerp(lit, press * (isHero ? 0.75 : 0.5)).multiplyScalar(1 + press * (isHero ? 0.8 : 0.4));
    body.setColorAt(slot, this.tint);

    this.dummy.position.set(x, glowY(midi) - sink, z);
    this.dummy.updateMatrix();
    glow.setMatrixAt(slot, this.dummy.matrix);
    // 亮度可超过 1：超出亮部提取阈值的部分由 bloom 转成霓虹光晕
    const boost = isHero ? 3.4 : 1;
    const g = press * (0.5 + this.level[midi] * 1.3) * boost;
    glow.setColorAt(slot, this.tint.copy(lit).multiplyScalar(g));
  }

  update(dt: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    const decay = Math.exp(-step * 3.4);
    for (let m = MIDI_MIN; m <= MIDI_MAX; m++) {
      if (this.press[m] > 0) {
        const p = this.press[m] * decay;
        this.press[m] = p < 0.003 ? 0 : p;
      }
      this.apply(m);
    }
    this.flush();
  }

  private flush(): void {
    for (const m of [this.whiteBody, this.blackBody, this.whiteGlow, this.blackGlow]) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    for (const m of [this.whiteBody, this.blackBody, this.whiteGlow, this.blackGlow]) {
      m.geometry.dispose();
      m.material.dispose();
      m.dispose();
    }
    this.baseBoard.geometry.dispose();
    this.baseBoard.material.dispose();
  }
}
