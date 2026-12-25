import * as THREE from 'three';
import { keyCenterX, firstWhiteX, lastWhiteX } from './keyboard';

/** 可见宽度：特写约 4 个八度（28 白键），拉远到完整 88 键（52 白键） */
const VISIBLE_NEAR = 30;
const VISIBLE_FAR = 54;
/** 视线落点高度与机位距离的比值：视线始终落在光柱活动区，琴键因此稳在画面下部 */
const LOOK_RATIO = 0.2;
const PITCH = 0.62;
const FOLLOW_TAU = 0.7;

/**
 * 固定俯角的跟随机位：88 键全建，视野按 zoom 覆盖 4 个八度到整条键盘。
 * 可见宽度由 FOV 与距离反算，窗口宽高比变化时自动调距离，横向始终装得下同一音区。
 * 跟随只做水平低通，不随机漂移、不跟节拍，保证读谱时画面稳定；
 * 拉远到能装下整条键盘时，跟随范围的上下钳制会让机位自然停在正中。
 */
export class PianoCamera {
  readonly camera: THREE.PerspectiveCamera;
  private cx = keyCenterX(60);
  private initialized = false;
  private visibleW = VISIBLE_NEAR;
  private look = new THREE.Vector3();

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(42, Math.max(0.2, aspect), 0.1, 200);
  }

  setAspect(aspect: number): void {
    this.camera.aspect = Math.max(0.2, aspect);
    this.camera.updateProjectionMatrix();
  }

  /** zoom 0 = 约 4 个八度特写，1 = 完整 88 键；改完立即重算距离 */
  setZoom(zoom: number): void {
    const z = Math.min(1, Math.max(0, zoom));
    this.visibleW = VISIBLE_NEAR + (VISIBLE_FAR - VISIBLE_NEAR) * z;
  }

  reset(): void { this.initialized = false; }

  update(dt: number, followMidi: number): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    const minCx = firstWhiteX() + this.visibleW / 2 - 2;
    const maxCx = lastWhiteX() - this.visibleW / 2 + 2;
    // 视野比整条键盘还宽时上下界会交叉，取中点，机位停在正中
    const lo = Math.min(minCx, maxCx);
    const hi = Math.max(minCx, maxCx);
    const target = Math.min(hi, Math.max(lo, keyCenterX(followMidi)));
    if (!this.initialized) {
      this.cx = target;
      this.initialized = true;
    } else {
      this.cx += (target - this.cx) * (1 - Math.exp(-step / FOLLOW_TAU));
    }
    const fovV = THREE.MathUtils.degToRad(this.camera.fov);
    const fovH = 2 * Math.atan(Math.tan(fovV / 2) * this.camera.aspect);
    // 上限放宽到 90：窄窗口下整条键盘需要更远的机位才装得下
    const dist = Math.min(90, Math.max(16, this.visibleW / (2 * Math.tan(fovH / 2))));
    // 落点随距离等比抬高：否则拉远后琴键会向画面中心漂，下方留出一大片空白
    const lookY = dist * LOOK_RATIO;
    this.camera.position.set(this.cx, lookY + dist * Math.sin(PITCH), dist * Math.cos(PITCH));
    this.look.set(this.cx, lookY, 0);
    this.camera.lookAt(this.look);
  }
}
