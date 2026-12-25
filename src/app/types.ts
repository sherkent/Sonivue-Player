/** 曲库中的一首歌。可序列化字段能直接进 IndexedDB；运行时字段用 | null 兜底。 */
import type { VisualModeId } from '../engine/modes/types';

export interface Track {
  id: string;
  name: string;          // 去扩展名的文件名
  path: string;          // 目录内相对路径，用于去重与展示
  size: number;
  addedAt: number;
  title: string;
  artist: string;
  album: string;
  year: string;
  genre: string;
  trackNo: string;
  duration: number;
  sampleRate: number;
  channels: number;
  format: string;
  coverMime: string;
  /** 内嵌歌词原文（LRC 文本，来自 ID3 USLT/SYLT、Vorbis LYRICS、MP4 ©lyr；空串表示没有） */
  lyricsText: string;
  /** 封面图片字节；blob URL 由运行时生成，不落库 */
  coverBlob: Blob | null;
  /** FileSystemFileHandle 可结构化克隆，恢复曲库时用它重新 getFile() */
  handle: FileSystemFileHandle | null;
  /** Tauri 下为文件绝对路径，可直接转 asset URL 播放；浏览器下为 null */
  srcPath: string | null;
  // 运行时（不落库）
  file: File | null;
  cover: string | null;
  url: string | null;
}

/** 扫描器输出的统一形态 */
export interface ScannedFile {
  file: File;
  path: string;
  handle: FileSystemFileHandle | null;
  /** Tauri 下为文件绝对路径；浏览器来源一律 null */
  srcPath: string | null;
}

export type SortKey = 'default' | 'title' | 'artist' | 'duration';
export type RepeatMode = 'all' | 'one' | 'off';

export interface AppOptions {
  rail: boolean;
  inspector: boolean;
  now: boolean;
  legend: boolean;
  /** 可视化模式：trails = 四频段轨迹（默认），hop = 浮空柱跳跃，piano = 虚拟钢琴 */
  visualMode: VisualModeId;
  /** 歌词层（屏幕空间 DOM，不参与 WebGL 管线） */
  lyrics: boolean;
  /** 歌词时间偏移（秒）：正数表示歌词延后出现，用于对齐来源不准的 .lrc */
  lyricOffset: number;
  /** 歌词字号缩放（0.8–2.0，1 为基准）：只乘在 --lyric-size 上，保留响应式 clamp */
  lyricScale: number;
  /** 钢琴模式视野远近：0 = 约 4 个八度特写，1 = 完整 88 键 */
  pianoZoom: number;
  palette: boolean;
  /** 全屏时用页面自绘指针替代系统光标（默认关闭） */
  cursor: boolean;
  /** 关闭窗口时隐藏到系统托盘（默认关闭，即关闭窗口直接退出） */
  closeToTray: boolean;
}

export const DEFAULT_OPTIONS: AppOptions = {
  rail: true, inspector: true, now: true, legend: true, lyrics: true, palette: true, cursor: false,
  closeToTray: false,
  visualMode: 'trails',
  lyricOffset: 0, lyricScale: 1,
  pianoZoom: 0,
};

/** 主题预设：界面变量由 CSS 的 [data-theme] 提供，这里只管可视化调色板与展示信息 */
export interface ThemePreset {
  id: string;
  name: string;
  accent: string;
  swatches: [string, string, string];
  /** 0..1 线性 RGB，送进 GLSL uniforms */
  palette: {
    base: [number, number, number];
    cool: [number, number, number];
    warm: [number, number, number];
    halo: [number, number, number];
  };
}

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'deep-teal', name: '深青舞台', accent: '#4FD8C0',
    swatches: ['#0B0F12', '#1C272E', '#4FD8C0'],
    palette: { base: [0.043, 0.059, 0.071], cool: [0.31, 0.85, 0.75], warm: [0.91, 0.66, 0.36], halo: [0.20, 0.72, 0.62] },
  },
  {
    id: 'midnight', name: '午夜蓝', accent: '#67A8F5',
    swatches: ['#0A1020', '#1B2942', '#67A8F5'],
    palette: { base: [0.035, 0.055, 0.105], cool: [0.36, 0.66, 0.98], warm: [0.96, 0.76, 0.48], halo: [0.24, 0.48, 0.92] },
  },
  {
    id: 'copper', name: '暖铜', accent: '#E8A05C',
    swatches: ['#14100D', '#33261E', '#E8A05C'],
    palette: { base: [0.060, 0.045, 0.034], cool: [0.94, 0.60, 0.34], warm: [0.98, 0.86, 0.58], halo: [0.86, 0.44, 0.22] },
  },
  {
    id: 'forest', name: '森绿', accent: '#78CF88',
    swatches: ['#0A120F', '#1D3327', '#78CF88'],
    palette: { base: [0.035, 0.060, 0.045], cool: [0.46, 0.86, 0.54], warm: [0.92, 0.82, 0.42], halo: [0.32, 0.72, 0.42] },
  },
  {
    id: 'paper', name: '纸白界面', accent: '#0F7D6B',
    swatches: ['#E9EDEB', '#DCE4E0', '#0F7D6B'],
    palette: { base: [0.043, 0.059, 0.071], cool: [0.24, 0.78, 0.68], warm: [0.90, 0.70, 0.42], halo: [0.16, 0.62, 0.54] },
  },
];

export type { ShaderPalette } from '../engine/types';
export type { VisualModeId };
