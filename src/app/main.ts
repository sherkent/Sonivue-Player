import './app.css';
import { AudioEngine } from '../audio/AudioEngine';
import { VisualEngine } from '../engine/VisualEngine';
import {
  PARAM_KEYS, PARAM_LABELS, STREAM_BANDS, STREAM_LABELS, STREAM_COLORS,
  DEFAULT_SETTINGS, type ParamKey, type StreamBand,
} from '../engine/types';
import { Player } from './Player';
import { isTauri, setCloseToTray } from './native';
import { scanDirectory, scanDropped, scanDroppedNative, fromFileList } from './scanner';
import { saveLibrary, saveLibraryIncremental, loadLibrary, clearLibrary } from './store';
import { applyTheme, loadThemeState, presetById, saveThemeState, setArtworkColors } from './theme';
import { extractArtworkColors } from './artwork';
import { DEFAULT_OPTIONS, THEME_PRESETS, type CursorStyle, type QualityPreference, type ScannedFile, type Track, type VisualModeId } from './types';
import { loadLyrics, lyricIndexAt, type LyricTimeline } from './lyrics';
import { AppShell } from './shell';
import { StageOverlay } from './stage';
import { openUrl } from '@tauri-apps/plugin-opener';
// 版本号直接取 package.json，避免关于界面与打包配置各写一份
import pkg from '../../package.json';
// 关于界面用的就是打包进 exe 的那张图标
import aboutIconUrl from '../../src-tauri/icons/icon.png';
// 仅类型：窗口几何用 API 返回的实例原样回传，避免 logical/physical 二次换算
import type { PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const audioEl = $('audio') as HTMLAudioElement;
const fileInput = $('file') as HTMLInputElement;
const dirInput = $('dirInput') as HTMLInputElement;
const seek = $('seek') as HTMLInputElement;
const vol = $('vol') as HTMLInputElement;
const statusEl = $('status');
const shell = new AppShell();
const stage = new StageOverlay();
let seeking = false;

/* ── 引擎 ── */
const audio = new AudioEngine(audioEl);
let visual: VisualEngine | null = null;
try {
  visual = new VisualEngine($('gl') as HTMLCanvasElement);
} catch (err) {
  // 拿不到 WebGL 上下文（驱动异常 / 远程桌面软件渲染）：只关画面效果，播放器照常用
  $('chipFps').innerHTML = 'FPS <strong>—</strong>';
  $('chipQ').innerHTML = '画质 <strong>—</strong>';
  statusEl.textContent = '画面效果暂时不可用，音乐仍可正常播放';
  statusEl.dataset.state = 'err';
  console.warn('[main] WebGL 初始化失败，已关闭可视化', err);
}
const settings = visual ? visual.settings : { ...DEFAULT_SETTINGS };

/* ── 主题 ── */
const themeState = loadThemeState(DEFAULT_OPTIONS);
/** 画质策略 → 上限档位（QUALITY_LEVELS 下标：0 低 / 1 中 / 2 高）；auto 上限为最高档 */
const QUALITY_CAP: Record<QualityPreference, number> = { low: 0, medium: 1, high: 2, auto: 2 };
function applyQualityPreference(): void {
  visual?.setQualityCap(QUALITY_CAP[themeState.options.quality]);
}
applyTheme(themeState, visual);
// 画质策略：存档里的手动档位作为上限与起始档
applyQualityPreference();
// 可视化模式：先写 dataset 让 CSS 首帧就位，再让引擎切到存档里的场景
document.documentElement.dataset.viz = themeState.options.visualMode;
visual?.setMode(themeState.options.visualMode);
// 软件渲染（llvmpipe / SwiftShader）下毛玻璃合成会把帧时间拖到 60ms+，直接降级
document.documentElement.dataset.lowfx = visual?.softwareRenderer ? 'on' : 'off';
if (visual) visual.onLowFx = (low) => { document.documentElement.dataset.lowfx = low ? 'on' : 'off'; };

/* ── 封面取色：切歌后异步取主色并推给主题，异步回来先核对代次 ── */
let artToken = 0;
function updateArtwork(t: Track | null): void {
  const token = ++artToken;
  if (!t?.cover) {
    setArtworkColors(null);
    applyTheme(themeState, visual);
    return;
  }
  void extractArtworkColors(t.cover).then((colors) => {
    if (token !== artToken) return;
    setArtworkColors(colors);
    applyTheme(themeState, visual);
  });
}

/* ── 播放器 ── */
const player = new Player(audioEl, audio, {
  onChange: () => { renderList(); renderTransport(); },
  onTime: renderTime,
  onTrack: (t) => { renderNow(t); void setLyricTrack(t); },
  onStatus: setStatus,
});

function setStatus(text: string, state?: string): void {
  statusEl.textContent = text;
  if (state) statusEl.dataset.state = state; else delete statusEl.dataset.state;
}
function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return m + ':' + (r < 10 ? '0' : '') + r;
}
function fmtSize(b: number): string {
  return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}
/** 切换 sprite 图标：只改 <use> 的 href，不动外层 <svg id>，保证既有元素引用一直有效 */
function setIcon(id: string, name: string): void {
  $(id).querySelector('use')?.setAttribute('href', '#' + name);
}
/** 封面槽位：有图显示 img，无图显示回退图标；两个节点必须成对传入 */
function setCoverImage(imgId: string, fallbackId: string, src: string | null): void {
  const img = $(imgId) as HTMLImageElement;
  const fallback = $(fallbackId);
  if (src) { img.src = src; img.hidden = false; fallback.hidden = true; }
  else { img.hidden = true; fallback.hidden = false; }
}

/* ── 参数面板（右栏） ── */
const meterEls = new Map<ParamKey, { value: HTMLElement; bar: HTMLElement }>();
{
  const host = $('params');
  PARAM_KEYS.forEach((key, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'meter';
    const top = document.createElement('div');
    top.className = 'meter-top';
    const label = document.createElement('span');
    label.textContent = PARAM_LABELS[key];
    const val = document.createElement('b');
    val.textContent = '0%';
    top.append(label, val);
    const track = document.createElement('div');
    track.className = 'track';
    const bar = document.createElement('div');
    bar.className = 'fill' + (i < 3 ? '' : i > 6 ? ' warm' : ' cool');
    track.appendChild(bar);
    wrap.append(top, track);
    host.appendChild(wrap);
    meterEls.set(key, { value: val, bar });
  });
}
const bandRows = new Map<StreamBand, HTMLElement>();
const legendChips = new Map<StreamBand, { value: HTMLElement; dot: HTMLElement }>();
{
  const rows = $('bandRows');
  const legend = $('bands');
  STREAM_BANDS.forEach((key, i) => {
    const row = document.createElement('div');
    row.className = 'band';
    const dot = document.createElement('span');
    dot.className = 'band-dot';
    dot.style.background = STREAM_COLORS[i];
    dot.style.boxShadow = '0 0 8px ' + STREAM_COLORS[i];
    const label = document.createElement('span');
    label.className = 'band-label';
    label.textContent = STREAM_LABELS[key];
    const val = document.createElement('b');
    val.textContent = '0%';
    row.append(dot, label, val);
    rows.appendChild(row);
    bandRows.set(key, val);

    const chip = document.createElement('span');
    chip.className = 'legend-chip';
    const cDot = document.createElement('span');
    cDot.className = 'legend-dot';
    cDot.style.background = STREAM_COLORS[i];
    cDot.style.boxShadow = '0 0 6px ' + STREAM_COLORS[i];
    const cLabel = document.createElement('span');
    cLabel.textContent = STREAM_LABELS[key].split(' ')[0];
    const cVal = document.createElement('b');
    cVal.textContent = '0%';
    chip.append(cDot, cLabel, cVal);
    legend.appendChild(chip);
    legendChips.set(key, { value: cVal, dot: cDot });
  });
}

