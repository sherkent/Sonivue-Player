import * as THREE from 'three';
import starVert from './shaders/stars.vert.glsl?raw';
import starFrag from './shaders/stars.frag.glsl?raw';
import gridVert from './shaders/spacegrid.vert.glsl?raw';
import gridFrag from './shaders/spacegrid.frag.glsl?raw';
import type { MusicParams, EngineSettings } from './types';

const STAR_COUNT = 1800;
const R = 70;

/** 3D 空间参照层：无限平铺星尘 + 世界坐标网格，摄影机前进时产生视差与流动感 */
export class SpaceField {
  readonly group = new THREE.Group();
  private starMat: THREE.ShaderMaterial;
  private gridMat: THREE.ShaderMaterial;
  private starGeo: THREE.BufferGeometry;
  private grid: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;

  constructor() {
    const pos = new Float32Array(STAR_COUNT * 3);
    const seed = new Float32Array(STAR_COUNT);
    for (let i = 0; i < STAR_COUNT; i++) {
      pos[i * 3] = (Math.random() * 2 - 1) * R;
      pos[i * 3 + 1] = (Math.random() * 2 - 1) * R * 0.55;
      pos[i * 3 + 2] = (Math.random() * 2 - 1) * R;
      seed[i] = Math.random();
    }
    this.starGeo = new THREE.BufferGeometry();
    this.starGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.starGeo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
    this.starMat = new THREE.ShaderMaterial({
      vertexShader: starVert,
      fragmentShader: starFrag,
      uniforms: {
        uCamPos: { value: new THREE.Vector3() }, uR: { value: R },
        uDpr: { value: 1 }, uBass: { value: 0 }, uBeat: { value: 0 }, uGlow: { value: 1 },
        uCool: { value: new THREE.Vector3(0.31, 0.78, 0.72) },
        uWarm: { value: new THREE.Vector3(0.90, 0.76, 0.52) },
      },
      transparent: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquation: THREE.AddEquation,
      depthTest: false,
      depthWrite: false,
    });
    const stars = new THREE.Points(this.starGeo, this.starMat);
    stars.frustumCulled = false;
    stars.renderOrder = -3;
    this.group.add(stars);

    const geo = new THREE.PlaneGeometry(240, 240);
    geo.rotateX(-Math.PI / 2);
    this.gridMat = new THREE.ShaderMaterial({
      vertexShader: gridVert,
      fragmentShader: gridFrag,
      uniforms: {
        uCamPos: { value: new THREE.Vector3() },
        uBass: { value: 0 }, uFlux: { value: 0 }, uBeat: { value: 0 },
        uCool: { value: new THREE.Vector3(0.20, 0.55, 0.52) },
        uWarm: { value: new THREE.Vector3(0.68, 0.56, 0.34) },
      },
      transparent: true,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquation: THREE.AddEquation,
      depthTest: false,
      depthWrite: false,
    });
    this.grid = new THREE.Mesh(geo, this.gridMat);
    this.grid.frustumCulled = false;
    this.grid.renderOrder = -5;
    this.group.add(this.grid);
  }

  set visible(v: boolean) { this.group.visible = v; }

  /** 主题联动：星尘/网格用轨迹冷色的暗版与暖色的暗版 */
  setPalette(cool: [number, number, number], warm: [number, number, number]): void {
    const s = this.starMat.uniforms;
    (s.uCool.value as THREE.Vector3).set(cool[0] * 0.92, cool[1] * 0.92, cool[2] * 0.92);
    (s.uWarm.value as THREE.Vector3).set(warm[0] * 0.98, warm[1] * 0.96, warm[2] * 0.94);
    const g = this.gridMat.uniforms;
    (g.uCool.value as THREE.Vector3).set(cool[0] * 0.62, cool[1] * 0.65, cool[2] * 0.68);
    (g.uWarm.value as THREE.Vector3).set(warm[0] * 0.74, warm[1] * 0.85, warm[2] * 0.94);
  }

  setQuality(scale: number): void {
    this.starGeo.setDrawRange(0, Math.max(1, Math.floor(STAR_COUNT * scale)));
  }

  update(p: MusicParams, s: EngineSettings, dpr: number, camPos: THREE.Vector3, centroid: THREE.Vector3): void {
    const u = this.starMat.uniforms;
    (u.uCamPos.value as THREE.Vector3).copy(camPos);
    u.uDpr.value = dpr;
    u.uBass.value = p.bass * s.sensitivity;
    u.uBeat.value = p.beat * s.sensitivity;
    u.uGlow.value = s.glow;

    const g = this.gridMat.uniforms;
    (g.uCamPos.value as THREE.Vector3).copy(camPos);
    g.uBass.value = p.bass * s.sensitivity;
    g.uFlux.value = p.flux * s.sensitivity;
    g.uBeat.value = p.beat * s.sensitivity;
    this.grid.position.set(centroid.x, -1.8, centroid.z);
  }
}
