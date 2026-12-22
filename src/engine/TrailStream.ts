import * as THREE from 'three';
import trailVert from './shaders/trails.vert.glsl?raw';
import trailFrag from './shaders/trails.frag.glsl?raw';
import headVert from './shaders/heads.vert.glsl?raw';
import headFrag from './shaders/heads.frag.glsl?raw';
import { STREAM_BANDS, emptyParams, type MusicParams, type EngineSettings } from './types';

const STREAMS = STREAM_BANDS.length;
const MAX_POINTS = 900;                  // 单条流在「当前视野内」的容量上限（非世界边界）
const VERTS = MAX_POINTS * 2;
const MIN_STEP = 0.055;                  // 头部走过这个距离才追加一点
const BASE_SPEED = 4.6;                  // 世界单位 / 秒：基准速度
const SPEED_MIN = 0.18;                  // 全曲最静处的速度倍率（不会完全停住）
const SPEED_SPAN = 2.15;                 // 全曲最响处的速度倍率增量
/** 四条流只有极小的步速差，避免完全同步；快慢的主因仍是全曲相对音量 */
const STREAM_PACE = [1.06, 1.0, 0.96, 0.90];
/** 四点相对群体质心的有界半径；只压缩越界位置，不改 heading / 速度 / 转向节奏 */
const COHESION_R = 2.0;
const COHESION_GIVE = 0.15;    // 越界后保留的弹性比例，避免完全贴死在球面上
const BASE_Y = [0.55, 0.05, -0.45, -0.95];
const NDC_MARGIN = 1.08;                 // 略微放宽，避免边缘闪烁
/** 每个频段有自己的折角量级，既是「辨识度」也是节奏差异的放大器 */
const TURN_MIN = [0.70, 0.90, 1.10, 1.30];   // high / mid / lowMid / bass
const TURN_MAX = [1.35, 1.70, 2.05, 2.45];

interface Pt { x: number; y: number; z: number; e: number; d: number; }
interface Head {
  pos: THREE.Vector3;
  last: THREE.Vector3;
  heading: number;    // XZ 平面朝向，转向时瞬时赋值
  vy: number;         // 竖直分量，转向时瞬时赋值
  cooldown: number;   // onset 触发后的不应期
  prevBeat: number;   // 上一帧该频段 onset 包络，用于取上升沿
  sinceTurn: number;  // 距上次转向的秒数，仅用于长时间无节拍时的防跑飞保底
  bandBeat: number;    // 本帧该频段的 onset 强度（给诊断/能量着色用）
  phase: number;
  dist: number;
}
interface StreamGeo {
  geometry: THREE.BufferGeometry;
  pos: Float32Array;
  energy: Float32Array;
  dist: Float32Array;
  indices: Uint16Array;
  pts: Pt[];
  breaks: Uint8Array;  // 该点在原折线中前面是否有过断点（出画点被丢弃）
  count: number;
  segments: number;
}

/** 按频段读取 MusicParams 的固定顺序，避免每帧构造数组 */
function bandOf(p: MusicParams, i: number): number {
  switch (i) {
    case 0: return p.high;
    case 1: return p.mid;
    case 2: return p.lowMid;
    default: return p.bass;
  }
}

/**
 * 四条视野内折线轨迹：
 * 方向不插值、不缓慢旋转 —— 每次转向直接折向一个随机（非固定）角度，形成干脆的折角；
 * 轨迹不累积 —— 摄影机视锥就是动态边界，出画的点当帧立即丢弃并重建几何体。
 */
export class TrailStream {
  readonly group = new THREE.Group();
  readonly heads: THREE.Vector3[] = [];
  readonly forward = new THREE.Vector3(0, 0, 1);
  /** 当前视野内轨迹点的质心：摄影机据此贴着线条走，而不是追四个可能散得很开的头点 */
  readonly viewCenter = new THREE.Vector3();

