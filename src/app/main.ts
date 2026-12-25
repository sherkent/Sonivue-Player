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
import { saveLibrary, loadLibrary, clearLibrary } from './store';
import { applyTheme, loadThemeState, presetById, saveThemeState } from './theme';
import { DEFAULT_OPTIONS, THEME_PRESETS, type ScannedFile, type Track, type VisualModeId } from './types';
import { loadLyrics, lyricIndexAt, type LyricTimeline } from './lyrics';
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
let seeking = false;

/* ── 引擎 ── */
const audio = new AudioEngine(audioEl);
let visual: VisualEngine | null = null;
try {
  visual = new VisualEngine($('gl') as HTMLCanvasElement);
  $('chipGL').innerHTML = 'WebGL <strong>运行中</strong>';
  $('chipGL').dataset.on = 'true';
} catch (err) {
  // 拿不到 WebGL 上下文（驱动异常 / 远程桌面软件渲染）：只关可视化，播放器照常用
  $('chipGL').innerHTML = 'WebGL <strong>不可用</strong>';
  $('chipGL').dataset.on = 'false';
  // 窄屏断点会隐藏 chipGL / chipQ，只留 chipFps；这里给出明确降级提示，别让状态永远停在「—」
  $('chipFps').innerHTML = '可视化 <strong>关闭</strong>';
  $('chipQ').innerHTML = '画质 <strong>—</strong>';
  statusEl.textContent = 'WebGL 不可用，已降级为纯播放界面（音乐播放不受影响）';
  statusEl.dataset.state = 'err';
  console.warn('[main] WebGL 初始化失败，已关闭可视化', err);
}
const settings = visual ? visual.settings : { ...DEFAULT_SETTINGS };

