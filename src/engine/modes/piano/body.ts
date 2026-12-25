import * as THREE from 'three';
import type { ShaderPalette } from '../../types';
import { lastWhiteX, KEY_DEPTH } from './keyboard';

/** 琴箱前板高度。真实立式琴从键盘往上约 55cm（≈23 单位），远超视野，
 *  这里压到 6：俯视 35° 下竖直面会被透视压缩，这个高度已足够形成琴体轮廓 */
const FRONT_H = 6;
const FRONT_T = 0.5;
/** 前板贴在键盘后缘之外，不压住琴键，光柱起点的通道保持干净 */
const FRONT_Z = -KEY_DEPTH / 2 - 0.5;

/**
 * 琴身暗示：不做完整钢琴，只加能让人一眼认出「这是一台琴」的几块板——
 * 琴箱前板、顶沿、两侧挡木、谱架、琴腿。
 *
 * 为什么不做完整琴体：按 1 单位 ≈ 2.4cm 的比例尺，立式琴箱高约 50 单位，
 * 是当前视野垂直高度（15–30 单位）的两倍多，做出来键盘会被压成一条线，
 * 光柱和歌词也会一起没地方放。
 *
 * 随 zoom 渐显：特写时整体不可见（反正被透视压没了），拉到中段淡入，
 * 全景时完整出现。这样特写的干净构图与全景的「一台钢琴」两全。
 */
export class PianoBody {
  readonly group = new THREE.Group();
  private mat = new THREE.MeshLambertMaterial({
    color: 0x131a20, transparent: true, opacity: 0,
  });
  private parts: THREE.Mesh[] = [];
  private reveal = -1;

  constructor() {
    const w = lastWhiteX();
    const cx = w / 2;
    const add = (geo: THREE.BufferGeometry, x: number, y: number, z: number, tiltX = 0): void => {
      const m = new THREE.Mesh(geo, this.mat);
      m.position.set(x, y, z);
      if (tiltX) m.rotation.x = tiltX;
      this.parts.push(m);
      this.group.add(m);
    };

    // 琴箱前板：琴体的主体轮廓
    add(new THREE.BoxGeometry(w + 2.6, FRONT_H, FRONT_T), cx, FRONT_H / 2, FRONT_Z);
    // 顶沿：只压在前板后侧，向前不越过键盘后缘，避免俯视时挡住琴键
    add(new THREE.BoxGeometry(w + 3.0, 0.45, 0.9), cx, FRONT_H + 0.22, FRONT_Z - 0.3);
    // 两侧挡木：包住键盘左右端，钢琴最易识别的特征之一
    add(new THREE.BoxGeometry(1.6, 1.8, KEY_DEPTH + 1.6), -1.0, 0.5, 0);
    add(new THREE.BoxGeometry(1.6, 1.8, KEY_DEPTH + 1.6), w + 1.0, 0.5, 0);
    // 谱架：略向前倾，靠在前板上
    add(new THREE.BoxGeometry(22, 3.6, 0.25), cx, 3.4, FRONT_Z + 0.42, -0.14);
    // 琴腿：从底座下方探出，补足「有腿的家具」这个印象
    const legGeo = new THREE.CylinderGeometry(0.45, 0.5, 2.6, 10);
    add(legGeo, -0.6, -1.5, -1.6);
    add(legGeo, w + 0.6, -1.5, -1.6);

    this.setReveal(0);
  }

  /** 0 = 完全隐藏（特写），1 = 完全显示（全景骨架） */
  setReveal(t: number): void {
    const v = Math.min(1, Math.max(0, t));
    if (v === this.reveal) return;
    this.reveal = v;
    // 全透明时材质仍会写深度，会把后面的东西裁掉，所以直接整组隐藏
    this.group.visible = v > 0.01;
    this.mat.opacity = v;
  }

  setPalette(p: ShaderPalette): void {
    // 比背景略亮一档：纯黑琴身在深色背景里会糊成一片，看不出结构
    this.mat.color.setRGB(
      p.base[0] * 1.5 + 0.03,
      p.base[1] * 1.5 + 0.035,
      p.base[2] * 1.5 + 0.042,
    );
  }

  dispose(): void {
    const geos = new Set<THREE.BufferGeometry>();
    for (const m of this.parts) geos.add(m.geometry);
    geos.forEach((g) => g.dispose());
    this.mat.dispose();
    this.parts.length = 0;
  }
}