/* ── 引擎滑杆与通道 ── */
function bindRange(id: string, out: string, apply: (v: number) => void, fmt: (v: number) => string): void {
  const el = $(id) as HTMLInputElement;
  const output = $(out);
  const run = () => {
    const v = parseFloat(el.value);
    output.textContent = fmt(v);
    apply(v);
  };
  el.addEventListener('input', run);
  run();
}
bindRange('sens', 'sensOut', (v) => { settings.sensitivity = v; }, (v) => v.toFixed(1) + '×');
bindRange('turn', 'turnOut', (v) => { settings.turnGain = v; }, (v) => v.toFixed(1) + '×');
bindRange('camLag', 'camLagOut', (v) => { settings.camLag = v; }, (v) => v.toFixed(1) + '×');
bindRange('glow', 'glowOut', (v) => { settings.glow = v; }, (v) => v.toFixed(1) + '×');

const toggles: Array<[string, 'lines' | 'particles' | 'feedback' | 'bloom']> = [
  ['tgLines', 'lines'], ['tgParticles', 'particles'],
  ['tgFeedback', 'feedback'], ['tgBloom', 'bloom'],
];
toggles.forEach(([id, key]) => {
  const el = $(id) as HTMLInputElement;
  el.addEventListener('change', () => { settings[key] = el.checked; });
});

/* ── 播放列表 ── */
function renderList(): void {
  const host = $('playlist');
  host.textContent = '';
  const list = player.visible;
  $('listCount').textContent = String(list.length);
  $('navLibraryCount').textContent = String(player.tracks.length);
  $('emptyState').hidden = player.tracks.length > 0;
  $('hint').hidden = player.tracks.length > 0;
  ($('prev') as HTMLButtonElement).disabled = list.length < 2;
  ($('next') as HTMLButtonElement).disabled = list.length < 2;

  for (const t of list) {
    const li = document.createElement('li');
    li.className = 'list-row';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item';
    btn.setAttribute('aria-current', t.id === player.currentId ? 'true' : 'false');
    btn.title = t.path;

    const thumb = document.createElement('span');
    thumb.className = 'thumb';
    if (t.cover) {
      const img = document.createElement('img');
      img.src = t.cover; img.alt = '';
      img.style.width = '100%'; img.style.height = '100%'; img.style.objectFit = 'cover';
      thumb.appendChild(img);
    } else {
      thumb.textContent = t.title.slice(0, 1).toUpperCase() || '·';
    }
    const body = document.createElement('span');
    body.className = 'body';
    const name = document.createElement('span');
    name.className = 'name'; name.textContent = t.title;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = (t.artist || '未知艺术家') + (t.album ? ' · ' + t.album : '');
    body.append(name, meta);
    const dur = document.createElement('span');
    dur.className = 'dur';
    dur.textContent = t.duration ? fmtTime(t.duration) : '—';
    btn.append(thumb, body, dur);
    btn.addEventListener('click', () => void player.load(t.id, true));

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'item-remove';
    rm.setAttribute('aria-label', '从歌单移除 ' + t.title);
    rm.title = '从歌单移除';
    rm.innerHTML = '<svg aria-hidden="true"><use href="#ph-x"/></svg>';
    rm.addEventListener('click', (e) => { e.stopPropagation(); player.remove(t.id); void persist(); });
    li.append(btn, rm);
    host.appendChild(li);
  }
}

/* ── 当前歌曲信息 ── */
function renderNow(t: Track | null): void {
  const card = $('nowCard');
  card.hidden = !t;
  $('dockTitle').textContent = t ? t.title : '尚未播放';
  $('dockArtist').textContent = t ? (t.artist || '未知艺术家') : '从歌单选择音乐';
  setCoverImage('dockCover', 'dockCoverFallback', t?.cover || null);
  // 舞台环境层：模糊封面 + 左下柔光，没有封面时退回强调色氛围
  const ambient = $('stageAmbient');
  ambient.style.backgroundImage = t?.cover ? `url("${t.cover}")` : '';
  ambient.dataset.on = t?.cover ? 'true' : 'false';
  updateArtwork(t);
  if (!t) return;
  const img = $('cover') as HTMLImageElement;
  const fallback = $('coverFallback');
  if (t.cover) { img.src = t.cover; img.hidden = false; fallback.hidden = true; }
  else { img.hidden = true; fallback.hidden = false; }
  $('nowTitle').textContent = t.title;
  $('nowArtist').textContent = t.artist || '未知艺术家';
  $('nowAlbum').textContent = [t.album, t.year].filter(Boolean).join(' · ') || '本地文件';

  const rows: Array<[string, string]> = [
    ['格式', t.format || '—'],
    ['时长', t.duration ? fmtTime(t.duration) : '—'],
    ['大小', fmtSize(t.size)],
  ];
  if (t.trackNo) rows.push(['曲目', t.trackNo]);
  if (t.genre) rows.push(['流派', t.genre]);
  const dl = $('nowMeta');
  dl.textContent = '';
  for (const [k, v] of rows) {
    const div = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    div.append(dt, dd); dl.appendChild(div);
  }
}

/* ── 歌词（屏幕空间 DOM 层，解析与时间轴在 lyrics.ts） ── */
let lyric: LyricTimeline | null = null;
let lyricEls: HTMLParagraphElement[] = [];
/** 与 lyricEls 一一对应：该行的逐字 span（行级歌词为空数组） */
let lyricWordEls: HTMLElement[][] = [];
/** 当前行各词块的扫光进度缓存（-1 表示本行尚未写入），帧循环里只写变化的 span */
let lyricWordP: number[] = [];
let lyricActive = -1;
/** 切歌代次：异步读完歌词必须核对，避免 A 歌的词挂到 B 歌上 */
let lyricToken = 0;

async function setLyricTrack(t: Track | null): Promise<void> {
  const token = ++lyricToken;
  clearLyric();
  if (!t) return;
  let tl: LyricTimeline | null = null;
  try { tl = await loadLyrics(t); } catch { tl = null; }
  if (token !== lyricToken || player.currentId !== t.id) return;
  if (!tl || !tl.lines.length) return;
  lyric = tl;
  renderLyricLines(tl);
}

/** 切歌瞬间先收走上一首的词，不等新歌词读完 */
function clearLyric(): void {
  lyric = null;
  lyricActive = -1;
  lyricWordP = [];
  lyricEls = [];
  lyricWordEls = [];
  const track = $('lyricTrack');
  track.textContent = '';
  track.style.transform = 'translate3d(0,0,0)';
  $('lyric').hidden = true;
}

/** 播放位置减去用户偏移：正偏移 = 歌词延后出现 */
function lyricTime(): number {
  return player.currentTime - themeState.options.lyricOffset;
}

