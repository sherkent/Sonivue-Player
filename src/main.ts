import './styles.css';
import { AudioEngine } from './audio/AudioEngine';
import { VisualEngine } from './engine/VisualEngine';
import {
  PARAM_KEYS, PARAM_LABELS, STREAM_BANDS, STREAM_LABELS, STREAM_COLORS,
  type ParamKey, type StreamBand,
} from './engine/types';

const $ = (id: string): HTMLElement => document.getElementById(id)!;
const audioEl = $('audio') as HTMLAudioElement;
const fileInput = $('file') as HTMLInputElement;
const statusEl = $('status');
const hint = $('hint');
const playlistEl = $('playlist');
const emptyState = $('emptyState');
const playBtn = $('play') as HTMLButtonElement;
const playIcon = $('playIcon');
const prevBtn = $('prev') as HTMLButtonElement;
const nextBtn = $('next') as HTMLButtonElement;
const seek = $('seek') as HTMLInputElement;
const vol = $('vol') as HTMLInputElement;

interface Track { file: File; name: string; size: number; duration: number; url: string | null; }
const tracks: Track[] = [];
let current = -1;
let currentURL: string | null = null;
let seeking = false;

const audio = new AudioEngine(audioEl);
let visual: VisualEngine;
try {
  visual = new VisualEngine($('gl') as HTMLCanvasElement);
  $('chipGL').innerHTML = 'WebGL <strong>运行中</strong>';
  $('chipGL').dataset.on = 'true';
} catch (err) {
  $('chipGL').innerHTML = 'WebGL <strong>不可用</strong>';
  throw err;
}
const settings = visual.settings;

/* ── 参数面板 ── */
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

/* ── 四个头点各自绑定的频段 ── */
const bandEls = new Map<StreamBand, HTMLElement>();
const bandDots = new Map<StreamBand, HTMLElement>();
{
  const host = $('bands');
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
    host.appendChild(row);
    bandEls.set(key, val);
    bandDots.set(key, dot);
  });
}

/* ── 面板控件绑定 ── */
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

type ToggleKey = 'lines' | 'particles' | 'feedback' | 'bloom';
const toggles: Array<[string, ToggleKey]> = [
  ['tgLines', 'lines'], ['tgParticles', 'particles'],
  ['tgFeedback', 'feedback'], ['tgBloom', 'bloom'],
];
toggles.forEach(([id, key]) => {
  const el = $(id) as HTMLInputElement;
  el.addEventListener('change', () => { settings[key] = el.checked; });
});

/* ── 播放器 ── */
function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60), r = Math.floor(s % 60);
  return m + ':' + (r < 10 ? '0' : '') + r;
}
function fmtSize(b: number): string {
  return b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
}
function setStatus(text: string, state?: string): void {
  statusEl.textContent = text;
  if (state) statusEl.dataset.state = state; else delete statusEl.dataset.state;
}
function isAudioFile(f: File): boolean {
  return (f.type && f.type.startsWith('audio/')) ||
    /\.(mp3|wav|flac|m4a|aac|ogg|opus|aiff|aif|wma)$/i.test(f.name);
}
function renderList(): void {
  playlistEl.textContent = '';
  $('listCount').textContent = String(tracks.length);
  emptyState.hidden = tracks.length > 0;
  hint.hidden = tracks.length > 0;
  prevBtn.disabled = tracks.length < 2;
  nextBtn.disabled = tracks.length < 2;
  tracks.forEach((tr, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item';
    btn.setAttribute('aria-current', i === current ? 'true' : 'false');
    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = String(i + 1).padStart(2, '0');
    const body = document.createElement('span');
    body.className = 'body';
    const name = document.createElement('span');
    name.className = 'name'; name.textContent = tr.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = fmtSize(tr.size) + (tr.duration ? ' · ' + fmtTime(tr.duration) : '');
    body.append(name, meta);
    btn.append(idx, body);
    btn.addEventListener('click', () => loadTrack(i, true));
    li.appendChild(btn);
    playlistEl.appendChild(li);
  });
}
function addFiles(list: FileList | File[]): void {
  let added = 0, skipped = 0;
  Array.from(list).forEach((f) => {
    if (isAudioFile(f)) {
      tracks.push({ file: f, name: f.name.replace(/\.[^.]+$/, '').replace(/_+/g, ' ').trim() || f.name, size: f.size, duration: 0, url: null });
      added++;
    } else skipped++;
  });
  renderList();
  if (added) {
    setStatus('已加入 ' + added + ' 个音频' + (skipped ? '，忽略 ' + skipped + ' 个非音频' : '') + '，点播放键开始');
    if (current < 0) loadTrack(tracks.length - added, false);
  } else setStatus('没有可用的音频文件', 'err');
}
function loadTrack(i: number, autoplay: boolean): void {
  if (i < 0 || i >= tracks.length) return;
  if (currentURL) { URL.revokeObjectURL(currentURL); currentURL = null; }
  current = i;
  const tr = tracks[i];
  tr.url = URL.createObjectURL(tr.file);
  currentURL = tr.url;
  audioEl.src = tr.url;
  audio.resetFeatures();
  $('nowTitle').textContent = tr.name;
  $('tCur').textContent = '0:00';
  $('tDur').textContent = '0:00';
  seek.value = '0';
  renderList();
  if (autoplay) togglePlay(true); else setStatus('已载入，点播放键开始');
}
function updatePlayIcon(): void {
  const playing = !audioEl.paused && !audioEl.ended;
  playIcon.innerHTML = playing ? '<path d="M7 5h4v14H7zm6 0h4v14h-4z"/>' : '<path d="M8 5v14l11-7z"/>';
  playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
}
function togglePlay(force?: boolean): void {
  if (current < 0) { fileInput.click(); return; }
  if (!audio.ensure()) { setStatus('这个浏览器不支持 Web Audio API', 'err'); return; }
  audio.resume();
  if (force === true || audioEl.paused) {
    const p = audioEl.play();
    if (p && p.catch) p.catch(() => setStatus('无法播放，请再点一次播放键', 'err'));
  } else audioEl.pause();
}

