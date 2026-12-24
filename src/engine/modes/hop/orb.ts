import * as THREE from 'three';
import orbVert from './shaders/orb.vert.glsl?raw';
import orbFrag from './shaders/orb.frag.glsl?raw';
import type { ShaderPalette } from '../../types';

/**
 * 主角球体：菲涅尔边缘光 shader（不做折射、不用环境贴图），
 * 挤压/拉伸只改缩放，不改几何 —— 顶点数固定，形变零成本。
 */
export class Orb {
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;

  constructor(radius: number) {
    const mat = new THREE.ShaderMaterial({
      vertexShader: orbVert,
      fragmentShader: orbFrag,
      uniforms: {
        uCore: { value: new THREE.Color(0.16, 0.42, 0.40) },
        uRim: { value: new THREE.Color(0.55, 0.95, 0.88) },
        uGlow: { value: 1 },
      },
      transparent: true,
      depthTest: true,
      depthWrite: true,
    });
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 36, 26), mat);
    this.mesh.frustumCulled = false;
  }

  setPalette(p: ShaderPalette): void {
    const u = this.mesh.material.uniforms;
    (u.uCore.value as THREE.Color).setRGB(p.cool[0] * 0.42, p.cool[1] * 0.5, p.cool[2] * 0.5);
    (u.uRim.value as THREE.Color).setRGB(
      Math.min(1, p.halo[0] * 1.4 + 0.1),
      Math.min(1, p.halo[1] * 1.4 + 0.1),
      Math.min(1, p.halo[2] * 1.4 + 0.1),
    );
  }

  /**
   * squash > 0 落地压扁，< 0 腾空拉伸；breathe 是待机呼吸，glow 由节拍/音量抬高。
   */
  apply(dt: number, squash: number, breathe: number, glow: number, spin: number): void {
    const s = Math.max(-0.28, Math.min(0.55, squash));
    this.mesh.scale.set(
      breathe * (1 + s * 0.48),
      breathe * (1 - s),
      breathe * (1 + s * 0.48),
    );
    this.mesh.rotation.y += dt * spin;
    this.mesh.material.uniforms.uGlow.value = glow;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