function renderLyricLines(tl: LyricTimeline): void {
  const host = $('lyricTrack');
  host.textContent = '';
  lyricEls = [];
  lyricWordEls = [];
  for (const line of tl.lines) {
    const p = document.createElement('p');
    p.className = 'lyric-line';
    const spans: HTMLElement[] = [];
    if (line.words.length) {
      // 逐字行：底字是原来的半透明文字，内嵌一层白色覆盖字，用 --p 控制覆盖层的左侧裁切宽度，
      // 这样亮起部分仍是纯色文字 + text-shadow，不会因 background-clip:text 变虚
      for (const w of line.words) {
        const s = document.createElement('span');
        s.className = 'w';
        s.style.setProperty('--p', '0');
        s.appendChild(document.createTextNode(w.text));
        // 辉光放在不被遮罩裁剪的外层，内层 .w-lit 只负责被扫光渐变遮罩的白字
        const glow = document.createElement('span');
        glow.className = 'w-lit-glow';
        glow.setAttribute('aria-hidden', 'true');
        const lit = document.createElement('span');
        lit.className = 'w-lit';
        lit.textContent = w.text;
        glow.appendChild(lit);
        s.appendChild(glow);
        p.appendChild(s);
        spans.push(s);
      }
    } else {
      p.appendChild(document.createTextNode(line.text));
    }
    if (line.trans) {
      const em = document.createElement('em');
      em.textContent = line.trans;
      p.appendChild(em);
    }
    lyricEls.push(p);
    lyricWordEls.push(spans);
  }
  host.append(...lyricEls);
  $('lyric').hidden = false;
  lyricActive = -1;
  lyricWordP = [];
  applyLyric(lyricTime());
}

/** 居中当前行：只在换行或尺寸变化时读一次布局，帧循环里不做任何测量 */
function centerLyricLine(): void {
  const cur = lyricEls[lyricActive];
  const track = $('lyricTrack');
  if (!cur) { track.style.transform = 'translate3d(0,0,0)'; return; }
  const half = $('lyricWindow').clientHeight / 2;
  track.style.transform = 'translate3d(0,' + (half - cur.offsetTop - cur.offsetHeight / 2).toFixed(1) + 'px,0)';
}

/** 每帧调用：用记忆索引查行号，行号没变就只推进当前行的逐字扫光 */
function applyLyric(t: number): void {
  if (!lyric) return;
  const idx = lyricIndexAt(lyric, t, lyricActive);
  if (idx !== lyricActive) {
    const prev = lyricEls[lyricActive];
    if (prev) prev.classList.remove('is-active');
    lyricActive = idx;
    const cur = lyricEls[idx];
    if (cur) cur.classList.add('is-active');
    // 重新进入某行（含向前拖动）时清空进度缓存，让下一帧全量重算本行扫光
    lyricWordP = [];
    centerLyricLine();
  }
  updateLyricSweep(t);
}

/**
 * 逐字扫光：按词块起止时间算进度 p∈[0,1]，只把变化的 p 写进对应 span 的 --p。
 * 正常播放每帧只更新正在唱的那一个词块；行切换/seek 时一帧内补齐整行。
 */
function updateLyricSweep(t: number): void {
  if (!lyric || lyricActive < 0) return;
  const line = lyric.lines[lyricActive];
  const words = line?.words;
  if (!words || !words.length) return;
  const spans = lyricWordEls[lyricActive];
  if (!spans || spans.length !== words.length) return;
  if (lyricWordP.length !== words.length) lyricWordP = new Array(words.length).fill(-1);

  // 最后一个词的结束时间：优先行尾时间戳；否则用下一行开始时间（间隔过长视为拖音结束，兜底 0.6s）
  const lastStart = words[words.length - 1].time;
  let lineEnd = line.end;
  if (lineEnd === undefined || lineEnd <= lastStart) {
    const nextLine = lyric.lines[lyricActive + 1]?.time;
    lineEnd = nextLine !== undefined && nextLine > lastStart && nextLine - lastStart <= 3
      ? nextLine
      : lastStart + 0.6;
  }

  for (let i = 0; i < words.length; i++) {
    const start = words[i].time;
    const end = i + 1 < words.length ? words[i + 1].time : lineEnd;
    const span = Math.max(0.05, end - start);
    let p = (t - start) / span;
    if (p < 0) p = 0; else if (p > 1) p = 1;
    // 量化到千分之一，避免浮点尾数让同一进度反复写样式
    const q = Math.round(p * 1000) / 1000;
    if (q === lyricWordP[i]) continue;
    lyricWordP[i] = q;
    spans[i].style.setProperty('--p', String(q));
  }
}

window.addEventListener('resize', () => {
  if (lyric) requestAnimationFrame(centerLyricLine);
});

