import * as THREE from 'three';
import partVert from './shaders/particles.vert.glsl?raw';
import partFrag from './shaders/particles.frag.glsl?raw';
import type { QualityLevel, ShaderPalette } from '../../types';

const CAPACITY = 600;

/**
 * 粒子池：单 Points + 三个属性（位置 / 剩余寿命 / 尺寸），全部 CPU 更新。
 * 容量按画质裁剪；用「与末尾交换」的方式压缩存活粒子，避免每帧分配。
 */
export class TrailParticles {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;

  private capacity: number;
  private live = 0;
  private px = new Float32Array(CAPACITY);
  private py = new Float32Array(CAPACITY);
  private pz = new Float32Array(CAPACITY);
  private vx = new Float32Array(CAPACITY);
  private vy = new Float32Array(CAPACITY);
  private vz = new Float32Array(CAPACITY);
  private life = new Float32Array(CAPACITY);
  private ttl = new Float32Array(CAPACITY);
  private size = new Float32Array(CAPACITY);
  private geo: THREE.BufferGeometry;
  private attrLife: THREE.BufferAttribute;
  private attrSize: THREE.BufferAttribute;
  private attrPos: THREE.BufferAttribute;

  constructor(dpr: number) {
    this.capacity = CAPACITY;
    this.geo = new THREE.BufferGeometry();
    this.attrPos = new THREE.BufferAttribute(new Float32Array(CAPACITY * 3), 3);
    this.attrLife = new THREE.BufferAttribute(new Float32Array(CAPACITY), 1);
    this.attrSize = new THREE.BufferAttribute(new Float32Array(CAPACITY), 1);
    this.attrPos.setUsage(THREE.DynamicDrawUsage);
    this.attrLife.setUsage(THREE.DynamicDrawUsage);
    this.attrSize.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.attrPos);
    this.geo.setAttribute('aLife', this.attrLife);
    this.geo.setAttribute('aSize', this.attrSize);
    this.geo.setDrawRange(0, 0);

    const mat = new THREE.ShaderMaterial({
      vertexShader: partVert,
      fragmentShader: partFrag,
      uniforms: {
        uDpr: { value: dpr },
        uCool: { value: new THREE.Color(0.55, 0.95, 0.88) },
        uWarm: { value: new THREE.Color(0.95, 0.72, 0.42) },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(this.geo, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 3;
  }

  setDpr(dpr: number): void {
    this.points.material.uniforms.uDpr.value = dpr;
  }

  setPalette(p: ShaderPalette): void {
    const u = this.points.material.uniforms;
    (u.uCool.value as THREE.Color).setRGB(p.cool[0], p.cool[1], p.cool[2]);
    (u.uWarm.value as THREE.Color).setRGB(p.warm[0] * 0.85, p.warm[1] * 0.75, p.warm[2] * 0.6);
  }

  setQuality(q: QualityLevel): void {
    this.capacity = Math.max(90, Math.round(CAPACITY * Math.max(0.3, q.particleScale)));
    if (this.live > this.capacity) this.live = this.capacity;
  }

  clear(): void {
    this.live = 0;
    this.geo.setDrawRange(0, 0);
  }

  emit(
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    ttl: number, size: number,
  ): void {
    if (this.live >= this.capacity) return;
    const i = this.live++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.life[i] = ttl;
    this.ttl[i] = ttl;
    this.size[i] = size;
  }

  update(dt: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    let i = 0;
    while (i < this.live) {
      this.life[i] -= step;
      if (this.life[i] <= 0) {
        const last = --this.live;
        this.px[i] = this.px[last]; this.py[i] = this.py[last]; this.pz[i] = this.pz[last];
        this.vx[i] = this.vx[last]; this.vy[i] = this.vy[last]; this.vz[i] = this.vz[last];
        this.life[i] = this.life[last]; this.ttl[i] = this.ttl[last]; this.size[i] = this.size[last];
        continue;
      }
      // 轻微上浮 + 空气阻力，粒子是慢慢飘散而不是直线飞出
      this.vy[i] += 0.22 * step;
      const drag = Math.exp(-step * 1.6);
      this.vx[i] *= drag; this.vy[i] *= drag; this.vz[i] *= drag;
      this.px[i] += this.vx[i] * step;
      this.py[i] += this.vy[i] * step;
      this.pz[i] += this.vz[i] * step;
      i++;
    }

    const pos = this.attrPos.array as Float32Array;
    const life = this.attrLife.array as Float32Array;
    const size = this.attrSize.array as Float32Array;
    for (let k = 0; k < this.live; k++) {
      pos[k * 3] = this.px[k];
      pos[k * 3 + 1] = this.py[k];
      pos[k * 3 + 2] = this.pz[k];
      life[k] = this.life[k] / this.ttl[k];
      size[k] = this.size[k];
    }
    this.attrPos.needsUpdate = true;
    this.attrLife.needsUpdate = true;
    this.attrSize.needsUpdate = true;
    this.geo.setDrawRange(0, this.live);
  }

  dispose(): void {
    this.geo.dispose();
    this.points.material.dispose();
  }
}
