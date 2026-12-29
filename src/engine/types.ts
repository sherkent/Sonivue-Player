/** 每帧从音频里提取出来、送进 GLSL uniforms 的音乐驱动参数（全部 0..1 归一化，time/dt 除外） */
export interface MusicParams {
  bass: number;      // 20–160 Hz
  lowMid: number;    // 160–500 Hz
  mid: number;       // 500–2000 Hz
  high: number;      // 2000–8000 Hz
  air: number;       // 8000–16000 Hz
  rms: number;       // 时域能量
  peak: number;      // 频谱峰值
  flux: number;      // 频谱通量（帧间正向变化）
  beat: number;      // 自适应低频阈值触发的节拍包络
  centroid: number; // 频谱重心（按 Nyquist 归一化）
  loudness: number; // 当前音量在整首歌动态范围内的相对位置（0 最静 / 1 最响）
  /** 四条轨迹各自频段的自适应 onset 包络，顺序同 STREAM_BANDS：high/mid/lowMid/bass */
  bandBeat: [number, number, number, number];
  /** 主旋律 MIDI 音高（48–88），0 表示该帧无明确主旋律；仅离线时间线产出 */
  pitch: number;
  /** 主旋律置信度 0..1 */
  pitchConf: number;
  /** 32 段对数频谱能量（0..1，低频→高频），频谱模式专用 */
  spectrum: Float32Array;
  time: number;      // 秒
  dt: number;        // 帧间隔，秒
  /** 播放位置（秒）。由 Player 填写，音频特征层不产出；缺省按 0 处理 */
  songTime?: number;
  /** 是否正在播放；缺省视为播放中（纯视觉调试页没有播放器） */
  playing?: boolean;
}

/** 频谱模式的频段数：离线时间线与实时链共用同一套对数频段 */
export const SPECTRUM_BANDS = 32;

export const PARAM_KEYS = [
  'bass', 'lowMid', 'mid', 'high', 'air',
  'rms', 'peak', 'flux', 'beat', 'centroid', 'loudness',
] as const;
export type ParamKey = (typeof PARAM_KEYS)[number];

export const PARAM_LABELS: Record<ParamKey, string> = {
  bass: '低音',
  lowMid: '中低音',
  mid: '中音',
  high: '高音',
  air: '极高频',
  rms: '当前响度',
  peak: '声音峰值',
  flux: '声音变化',
  beat: '节拍强弱',
  centroid: '音色亮度',
  loudness: '整体响度',
};

/** 四条视野内轨迹各自绑定的频段（顺序即流编号） */
export const STREAM_BANDS = ['high', 'mid', 'lowMid', 'bass'] as const;
export type StreamBand = (typeof STREAM_BANDS)[number];
export const STREAM_LABELS: Record<StreamBand, string> = {
  high: '高音',
  mid: '中音',
  lowMid: '中低音',
  bass: '低音',
};
/** 四频段色（高→低）：冰蓝 / 薄荷 / 暖琥珀 / 柔橙，对应风格描述的频谱色映射 */
export const STREAM_COLORS = ['#70C9E8', '#8FC9AD', '#D9A66C', '#E39B60'] as const;
/** 同一组色的 0..1 RGB，顺序同 STREAM_BANDS（high / mid / lowMid / bass），送进 GLSL */
export const BAND_COLORS: ReadonlyArray<readonly [number, number, number]> = [
  [0.44, 0.79, 0.91],
  [0.56, 0.79, 0.68],
  [0.85, 0.65, 0.42],
  [0.89, 0.61, 0.38],
];

export function emptyParams(): MusicParams {
  return {
    bass: 0, lowMid: 0, mid: 0, high: 0, air: 0,
    rms: 0, peak: 0, flux: 0, beat: 0, centroid: 0, loudness: 0,
    bandBeat: [0, 0, 0, 0],
    pitch: 0,
    pitchConf: 0,
    spectrum: new Float32Array(SPECTRUM_BANDS),
    time: 0, dt: 0.016,
  };
}

/** 可由面板调节的引擎开关与增益 */
export interface EngineSettings {
  sensitivity: number;
  turnGain: number;  // 折角幅度增益（转向时机严格由各频段节奏决定，不受此项影响）
  camLag: number;    // 相机跟随平滑度（越大越紧跟）
  glow: number;
  lines: boolean;
  particles: boolean;
  feedback: boolean; // 屏幕余晖，默认关：与「视野内轨迹」无关
  bloom: boolean;
}

export const DEFAULT_SETTINGS: EngineSettings = {
  sensitivity: 1,
  turnGain: 1,
  camLag: 1,
  glow: 1,
  lines: true,
  particles: true,
  feedback: false,
  bloom: true,
};

/** 主题联动的可视化调色板，0..1 RGB，直接送进 GLSL uniforms */
export interface ShaderPalette {
  base: [number, number, number];
  cool: [number, number, number];
  warm: [number, number, number];
  halo: [number, number, number];
}

/** 自适应画质档位：帧时间超标就降一档，恢复就升一档 */
export interface QualityLevel {
  name: string;
  /** 相对 CSS 像素的最大倍率（再乘屏幕 DPR，最终总倍率上限 2） */
  maxDpr: number;
  /** 内部渲染像素预算（像素数）；超过时按面积缩，高画质不缩到原生物理 DPR 以下 */
  pixelBudget: number;
  /** 高画质保底：有效 DPR 不低于屏幕原生物理 DPR，避免高分屏变糊 */
  nativeFloor: boolean;
  rtScale: number;
  particleScale: number;
}

export const QUALITY_LEVELS: QualityLevel[] = [
  { name: '低', maxDpr: 1.0, pixelBudget: 0.8e6, nativeFloor: false, rtScale: 0.6, particleScale: 0.35 },
  { name: '中', maxDpr: 1.25, pixelBudget: 1.6e6, nativeFloor: false, rtScale: 0.8, particleScale: 0.65 },
  { name: '高', maxDpr: 1.5, pixelBudget: 3.0e6, nativeFloor: true, rtScale: 1.0, particleScale: 1.0 },
];

/** 有效像素比硬上限：高分屏也不再超过 2× CSS 像素 */
export const MAX_EFFECTIVE_DPR = 2;
/** 有效像素比下限：避免超大窗口把低画质压到完全糊掉 */
export const MIN_EFFECTIVE_DPR = 0.35;