/* ── 进度与按钮 ── */
function renderTime(): void {
  const d = player.duration;
  const cur = player.currentTime;
  $('tCur').textContent = fmtTime(cur);
  $('tDur').textContent = d ? fmtTime(d) : '0:00';
  const ratio = d ? cur / d : 0;
  if (!seeking) seek.value = String(Math.round(ratio * 1000));
  $('seekFill').style.width = (Math.max(0, Math.min(1, ratio)) * 100).toFixed(2) + '%';
  $('seekBuffer').style.width = (player.bufferedRatio * 100).toFixed(1) + '%';
}
function renderTransport(): void {
  const playing = !player.paused;
  setIcon('playIcon', playing ? 'ph-pause' : 'ph-play');
  $('dock').dataset.playing = String(playing && !player.analyzing);
  // 分析期间不放声音：整曲离线解码与原生播放解码互相抢资源，是换歌无声/爆音的来源
  const busy = player.analyzing;
  const playBtn = $('play') as HTMLButtonElement;
  playBtn.disabled = busy;
  playBtn.title = busy ? '正在准备播放，完成后会自动开始' : '';
  $('play').setAttribute('aria-label', busy ? '正在准备播放' : playing ? '暂停' : '播放');

  const sh = $('shuffle');
  sh.setAttribute('aria-pressed', String(player.shuffle));
  sh.setAttribute('aria-label', '随机播放：' + (player.shuffle ? '开' : '关'));
  const rp = $('repeat');
  rp.setAttribute('aria-label', '循环模式：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[player.repeat]);
  rp.dataset.mode = player.repeat;
  setIcon('repeatIcon', player.repeat === 'one' ? 'ph-repeat-once' : 'ph-repeat');
  rp.style.color = player.repeat === 'off' ? 'var(--muted)' : 'var(--accent)';
  rp.title = '循环模式 (L)：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[player.repeat];

  vol.value = String(player.volume);
  $('volPct').textContent = Math.round(player.volume * 100) + '%';
  setIcon('volIcon', player.volume === 0 ? 'ph-speaker-x' : 'ph-speaker-high');
  $('btnMute').setAttribute('aria-label', player.volume === 0 ? '取消静音' : '静音');
}

/* ── 曲库扫描 / 持久化 ── */
let dirHandle: FileSystemDirectoryHandle | null = null;
let dirName = '';
let dirPath: string | null = null;
async function persist(): Promise<void> {
  try { await saveLibrary(player.tracks, { handle: dirHandle, name: dirName, path: dirPath }); }
  catch { setStatus('没能保存歌单，请稍后重试', 'err'); }
}
async function persistChanges(tracks: Track[]): Promise<boolean> {
  try {
    await saveLibraryIncremental(tracks, { handle: dirHandle, name: dirName, path: dirPath });
    return true;
  } catch {
    setStatus('没能保存歌单，请稍后重试', 'err');
    return false;
  }
}
async function handleScan(): Promise<void> {
  try {
    setStatus('正在查找音乐…');
    const res = await scanDirectory(dirInput, (n) => setStatus('已发现 ' + n + ' 首歌曲，准备读取信息…'));
    if (!res) { setStatus('已取消添加'); return; }
    dirHandle = res.dirHandle;
    dirName = res.dirName;
    dirPath = res.dirPath;
    const result = await player.add(res.files, (done, total) => setStatus('正在读取歌曲信息 ' + done + '/' + total));
    setStatus('正在保存新增歌曲…');
    const saved = await persistChanges(result.changed);
    if (saved) setStatus(result.added || result.updated
      ? '已从「' + res.dirName + '」新增 ' + result.added + ' 首、更新 ' + result.updated + ' 首，歌单里共有 ' + player.tracks.length + ' 首'
      : '「' + res.dirName + '」里没有可以添加的新歌曲');
    $('scanStatus').textContent = res.dirName + ' · ' + player.tracks.length + ' 首';
  } catch (e) {
    console.warn('[main] 添加音乐失败', e);
    setStatus('添加失败，请确认所选文件夹里有可以播放的歌曲', 'err');
  }
}
async function handleAdd(list: FileList | File[]): Promise<void> {
  const files = fromFileList(list);
  if (!files.length) { setStatus('没有找到可以播放的歌曲', 'err'); return; }
  const result = await player.add(files, (done, total) => setStatus('正在读取歌曲信息 ' + done + '/' + total));
  await persistChanges(result.changed);
  $('scanStatus').textContent = (dirName || '本地音乐') + ' · ' + player.tracks.length + ' 首';
  setStatus(result.added || result.updated
    ? '已添加 ' + result.added + ' 首、更新 ' + result.updated + ' 首歌曲，歌单里共有 ' + player.tracks.length + ' 首'
    : '这些歌曲已经在歌单里了');
}

/* ── 控件 ── */
$('btnScan').addEventListener('click', () => void handleScan());
$('btnHintScan').addEventListener('click', () => void handleScan());
$('btnPick').addEventListener('click', () => fileInput.click());
$('btnHintPick').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length) void handleAdd(fileInput.files);
  fileInput.value = '';
});
let restoring = false;
async function restoreLibrary(auto = false): Promise<void> {
  if (restoring) return;
  restoring = true;
  try {
    setStatus('正在恢复上次曲库…');
    const saved = await loadLibrary();
    dirHandle = saved.dir.handle;
    dirName = saved.dir.name;
    dirPath = saved.dir.path ?? null;
    player.replaceAll(saved.tracks);
    $('scanStatus').textContent = (dirName || '本地音乐') + ' · ' + player.tracks.length + ' 首';
    // 启动自动恢复不覆盖用户显式打开的页面（默认页已是歌单，旧的 #player 由 AppShell 归一）
    if (saved.tracks.length) setStatus('已恢复 ' + saved.tracks.length + ' 首歌曲');
    else if (!auto) setStatus('之前的歌单里还没有歌曲');
    else setStatus('还没有添加歌曲');
  } catch (e) {
    console.warn('[main] 载入歌单失败', e);
    setStatus('恢复上次曲库失败，请稍后重试', 'err');
  } finally {
    restoring = false;
  }
}
$('btnRestore').addEventListener('click', () => void restoreLibrary());
$('btnClear').addEventListener('click', async () => {
  player.clear();
  dirHandle = null; dirName = ''; dirPath = null;
  await clearLibrary();
  $('scanStatus').textContent = '还没有添加本地音乐';
  setStatus('歌单已清空');
});
$('search').addEventListener('input', (e) => { player.filter = (e.target as HTMLInputElement).value; renderList(); });
$('sort').addEventListener('change', (e) => { player.sort = (e.target as HTMLSelectElement).value as typeof player.sort; renderList(); });

$('play').addEventListener('click', () => player.togglePlay());
$('prev').addEventListener('click', () => player.prev());
$('next').addEventListener('click', () => player.next());
$('shuffle').addEventListener('click', () => player.toggleShuffle());
$('repeat').addEventListener('click', () => player.cycleRepeat());
$('btnMute').addEventListener('click', () => player.toggleMute());
vol.addEventListener('input', () => player.setVolume(parseFloat(vol.value)));
seek.addEventListener('input', () => {
  seeking = true;
  const r = parseFloat(seek.value) / 1000;
  $('tCur').textContent = fmtTime(r * player.duration);
  player.seekRatio(r);
});
seek.addEventListener('change', () => {
  player.seekRatio(parseFloat(seek.value) / 1000);
  seeking = false;
  renderTime();
});

/* ── 关于与更新 ── */
const aboutUpdate = $('aboutUpdate');
const btnCheckUpdate = $('btnCheckUpdate') as HTMLButtonElement;
const REPO_URL = 'https://github.com/sherkent/Sonivue-Player';
const RELEASE_API = 'https://api.github.com/repos/sherkent/Sonivue-Player/releases/latest';
const APP_VERSION: string = pkg.version;

($('aboutIcon') as HTMLImageElement).src = aboutIconUrl;
$('aboutVersion').textContent = APP_VERSION;

