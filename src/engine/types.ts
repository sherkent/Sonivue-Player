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
  time: number;      // 秒
  dt: number;        // 帧间隔，秒
  /** 播放位置（秒）。由 Player 填写，音频特征层不产出；缺省按 0 处理 */
  songTime?: number;
  /** 是否正在播放；缺省视为播放中（纯视觉调试页没有播放器） */
  playing?: boolean;
  /** 未来约 2 秒内的拍点（歌曲时间升序，最多 4 个）；只有离线时间线可用，实时链为空 */
  futureBeats?: number[];
}

export const PARAM_KEYS = [
  'bass', 'lowMid', 'mid', 'high', 'air',
  'rms', 'peak', 'flux', 'beat', 'centroid', 'loudness',
] as const;
export type ParamKey = (typeof PARAM_KEYS)[number];

export const PARAM_LABELS: Record<ParamKey, string> = {
  bass: '低频 20–160',
  lowMid: '中低 160–500',
  mid: '中频 500–2k',
  high: '高频 2k–8k',
  air: '空气 8k–16k',
  rms: '时域能量 RMS',
  peak: '频谱峰值',
  flux: '频谱通量',
  beat: '节拍包络',
  centroid: '频谱重心',
  loudness: '全曲相对音量',
};

/** 四条视野内轨迹各自绑定的频段（顺序即流编号） */
export const STREAM_BANDS = ['high', 'mid', 'lowMid', 'bass'] as const;
export type StreamBand = (typeof STREAM_BANDS)[number];
export const STREAM_LABELS: Record<StreamBand, string> = {
  high: '高频 2k–8k',
  mid: '中频 500–2k',
  lowMid: '中低 160–500',
  bass: '低频 20–160',
};
/** 同一条 teal→暖色阶上的四个色位：不引入紫粉，又能区分四条轨迹 */
export const STREAM_COLORS = ['#4FD8C0', '#7FCFB0', '#C7B778', '#E8A85C'] as const;

export function emptyParams(): MusicParams {
  return {
    bass: 0, lowMid: 0, mid: 0, high: 0, air: 0,
    rms: 0, peak: 0, flux: 0, beat: 0, centroid: 0, loudness: 0,
    bandBeat: [0, 0, 0, 0],
    pitch: 0,
    pitchConf: 0,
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
  dpr: number;
  rtScale: number;
  particleScale: number;
}

export const QUALITY_LEVELS: QualityLevel[] = [
  { name: '低', dpr: 0.75, rtScale: 0.6, particleScale: 0.35 },
  { name: '中', dpr: 1.0, rtScale: 0.8, particleScale: 0.65 },
  { name: '高', dpr: 1.5, rtScale: 1.0, particleScale: 1.0 },
];