  private material: THREE.ShaderMaterial;
  private headMaterial: THREE.ShaderMaterial;
  private headGeometry: THREE.BufferGeometry;
  private headPos: Float32Array;
  private geos: StreamGeo[] = [];
  private headsState: Head[] = [];
  private axisAngle = 0.4;
  private axisTimer = 1.8;
  private ndc = new THREE.Vector3();
  private groupCenter = new THREE.Vector3();
  private offset = new THREE.Vector3();
  private dropped = 0;
  private turns = 0;
  private currentSpeed = 0;
  private turnByStream = [0, 0, 0, 0];

  constructor() {
    this.material = new THREE.ShaderMaterial({
      vertexShader: trailVert,
      fragmentShader: trailFrag,
      uniforms: {
        uTime: { value: 0 },
        uLineWidth: { value: 0.058 },
        uBeat: { value: 0 },
        uGlow: { value: 1 },
        uCentroid: { value: 0 },
        uCool: { value: new THREE.Vector3(0.31, 0.85, 0.75) },
        uWarm: { value: new THREE.Vector3(0.91, 0.66, 0.36) },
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

    this.headPos = new Float32Array(STREAMS * 3);
    const hLine = new Float32Array(STREAMS);
    for (let i = 0; i < STREAMS; i++) hLine[i] = i;
    this.headGeometry = new THREE.BufferGeometry();
    this.headGeometry.setAttribute('position', new THREE.BufferAttribute(this.headPos, 3).setUsage(THREE.DynamicDrawUsage));
    this.headGeometry.setAttribute('aLine', new THREE.BufferAttribute(hLine, 1));
    this.headMaterial = new THREE.ShaderMaterial({
      vertexShader: headVert,
      fragmentShader: headFrag,
      uniforms: {
        uDpr: { value: 1 }, uBeat: { value: 0 }, uBass: { value: 0 }, uGlow: { value: 1 },
        uCool: { value: new THREE.Vector3(0.46, 0.96, 0.87) },
        uWarm: { value: new THREE.Vector3(1.0, 0.80, 0.50) },
      },
      transparent: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      blendEquation: THREE.AddEquation,
      depthTest: false,
      depthWrite: false,
    });
    const headPoints = new THREE.Points(this.headGeometry, this.headMaterial);
    headPoints.frustumCulled = false;
    headPoints.renderOrder = 4;
    this.group.add(headPoints);

    for (let i = 0; i < STREAMS; i++) {
      const geo = this.createGeometry(i);
      this.geos.push(geo);
      const heading = this.axisAngle + (i - 1.5) * 0.2;
      const pos = new THREE.Vector3(Math.cos(heading) * 0.9 + i * 0.12, BASE_Y[i], Math.sin(heading) * 0.9);
      this.headsState.push({
        pos, last: pos.clone(), heading,
        vy: (Math.random() * 2 - 1) * 0.5,
        cooldown: 0, prevBeat: 0, sinceTurn: 0, bandBeat: 0,
        phase: i * 1.9, dist: 0,
      });
      this.heads.push(pos);
    }

    // 预热一小段：首屏就能看到四条正在折转延伸的线，而不是四个孤点
    // 给一个中等相对音量，模拟「正在播放」时的速度，避免静音速度下首屏只有四个孤点
    const idle = emptyParams();
    idle.loudness = 0.45;
    const s: EngineSettings = {
      sensitivity: 1, turnGain: 1, camLag: 1, glow: 1,
      lines: true, particles: true, feedback: false, bloom: true,
    };
    for (let k = 0; k < 150; k++) {
      idle.time = k / 60;
      idle.dt = 1 / 60;
      this.advance(idle, s);
    }
    this.syncHeads();
  }

  private createGeometry(stream: number): StreamGeo {
    const pos = new Float32Array(VERTS * 3);
    const energy = new Float32Array(VERTS);
    const dist = new Float32Array(VERTS);
    const side = new Float32Array(VERTS);
    const line = new Float32Array(VERTS);
    const indices = new Uint16Array((MAX_POINTS - 1) * 6);
    for (let i = 0; i < MAX_POINTS; i++) {
      for (let s = 0; s < 2; s++) {
        side[i * 2 + s] = s === 0 ? -1 : 1;
        line[i * 2 + s] = stream;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aEnergy', new THREE.BufferAttribute(energy, 1).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aDist', new THREE.BufferAttribute(dist, 1).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aSide', new THREE.BufferAttribute(side, 1));
    geometry.setAttribute('aLine', new THREE.BufferAttribute(line, 1));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    const mesh = new THREE.Mesh(geometry, this.material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    this.group.add(mesh);
    return { geometry, pos, energy, dist, indices, pts: [], breaks: new Uint8Array(MAX_POINTS), count: 0, segments: 0 };
  }

  private append(stream: number, p: THREE.Vector3, energy: number, dist: number): void {
    const g = this.geos[stream];
    if (g.pts.length >= MAX_POINTS) g.pts.shift(); // 容量保护，正常由视锥裁掉
    g.pts.push({ x: p.x, y: p.y, z: p.z, e: energy, d: dist });
  }

  /** 瞬时转向：不做任何插值或缓慢旋转，直接折向一个非固定角度 */
  private turn(h: Head, axisAngle: number, stream: number, beat: number, gain: number): void {
    const sign = Math.random() < 0.5 ? -1 : 1;
    // 折角量级按频段分层，幅度由「折角幅度」增益与该频段 onset 强度再放大
    const magnitude = (TURN_MIN[stream] + Math.random() * (TURN_MAX[stream] - TURN_MIN[stream]))
      * gain * (0.85 + beat * 0.5);
    let off = h.heading + sign * magnitude - axisAngle;
    off = Math.atan2(Math.sin(off), Math.cos(off));
    // 只排除掉头回原地；越界重新随机取角，不夹到固定值
    if (Math.abs(off) > 1.65) off = (Math.random() * 2 - 1) * 1.65;
    h.heading = axisAngle + off + (stream - 1.5) * 0.16;
    h.vy = (Math.random() * 2 - 1) * (1.1 + beat * 0.9);
    this.turns++;
    this.turnByStream[stream]++;
  }

  /** 每帧推进：转向时机严格由该频段的 onset 决定，转向之间高速直线前进，世界无边界 */
  private advance(p: MusicParams, s: EngineSettings): void {
    const dt = p.dt;
    const sens = s.sensitivity;
    const drive = Math.min(1, Math.max(0, p.loudness));

    // 整体前进轴离散折向；相机以慢平滑跟随它，形成缓慢的视角转换
    this.axisTimer -= dt;
    if (this.axisTimer <= 0) {
      this.axisAngle += (Math.random() * 2 - 1) * 0.8;
      this.axisTimer = 2.0 + Math.random() * 2.0;
    }
    this.forward.set(Math.cos(this.axisAngle), 0, Math.sin(this.axisAngle));

    for (let i = 0; i < STREAMS; i++) {
      const h = this.headsState[i];
      const band = bandOf(p, i) * sens;
      const beat = p.bandBeat[i];       // 只认自己频段的节奏，不用全局 beat / flux
      h.bandBeat = beat;
      h.cooldown = Math.max(0, h.cooldown - dt);
      h.sinceTurn += dt;
      // 上升沿检测：密节奏时包络来不及回落到 0，靠「回落才重新武装」会漏拍
      const rising = beat - h.prevBeat > 0.10;
      h.prevBeat = beat;

      let doTurn = false;
      if (rising && h.cooldown <= 0 && beat > 0.22) {
        doTurn = true;
        h.cooldown = 0.06;
      }
      // 长时无节拍的保底：避免某频段安静时一路直飞出取景范围
      if (h.sinceTurn > 1.6) doTurn = true;

      if (doTurn) {
        this.turn(h, this.axisAngle, i, beat, s.turnGain);
        h.sinceTurn = 0;
        // 折点落进轨迹并打亮，拐角因此一眼可辨
        this.append(i, h.pos, Math.min(1, 0.3 + beat * 0.9 + band * 0.3), h.dist);
        // 瞬时前冲一小段：位置与运动状态一起快速变化
        const hop = 0.18 + beat * 0.32;
        const inv = 1 / Math.sqrt(1 + h.vy * h.vy);
        h.pos.x += Math.cos(h.heading) * hop * inv;
        h.pos.z += Math.sin(h.heading) * hop * inv;
        h.pos.y += h.vy * hop * inv;
      }

      // 速度只由「当前音量在整首歌动态范围内的位置」决定：越响越快、越静越慢。
      // band / beat 仍然只管转向时机与折角，保持各频段节奏差异不被速度糊掉。
      const speed = BASE_SPEED * (SPEED_MIN + drive * SPEED_SPAN) * STREAM_PACE[i];
      this.currentSpeed = this.currentSpeed * 0.9 + speed * 0.1;
      const inv = 1 / Math.sqrt(1 + h.vy * h.vy);
      h.pos.x += Math.cos(h.heading) * speed * dt * inv;
      h.pos.z += Math.sin(h.heading) * speed * dt * inv;
      h.pos.y += h.vy * speed * dt * inv;

      if (h.pos.distanceTo(h.last) >= MIN_STEP) {
        h.dist += h.pos.distanceTo(h.last);
        h.last.copy(h.pos);
        this.append(i, h.pos, Math.min(1, band * 0.8 + beat * 0.5), h.dist);
      }
    }

    // 有界聚集：四点相对群体质心的距离压到 COHESION_R 附近。
    // 只做径向压缩，heading / 折角 / 转向时机 / 速度公式全不动；质心仍由四条流的
    // 平均前进方向持续推进，所以轨迹整体不断向外，不会原地绕圈。
    this.groupCenter.set(0, 0, 0);
    for (let i = 0; i < STREAMS; i++) this.groupCenter.add(this.headsState[i].pos);
    this.groupCenter.multiplyScalar(1 / STREAMS);
    for (let i = 0; i < STREAMS; i++) {
      const p = this.headsState[i].pos;
      this.offset.copy(p).sub(this.groupCenter);
      const d = this.offset.length();
      if (d > COHESION_R) {
        const target = COHESION_R + (d - COHESION_R) * COHESION_GIVE;
        p.copy(this.groupCenter).addScaledVector(this.offset, target / d);
      }
    }
  }

  private syncHeads(): void {
    for (let i = 0; i < STREAMS; i++) {
      const p = this.headsState[i].pos;
      this.headPos[i * 3] = p.x; this.headPos[i * 3 + 1] = p.y; this.headPos[i * 3 + 2] = p.z;
    }
    this.headGeometry.attributes.position.needsUpdate = true;
  }

  /**
   * 摄影机可见范围即动态边界：把出画的点当帧丢弃，再用剩下的点重建 ribbon 与索引。
   * 不设任何世界坐标边界，也不累积历史。
   */
  cull(camera: THREE.PerspectiveCamera): void {
    let cx = 0, cy = 0, cz = 0, cn = 0;
    for (let stream = 0; stream < STREAMS; stream++) {
      const g = this.geos[stream];
      const pts = g.pts;
      let n = 0;
      let gap = false;
      for (let i = 0; i < pts.length; i++) {
        const q = pts[i];
        this.ndc.set(q.x, q.y, q.z).project(camera);
        const inside = Math.abs(this.ndc.x) <= NDC_MARGIN && Math.abs(this.ndc.y) <= NDC_MARGIN &&
          this.ndc.z >= -1 && this.ndc.z <= 1;
        if (inside) {
          pts[n] = q;
          g.breaks[n] = gap ? 1 : 0;
          gap = false;
          cx += q.x; cy += q.y; cz += q.z; cn++;
          n++;
        } else {
          gap = true;
          this.dropped++;
        }
      }
      pts.length = n;
      g.count = n;

      for (let i = 0; i < n; i++) {
        const q = pts[i];
        for (let side = 0; side < 2; side++) {
          const v = i * 2 + side;
          g.pos[v * 3] = q.x; g.pos[v * 3 + 1] = q.y; g.pos[v * 3 + 2] = q.z;
          g.energy[v] = q.e;
          g.dist[v] = q.d;
        }
      }
      let seg = 0;
      for (let i = 0; i < n - 1; i++) {
        if (g.breaks[i + 1]) continue;   // 断点两侧不连线，避免出画部分被「跨越」画出
        const a = i * 2;
        const k = seg * 6;
        g.indices[k] = a; g.indices[k + 1] = a + 1; g.indices[k + 2] = a + 2;
        g.indices[k + 3] = a + 1; g.indices[k + 4] = a + 3; g.indices[k + 5] = a + 2;
        seg++;
      }
      g.segments = seg;

      const pa = g.geometry.attributes.position as THREE.BufferAttribute;
      const ea = g.geometry.attributes.aEnergy as THREE.BufferAttribute;
      const da = g.geometry.attributes.aDist as THREE.BufferAttribute;
      const ia = g.geometry.index as THREE.BufferAttribute;
      pa.clearUpdateRanges(); ea.clearUpdateRanges(); da.clearUpdateRanges(); ia.clearUpdateRanges();
      pa.addUpdateRange(0, n * 6); pa.needsUpdate = true;
      ea.addUpdateRange(0, n * 2); ea.needsUpdate = true;
      da.addUpdateRange(0, n * 2); da.needsUpdate = true;
      ia.addUpdateRange(0, seg * 6); ia.needsUpdate = true;
      g.geometry.setDrawRange(0, seg * 6);
    }
    // 没有可见点时保留上一帧中心，避免摄影机基准点跳变
    if (cn > 0) this.viewCenter.set(cx / cn, cy / cn, cz / cn);
  }

  set visible(v: boolean) { this.group.visible = v; }

  /** 主题联动：轨迹与头点用同一组冷/暖色，头点略提亮 */
  setPalette(cool: [number, number, number], warm: [number, number, number]): void {
    const t = this.material.uniforms;
    (t.uCool.value as THREE.Vector3).set(cool[0], cool[1], cool[2]);
    (t.uWarm.value as THREE.Vector3).set(warm[0], warm[1], warm[2]);
    const h = this.headMaterial.uniforms;
    (h.uCool.value as THREE.Vector3).set(
      Math.min(1, cool[0] * 1.35 + 0.04), Math.min(1, cool[1] * 1.12), Math.min(1, cool[2] * 1.16),
    );
    (h.uWarm.value as THREE.Vector3).set(
      Math.min(1, warm[0] * 1.10), Math.min(1, warm[1] * 1.20), Math.min(1, warm[2] * 1.38),
    );
  }

  get visiblePoints(): number { return this.geos.reduce((a, g) => a + g.count, 0); }
  get segmentCount(): number { return this.geos.reduce((a, g) => a + g.segments, 0); }
  get droppedPoints(): number { return this.dropped; }
  get turnCount(): number { return this.turns; }
  get speed(): number { return this.currentSpeed; }
  /** 诊断：四个头点到群体质心的最大距离 */
  get spread(): number {
    this.groupCenter.set(0, 0, 0);
    for (const h of this.headsState) this.groupCenter.add(h.pos);
    this.groupCenter.multiplyScalar(1 / STREAMS);
    let m = 0;
    for (const h of this.headsState) m = Math.max(m, h.pos.distanceTo(this.groupCenter));
    return m;
  }
  get headings(): number[] { return this.headsState.map((h) => h.heading); }
  get bandBeats(): number[] { return this.headsState.map((h) => h.bandBeat); }
  get turnsPerStream(): number[] { return this.turnByStream.slice(); }

  update(p: MusicParams, s: EngineSettings, dpr: number): void {
    const dt = Math.min(0.05, Math.max(0.001, p.dt));
    const steps = Math.min(3, Math.max(1, Math.round(dt * 60)));
    const sub = dt / steps;
    for (let k = 0; k < steps; k++) {
      this.advance({ ...p, time: p.time - dt + (k + 1) * sub, dt: sub }, s);
    }
    this.syncHeads();

    const u = this.material.uniforms;
    u.uTime.value = p.time;
    u.uBeat.value = p.beat * s.sensitivity;
    u.uGlow.value = s.glow;
    u.uCentroid.value = p.centroid;
    const h = this.headMaterial.uniforms;
    h.uDpr.value = dpr;
    h.uBeat.value = p.beat * s.sensitivity;
    h.uBass.value = p.bass * s.sensitivity;
    h.uGlow.value = s.glow;
  }
}