async function openExternal(url: string): Promise<void> {
  try { await openUrl(url); }
  catch { window.open(url, '_blank', 'noopener'); }
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;top:-100px;left:-100px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

$('btnRepo').addEventListener('click', () => { void openExternal(REPO_URL); });
$('btnCopyVersion').addEventListener('click', (e) => {
  const btn = e.currentTarget as HTMLButtonElement;
  void copyText('Sonivue Player ' + APP_VERSION).then((ok) => {
    btn.textContent = ok ? '已复制' : '复制失败';
    setTimeout(() => { btn.textContent = '复制'; }, 1400);
  });
});

function versionParts(v: string): number[] {
  return v.replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
}
function isNewerVersion(remote: string, local: string): boolean {
  const a = versionParts(remote);
  const b = versionParts(local);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}
/** 远端文本一律走 textContent 拼接，不碰 innerHTML */
function renderUpdate(state: 'info' | 'new' | 'err', title: string, notes?: string, downloadUrl?: string): void {
  aboutUpdate.hidden = false;
  aboutUpdate.dataset.state = state;
  aboutUpdate.replaceChildren();
  const head = document.createElement('div');
  head.textContent = title;
  aboutUpdate.appendChild(head);
  if (notes) {
    const p = document.createElement('p');
    p.textContent = notes;
    aboutUpdate.appendChild(p);
  }
  if (downloadUrl) {
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'link-btn';
    go.textContent = '前往下载';
    go.addEventListener('click', () => { void openExternal(downloadUrl); });
    aboutUpdate.appendChild(go);
  }
}
btnCheckUpdate.addEventListener('click', () => {
  btnCheckUpdate.disabled = true;
  renderUpdate('info', '正在检查更新…');
  void (async () => {
    try {
      const res = await fetch(RELEASE_API, {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const rel = await res.json() as { tag_name?: string; html_url?: string; body?: string };
      const tag = rel.tag_name || '';
      if (tag && isNewerVersion(tag, APP_VERSION)) {
        const notes = (rel.body || '').trim().slice(0, 600);
        renderUpdate('new', '发现新版本 ' + tag + '（当前 ' + APP_VERSION + '）', notes,
          rel.html_url || REPO_URL + '/releases/latest');
      } else {
        renderUpdate('info', '已是最新版本（' + APP_VERSION + '）');
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      renderUpdate('err', code === '403' || code === '429'
        ? '检查失败：GitHub 接口限流，请稍后再试'
        : code === '404'
          ? '检查失败：仓库或发布页还不存在'
          : '检查失败：无法连接 GitHub，请检查网络');
    } finally {
      btnCheckUpdate.disabled = false;
    }
  })();
});
{
  const host = $('themePresets');
  THEME_PRESETS.forEach((preset) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'theme-btn';
    btn.dataset.id = preset.id;
    btn.setAttribute('aria-pressed', String(themeState.id === preset.id));
    const sw = document.createElement('span');
    sw.className = 'theme-swatches';
    preset.swatches.forEach((c) => {
      const i = document.createElement('i');
      i.style.background = c;
      sw.appendChild(i);
    });
    const label = document.createElement('span');
    label.textContent = preset.name;
    btn.append(sw, label);
    btn.addEventListener('click', () => {
      themeState.id = preset.id;
      applyTheme(themeState, visual);
      syncSettingsUI();
    });
    host.appendChild(btn);
  });
}
const accentColor = $('accentColor') as HTMLInputElement;
accentColor.addEventListener('input', () => {
  themeState.accent = accentColor.value;
  applyTheme(themeState, visual);
  syncSettingsUI();
});
$('btnResetAccent').addEventListener('click', () => {
  themeState.accent = null;
  applyTheme(themeState, visual);
  syncSettingsUI();
});
/** 只列布尔型选项：AppOptions 里还有 lyricOffset 这种数值项，不能进勾选表 */
type BooleanOption = 'inspector' | 'now' | 'legend' | 'lyrics' | 'palette' | 'artworkColor' | 'cursor' | 'closeToTray';
const optionInputs: Array<[string, BooleanOption]> = [
  ['optInspector', 'inspector'], ['optNow', 'now'],
  ['optLegend', 'legend'], ['optLyrics', 'lyrics'], ['optPalette', 'palette'],
  ['optArtworkColor', 'artworkColor'], ['optCursor', 'cursor'], ['optCloseToTray', 'closeToTray'],
];
optionInputs.forEach(([id, key]) => {
  const el = $(id) as HTMLInputElement;
  el.addEventListener('change', () => {
    themeState.options[key] = el.checked;
    applyTheme(themeState, visual);
    // 歌词层被隐藏后行高与偏移都会失效，重新显示时按当前行重新居中
    if (key === 'lyrics' && lyric) requestAnimationFrame(centerLyricLine);
    if (key === 'cursor') syncSettingsUI();
    // 关窗行为由 Rust 侧拦截，改完立刻同步，避免面板显示与真实行为脱节
    if (key === 'closeToTray') {
      void setCloseToTray(el.checked);
      if (el.checked) setStatus('关闭窗口后将隐藏到系统托盘；退出请用托盘图标右键「退出」');
    }
  });
});

const cursorStyleSelect = $('cursorStyle') as HTMLSelectElement;
cursorStyleSelect.addEventListener('change', () => {
  const value = cursorStyleSelect.value;
  themeState.options.cursorStyle = (value === 'star' || value === 'glow' ? value : 'arrow') as CursorStyle;
  applyTheme(themeState, visual);
});

// 舞台帧率上限：只存选项，不改调色板与画面配色
const stageFpsSelect = $('stageFps') as HTMLSelectElement;
stageFpsSelect.addEventListener('change', () => {
  const v = Number(stageFpsSelect.value);
  themeState.options.stageFps = v === 0 ? 0 : v === 120 ? 120 : 60;
  saveThemeState(themeState);
});

// 画质策略：手动档位作为起始档与上限，仍保留自动降档
const qualitySelect = $('quality') as HTMLSelectElement;
qualitySelect.addEventListener('change', () => {
  const v = qualitySelect.value;
  themeState.options.quality = (v === 'high' || v === 'medium' || v === 'low' ? v : 'auto') as QualityPreference;
  applyQualityPreference();
  saveThemeState(themeState);
});

/**
 * 切换可视化模式：硬切一次并压黑淡入。两套场景不做交叉混合 —— 它们的深度与混合
 * 假设相反，在后处理里叠两帧只会得到互相污染的残余。
 */
function applyVisualMode(id: VisualModeId, animate = true): void {
  const changed = themeState.options.visualMode !== id;
  themeState.options.visualMode = id;
  document.documentElement.dataset.viz = id;
  saveThemeState(themeState);
  syncSettingsUI();
  if (!visual) return;
  if (changed && animate) {
    const canvas = $('gl');
    canvas.classList.add('viz-swap');
    visual.setMode(id);
    requestAnimationFrame(() => canvas.classList.remove('viz-swap'));
  } else {
    visual.setMode(id);
  }
  // 舞台关闭时不会自动出帧：切模式后补画一帧，避免下次拉起时才编译新场景着色器
  if (!stage.isVisible) primeStageFrame();
}
document.querySelectorAll<HTMLInputElement>('input[name="visualMode"]').forEach((el) => {
  el.addEventListener('change', () => {
    if (!el.checked) return;
    applyVisualMode(el.value as VisualModeId);
    setStatus('画面风格：' + VIZ_NAMES[el.value as VisualModeId]);
  });
});
/** 快捷键 V：在三种画面风格之间循环切换 */
const VIZ_ORDER: VisualModeId[] = ['spectrum', 'trails', 'piano'];
const VIZ_NAMES: Record<VisualModeId, string> = { spectrum: '频谱律动', trails: '流光轨迹', piano: '虚拟钢琴' };
function toggleVisualMode(): void {
  const next = VIZ_ORDER[(VIZ_ORDER.indexOf(themeState.options.visualMode) + 1) % VIZ_ORDER.length];
  applyVisualMode(next);
  setStatus('画面风格：' + VIZ_NAMES[next]);
}
/* 歌词时间偏移：正数表示歌词延后出现。只存选项，不触发调色板重算 */
const lyricOffsetInput = $('lyricOffset') as HTMLInputElement;
lyricOffsetInput.addEventListener('input', () => {
  themeState.options.lyricOffset = Number(lyricOffsetInput.value) || 0;
  $('lyricOffsetOut').textContent = themeState.options.lyricOffset.toFixed(1) + ' s';
  saveThemeState(themeState);
});

/* 歌词字号：只改 CSS 变量，不走 applyTheme（避免拖动时反复重算调色板与 shader 配色） */
const lyricScaleInput = $('lyricScale') as HTMLInputElement;
let lyricScaleRaf = 0;
function applyLyricScale(): void {
  const v = Math.min(2, Math.max(0.8, Number(lyricScaleInput.value) || 1));
  themeState.options.lyricScale = v;
  document.documentElement.style.setProperty('--lyric-scale', String(v));
  $('lyricScaleOut').textContent = Math.round(v * 100) + '%';
  saveThemeState(themeState);
  // 字号变了行高就变，当前行的居中偏移必须重算；用 rAF 合并连续拖动
  if (lyric && lyricActive >= 0 && !lyricScaleRaf) {
    lyricScaleRaf = requestAnimationFrame(() => { lyricScaleRaf = 0; centerLyricLine(); });
  }
}
lyricScaleInput.addEventListener('input', () => {
  $('lyric').classList.add('is-resizing');
  applyLyricScale();
});
lyricScaleInput.addEventListener('change', () => {
  $('lyric').classList.remove('is-resizing');
});

/* 钢琴视野远近：只推相机，不走 applyTheme（拖动时不必重算调色板与 shader 配色） */
const pianoZoomInput = $('pianoZoom') as HTMLInputElement;
function pianoZoomLabel(v: number): string {
  if (v < 0.02) return '特写';
  if (v > 0.98) return '完整 88 键';
  return Math.round(v * 100) + '%';
}
function applyPianoZoom(): void {
  const v = Math.min(1, Math.max(0, Number(pianoZoomInput.value) || 0));
  themeState.options.pianoZoom = v;
  $('pianoZoomOut').textContent = pianoZoomLabel(v);
  visual?.setPianoZoom(v);
  saveThemeState(themeState);
}
pianoZoomInput.addEventListener('input', applyPianoZoom);

$('btnResetSettings').addEventListener('click', () => {
  themeState.id = 'ocean';
  themeState.accent = null;
  themeState.options = { ...DEFAULT_OPTIONS };
  applyTheme(themeState, visual);
  syncSettingsUI();
  // 默认值要真的推回 Rust，否则重置后关窗仍是隐藏到托盘
  if (isTauri()) void setCloseToTray(themeState.options.closeToTray);
  // 恢复默认时必须真的切回默认场景，否则面板显示与画面对不上
  applyVisualMode(themeState.options.visualMode);
  applyQualityPreference();
});
function syncSettingsUI(): void {
  document.querySelectorAll<HTMLButtonElement>('.theme-btn').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.id === themeState.id));
  });
  const a = themeState.accent || presetById(themeState.id).accent;
  accentColor.value = a;
  $('accentOut').textContent = themeState.accent ? a.toUpperCase() : '跟随预设';
  optionInputs.forEach(([id, key]) => { ($(id) as HTMLInputElement).checked = themeState.options[key]; });
  cursorStyleSelect.value = themeState.options.cursorStyle;
  cursorStyleSelect.disabled = !themeState.options.cursor;
  stageFpsSelect.value = String(themeState.options.stageFps);
  qualitySelect.value = themeState.options.quality;
  document.querySelectorAll<HTMLInputElement>('input[name="visualMode"]').forEach((el) => {
    el.checked = el.value === themeState.options.visualMode;
  });
  lyricOffsetInput.value = String(themeState.options.lyricOffset);
  $('lyricOffsetOut').textContent = themeState.options.lyricOffset.toFixed(1) + ' s';
  lyricScaleInput.value = String(themeState.options.lyricScale);
  $('lyricScaleOut').textContent = Math.round(themeState.options.lyricScale * 100) + '%';
  pianoZoomInput.value = String(themeState.options.pianoZoom);
  $('pianoZoomOut').textContent = pianoZoomLabel(themeState.options.pianoZoom);
  // 面板同步完把焦距推给相机：重置默认值、载入存档都靠这里落地
  visual?.setPianoZoom(themeState.options.pianoZoom);
}
syncSettingsUI();
// 关窗行为最终由 Rust 侧的 CloseRequested 拦截决定，启动时把本地偏好推一次
if (isTauri()) void setCloseToTray(themeState.options.closeToTray);
$('btnCollapseInspector').addEventListener('click', () => {
  themeState.options.inspector = false; applyTheme(themeState, visual); syncSettingsUI();
});

