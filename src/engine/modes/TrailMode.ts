import * as THREE from 'three';
import quadVert from '../shaders/quad.vert.glsl?raw';
import backgroundFrag from '../shaders/background.frag.glsl?raw';
import { TrailStream } from '../TrailStream';
import { SpaceField } from '../SpaceField';
import { CameraRig } from '../CameraRig';
import type { VisualMode } from './types';
import type { EngineSettings, MusicParams, QualityLevel, ShaderPalette } from '../types';

/**
 * 轨迹模式（原有可视化）：四条频段轨迹在深空里持续折向延伸，相机贴着四点质心漂移取景。
 * 整条链路是「发光叠加」风格：全屏背景 shader 打底，轨迹、头点、星尘、网格全部
 * 加色混合且关闭深度读写，前后关系靠 renderOrder 手动排。
 */
export class TrailMode implements VisualMode {
  readonly scene = new THREE.Scene();
  readonly trails = new TrailStream();
  private readonly space = new SpaceField();
  private readonly rig: CameraRig;
  private backgroundMat: THREE.ShaderMaterial;

  constructor(aspect: number) {
    this.rig = new CameraRig(aspect);
    this.backgroundMat = new THREE.ShaderMaterial({
      vertexShader: quadVert, fragmentShader: backgroundFrag,
      uniforms: {
        uBass: { value: 0 }, uBeat: { value: 0 },
        uFlux: { value: 0 }, uCentroid: { value: 0 },
        uBase: { value: new THREE.Vector3(0.043, 0.059, 0.071) },
        uHaloCool: { value: new THREE.Vector3(0.20, 0.72, 0.62) },
        uHaloWarm: { value: new THREE.Vector3(0.72, 0.58, 0.32) },
      },
      depthTest: false, depthWrite: false,
    });
    const bg = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.backgroundMat);
    bg.frustumCulled = false;
    bg.renderOrder = -10;
    this.scene.add(bg, this.space.group, this.trails.group);
  }

  get camera(): THREE.PerspectiveCamera { return this.rig.camera; }

  setAspect(aspect: number): void {
    this.rig.setAspect(aspect);
  }

  /** 主题联动：一次更新背景光晕、轨迹/头点、星尘与网格的配色 */
  setPalette(p: ShaderPalette): void {
    const b = this.backgroundMat.uniforms;
    (b.uBase.value as THREE.Vector3).set(p.base[0], p.base[1], p.base[2]);
    (b.uHaloCool.value as THREE.Vector3).set(p.halo[0], p.halo[1], p.halo[2]);
    (b.uHaloWarm.value as THREE.Vector3).set(
      p.warm[0] * 0.78, p.warm[1] * 0.88, p.warm[2] * 0.90,
    );
    this.trails.setPalette(p.cool, p.warm);
    this.space.setPalette(p.cool, p.warm);
  }

  setQuality(q: QualityLevel): void {
    this.space.setQuality(q.particleScale);
  }

  update(p: MusicParams, s: EngineSettings, dpr: number): void {
    const b = this.backgroundMat.uniforms;
    b.uBass.value = p.bass * s.sensitivity;
    b.uBeat.value = p.beat * s.sensitivity;
    b.uFlux.value = p.flux * s.sensitivity;
    b.uCentroid.value = p.centroid;

    // 顺序要紧：先推进头点，再让摄影机跟上，用新视锥裁掉出画的轨迹，最后更新空间参照层
    this.trails.update(p, s, dpr);
    this.rig.update(
      this.trails.heads, this.trails.forward, Math.min(0.05, Math.max(0.001, p.dt)), s.camLag,
      this.trails.viewCenter,
    );
    this.trails.cull(this.rig.camera);
    this.space.update(p, s, dpr, this.rig.camera.position, this.rig.centroidPos);
    this.trails.visible = s.lines;
    this.space.visible = s.particles;
  }

  dispose(): void {
    const geos = new Set<THREE.BufferGeometry>();
    const mats = new Set<THREE.Material>();
    this.scene.traverse((o) => {
      const obj = o as unknown as {
        geometry?: THREE.BufferGeometry;
        material?: THREE.Material | THREE.Material[];
      };
      if (obj.geometry && !geos.has(obj.geometry)) {
        geos.add(obj.geometry);
        obj.geometry.dispose();
      }
      const list = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
      for (const m of list) {
        if (!mats.has(m)) {
          mats.add(m);
          m.dispose();
        }
      }
    });
  }
}