/* ── 主题 ── */
const themeState = loadThemeState(DEFAULT_OPTIONS);
applyTheme(themeState, visual);
// 可视化模式：先写 dataset 让 CSS 首帧就位，再让引擎切到存档里的场景
document.documentElement.dataset.viz = themeState.options.visualMode;
visual?.setMode(themeState.options.visualMode);
// 软件渲染（llvmpipe / SwiftShader）下毛玻璃合成会把帧时间拖到 60ms+，直接降级
document.documentElement.dataset.lowfx = visual?.softwareRenderer ? 'on' : 'off';
if (visual) visual.onLowFx = (low) => { document.documentElement.dataset.lowfx = low ? 'on' : 'off'; };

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
  $('chipLib').innerHTML = '<strong>' + player.tracks.length + '</strong> 首';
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
    rm.setAttribute('aria-label', '从曲库移除 ' + t.title);
    rm.title = '从曲库移除';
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
  if (t.sampleRate) rows.push(['采样率', (t.sampleRate / 1000).toFixed(1) + ' kHz']);
  if (t.channels) rows.push(['声道', t.channels === 1 ? '单声道' : t.channels + ' 声道']);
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
/** 当前行已经唱到第几个字：只增删变化的 span，帧循环里不碰全量 DOM */
let lyricSung = 0;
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
  lyricSung = 0;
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
      // 逐字行：每个词块一个 span，靠 .is-sung 逐个点亮
      for (const w of line.words) {
        const s = document.createElement('span');
        s.className = 'w';
        s.textContent = w.text;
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
  lyricSung = 0;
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

/** 每帧调用：用记忆索引查行号，行号没变就只推进逐字高亮 */
function applyLyric(t: number): void {
  if (!lyric) return;
  const idx = lyricIndexAt(lyric, t, lyricActive);
  if (idx !== lyricActive) {
    const prev = lyricEls[lyricActive];
    if (prev) prev.classList.remove('is-active');
    lyricActive = idx;
    const cur = lyricEls[idx];
    if (cur) cur.classList.add('is-active');
    lyricSung = 0;
    // 重新进入某行（含向前拖动）时清掉上一遍的逐字状态，交给 advanceWords 重算
    const spans = lyricWordEls[idx];
    if (spans) for (const s of spans) s.classList.remove('is-sung');
    centerLyricLine();
  }
  advanceWords(t);
}

/** 逐字推进：只在跨越某个词块的时间点时改 DOM，正常播放每帧只是一次比较 */
function advanceWords(t: number): void {
  const words = lyricActive >= 0 ? lyric!.lines[lyricActive]?.words : undefined;
  if (!words || !words.length) return;
  const spans = lyricWordEls[lyricActive];
  if (!spans) return;
  let n = lyricSung;
  while (n > 0 && words[n - 1].time > t) {
    n--;
    spans[n].classList.remove('is-sung');
  }
  while (n < words.length && words[n].time <= t) {
    spans[n].classList.add('is-sung');
    n++;
  }
  lyricSung = n;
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
  if (!seeking) seek.value = String(d ? Math.round(cur / d * 1000) : 0);
  $('seekBuffer').style.width = (player.bufferedRatio * 100).toFixed(1) + '%';
}
function renderTransport(): void {
  const playing = !player.paused;
  setIcon('playIcon', playing ? 'ph-pause-fill' : 'ph-play-fill');
  // 分析期间不放声音：整曲离线解码与原生播放解码互相抢资源，是换歌无声/爆音的来源
  const busy = player.analyzing;
  const playBtn = $('play') as HTMLButtonElement;
  playBtn.disabled = busy;
  playBtn.title = busy ? '正在分析，完成后自动播放' : '';
  $('play').setAttribute('aria-label', busy ? '正在分析' : playing ? '暂停' : '播放');

  const sh = $('shuffle');
  sh.setAttribute('aria-pressed', String(player.shuffle));
  sh.setAttribute('aria-label', '随机播放：' + (player.shuffle ? '开' : '关'));
  const rp = $('repeat');
  rp.setAttribute('aria-label', '循环模式：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[player.repeat]);
  rp.dataset.mode = player.repeat;
  rp.style.color = player.repeat === 'off' ? 'var(--muted)' : 'var(--accent)';
  rp.title = '循环模式 (L)：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[player.repeat];

  vol.value = String(player.volume);
  $('volPct').textContent = Math.round(player.volume * 100) + '%';
  setIcon('volIcon', player.volume === 0 ? 'ph-speaker-x-fill' : 'ph-speaker-high-fill');
  $('btnMute').setAttribute('aria-label', player.volume === 0 ? '取消静音' : '静音');
}

/* ── 曲库扫描 / 持久化 ── */
let dirHandle: FileSystemDirectoryHandle | null = null;
let dirName = '';
let dirPath: string | null = null;
async function persist(): Promise<void> {
  try { await saveLibrary(player.tracks, { handle: dirHandle, name: dirName, path: dirPath }); }
  catch { setStatus('曲库保存失败（浏览器存储可能不可用）', 'err'); }
}
async function handleScan(): Promise<void> {
  try {
    setStatus('正在扫描本地音乐…');
    const res = await scanDirectory(dirInput, (n) => setStatus('已找到 ' + n + ' 首…'));
    if (!res) { setStatus('已取消扫描'); return; }
    dirHandle = res.dirHandle;
    dirName = res.dirName;
    dirPath = res.dirPath;
    const n = await player.add(res.files, (done, total) => setStatus('读取歌曲信息 ' + done + '/' + total));
    await persist();
    setStatus('已扫描「' + res.dirName + '」，新增 ' + n + ' 首，曲库共 ' + player.tracks.length + ' 首');
    $('scanStatus').textContent = res.dirName + ' · ' + player.tracks.length + ' 首';
  } catch (e) {
    setStatus('扫描失败：' + (e instanceof Error ? e.message : String(e)), 'err');
  }
}
async function handleAdd(list: FileList | File[]): Promise<void> {
  const files = fromFileList(list);
  if (!files.length) { setStatus('没有可用的音频文件', 'err'); return; }
  const n = await player.add(files, (done, total) => setStatus('读取歌曲信息 ' + done + '/' + total));
  await persist();
  $('scanStatus').textContent = (dirName || '本地曲库') + ' · ' + player.tracks.length + ' 首';
  setStatus('已加入 ' + n + ' 首，曲库共 ' + player.tracks.length + ' 首');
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
$('btnRestore').addEventListener('click', async () => {
  try {
    setStatus('正在恢复上次曲库…');
    const saved = await loadLibrary();
    dirHandle = saved.dir.handle;
    dirName = saved.dir.name;
    dirPath = saved.dir.path ?? null;
    player.replaceAll(saved.tracks);
    $('scanStatus').textContent = (dirName || '本地曲库') + ' · ' + player.tracks.length + ' 首';
    setStatus(saved.tracks.length ? '已恢复 ' + saved.tracks.length + ' 首' : '上次曲库是空的');
  } catch (e) { setStatus('恢复失败：' + (e instanceof Error ? e.message : String(e)), 'err'); }
});
$('btnClear').addEventListener('click', async () => {
  player.clear();
  dirHandle = null; dirName = ''; dirPath = null;
  await clearLibrary();
  $('scanStatus').textContent = '尚未扫描本地音乐';
  setStatus('曲库已清空');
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

/* ── 设置抽屉 ── */
const settingsPanel = $('settings');
const settingsBackdrop = $('settingsBackdrop');
function openSettings(open: boolean): void {
  settingsPanel.hidden = !open;
  settingsBackdrop.hidden = !open;
}
$('btnTheme').addEventListener('click', () => openSettings(settingsPanel.hidden));
$('btnCloseSettings').addEventListener('click', () => openSettings(false));
settingsBackdrop.addEventListener('click', () => openSettings(false));

/* ── 关于 ── */
const aboutPanel = $('about');
const aboutBackdrop = $('aboutBackdrop');
const aboutUpdate = $('aboutUpdate');
const btnCheckUpdate = $('btnCheckUpdate') as HTMLButtonElement;
const REPO_URL = 'https://github.com/sherkent/WaveLine-Player';
const RELEASE_API = 'https://api.github.com/repos/sherkent/WaveLine-Player/releases/latest';
const APP_VERSION: string = pkg.version;

($('aboutIcon') as HTMLImageElement).src = aboutIconUrl;
$('aboutVersion').textContent = APP_VERSION;

function openAbout(open: boolean): void {
  aboutPanel.hidden = !open;
  aboutBackdrop.hidden = !open;
  if (open) openSettings(false);
  else aboutUpdate.hidden = true;
}
$('btnAbout').addEventListener('click', () => openAbout(aboutPanel.hidden));
$('btnCloseAbout').addEventListener('click', () => openAbout(false));
aboutBackdrop.addEventListener('click', () => openAbout(false));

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
  void copyText('WaveLine Player ' + APP_VERSION).then((ok) => {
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
type BooleanOption = 'rail' | 'inspector' | 'now' | 'legend' | 'lyrics' | 'palette' | 'cursor' | 'closeToTray';
const optionInputs: Array<[string, BooleanOption]> = [
  ['optRail', 'rail'], ['optInspector', 'inspector'], ['optNow', 'now'],
  ['optLegend', 'legend'], ['optLyrics', 'lyrics'], ['optPalette', 'palette'], ['optCursor', 'cursor'],
  ['optCloseToTray', 'closeToTray'],
];
optionInputs.forEach(([id, key]) => {
  const el = $(id) as HTMLInputElement;
  el.addEventListener('change', () => {
    themeState.options[key] = el.checked;
    applyTheme(themeState, visual);
    // 歌词层被隐藏后行高与偏移都会失效，重新显示时按当前行重新居中
    if (key === 'lyrics' && lyric) requestAnimationFrame(centerLyricLine);
    // 关窗行为由 Rust 侧拦截，改完立刻同步，避免面板显示与真实行为脱节
    if (key === 'closeToTray') {
      void setCloseToTray(el.checked);
      if (el.checked) setStatus('关闭窗口后将隐藏到系统托盘；退出请用托盘图标右键「退出」');
    }
  });
});

/**
 * 切换可视化模式：硬切一次并压黑淡入。两套场景不做交叉混合 —— 它们的深度与混合
 * 假设相反，在后处理里叠两帧只会得到互相污染的残余。
 */
function applyVisualMode(id: VisualModeId, animate = true): void {
  const changed = themeState.options.visualMode !== id;
  themeState.options.visualMode = id;
  document.documentElement.dataset.viz = id;
  // 离开钢琴模式时复位底部浮层，避免切回其它模式时 dock 停在半显状态
  if (id !== 'piano') delete document.documentElement.dataset.dock;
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
}
document.querySelectorAll<HTMLInputElement>('input[name="visualMode"]').forEach((el) => {
  el.addEventListener('change', () => {
    if (!el.checked) return;
    applyVisualMode(el.value as VisualModeId);
    setStatus('可视化：' + (el.value === 'hop' ? '浮空柱跳跃' : el.value === 'piano' ? '虚拟钢琴' : '四频段轨迹'));
  });
});
/** 快捷键 V：在三种场景之间循环切换 */
const VIZ_ORDER: VisualModeId[] = ['trails', 'hop', 'piano'];
const VIZ_NAMES: Record<VisualModeId, string> = { trails: '四频段轨迹', hop: '浮空柱跳跃', piano: '虚拟钢琴' };
function toggleVisualMode(): void {
  const next = VIZ_ORDER[(VIZ_ORDER.indexOf(themeState.options.visualMode) + 1) % VIZ_ORDER.length];
  applyVisualMode(next);
  setStatus('可视化：' + VIZ_NAMES[next]);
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
  themeState.id = 'midnight';
  themeState.accent = null;
  themeState.options = { ...DEFAULT_OPTIONS };
  applyTheme(themeState, visual);
  syncSettingsUI();
  // 默认值要真的推回 Rust，否则重置后关窗仍是隐藏到托盘
  if (isTauri()) void setCloseToTray(themeState.options.closeToTray);
  // 恢复默认时必须真的切回默认场景，否则面板显示与画面对不上
  applyVisualMode(themeState.options.visualMode);
});
function syncSettingsUI(): void {
  document.querySelectorAll<HTMLButtonElement>('.theme-btn').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.id === themeState.id));
  });
  const a = themeState.accent || presetById(themeState.id).accent;
  accentColor.value = a;
  $('accentOut').textContent = themeState.accent ? a.toUpperCase() : '跟随预设';
  optionInputs.forEach(([id, key]) => { ($(id) as HTMLInputElement).checked = themeState.options[key]; });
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
$('btnCollapseRail').addEventListener('click', () => {
  themeState.options.rail = false; applyTheme(themeState, visual); syncSettingsUI();
});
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
const rootEl = document.documentElement;

function paintFullscreen(on: boolean): void {
  rootEl.dataset.fullscreen = String(on);
  $('btnFullscreen').setAttribute('aria-label', on ? '退出全屏' : '进入全屏');
  setIcon('fsIcon', on ? 'ph-corners-in' : 'ph-corners-out');
}
/** 幂等：状态没变就不动 DOM */
function applyFullscreen(on: boolean): void {
  if (fullscreen === on && rootEl.dataset.fullscreen === String(on)) return;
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
  } catch { setStatus('系统拒绝了全屏请求', 'err'); }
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

/* 钢琴模式下 dock 收成浮层：指针进入画面下缘就唤出精简控制条，离开即没入。
   由同一个指针监听顺带处理，避免再挂一个高频监听器。状态以 DOM 为准，切模式不会残留。 */
const DOCK_PEEK_ZONE = 90;
function setDockPeek(on: boolean): void {
  if (on === (rootEl.dataset.dock === 'peek')) return;
  if (on) rootEl.dataset.dock = 'peek';
  else delete rootEl.dataset.dock;
}
function updateDockPeek(y: number): void {
  setDockPeek(themeState.options.visualMode === 'piano' && y >= window.innerHeight - DOCK_PEEK_ZONE);
}

const moveCursor = (e: PointerEvent): void => {
  updateDockPeek(e.clientY);
  if (!fullscreen || !themeState.options.cursor) return;
  cursorEl.style.transform = `translate3d(${e.clientX}px,${e.clientY}px,0)`;
};
window.addEventListener(
  'onpointerrawupdate' in window ? 'pointerrawupdate' : 'pointermove',
  moveCursor as EventListener,
  { passive: true },
);
// 指针移出窗口或窗口失焦时指针不再上报，浮层要主动收起，避免停在那里
window.addEventListener('pointerleave', () => setDockPeek(false), { passive: true });
window.addEventListener('blur', () => setDockPeek(false));

/* ── 拖放 ──
   桌面端必须走 Tauri 原生拖放：HTML5 的 DataTransfer 拿不到文件路径，拖进来的曲目
   就没有 srcPath —— 既不能走本地流播放，也读不到同名 .lrc 歌词。代价是原生拖放会
   吃掉页面上的 HTML5 拖放事件，所以两条路径按环境二选一，浏览器侧保留 HTML5 版本。 */
const drop = $('drop');
function showDrop(on: boolean): void { drop.dataset.show = on ? 'true' : 'false'; }

async function addDropped(files: ScannedFile[]): Promise<void> {
  if (!files.length) { setStatus('拖入的内容里没有音频文件', 'err'); return; }
  const n = await player.add(files, (done, total) => setStatus('读取歌曲信息 ' + done + '/' + total));
  await persist();
  $('scanStatus').textContent = (dirName || '本地曲库') + ' · ' + player.tracks.length + ' 首';
  setStatus('已加入 ' + n + ' 首，曲库共 ' + player.tracks.length + ' 首');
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
          setStatus('正在读取拖入的 ' + p.paths.length + ' 项…');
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
    setStatus('正在读取拖入的文件…');
    await addDropped(await scanDropped(e.dataTransfer));
  });
}

/* ── 快捷键 ── */
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { openSettings(false); openAbout(false); return; }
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
if (visual) visual.onStats = (fps, quality) => {
  $('chipFps').innerHTML = 'FPS <strong>' + Math.round(fps) + '</strong>';
  $('chipQ').innerHTML = '画质 <strong>' + quality + '</strong>';
};
const diag: { p?: import('../engine/types').MusicParams } = {};
let lastTs = 0;
let lastReadout = 0;
let visualDisposed = false;
function frame(ts: number): void {
  // 已释放就不再续帧：否则 dispose 后仍会拿着失效的 renderer 继续渲染
  if (visualDisposed) return;
  requestAnimationFrame(frame);
  // 后台标签页完全停：rAF 本身会被挂起，这里再挡一层，避免切回来时补一堆过期帧
  if (document.hidden) { lastTs = ts; return; }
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
  (window as unknown as { __waveline?: unknown }).__waveline = { visual, audio, player, settings, diag };
}

renderList();
renderTransport();
renderTime();
requestAnimationFrame(frame);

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