/* ── 全屏与沉浸 ── */
let idleTimer = 0;
/**
 * 沉浸状态。这里不用窗口级 setFullscreen：实测（scaleFactor=dpr=1.75、页面与窗口物理尺寸
 * 完全一致）页面侧坐标没有偏差，但 WebView2 会多画一个指针，位置正好等于「CSS 坐标当作
 * 物理坐标」，即浏览器进程那条全屏合成路径漏乘了缩放。改为「去边框 + 手动占满显示器」绕开。
 */
let fullscreen = false;
/** 进入沉浸前的窗口几何，退出时还原 */
let savedGeom: {
  position: PhysicalPosition; size: PhysicalSize; maximized: boolean;
} | null = null;
/** 本次全屏是否由「舞台未打开时进入全屏」自动拉起舞台；退出时随之收起，回到进入前页面。 */
let stageOpenedByFullscreen = false;
/** 浏览器全屏退出与同一次 Esc 的 keydown 可能相邻触发，避免把刚恢复的页面又切走。 */
let fullscreenExitAt = 0;
const rootEl = document.documentElement;

function paintFullscreen(on: boolean): void {
  rootEl.dataset.fullscreen = String(on);
  $('btnFullscreen').setAttribute('aria-label', on ? '退出全屏' : '进入全屏');
  setIcon('fsIcon', on ? 'ph-corners-in' : 'ph-corners-out');
}
/** 幂等：状态没变就不动 DOM */
function applyFullscreen(on: boolean): void {
  if (fullscreen === on && rootEl.dataset.fullscreen === String(on)) return;
  if (on && !fullscreen) {
    // 舞台是浮层不再是页面：进入全屏时若舞台没开，先瞬开舞台（底页保持不动，退出时再关）
    if (!stage.isOpen) {
      stage.open({ animate: false });
      stageOpenedByFullscreen = true;
    }
  } else if (!on) {
    if (stageOpenedByFullscreen) {
      stageOpenedByFullscreen = false;
      stage.close({ animate: false });
    }
    fullscreenExitAt = performance.now();
  }
  fullscreen = on;
  paintFullscreen(on);
  if (on) { armIdle(); return; }
  clearTimeout(idleTimer);
  delete rootEl.dataset.idle;
}
function armIdle(): void {
  clearTimeout(idleTimer);
  rootEl.dataset.idle = 'false';
  idleTimer = window.setTimeout(() => { if (fullscreen) rootEl.dataset.idle = 'true'; }, 3200);
}

/* ── 舞台浮层接入 ── */
function openStage(): void {
  if (stage.isOpen) return;
  // 浮层还在画面外时先画好一帧：上滑期间冻结该帧，避免首次着色器编译压在动画首帧
  primeStageFrame();
  stage.open();
}
/** 退出全屏（若处于全屏）后再播放舞台下滑动画 */
async function closeStage(): Promise<void> {
  if (!stage.isOpen) return;
  if (fullscreen) {
    stageOpenedByFullscreen = false;
    await toggleFullscreen();
  }
  stage.close();
}
const dockCoverBtn = $('dockCoverBox');
/** 底栏封面既是拉起舞台的入口，也是舞台打开时的收起开关 */
function paintStageTrigger(open: boolean): void {
  dockCoverBtn.setAttribute('aria-expanded', String(open));
  dockCoverBtn.setAttribute('aria-label', open ? '收起舞台' : '打开舞台');
  dockCoverBtn.title = open ? '收起舞台' : '打开舞台';
}
stage.onOpen = () => {
  document.title = '舞台 · 声形 SONIVUE';
  paintStageTrigger(true);
  // 同步量一次布局把歌词先居中（紧随其后的强制回流已存在，不额外耗帧）；动画期间不再读布局
  centerLyricLine();
};
// 舞台尺寸/容器变化后重新居中当前歌词行（关闭时底页不显示舞台，无需处理）
stage.onOpened = () => { requestAnimationFrame(centerLyricLine); };
stage.onClosed = () => {
  paintStageTrigger(false);
  shell.refresh();
};
dockCoverBtn.addEventListener('click', () => {
  if (stage.isOpen) void closeStage();
  else openStage();
});


