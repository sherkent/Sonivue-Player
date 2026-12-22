import * as THREE from 'three';

const BASE_DIST = 9.2;      // 初始机位距离：比旧版明显拉近，线条与头点细节占更多像素
const MIN_DIST = 5.0;
const LEAD = 1.4;           // 视线在质心前方的引导量；收小一点让四点更居中
const UP = new THREE.Vector3(0, 1, 0);

type Mode = -1 | 0 | 1;     // 后方 / 贴近 / 前方

/** 连续的机位混合权重：|v| 小 = 贴近，v<0 = 后方，v>0 = 前方，三者恒和为 1 */
function vantageWeights(v: number, out: [number, number, number]): void {
  const behind = THREE.MathUtils.smoothstep(-v, 0.12, 0.9);
  const front = THREE.MathUtils.smoothstep(v, 0.12, 0.9);
  out[0] = behind;
  out[1] = Math.max(0, 1 - behind - front);
  out[2] = front;
}

/**
 * 跟随摄影机：贴近四点的质心，沿轨迹切线缓慢取景。
 * 位置、朝向、距离、视角、机位模式全部走连续低通，机位在「后方 / 贴近 / 前方」
 * 之间随机但平滑地漂移，不出现任何离散切换或跳变。
 */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;

  private pos = new THREE.Vector3();
  private look = new THREE.Vector3();
  private prevPos = new THREE.Vector3();
  private prevQuat = new THREE.Quaternion();
  private centroid = new THREE.Vector3();
  private headCenter = new THREE.Vector3();
  private focusTarget = new THREE.Vector3();
  private prevHeadCenter = new THREE.Vector3();
  private headVel = new THREE.Vector3();
  private instantVel = new THREE.Vector3();
  private prevCentroid = new THREE.Vector3();
  private dir = new THREE.Vector3();
  private side = new THREE.Vector3();
  private trackDir = new THREE.Vector3(0, 0, 1);
  private ndc = new THREE.Vector3();
  private moveVec = new THREE.Vector3();

  private offB = new THREE.Vector3();
  private offN = new THREE.Vector3();
  private offF = new THREE.Vector3();
  private desiredPos = new THREE.Vector3();
  private desiredLook = new THREE.Vector3();
  private targetQuat = new THREE.Quaternion();
  private lookMat = new THREE.Matrix4();
  private weights: [number, number, number] = [1, 0, 0];

  private dist = BASE_DIST;
  private axis = 0.4;
  private time = 0;
  private vantage = -0.78;
  private vantageTarget = -0.78;
  private vantageTimer = 3.2;
  private mode: Mode = -1;
  private visibilityDemand = 0;
  private maxAbsAll = 0;
  private frameMotion = 0;
  private initialized = false;

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(46, Math.max(0.2, aspect), 0.05, 4000);
  }

  setAspect(aspect: number): void {
    this.camera.aspect = Math.max(0.2, aspect);
    this.camera.updateProjectionMatrix();
  }

  get centroidPos(): THREE.Vector3 { return this.centroid; }
  get distance(): number { return this.dist; }
  get fov(): number { return this.camera.fov; }
  get vantageValue(): number { return this.vantage; }
  get vantageName(): string { return this.mode < 0 ? '后方' : this.mode > 0 ? '前方' : '贴近'; }
  /** 四个头点真实的最大 |NDC|（含相机后方点）：≤1 即全部完整在画面内 */
  get maxAbsNDC(): number { return this.maxAbsAll; }
  /** 本帧位移 + 朝向角变化，用于确认视角连续、无跳变 */
  get motion(): number { return this.frameMotion; }
  get visibility(): number { return this.visibilityDemand; }

  /** 每隔数秒换一个机位目标，但只改目标值；实际过渡由低通完成 */
  private pickVantage(): void {
    const others: Mode[] = ([-1, 0, 1] as Mode[]).filter((m) => m !== this.mode);
    this.mode = others[Math.floor(Math.random() * others.length)];
    this.vantageTarget = this.mode < 0
      ? -(0.68 + Math.random() * 0.30)
      : this.mode > 0
        ? (0.68 + Math.random() * 0.30)
        : (Math.random() * 2 - 1) * 0.08;
    this.vantageTimer = 4.0 + Math.random() * 3.5;
  }

  update(
    heads: THREE.Vector3[], forward: THREE.Vector3, dt: number, lag: number,
    viewCenter: THREE.Vector3,
  ): void {
    const step = Math.min(0.05, Math.max(0.001, dt));
    this.time += step;
    this.prevPos.copy(this.pos);
    this.prevQuat.copy(this.camera.quaternion);

    // 取景中心以「四个头点的质心」为主、视野内轨迹质心为辅，再低通：四点始终居中且视角连续
    this.headCenter.set(0, 0, 0);
    for (const h of heads) this.headCenter.add(h);
    this.headCenter.multiplyScalar(1 / Math.max(1, heads.length));
    // headCenter 本身由连续运动的点构成，不再二次低通：点最快约 9.7 u/s，
    // 取景中心一旦滞后就会把四点甩到相机侧后方，反而出画。
    this.focusTarget.copy(this.headCenter).lerp(viewCenter, 0.10);
    this.centroid.copy(this.focusTarget);
    // 群体移动速度：给位置/视线低通做前馈，抵消匀速跟随的稳态滞后
    this.instantVel.copy(this.headCenter).sub(this.prevHeadCenter).multiplyScalar(1 / step);
    this.headVel.lerp(this.instantVel, 1 - Math.exp(-step / 0.12));
    this.prevHeadCenter.copy(this.headCenter);
    let radius = 0;
    for (const h of heads) radius = Math.max(radius, h.distanceTo(this.centroid));

    // 轨迹切线：质心的实际移动方向低通后参与取景，视角跟随线条和点走过的位置
    this.dir.copy(this.centroid).sub(this.prevCentroid).multiplyScalar(1 / step);
    this.dir.y = 0;
    if (this.dir.lengthSq() > 0.04) {
      this.dir.normalize();
      this.trackDir.lerp(this.dir, 1 - Math.exp(-step / 1.3));
      if (this.trackDir.lengthSq() > 1e-6) this.trackDir.normalize();
      else this.trackDir.copy(this.dir);
    }
    this.prevCentroid.copy(this.centroid);

    // 相机自己的前进轴：对点的离散折向做角度低通，视角不会跟着突然切换
    const targetAxis = Math.atan2(forward.z, forward.x);
    let da = targetAxis - this.axis;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    this.axis += da * (1 - Math.exp(-step / 1.7));
    this.dir.set(Math.cos(this.axis), 0, Math.sin(this.axis));
    this.dir.lerp(this.trackDir, 0.25);
    if (this.dir.lengthSq() > 1e-5) this.dir.normalize();
    else this.dir.set(0, 0, 1);
    this.side.set(-this.dir.z, 0, this.dir.x);

    // 机位模式：随机挑目标 + 长 tau 低通，永远只有一个连续姿态
    this.vantageTimer -= step;
    if (this.vantageTimer <= 0) this.pickVantage();
    this.vantage += (this.vantageTarget - this.vantage) * (1 - Math.exp(-step / 3.2));
    vantageWeights(this.vantage, this.weights);
    const [wb, wn, wf] = this.weights;

    // 四点已软聚集，半径很小：按「刚好装下四点的包围球」反算距离，
    // 既能保证四点完整入画，又仍是近景（不会像散开时那样被推到 40+）。
    // 用基准视角的视锥半角反算距离，而不是当前 FOV：否则取景校正一放宽 FOV，
    // 距离就跟着缩回，窄屏横向容易 oscillatory 地把四点挤出画面。
    const baseHalfV = Math.tan(THREE.MathUtils.degToRad((46 + Math.min(6, radius * 0.4)) * 0.5));
    const half = Math.max(0.05, Math.min(baseHalfV, baseHalfV * this.camera.aspect));
    const needed = radius / half * 1.45 + LEAD * 0.5 + 1.0;
    const targetDist = THREE.MathUtils.clamp(
      needed * (1 - 0.18 * wn) + this.visibilityDemand * 2.0, 7.5, 24,
    );
    this.dist += (targetDist - this.dist) * (1 - Math.exp(-step / 1.4));

    // 三个机位模板相对质心，按连续权重合成，绝不离散切换
    const sway = Math.sin(this.time * 0.17) * 0.7 + Math.sin(this.time * 0.071 + 1.3) * 0.3;
    // 贴近机位也必须与群体保持距离：sideSign 恒正且不过零，避免相机钻进四点群里
    const sideSign = 0.5 + 0.25 * Math.sin(this.time * 0.13);

    this.offB.copy(this.dir).multiplyScalar(-this.dist);
    this.offB.y += this.dist * 0.28;
    this.offB.addScaledVector(this.side, this.dist * 0.08 * sway);

    this.offF.copy(this.dir).multiplyScalar(this.dist * 0.78);
    this.offF.y += this.dist * 0.20;
    this.offF.addScaledVector(this.side, -this.dist * 0.08 * sway);

    this.offN.copy(this.side).multiplyScalar(this.dist * sideSign);
    this.offN.y += this.dist * 0.22;
    this.offN.addScaledVector(this.dir, -this.dist * 0.42);

    this.desiredPos.copy(this.centroid)
      .addScaledVector(this.offB, wb).addScaledVector(this.offN, wn).addScaledVector(this.offF, wf);
    // 视线统一瞄准四点的群体中心（只留极小前瞻）：机位仍在前/后/贴近间连续漂移，
    // 但四点始终在画面中心附近，不会因模板朝向被甩到边缘。
    this.desiredLook.copy(this.headCenter).addScaledVector(this.dir, LEAD * 0.15);
    // 机位与群体保持最小距离：贴近模板混合时也不会钻进四点群里
    this.moveVec.copy(this.desiredPos).sub(this.headCenter);
    const cd = this.moveVec.length();
    if (cd < 6.0 && cd > 1e-4) {
      this.desiredPos.copy(this.headCenter).addScaledVector(this.moveVec, 6.0 / cd);
    }

    // 位置用 lerp、朝向用 slerp，同一时间常数：既平滑连续，又能跟上点的推进
    const rate = 2.6 + lag * 1.6;
    const k = this.initialized ? 1 - Math.exp(-step * rate) : 1;
    // 速度前馈：低通的时间常数乘群体速度，补掉跟随滞后，四点不会被甩出画面
    if (this.initialized) {
      this.desiredPos.addScaledVector(this.headVel, 1 / rate);
      this.desiredLook.addScaledVector(this.headVel, 1 / rate);
    }
    this.pos.lerp(this.desiredPos, k);
    // 单帧位移限幅：长帧或机位切换时也不会出现机位「窜一下」
    if (this.initialized) {
      this.moveVec.copy(this.pos).sub(this.prevPos);
      const maxMove = 20 * step;
      if (this.moveVec.lengthSq() > maxMove * maxMove) {
        this.moveVec.setLength(maxMove);
        this.pos.copy(this.prevPos).add(this.moveVec);
      }
    }
    this.look.lerp(this.desiredLook, k);
    this.lookMat.lookAt(this.pos, this.look, UP);
    this.targetQuat.setFromRotationMatrix(this.lookMat);
    if (this.initialized) this.camera.quaternion.slerp(this.targetQuat, k);
    else this.camera.quaternion.copy(this.targetQuat);
    this.initialized = true;
    this.camera.position.copy(this.pos);
    this.camera.updateMatrixWorld();

    // 可见性兜底同样连续：记录四个头点真实的最大 |NDC|，demand 封顶防止极端值
    this.maxAbsAll = 0;
    for (const h of heads) {
      this.ndc.copy(h).project(this.camera);
      this.maxAbsAll = Math.max(this.maxAbsAll, Math.abs(this.ndc.x), Math.abs(this.ndc.y));
    }
    const demand = Math.min(1, Math.max(0, Math.min(3, this.maxAbsAll) - 0.80) / 0.20);
    this.visibilityDemand += (demand - this.visibilityDemand) * (1 - Math.exp(-step / 0.4));
    // 显式取景校正：按当前最大 NDC 反算「让四点回到 0.8 安全框」所需视角。
    // FOV 快速但连续地趋近目标，不做瞬时跳变；机位切换的过渡期也能兜住四点。
    const baseFov = 46 + Math.min(6, radius * 0.4);
    const need = Math.max(1, Math.min(2, this.maxAbsAll) / 0.80);
    const wanted = THREE.MathUtils.radToDeg(
      2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(baseFov * 0.5)) * need),
    );
    const targetFov = THREE.MathUtils.clamp(wanted, 46, 72);
    this.camera.fov += (targetFov - this.camera.fov) * (1 - Math.exp(-step / 0.25));
    this.camera.updateProjectionMatrix();

    this.frameMotion = this.pos.distanceTo(this.prevPos) + this.prevQuat.angleTo(this.camera.quaternion);
  }

  /** 诊断用：把世界坐标点投到 NDC，|x|/|y| < 1 即在画面内 */
  projectNDC(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(p).project(this.camera);
  }
}
