import * as THREE from 'three';
import type { EngineSettings, MusicParams, QualityLevel, ShaderPalette } from '../../types';

/** 柱距：沿路径弧长近似恒定（曲率很小，弧长与 z 的误差 < 2%） */
const STEP = 2.9;
/** 环形缓冲容量：只有当前柱附近的十几根在视野内，其余随前移复用 */
export const PILLAR_SLOTS = 32;
/** 柱子半宽 */
const HALF = 0.62;
/** 路径横向摆幅：缓弯即可，太弯会让「精确落柱」显得像在横向漂移 */
const CURVE_AMP = 2.0;
const CURVE_FREQ = 0.075;

/** 绝对柱号 → 世界坐标（y 恒为 0，高度由 heights 决定） */
export function pillarPos(i: number, out: THREE.Vector3): THREE.Vector3 {
  const z = i * STEP;
  return out.set(Math.sin(z * CURVE_FREQ) * CURVE_AMP, 0, z);
}

/** 路径前进方向（水平单位向量），相机取景与粒子喷射方向都用它 */
export function pillarDir(i: number, out: THREE.Vector3): THREE.Vector3 {
  const z = i * STEP;
  out.set(Math.cos(z * CURVE_FREQ) * CURVE_AMP * CURVE_FREQ, 0, 1);
  return out.normalize();
}

/**
 * 柱子阵列：一个 InstancedMesh + 环形缓冲。柱号是绝对的，槽位是相对的，
 * 角色前进时整批槽位左移一位（数组 copyWithin），不新建任何几何。
 */
export class PillarField {
  readonly mesh: THREE.InstancedMesh<THREE.BoxGeometry, THREE.MeshStandardMaterial>;

  /** 槽位 0 对应的绝对柱号；初始化时角色站在 0 号柱，所以前两根放在槽位里 */
  private base = -2;
  private heights = new Float32Array(PILLAR_SLOTS);
  private targets = new Float32Array(PILLAR_SLOTS);
  private vels = new Float32Array(PILLAR_SLOTS);
  /** 落地瞬间的顶部闪光，衰减到 0 */
  private flash = new Float32Array(PILLAR_SLOTS);
  private dummy = new THREE.Object3D();
  private tint = new THREE.Color();

  constructor() {
    const geo = new THREE.BoxGeometry(HALF * 2, 1, HALF * 2);
    geo.translate(0, 0.5, 0); // 原点移到柱底，改高度只动 scale.y
    const mat = new THREE.MeshStandardMaterial({ color: 0x2a4a50, roughness: 0.52, metalness: 0.06 });
    this.mesh = new THREE.InstancedMesh(geo, mat, PILLAR_SLOTS);
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.heights.fill(1.1);
    this.targets.fill(1.1);
    for (let k = 0; k < PILLAR_SLOTS; k++) this.mesh.setColorAt(k, this.tint.setRGB(1, 1, 1));
  }

  /** 角色前进一根：槽位整体左移，队尾补新柱 */
  advance(n = 1): void {
    if (n <= 0 || n >= PILLAR_SLOTS) return;
    this.heights.copyWithin(0, n);
    this.targets.copyWithin(0, n);
    this.vels.copyWithin(0, n);
    this.flash.copyWithin(0, n);
    for (let k = PILLAR_SLOTS - n; k < PILLAR_SLOTS; k++) {
      this.heights[k] = 1.1;
      this.targets[k] = 1.1;
      this.vels[k] = 0;
      this.flash[k] = 0;
    }
    this.base += n;
  }

  /** 柱顶高度（角色落点基准） */
  topY(absIndex: number): number {
    const k = absIndex - this.base;
    if (k < 0 || k >= PILLAR_SLOTS) return 1.1;
    return this.heights[k];
  }

  flashAt(absIndex: number): void {
    const k = absIndex - this.base;
    if (k >= 0 && k < PILLAR_SLOTS) this.flash[k] = 0.9;
  }

  /** seek / 切歌：高度直接吸附到目标值，不播「缓慢生长」的过渡 */
  snap(): void {
    this.heights.set(this.targets);
    this.vels.fill(0);
    this.flash.fill(0);
  }

  setPalette(p: ShaderPalette): void {
    this.mesh.material.color.setRGB(p.cool[0] * 0.30, p.cool[1] * 0.38, p.cool[2] * 0.40);
    this.mesh.material.emissive.setRGB(p.cool[0] * 0.06, p.cool[1] * 0.08, p.cool[2] * 0.09);
  }

  setQuality(q: QualityLevel): void {
    // 柱子总数按画质裁剪：远处的本来就被雾吃掉，少几根不影响观感
    this.mesh.count = Math.max(10, Math.round(PILLAR_SLOTS * Math.max(0.45, q.particleScale)));
  }

  update(p: MusicParams, s: EngineSettings, dt: number, cur: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    const bass = p.bass * s.sensitivity;
    const verse = 0.9 + bass * 2.5;
    const count = this.mesh.count;
    for (let k = 0; k < count; k++) {
      const abs = this.base + k;
      const ahead = abs - cur;
      // 只在角色前后一小段窗口里更新目标：走过的柱子冻结高度，成为「那个时刻的低频」
      if (ahead >= -1 && ahead <= 9) {
        const phase = 0.84 + 0.16 * Math.sin(p.time * 0.6 + abs * 1.7);
        this.targets[k] = 0.55 + verse * phase;
      }
      // 临界阻尼弹簧：低频包络的 release 段不会被直接抄成柱高抖动
      const w = 8.5;
      const acc = (this.targets[k] - this.heights[k]) * w * w - this.vels[k] * 2 * w;
      this.vels[k] += acc * step;
      this.heights[k] = Math.max(0.3, this.heights[k] + this.vels[k] * step);
      this.flash[k] = Math.max(0, this.flash[k] - step * 3.2);

      pillarPos(abs, this.dummy.position);
      this.dummy.scale.set(1, this.heights[k], 1);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(k, this.dummy.matrix);

      // 当前柱强调、下一根提前微亮、落地瞬间闪一下
      let m = 1;
      if (ahead === 0) m = 1.7;
      else if (ahead === 1) m = 1.28;
      else if (ahead === 2) m = 1.1;
      m += this.flash[k];
      this.mesh.setColorAt(k, this.tint.setScalar(m));
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.mesh.dispose();
  }
}