/**
 * 进入沉浸。边框由 Rust 侧换成 WS_POPUP 去掉（setDecorations(false) 去不干净：仍留
 * WS_THICKFRAME，屏幕边缘能拖动窗口，且客户区必须挪到负坐标才铺满，负坐标又会触发
 * DWM 的旧合成路径 —— 多一个指针、帧率砍半）。这里只负责置顶与几何，坐标保持非负。
 */
async function enterImmersive(): Promise<void> {
  const { getCurrentWindow, currentMonitor } = await import('@tauri-apps/api/window');
  const { invoke } = await import('@tauri-apps/api/core');
  const win = getCurrentWindow();
  const monitor = await currentMonitor();
  if (!monitor) throw new Error('取不到当前显示器信息');
  const maximized = await win.isMaximized();
  savedGeom = {
    position: await win.outerPosition(),
    size: await win.innerSize(),
    maximized,
  };
  // 最大化窗口的几何由系统接管（实际比屏幕大一圈），直接设尺寸铺不满
  if (maximized) await win.unmaximize();
  await win.setAlwaysOnTop(true);
  await invoke('set_immersive_window', { on: true });
  // 客户区精确铺满显示器：WS_POPUP 没有边框带，不需要任何外移
  await win.setSize(monitor.size);
  await win.setPosition(monitor.position);
  applyFullscreen(true);
}

/** 退出沉浸：先还窗口样式，再定几何（样式会改变边框厚度，顺序反了会被带偏） */
async function exitImmersive(): Promise<void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const { invoke } = await import('@tauri-apps/api/core');
  const win = getCurrentWindow();
  const geom = savedGeom;
  savedGeom = null;
  await win.setAlwaysOnTop(false);
  await invoke('set_immersive_window', { on: false });
  if (geom) {
    await win.setSize(geom.size);
    await win.setPosition(geom.position);
    if (geom.maximized) await win.maximize();
  }
  applyFullscreen(false);
}

/**
 * 切换全屏。桌面端走无边框沉浸；无边框 API 不可用时退回窗口级全屏，再不行退 HTML Fullscreen。
 */
async function toggleFullscreen(): Promise<void> {
  const next = !fullscreen;
  if (isTauri()) {
    try {
      if (next) await enterImmersive();
      else await exitImmersive();
      return;
    } catch (e) {
      console.warn('[main] 无边框沉浸切换失败，回退窗口全屏', e);
      // 可能只改了一半：先按进入前的几何还原，再退回窗口级全屏
      try { await exitImmersive(); } catch { /* 还原失败时不再叠加更多窗口状态 */ }
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        await win.setFullscreen(next);
        applyFullscreen(next);
        return;
      } catch (e2) {
        console.warn('[main] 窗口全屏不可用，回退 HTML Fullscreen', e2);
      }
    }
  }
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch { setStatus('无法进入全屏，请再试一次', 'err'); }
}
$('btnFullscreen').addEventListener('click', () => { void toggleFullscreen(); });
document.addEventListener('fullscreenchange', () => applyFullscreen(!!document.fullscreenElement));
/**
 * Rust 侧「关窗隐藏」会先强制还原窗口样式再隐藏。这边必须同步复位本地状态，
 * 否则从托盘恢复后 UI 仍停在「全屏中」，而 savedGeom 还指向隐藏前的全屏几何。
 */
if (isTauri()) {
  void (async () => {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      await listen('tray://hidden', () => {
        savedGeom = null;
        applyFullscreen(false);
      });
    } catch (e) {
      console.warn('[main] 托盘隐藏事件订阅失败', e);
    }
  })();
}
['mousemove', 'keydown', 'pointerdown'].forEach((ev) =>
  window.addEventListener(ev, () => { if (fullscreen) armIdle(); }, { passive: true }));

// 沉浸态指针跟着真实光标走（系统光标已被 CSS 关掉）。
// 用 pointerrawupdate：它在输入到达时立即触发，不等 rAF 对齐，比 pointermove 少一层排队；
// 样式写入由浏览器按帧合并，所以这里不再套 rAF，避免又多延迟一帧。
const cursorEl = $('cursor');

const moveCursor = (e: PointerEvent): void => {
  if (!fullscreen || !themeState.options.cursor) return;
  cursorEl.style.transform = `translate3d(${e.clientX}px,${e.clientY}px,0)`;
};
window.addEventListener(
  'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove',
  moveCursor as EventListener,
  { passive: true },
);

/* ── 拖放 ──
   桌面端必须走 Tauri 原生拖放：HTML5 的 DataTransfer 拿不到文件路径，拖进来的曲目
   就没有 srcPath —— 既不能走本地流播放，也读不到同名 .lrc 歌词。代价是原生拖放会
   吃掉页面上的 HTML5 拖放事件，所以两条路径按环境二选一，浏览器侧保留 HTML5 版本。 */
const drop = $('drop');
function showDrop(on: boolean): void { drop.dataset.show = on ? 'true' : 'false'; }

async function addDropped(files: ScannedFile[]): Promise<void> {
  if (!files.length) { setStatus('拖入的内容里没有可以播放的歌曲', 'err'); return; }
  const result = await player.add(files, (done, total) => setStatus('正在读取歌曲信息 ' + done + '/' + total));
  await persistChanges(result.changed);
  $('scanStatus').textContent = (dirName || '本地音乐') + ' · ' + player.tracks.length + ' 首';
  setStatus(result.added || result.updated
    ? '已添加 ' + result.added + ' 首、更新 ' + result.updated + ' 首歌曲，歌单里共有 ' + player.tracks.length + ' 首'
    : '拖入的歌曲已经在歌单里了');
}

if (isTauri()) {
  void (async () => {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      await getCurrentWindow().onDragDropEvent((event) => {
        const p = event.payload;
        if (p.type === 'enter' || p.type === 'over') { showDrop(true); return; }
        if (p.type === 'leave') { showDrop(false); return; }
        showDrop(false);
        if (!p.paths.length) return;
        void (async () => {
          setStatus('正在添加拖入的 ' + p.paths.length + ' 个项目…');
          await addDropped(await scanDroppedNative(p.paths));
        })();
      });
    } catch (e) {
      console.warn('[main] 原生拖放不可用', e);
    }
  })();
} else {
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; showDrop(true); });
  window.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
  window.addEventListener('dragleave', (e) => {
    e.preventDefault(); dragDepth--;
    if (dragDepth <= 0) { dragDepth = 0; showDrop(false); }
  });
  window.addEventListener('drop', async (e) => {
    e.preventDefault(); dragDepth = 0; showDrop(false);
    if (!e.dataTransfer) return;
    setStatus('正在添加拖入的歌曲…');
    await addDropped(await scanDropped(e.dataTransfer));
  });
}

