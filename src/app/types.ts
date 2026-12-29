/** 曲库中的一首歌。可序列化字段能直接进 IndexedDB；运行时字段用 | null 兜底。 */
import type { VisualModeId } from '../engine/modes/types';

export interface Track {
  id: string;
  name: string;          // 去扩展名的文件名
  path: string;          // 目录内相对路径，用于去重与展示
  size: number;
  /** 文件修改时间（Unix ms）；旧曲库记录恢复后为 0，下次扫描补写 */
  modifiedMs: number;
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
  /** 浏览器来源可直接持有 File；桌面来源为 null，由 Range 随机读取标签 */
  file: File | null;
  name: string;
  size: number;
  modifiedMs: number;
  path: string;
  handle: FileSystemFileHandle | null;
  /** Tauri 下为文件绝对路径；浏览器来源一律 null */
  srcPath: string | null;
}

export type SortKey = 'default' | 'title' | 'artist' | 'duration';
export type RepeatMode = 'all' | 'one' | 'off';
export type CursorStyle = 'arrow' | 'star' | 'glow';
/** 舞台可见时的渲染帧率上限：0 = 跟随屏幕刷新率 */
export type StageFps = 0 | 60 | 120;
/** 画质策略：auto 全自动；high/medium/low 同时作为起始档与上限，卡顿仍可自动降档 */
export type QualityPreference = 'auto' | 'high' | 'medium' | 'low';

export interface AppOptions {
  inspector: boolean;
  now: boolean;
  legend: boolean;
  /** 可视化模式：spectrum = 频谱律动（默认），trails = 四频段轨迹，piano = 虚拟钢琴 */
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
  /** 界面与画面强调色跟随当前专辑封面取色（默认开启，无封面或灰度封面回退主题色） */
  artworkColor: boolean;
  /** 全屏时用页面自绘指针替代系统光标（默认开启） */
  cursor: boolean;
  /** 自绘指针外观：经典箭头（默认）、四角星、柔光圆圈 */
  cursorStyle: CursorStyle;
  /** 关闭窗口时隐藏到系统托盘（默认关闭，即关闭窗口直接退出） */
  closeToTray: boolean;
  /** 舞台可见时每秒最多渲染多少帧；0 = 跟随屏幕刷新率 */
  stageFps: StageFps;
  /** 画质策略：手动档位作为上限与起始档，仍保留自动降档 */
  quality: QualityPreference;
}

export const DEFAULT_OPTIONS: AppOptions = {
  inspector: true, now: true, legend: true, lyrics: true, palette: true, artworkColor: true, cursor: true, cursorStyle: 'arrow',
  closeToTray: false,
  visualMode: 'spectrum',
  lyricOffset: 0, lyricScale: 1,
  pianoZoom: 0,
  stageFps: 60,
  quality: 'auto',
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
    id: 'ocean', name: '深海冰蓝', accent: '#63B3ED',
    swatches: ['#0B0E14', '#18212D', '#63B3ED'],
    palette: { base: [0.043, 0.055, 0.078], cool: [0.39, 0.70, 0.93], warm: [0.85, 0.65, 0.42], halo: [0.24, 0.48, 0.68] },
  },
  {
    id: 'mint', name: '薄荷青', accent: '#75D5D0',
    swatches: ['#0B0E14', '#18212D', '#75D5D0'],
    palette: { base: [0.043, 0.055, 0.078], cool: [0.46, 0.84, 0.82], warm: [0.85, 0.65, 0.42], halo: [0.28, 0.58, 0.56] },
  },
  {
    id: 'sage', name: '雾松绿', accent: '#8FC9AD',
    swatches: ['#0B0E14', '#18212D', '#8FC9AD'],
    palette: { base: [0.043, 0.055, 0.078], cool: [0.56, 0.79, 0.68], warm: [0.88, 0.70, 0.46], halo: [0.34, 0.55, 0.46] },
  },
  {
    id: 'amber', name: '暖琥珀', accent: '#D9A66C',
    swatches: ['#0B0E14', '#18212D', '#D9A66C'],
    palette: { base: [0.043, 0.055, 0.078], cool: [0.85, 0.65, 0.42], warm: [0.91, 0.76, 0.48], halo: [0.55, 0.38, 0.22] },
  },
];

export type { ShaderPalette } from '../engine/types';
export type { VisualModeId };
