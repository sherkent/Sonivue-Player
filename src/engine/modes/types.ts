import type * as THREE from 'three';
import type { EngineSettings, MusicParams, QualityLevel, ShaderPalette } from '../types';

/** 可切换的可视化模式标识；顺序即设置面板里的展示顺序 */
export type VisualModeId = 'trails' | 'hop' | 'piano';

/**
 * 一种可视化场景。宿主（VisualEngine）只管 canvas、renderer、DPR、画质自适应与后处理，
 * 场景内部自成一套：自己的 Scene、自己的相机、自己的材质与深度/混合假设。
 *
 * 两种模式之间唯一的契约是 MusicParams —— 它们只是同一份音频数据的不同消费者。
 */
export interface VisualMode {
  /** 该模式独占的场景；宿主把它渲染到共享的 sceneRT */
  readonly scene: THREE.Scene;
  /** 该模式独占的相机；宿主用它取景 */
  readonly camera: THREE.PerspectiveCamera;
  /** 主题联动：把界面主题的调色板推进本模式的材质 */
  setPalette(p: ShaderPalette): void;
  /** 自适应画质档位：模式按自身体量裁剪粒子/几何，不要缓存档位做跨模式假设 */
  setQuality(q: QualityLevel): void;
  /** 窗口缩放或跨屏改变宽高比 */
  setAspect(aspect: number): void;
  /** 每帧推进；非活动模式宿主不会调用 */
  update(p: MusicParams, s: EngineSettings, dpr: number): void;
  /** 释放本模式创建的 GPU 资源 */
  dispose(): void;
}