/* ── 快捷键 ── */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (performance.now() - fullscreenExitAt < 200) return;
    if (stage.isOpen) {
      // 全屏沉浸沿用 Esc 不退出的约定；窗口内舞台按 Esc 收起
      if (!fullscreen) { e.preventDefault(); void closeStage(); }
      return;
    }
    if (shell.view === 'settings' || shell.view === 'about') {
      shell.show('library');
      return;
    }
  }
  const tag = (e.target as HTMLElement)?.tagName || '';
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return;
  switch (e.code) {
    case 'Space': e.preventDefault(); player.togglePlay(); break;
    case 'ArrowRight': player.seekBy(5); break;
    case 'ArrowLeft': player.seekBy(-5); break;
    case 'ArrowUp': player.setVolume(player.volume + 0.05); break;
    case 'ArrowDown': player.setVolume(player.volume - 0.05); break;
    case 'KeyF': void $('btnFullscreen').click(); break;
    case 'KeyS': player.toggleShuffle(); break;
    case 'KeyL': player.cycleRepeat(); break;
    case 'KeyV': toggleVisualMode(); break;
    case 'KeyM': case 'KeyK': player.toggleMute(); break;
  }
});

/* ── 主循环：音频 → 特征 → uniforms → 全屏 pass ── */
if (visual) visual.onStats = (fps, quality, cap) => {
  $('chipFps').innerHTML = 'FPS <strong>' + Math.round(fps) + '</strong>';
  $('chipQ').innerHTML = '画质 <strong>' + quality + '</strong>' + (cap !== quality ? ' <em>上限 ' + cap + '</em>' : '');
};
const diag: { p?: import('../engine/types').MusicParams } = {};
/** 舞台不可见时手动画一帧：预热着色器并备好冻结画面（上滑/下滑动画期间不再渲染） */
function primeStageFrame(): void {
  if (!visual || stage.isVisible) return;
  const p = player.sampleParams(performance.now() / 1000, 1 / 60);
  visual.render(p, 1000 / 60);
}
let lastTs = 0;
let lastReadout = 0;
let visualDisposed = false;
/** 帧率节流：下一次允许渲染的时间戳、上一次生效的上限、窗口是否在前台 */
let nextRenderDue = 0;
let lastFrameLimit = -1;
let windowFocused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
let fpsSuspended = false;
window.addEventListener('focus', () => { windowFocused = true; });
window.addEventListener('blur', () => { windowFocused = false; });

/**
 * 当前生效的舞台目标帧率：0 = 跟随屏幕刷新率。
 * 用户设置只提供 60/120/跟随屏幕；失焦时统一封顶 60。
 */
function effectiveStageFps(): number {
  const opt = themeState.options.stageFps;
  let cap = opt > 0 ? opt : Infinity;
  if (!windowFocused) cap = Math.min(cap, 60);
  return Number.isFinite(cap) ? cap : 0;
}

function frame(ts: number): void {
  // 已释放就不再续帧：否则 dispose 后仍会拿着失效的 renderer 继续渲染
  if (visualDisposed) return;
  requestAnimationFrame(frame);
  // 后台标签页完全停：rAF 本身会被挂起，这里再挡一层，避免切回来时补一堆过期帧
  if (document.hidden) { lastTs = ts; nextRenderDue = 0; return; }
  // 舞台浮层不在屏幕上（含尚未打开与关闭完成）时完全不画，音频/时间线/歌词逻辑照常
  if (!stage.isVisible) {
    lastTs = ts;
    nextRenderDue = 0;
    if (!fpsSuspended) {
      fpsSuspended = true;
      $('chipFps').innerHTML = 'FPS <strong>—</strong>';
    }
    return;
  }
  fpsSuspended = false;
  // 上滑/下滑期间冻结画面：WebGL 不再出帧，合成器专心跑 transform，动画更稳
  if (stage.isAnimating) {
    lastTs = ts;
    nextRenderDue = 0;
    return;
  }

  const cap = effectiveStageFps();
  const budget = cap > 0 ? 1000 / cap : 0;
  if (cap > 0) {
    if (cap !== lastFrameLimit) { lastFrameLimit = cap; nextRenderDue = 0; }
    if (nextRenderDue === 0) nextRenderDue = ts;
    // +1.5ms 容忍 rAF 抖动，避免 60Hz 上每两帧才命中一次
    if (ts + 1.5 < nextRenderDue) return;
    const late = ts - nextRenderDue;
    // 累加目标时刻保持平均帧率；落后超过两拍就重同步，避免追帧连发
    nextRenderDue = late > budget * 2 ? ts : nextRenderDue + budget;
    visual?.setFrameBudget(Math.max(budget, 1000 / 60));
  } else {
    if (lastFrameLimit !== 0) { lastFrameLimit = 0; nextRenderDue = 0; }
    visual?.setFrameBudget(1000 / 60);
  }

  const dtMs = lastTs ? Math.min(100, ts - lastTs) : 16.7;
  lastTs = ts;
  const p = player.sampleParams(ts / 1000, dtMs / 1000);
  if (import.meta.env.DEV) diag.p = p;
  visual?.render(p, dtMs);
  applyLyric(lyricTime());

  if (ts - lastReadout > 90) {
    lastReadout = ts;
    PARAM_KEYS.forEach((key) => {
      const el = meterEls.get(key)!;
      const v = p[key];
      el.value.textContent = Math.round(v * 100) + '%';
      el.bar.style.width = Math.min(100, v * 100 * settings.sensitivity) + '%';
    });
    STREAM_BANDS.forEach((key, i) => {
      const pct = Math.round(p[key] * 100) + '%';
      bandRows.get(key)!.textContent = pct;
      const chip = legendChips.get(key)!;
      chip.value.textContent = pct;
      chip.dot.style.transform = 'scale(' + (1 + Math.min(1, p.bandBeat[i]) * 0.85).toFixed(3) + ')';
    });
  }
}
if (import.meta.env.DEV) {
  (window as unknown as { __sonivue?: unknown }).__sonivue = { visual, audio, player, settings, diag };
}

renderList();
renderTransport();
renderTime();
requestAnimationFrame(frame);
// 每次启动默认恢复上次曲库；只恢复列表与元数据，不自动选歌、分析或播放。
void restoreLibrary(true);
// 启动后预热一帧：舞台关闭期间不渲染，提前完成着色器编译与首帧绘制，避免第一次拉起时卡顿
window.setTimeout(() => { if (!stage.isVisible) primeStageFrame(); }, 150);

/* 释放 GPU 资源：renderer、后处理链与全部常驻场景。
   SPA 不主动释放只能等浏览器回收；开发期热更新每次替换模块都会新建一套，
   不还旧的就会累积 WebGL 上下文，最终触发浏览器的上下文数量上限。 */
function disposeVisual(): void {
  if (visualDisposed) return;
  visualDisposed = true;
  visual?.dispose();
  visual = null;
}
window.addEventListener('pagehide', disposeVisual, { once: true });
if (import.meta.hot) import.meta.hot.dispose(disposeVisual);
