import * as THREE from 'three';

/** 机位在角色后方的距离 */
const BACK = 7.2;
/** 机位抬高：微微俯视，能看见前方柱子 */
const UP = 3.6;
/** 视线前瞻：看向角色前方，留出「接下来要跳到哪」的预判空间 */
const LOOK_AHEAD = 2.6;
const LOOK_UP = 0.35;
/** 水平跟随时间常数 */
const HORIZ_TAU = 0.2;
/** 垂直跟随时间常数更大：跳跃的上下起伏被摊平，画面不随每次起跳晃 */
const VERT_TAU = 0.5;

/**
 * 第三人称跟随机位：固定斜后方 + 恒定俯角，只做位置低通，不随机漂移、不跟节拍。
 * 与轨迹模式的 CameraRig 是两套数学：那边要围着四点质心反算 FOV，这边必须「稳定不晃」。
 */
export class HopCamera {
  readonly camera: THREE.PerspectiveCamera;

  private look = new THREE.Vector3();
  private initialized = false;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(48, Math.max(0.2, aspect), 0.1, 220);
  }

  setAspect(aspect: number): void {
    this.camera.aspect = Math.max(0.2, aspect);
    this.camera.updateProjectionMatrix();
  }

  reset(): void {
    this.initialized = false;
  }

  /** pos 是球心，dir 是路径前进方向（水平单位向量） */
  update(dt: number, pos: THREE.Vector3, dir: THREE.Vector3): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    const tx = pos.x - dir.x * BACK;
    const ty = pos.y + UP;
    const tz = pos.z - dir.z * BACK;
    if (!this.initialized) {
      this.camera.position.set(tx, ty, tz);
      this.initialized = true;
    } else {
      const kh = 1 - Math.exp(-step / HORIZ_TAU);
      const kv = 1 - Math.exp(-step / VERT_TAU);
      this.camera.position.x += (tx - this.camera.position.x) * kh;
      this.camera.position.z += (tz - this.camera.position.z) * kh;
      this.camera.position.y += (ty - this.camera.position.y) * kv;
    }
    this.look.set(pos.x + dir.x * LOOK_AHEAD, pos.y + LOOK_UP, pos.z + dir.z * LOOK_AHEAD);
    this.camera.lookAt(this.look);
  }
}
