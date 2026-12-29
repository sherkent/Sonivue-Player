import type { VisualEngine } from '../engine/VisualEngine';
import type { ArtworkColors } from './artwork';
import type { ShaderPalette } from '../engine/types';
import { THEME_PRESETS, type AppOptions } from './types';
import { getSetting, setSetting } from './store';

export interface ThemeState {
  id: string;
  accent: string | null;   // null = 用预设强调色
  options: AppOptions;
}

/** 当前曲目封面的取色结果：由 main.ts 在切歌后异步更新，applyTheme 只读它 */
let artworkColors: ArtworkColors | null = null;
export function setArtworkColors(colors: ArtworkColors | null): void {
  artworkColors = colors;
}

export function loadThemeState(fallback: AppOptions): ThemeState {
  const id = getSetting<string>('theme', 'ocean');
  const known = THEME_PRESETS.some((t) => t.id === id) ? id : 'ocean';
  const stored = getSetting<Partial<AppOptions>>('options', {});
  const options = { ...fallback, ...stored };
  // 旧版本的 cursor:false 只是当时的默认值，无法区分用户是否主动关闭。首次读到缺少
  // cursorStyle 的旧存档时启用新的默认值；之后用户再关闭会连同 cursorStyle 一起保存。
  if (stored.cursorStyle === undefined) options.cursor = true;
  if (options.cursorStyle !== 'arrow' && options.cursorStyle !== 'star' && options.cursorStyle !== 'glow') {
    options.cursorStyle = fallback.cursorStyle;
  }
  // 数值选项要兜底：存进 0 或 NaN 会让歌词层直接塌掉
  if (!Number.isFinite(options.lyricScale)) options.lyricScale = fallback.lyricScale;
  options.lyricScale = Math.min(2, Math.max(0.8, options.lyricScale));
  if (!Number.isFinite(options.pianoZoom)) options.pianoZoom = fallback.pianoZoom;
  options.pianoZoom = Math.min(1, Math.max(0, options.pianoZoom));
  // 模式标识可能来自旧版本存档或被手改过的 localStorage，不认识就退回默认轨迹模式
  if (options.visualMode !== 'spectrum' && options.visualMode !== 'trails' && options.visualMode !== 'piano') options.visualMode = fallback.visualMode;
  // 帧率上限只接受三档；旧存档没有该字段时沿用默认 60
  if (options.stageFps !== 0 && options.stageFps !== 60 && options.stageFps !== 120) options.stageFps = fallback.stageFps;
  // 画质策略非法值归一为自动
  if (options.quality !== 'auto' && options.quality !== 'high' && options.quality !== 'medium' && options.quality !== 'low') options.quality = fallback.quality;
  return {
    id: known,
    accent: getSetting<string | null>('accent', null),
    options,
  };
}
export function saveThemeState(s: ThemeState): void {
  setSetting('theme', s.id);
  setSetting('accent', s.accent);
  setSetting('options', s.options);
}

export function hexToRgb01(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function rgb01ToHex(c: [number, number, number]): string {
  return '#' + c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');
}
function lum(c: [number, number, number]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function presetById(id: string) {
  return THEME_PRESETS.find((t) => t.id === id) || THEME_PRESETS[0];
}

/** 界面变量 + shader 调色板一起套用；返回本次生效的强调色 */
export function applyTheme(state: ThemeState, visual: VisualEngine | null): string {
  const preset = presetById(state.id);
  const art = state.options.artworkColor ? artworkColors : null;
  const accent = art ? art.a : (state.accent || preset.accent);
  const root = document.documentElement;
  root.dataset.theme = state.id;
  root.style.setProperty('--accent', accent);

  const c = hexToRgb01(accent);
  const ink = lum(c) > 0.55 ? '#10201C' : '#FFFFFF';
  root.style.setProperty('--accent-ink', ink);
  root.style.setProperty('--accent-hover', rgb01ToHex([c[0] * 0.75 + 0.25, c[1] * 0.75 + 0.25, c[2] * 0.75 + 0.25]));

  // 封面氛围色：有取色就用封面主/次色，否则退回主题强调色，保证舞台光晕永远有值
  const artA = art ? art.a : accent;
  const artB = art ? art.b : accent;
  root.style.setProperty('--art-a', artA);
  root.style.setProperty('--art-b', artB);
  const [ar, ag, ab] = hexToRgb01(artA);
  root.style.setProperty('--art-glow', `rgba(${Math.round(ar * 255)},${Math.round(ag * 255)},${Math.round(ab * 255)},${art ? 0.24 : 0.16})`);

  // 布局开关的 CSS 选择器挂在 :root 上，dataset 必须写同一节点（index.html 预热脚本也写这里）
  const o = state.options;
  root.dataset.inspector = o.inspector ? 'on' : 'off';
  root.dataset.now = o.now ? 'on' : 'off';
  root.dataset.legend = o.legend ? 'on' : 'off';
  root.dataset.lyric = o.lyrics ? 'on' : 'off';
  root.dataset.cursor = o.cursor ? 'drawn' : 'system';
  root.dataset.cursorStyle = o.cursorStyle === 'star' || o.cursorStyle === 'glow' ? o.cursorStyle : 'arrow';
  // 歌词字号：所有歌词尺寸都从 --lyric-size 派生，这里只改一个系数
  root.style.setProperty('--lyric-scale', String(Math.min(2, Math.max(0.8, o.lyricScale || 1))));

  let palette: ShaderPalette = state.options.palette ? preset.palette : THEME_PRESETS[0].palette;
  if (state.options.palette && art) {
    // 封面联动：冷色与 halo 跟封面走，暖色仍保留琥珀，画面与封面同源但不发灰
    const haloRgb = hexToRgb01(art.b);
    palette = {
      ...palette,
      cool: c,
      halo: [haloRgb[0] * 0.82, haloRgb[1] * 0.82, haloRgb[2] * 0.82],
    };
  } else if (state.options.palette && state.accent) {
    // 自定义强调色也带一点进轨迹冷色，保持「主题色同步到可视化」的一致感
    const cool: [number, number, number] = [
      c[0] * 0.72 + palette.cool[0] * 0.28,
      c[1] * 0.72 + palette.cool[1] * 0.28,
      c[2] * 0.72 + palette.cool[2] * 0.28,
    ];
    palette = { ...palette, cool, halo: [cool[0] * 0.65, cool[1] * 0.85, cool[2] * 0.85] };
  }
  // WebGL 不可用时只落界面变量，不碰 shader 调色板
  visual?.setPalette(palette);
  saveThemeState(state);
  return accent;
}
