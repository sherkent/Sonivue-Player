import * as THREE from 'three';
import type { ShaderPalette } from '../../types';

const POOL = 3;
const LIFE = 0.55;

interface Ring {
  mesh: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  t: number;
  life: number;
  strength: number;
  active: boolean;
}

/**
 * 落地能量波纹：3 个环池化复用，不新建几何。
 * 用加色混合 + 缩放淡出，成本只有 3 个 draw call。
 */
export class Ripples {
  readonly group = new THREE.Group();
  private rings: Ring[] = [];

  constructor() {
    const geo = new THREE.RingGeometry(0.34, 0.52, 40);
    geo.rotateX(-Math.PI / 2);
    for (let i = 0; i < POOL; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 2;
      this.group.add(mesh);
      this.rings.push({ mesh, t: 0, life: LIFE, strength: 1, active: false });
    }
  }

  setPalette(p: ShaderPalette): void {
    // 落地反馈走暖色，与球体/柱子的冷色区分开
    for (const r of this.rings) {
      r.mesh.material.color.setRGB(p.warm[0], p.warm[1], p.warm[2]);
    }
  }

  spawn(pos: THREE.Vector3, strength: number): void {
    const r = this.rings.find((x) => !x.active) || this.rings[0];
    r.active = true;
    r.t = 0;
    r.life = LIFE;
    r.strength = Math.max(0.4, Math.min(1.6, strength));
    r.mesh.position.set(pos.x, pos.y - 0.5, pos.z);
    r.mesh.visible = true;
  }

  update(dt: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    for (const r of this.rings) {
      if (!r.active) continue;
      r.t += step;
      const u = r.t / r.life;
      if (u >= 1) {
        r.active = false;
        r.mesh.visible = false;
        r.mesh.material.opacity = 0;
        continue;
      }
      const scale = 1 + u * 3.4 * r.strength;
      r.mesh.scale.set(scale, 1, scale);
      r.mesh.material.opacity = (1 - u) * (1 - u) * 0.9 * r.strength;
    }
  }

  dispose(): void {
    for (const r of this.rings) {
      r.mesh.material.dispose();
    }
    this.rings[0].mesh.geometry.dispose();
  }
}