$('pick').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  if (fileInput.files && fileInput.files.length) addFiles(fileInput.files);
  fileInput.value = '';
});
playBtn.addEventListener('click', () => togglePlay());
prevBtn.addEventListener('click', () => { if (tracks.length > 1) loadTrack((current - 1 + tracks.length) % tracks.length, true); });
nextBtn.addEventListener('click', () => { if (tracks.length > 1) loadTrack((current + 1) % tracks.length, true); });

audioEl.addEventListener('play', () => { updatePlayIcon(); setStatus('播放中 · ' + tracks[current].name); });
audioEl.addEventListener('pause', () => { updatePlayIcon(); if (current >= 0) setStatus('已暂停'); });
audioEl.addEventListener('ended', () => {
  updatePlayIcon();
  if (tracks.length > 1) loadTrack((current + 1) % tracks.length, true);
  else setStatus('播放结束');
});
audioEl.addEventListener('loadedmetadata', () => {
  if (current < 0) return;
  tracks[current].duration = audioEl.duration;
  $('tDur').textContent = isFinite(audioEl.duration) ? fmtTime(audioEl.duration) : '未知';
  renderList();
});
audioEl.addEventListener('error', () => {
  if (current >= 0) setStatus('浏览器无法解码「' + tracks[current].name + '」，试试 mp3 / wav / m4a / ogg', 'err');
});
audioEl.addEventListener('timeupdate', () => {
  if (seeking || !isFinite(audioEl.duration)) return;
  $('tCur').textContent = fmtTime(audioEl.currentTime);
  seek.value = String(Math.round(audioEl.currentTime / audioEl.duration * 1000));
});
seek.addEventListener('input', () => { seeking = true; });
seek.addEventListener('change', () => {
  if (isFinite(audioEl.duration)) audioEl.currentTime = parseFloat(seek.value) / 1000 * audioEl.duration;
  seeking = false;
});
vol.addEventListener('input', () => audio.setVolume(parseFloat(vol.value)));

document.addEventListener('keydown', (e) => {
  if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.code === 'ArrowRight') audioEl.currentTime = Math.min(audioEl.duration || 0, audioEl.currentTime + 5);
  else if (e.code === 'ArrowLeft') audioEl.currentTime = Math.max(0, audioEl.currentTime - 5);
  else if (e.code === 'ArrowUp') { vol.value = String(Math.min(1, parseFloat(vol.value) + 0.05)); vol.dispatchEvent(new Event('input')); }
  else if (e.code === 'ArrowDown') { vol.value = String(Math.max(0, parseFloat(vol.value) - 0.05)); vol.dispatchEvent(new Event('input')); }
});

let dragDepth = 0;
const drop = $('drop');
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; drop.dataset.show = 'true'; });
window.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; });
window.addEventListener('dragleave', (e) => {
  e.preventDefault(); dragDepth--;
  if (dragDepth <= 0) { dragDepth = 0; drop.dataset.show = 'false'; }
});
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; drop.dataset.show = 'false';
  if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

visual.onStats = (fps, quality) => {
  $('chipFps').innerHTML = 'FPS <strong>' + Math.round(fps) + '</strong>';
  $('chipQ').innerHTML = '画质 <strong>' + quality + '</strong>';
};

/* ── 主循环：音频 → 特征 → uniforms → 6 个全屏 pass ── */
const diag: { p?: import('./engine/types').MusicParams } = {};
let lastTs = 0;
let lastReadout = 0;
function frame(ts: number): void {
  requestAnimationFrame(frame);
  const dtMs = lastTs ? Math.min(100, ts - lastTs) : 16.7;
  lastTs = ts;
  const p = audio.read(ts / 1000, dtMs / 1000);
  if (import.meta.env.DEV) diag.p = p;
  visual.render(p, dtMs);

  if (ts - lastReadout > 90) {
    lastReadout = ts;
    PARAM_KEYS.forEach((key) => {
      const el = meterEls.get(key)!;
      const v = p[key];
      el.value.textContent = Math.round(v * 100) + '%';
      el.bar.style.width = Math.min(100, v * 100 * settings.sensitivity) + '%';
    });
    STREAM_BANDS.forEach((key, i) => {
      bandEls.get(key)!.textContent = Math.round(p[key] * 100) + '%';
      // 图例圆点随该频段 onset 脉冲放大，直接看出四条线的节奏差异
      const dot = bandDots.get(key)!;
      dot.style.transform = 'scale(' + (1 + Math.min(1, p.bandBeat[i]) * 0.85).toFixed(3) + ')';
    });
  }
}
// 开发环境诊断钩子：便于在无头浏览器里读渲染状态，不参与生产逻辑
if (import.meta.env.DEV) {
  (window as unknown as { __waveline?: unknown }).__waveline = { visual, audio, settings, diag };
}

renderList();
updatePlayIcon();
requestAnimationFrame(frame);
