import { AudioEngine } from '../audio/AudioEngine';
import { analyzeAudio, peekBeats, sampleTimeline, type Timeline } from '../audio/timeline';
import { emptyParams, type MusicParams } from '../engine/types';
import { readTrackMetadata, releaseCover } from './metadata';
import { isTauri, fileFromNative, mediaUrl } from './native';
import type { RepeatMode, ScannedFile, SortKey, Track } from './types';

export interface PlayerHooks {
  /** 曲库 / 当前曲目 / 播放模式变化，需要重渲染列表与按钮 */
  onChange(): void;
  /** 进度、时长、缓冲变化 */
  onTime(): void;
  /** 切歌：更新歌曲信息卡与系统媒体信息 */
  onTrack(t: Track | null): void;
  onStatus(text: string, state?: string): void;
}

const META_CONCURRENCY = 6;
/** 超过这个长度的单曲离线解码会占掉几百 MB 内存，直接退回实时分析 */
const MAX_ANALYZE_SECONDS = 15 * 60;
/** 只保留最近若干首的分析结果，长曲库也不会把内存吃满 */
const TIMELINE_CACHE = 12;

/** 去重键：Windows 路径大小写不敏感，统一按小写比较 */
function trackKey(path: string, size: number): string { return path.toLowerCase() + '|' + size; }

/** 播放列表状态 + 播放控制 + 系统媒体键，UI 层只调这里的方法并渲染回调 */
export class Player {
  readonly tracks: Track[] = [];
  currentId: string | null = null;
  filter = '';
  sort: SortKey = 'default';
  shuffle = false;
  repeat: RepeatMode = 'all';

  el: HTMLAudioElement;
  readonly audio: AudioEngine;
  private hooks: PlayerHooks;
  private bag: string[] = [];
  private objectURL: string | null = null;
  private loadToken = 0;
  private muted = false;
  private lastVolume = 0.9;
  /** 每首歌的离线特征时间线（整首音量动态范围 + 各频段特征），按 id 缓存 */
  private timelines = new Map<string, Timeline>();
  private timelinePending = new Map<string, number>();
  private timelineFailed = new Set<string>();
  /** 切歌时自增，让上一首还在跑的分析立刻停下 */
  private analyzeToken = 0;
  /** 分析期间被拦下的播放请求：时间线就绪后自动开始，不用用户再点一次 */
  private playAfterAnalysis = false;
  private paramsOut: MusicParams = emptyParams();
  /** 前瞻拍点复用数组：每帧重写，避免给渲染循环制造垃圾 */
  private futureBeats: number[] = [];
  private idleParams: MusicParams = { ...emptyParams(), loudness: 0.45 };

  constructor(el: HTMLAudioElement, audio: AudioEngine, hooks: PlayerHooks) {
    this.el = el;
    this.audio = audio;
    this.hooks = hooks;
    this.lastVolume = el.volume || 0.9;
    this.bindElement(el);
    this.bindMediaSession();
  }

  /**
   * 把播放事件绑到指定元素。元素在整个生命周期内不变（切歌只换 src），
   * 这里的 `this.el !== el` 判断只作为元素被替换时的保险。
   */
  private bindElement(el: HTMLAudioElement): void {
    el.addEventListener('play', () => {
      if (this.el !== el) return;
      this.hooks.onChange();
      const t = this.current;
      this.hooks.onStatus('播放中 · ' + (t ? t.title : ''));
      this.setMediaPlaybackState('playing');
    });
    el.addEventListener('pause', () => {
      if (this.el !== el) return;
      this.hooks.onChange();
      if (this.currentId) this.hooks.onStatus('已暂停');
      this.setMediaPlaybackState('paused');
    });
    el.addEventListener('ended', () => {
      if (this.el !== el) return;
      this.next(true);
    });
    el.addEventListener('loadedmetadata', () => {
      if (this.el !== el) return;
      const t = this.current;
      if (t && isFinite(el.duration)) {
        t.duration = el.duration;
        this.hooks.onChange();
      }
      this.hooks.onTime();
    });
    el.addEventListener('durationchange', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('timeupdate', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('progress', () => { if (this.el === el) this.hooks.onTime(); });
    el.addEventListener('error', () => {
      if (this.el !== el || !this.currentId) return;
      this.hooks.onStatus('无法解码「' + (this.current?.title || '') + '」，试试 mp3 / wav / flac / m4a / ogg', 'err');
    });
  }

  /* ── 派生状态 ── */
  get current(): Track | null {
    return this.tracks.find((t) => t.id === this.currentId) || null;
  }
  get paused(): boolean { return this.el.paused || this.el.ended; }
  get duration(): number { return isFinite(this.el.duration) ? this.el.duration : 0; }
  get currentTime(): number { return this.el.currentTime || 0; }
  get volume(): number { return this.muted ? 0 : this.el.volume; }
  get isMuted(): boolean { return this.muted; }
  /**
   * 当前曲目是否还在等离线分析。分析未完成时禁止播放：
   * 整曲离线解码与原生播放解码同时跑会互相抢资源，正是换歌时无声 / 爆音 / 变速的来源。
   * 分析失败（退回实时分析链）不再拦截，否则老格式会永远播不了。
   */
  get analyzing(): boolean {
    const id = this.currentId;
    if (!id) return false;
    if (this.timelineFailed.has(id)) return false;
    // 只拦「当前这一首」自己的分析：上一首的整曲解码可能还在跑（decodeAudioData 不能中断），
    // 但它绝不能挡住已经在缓存里的歌 —— 否则切回已分析过的歌会一直不出声。
    return this.timelinePending.has(id);
  }
  get bufferedRatio(): number {
    const d = this.duration;
    if (!d || !this.el.buffered.length) return 0;
    let end = 0;
    for (let i = 0; i < this.el.buffered.length; i++) end = Math.max(end, this.el.buffered.end(i));
    return Math.min(1, end / d);
  }

  /** 过滤 + 排序后的列表；随机模式下播放顺序另由 shuffleBag 决定 */
  get visible(): Track[] {
    const q = this.filter.trim().toLowerCase();
    let list = this.tracks;
    if (q) {
      list = list.filter((t) =>
        (t.title + ' ' + t.artist + ' ' + t.album + ' ' + t.name).toLowerCase().includes(q));
    }
    const arr = list.slice();
    if (this.sort === 'title') arr.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN', { numeric: true }));
    else if (this.sort === 'artist') arr.sort((a, b) => (a.artist || 'zzz').localeCompare(b.artist || 'zzz', 'zh-CN', { numeric: true }));
    else if (this.sort === 'duration') arr.sort((a, b) => a.duration - b.duration);
    return arr;
  }

  /* ── 曲库 ── */
  async add(files: ScannedFile[], onProgress?: (done: number, total: number) => void): Promise<number> {
    const known = new Set(this.tracks.map((t) => trackKey(t.path, t.size)));
    const fresh = files.filter((f) => !known.has(trackKey(f.path, f.file.size)) && !known.has(trackKey(f.file.name, f.file.size)));
    if (!fresh.length) { this.hooks.onStatus('这些音频已经在曲库里了'); return 0; }

    let done = 0;
    let added = 0;
    for (let i = 0; i < fresh.length; i += META_CONCURRENCY) {
      const batch = fresh.slice(i, i + META_CONCURRENCY);
      const built = await Promise.all(batch.map(async (s) => {
        let m: Awaited<ReturnType<typeof readTrackMetadata>> | null = null;
        try { m = await readTrackMetadata(s.file); } catch { /* 单个文件解析失败不阻断 */ }
        return this.makeTrack(s, m);
      }));
      for (const t of built) {
        if (known.has(trackKey(t.path, t.size))) continue;
        known.add(trackKey(t.path, t.size));
        this.tracks.push(t);
        added++;
      }
      done += batch.length;
      if (onProgress) onProgress(done, fresh.length);
      // 长曲库边扫边显示，不憋到最后
      if ((done / META_CONCURRENCY) % 3 === 0) this.hooks.onChange();
    }
    this.reshuffle();
    this.hooks.onChange();
    if (!this.currentId && this.tracks.length) await this.load(this.tracks[0].id, false);
    return added;
  }

  private async makeTrack(s: ScannedFile, m: Awaited<ReturnType<typeof readTrackMetadata>> | null): Promise<Track> {
    // 封面 URL 是 blob:，再取回 Blob 供 IndexedDB 持久化
    let coverBlob: Blob | null = null;
    if (m && m.cover) {
      try { coverBlob = await fetch(m.cover).then((r) => r.blob()); } catch { /* 无封面也能播放 */ }
    }
    return {
      id: crypto.randomUUID(),
      name: s.file.name.replace(/\.[^.]+$/, ''),
      path: s.path,
      size: s.file.size,
      addedAt: Date.now(),
      title: (m && m.title) || s.file.name.replace(/\.[^.]+$/, ''),
      artist: m?.artist || '', album: m?.album || '', year: m?.year || '',
      genre: m?.genre || '', trackNo: m?.trackNo || '',
      duration: m?.duration || 0,
      sampleRate: m?.sampleRate || 0, channels: m?.channels || 0,
      format: m?.format || (s.file.name.split('.').pop() || '').toUpperCase(),
      coverMime: m?.coverMime || '',
      lyricsText: m?.lyrics || '',
      coverBlob,
      handle: s.handle,
      srcPath: s.srcPath ?? null,
      file: s.file,
      cover: m?.cover || null,
      url: null,
    };
  }

  remove(id: string): void {
    const i = this.tracks.findIndex((t) => t.id === id);
    if (i < 0) return;
    const t = this.tracks[i];
    if (t.url && t.url.startsWith('blob:')) URL.revokeObjectURL(t.url);
    releaseCover(t.cover);
    this.tracks.splice(i, 1);
    this.bag = this.bag.filter((x) => x !== id);
    this.timelines.delete(id);
    this.timelineFailed.delete(id);
    if (this.currentId === id) {
      this.currentId = null;
      this.el.removeAttribute('src');
      this.el.load();
      const nxt = this.tracks[Math.min(i, this.tracks.length - 1)];
      if (nxt) void this.load(nxt.id, false);
      else this.hooks.onTrack(null);
    }
    this.hooks.onChange();
  }

  clear(): void {
    for (const t of this.tracks) {
      if (t.url && t.url.startsWith('blob:')) URL.revokeObjectURL(t.url);
      releaseCover(t.cover);
    }
    this.tracks.length = 0;
    this.currentId = null;
    this.bag = [];
    this.analyzeToken++;
    this.playAfterAnalysis = false;
    this.timelines.clear();
    this.timelinePending.clear();
    this.timelineFailed.clear();
    if (this.objectURL && this.objectURL.startsWith('blob:')) URL.revokeObjectURL(this.objectURL);
    this.objectURL = null;
    this.el.removeAttribute('src');
    this.el.load();
    this.hooks.onTrack(null);
    this.hooks.onChange();
  }

  /** 用恢复出来的曲目整体替换曲库（已含封面 URL 与 File） */
  replaceAll(tracks: Track[]): void {
    this.clear();
    this.tracks.push(...tracks);
    this.reshuffle();
    this.hooks.onChange();
  }

  /* ── 切歌 ── */
  async load(id: string, autoplay = true): Promise<void> {
    const t = this.tracks.find((x) => x.id === id);
    if (!t) return;
    const token = ++this.loadToken;
    // 切歌就让上一首还在跑的分析立刻停下，别白烧 CPU
    this.analyzeToken++;
    let src: string | null = null;
    if (t.srcPath && isTauri()) {
      // 桌面外壳：File 只用于元数据与离线分析；播放地址由 Rust 侧的本地流服务给。
      // 扫描当次已带 File，只有刷新恢复出来的曲目才会真正读盘，一次只驻留一首。
      if (!t.file) {
        const name = t.format ? t.name + '.' + t.format.toLowerCase() : t.name;
        const file = await fileFromNative({ name, path: t.srcPath, size: t.size });
        if (!file) { this.hooks.onStatus('无法读取本地文件，请重新扫描文件夹', 'err'); return; }
        t.file = file;
      }
      if (token !== this.loadToken) return;
      // 桌面外壳：播放走进程内 127.0.0.1 HTTP 流（见 native.mediaUrl 的说明），
      // 按需读盘、支持 Range；blob 只作兜底，代价是整首歌驻留内存。
      src = (await mediaUrl(t.srcPath)) || URL.createObjectURL(t.file);
    } else {
      let file = t.file;
      if (!file && t.handle) {
        try { file = await t.handle.getFile(); t.file = file; } catch {
          this.hooks.onStatus('目录权限已失效，请重新扫描文件夹', 'err'); return;
        }
      }
      if (!file) return;
      if (token !== this.loadToken) return;
      src = URL.createObjectURL(file);
    }
    // 旧源的 blob 不能在新源生效前回收，否则正在播放的元素会瞬间断流，
    // 多文件连播时的「无声 / 卡顿」主要来自这里。先记下来，等新源出数据再回收。
    const prev = this.current;
    const stale = [this.objectURL, prev ? prev.url : null];

    t.url = src;
    this.currentId = id;
    this.el.src = src;
    this.objectURL = src.startsWith('blob:') ? src : null;
    if (prev) prev.url = null;
    this.releaseLater(stale, src);

    this.audio.resetFeatures();
    // 换歌时上一首遗留的「等分析完再播」不能带到新曲目上
    this.playAfterAnalysis = false;
    this.beginAnalysis(t);
    this.hooks.onTrack(t);
    this.hooks.onChange();
    this.hooks.onTime();
    this.updateMediaMetadata(t);
    if (autoplay) this.play();
    else this.hooks.onStatus(this.analyzing ? '正在分析「' + t.title + '」' : '已载入，点播放键开始');
  }

  /** 延迟回收旧 blob：新源开始出数据（或 4 秒兜底）后再 revoke，避免换歌瞬间断流 */
  private releaseLater(urls: Array<string | null>, keep: string): void {
    const list = Array.from(new Set(urls.filter((u): u is string => !!u && u.startsWith('blob:') && u !== keep)));
    if (!list.length) return;
    let done = false;
    const run = (): void => {
      if (done) return;
      done = true;
      for (const u of list) { try { URL.revokeObjectURL(u); } catch { /* 已回收 */ } }
    };
    this.el.addEventListener('loadeddata', run, { once: true });
    window.setTimeout(run, 4000);
  }

  /* ── 离线特征时间线 ── */
  /** 触发整首歌的离线分析；同一首只跑一次，切回已分析过的歌立刻可用 */
  private beginAnalysis(t: Track): void {
    if (this.timelines.has(t.id) || this.timelineFailed.has(t.id)) return;
    // 上一次分析只属于旧的切歌代号：代号变了说明它已被取消，必须重新起一次，
    // 否则「同一切歌代号内重复调用」之外的场景会永远拿不到特征。
    if (this.timelinePending.get(t.id) === this.analyzeToken) return;
    const file = t.file;
    if (!file) return;
    if (t.duration > MAX_ANALYZE_SECONDS) {
      this.timelineFailed.add(t.id);
      this.useRealtime();
      return;
    }
    const token = this.analyzeToken;
    const isCurrent = (): boolean => this.currentId === t.id;
    this.timelinePending.set(t.id, token);
    void (async () => {
      try {
        const buf = await file.arrayBuffer();
        if (token !== this.analyzeToken) return;
        const tl = await analyzeAudio(buf, {
          canceled: () => token !== this.analyzeToken,
          onProgress: token === this.analyzeToken && isCurrent()
            ? (r) => this.hooks.onStatus('正在分析「' + t.title + '」 ' + Math.round(r * 100) + '%')
            : undefined,
        });
        if (token !== this.analyzeToken) return;
        if (!tl) {
          this.timelineFailed.add(t.id);
          if (isCurrent()) this.useRealtime();
          return;
        }
        this.rememberTimeline(t.id, tl);
        if (isCurrent() && !this.playAfterAnalysis) {
          this.hooks.onStatus(this.paused ? '已载入，点播放键开始' : '播放中 · ' + t.title);
        }
      } catch {
        if (token === this.analyzeToken) {
          this.timelineFailed.add(t.id);
          if (isCurrent()) this.useRealtime();
        }
      } finally {
        if (this.timelinePending.get(t.id) === token) this.timelinePending.delete(t.id);
        this.hooks.onChange();
        this.releaseDeferredPlay();
      }
    })();
  }

  /**
   * 分析任务收尾：若有被拦下的播放请求，且此刻已经没有任何分析在跑，立刻开始。
   * 放在每个任务的 finally 里，是因为挡住播放的可能不是当前曲目，而是刚切走的那首。
   */
  private releaseDeferredPlay(): void {
    if (!this.playAfterAnalysis || this.analyzing) return;
    this.playAfterAnalysis = false;
    this.play();
  }

  private rememberTimeline(id: string, tl: Timeline): void {
    this.timelines.set(id, tl);
    if (this.timelines.size <= TIMELINE_CACHE) return;
    // Map 保持插入顺序：淘汰最久没重新分析过、且不是当前播放的那首
    for (const key of this.timelines.keys()) {
      if (key === id || key === this.currentId) continue;
      this.timelines.delete(key);
      break;
    }
  }

  /** 离线分析不可用时的兜底：启用实时分析链（正常播放不会走到这里） */
  private useRealtime(): void {
    if (!this.audio.ensure()) return;
    this.audio.resume();
    this.audio.resetFeatures();
  }

  /** 主循环每帧调用：按当前播放位置查整首歌的特征表 */
  sampleParams(renderTime: number, dt: number): MusicParams {
    const id = this.currentId;
    const tl = id ? this.timelines.get(id) : null;
    let p: MusicParams;
    if (tl) {
      sampleTimeline(tl, this.currentTime, renderTime, dt, this.paramsOut);
      p = this.paramsOut;
    } else if (id && this.timelineFailed.has(id) && this.audio.ctx) {
      // 兜底实时链：分析失败或超长曲目。没有未来数据，视觉侧只能按上升沿触发
      p = this.audio.read(renderTime, dt);
    } else {
      // 分析尚未完成：先给中性参数，避免用实时链把「换歌前的最静」写进判断
      p = this.idleParams;
      p.time = renderTime;
      p.dt = dt;
    }
    // 这三项让视觉侧能把起跳倒排到拍点上：播放位置、是否在播、未来 2 秒的拍点
    p.songTime = this.currentTime;
    p.playing = !this.el.paused && !this.el.ended;
    const beats = this.futureBeats;
    if (tl) peekBeats(tl, p.songTime, 2.2, beats);
    else beats.length = 0;
    p.futureBeats = beats;
    return p;
  }

  play(): void { this.togglePlay(true); }
  pause(): void {
    this.playAfterAnalysis = false;
    this.el.pause();
  }
  togglePlay(force?: boolean): void {
    if (!this.currentId) { this.hooks.onStatus('曲库还是空的，先扫描一个音乐文件夹'); return; }
    // 正常播放不建 Web Audio 分析链：<audio> 完全由原生解码器驱动，
    // 换歌 / 多文件并发时不会再有二次解码抢资源导致的卡顿与变速。
    this.audio.resume();
    if (force === true || this.el.paused) {
      if (this.analyzing) {
        // 分析期间不放声音，等时间线就绪后自动接上（用户点了播放也不丢）
        this.playAfterAnalysis = true;
        this.hooks.onStatus('正在分析「' + (this.current?.title || '') + '」，完成后自动播放');
        return;
      }
      this.playAfterAnalysis = false;
      const p = this.el.play();
      if (p && p.catch) p.catch(() => this.hooks.onStatus('无法播放，请再点一次播放键', 'err'));
    } else {
      this.playAfterAnalysis = false;
      this.el.pause();
    }
  }

  next(auto = false): void {
    const list = this.visible;
    if (!list.length) return;
    if (auto && this.repeat === 'one') {
      this.el.currentTime = 0;
      this.play();
      return;
    }
    let id: string | null = null;
    if (this.shuffle) {
      if (!this.bag.length) {
        if (!auto && this.repeat === 'off') { this.hooks.onStatus('播放结束'); return; }
        this.reshuffle();
      }
      id = this.bag.pop() || null;
    } else {
      const i = list.findIndex((t) => t.id === this.currentId);
      if (i + 1 < list.length) id = list[i + 1].id;
      else if (this.repeat === 'all') id = list[0].id;
      else { if (auto) this.hooks.onStatus('播放结束'); return; }
    }
    if (id && id !== this.currentId) void this.load(id, true);
    else if (id) { this.el.currentTime = 0; this.play(); }
  }

  prev(): void {
    if (this.currentTime > 3) { this.el.currentTime = 0; return; }
    const list = this.visible;
    if (!list.length) return;
    const i = list.findIndex((t) => t.id === this.currentId);
    const j = i <= 0 ? (this.repeat === 'off' ? 0 : list.length - 1) : i - 1;
    void this.load(list[j].id, true);
  }

  private reshuffle(): void {
    const ids = this.tracks.map((t) => t.id).filter((id) => id !== this.currentId);
    for (let i = ids.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [ids[i], ids[j]] = [ids[j], ids[i]];
    }
    this.bag = ids;
  }

  /* ── 进度、音量、模式 ── */
  seekRatio(r: number): void {
    const d = this.duration;
    if (d > 0) this.el.currentTime = Math.max(0, Math.min(d, r * d));
  }
  seekBy(sec: number): void {
    if (!this.currentId) return;
    this.el.currentTime = Math.max(0, Math.min(this.duration || 0, this.currentTime + sec));
  }
  setVolume(v: number): void {
    this.lastVolume = Math.max(0, Math.min(1, v));
    if (this.lastVolume > 0) this.muted = false;
    this.audio.setVolume(this.muted ? 0 : this.lastVolume);
    this.hooks.onChange();
  }
  toggleMute(): void {
    this.muted = !this.muted;
    this.audio.setVolume(this.muted ? 0 : this.lastVolume);
    this.hooks.onChange();
  }
  toggleShuffle(): void {
    this.shuffle = !this.shuffle;
    if (this.shuffle) this.reshuffle();
    this.hooks.onChange();
    this.hooks.onStatus(this.shuffle ? '随机播放：开' : '随机播放：关');
  }
  cycleRepeat(): void {
    this.repeat = this.repeat === 'all' ? 'one' : this.repeat === 'one' ? 'off' : 'all';
    this.hooks.onChange();
    this.hooks.onStatus('循环模式：' + ({ all: '列表循环', one: '单曲循环', off: '不循环' })[this.repeat]);
  }

  /* ── 系统媒体键 ── */
  private setMediaPlaybackState(state: 'playing' | 'paused'): void {
    const ms = navigator.mediaSession;
    if (ms) ms.playbackState = state;
  }
  private updateMediaMetadata(t: Track): void {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata === 'undefined') return;
    try {
      ms.metadata = new MediaMetadata({
        title: t.title, artist: t.artist || '未知艺术家', album: t.album || '本地音乐',
        artwork: t.cover ? [{ src: t.cover, sizes: '512x512', type: t.coverMime || 'image/jpeg' }] : [],
      });
    } catch { /* 某些浏览器对 blob artwork 有限制 */ }
  }
  private bindMediaSession(): void {
    const ms = navigator.mediaSession;
    if (!ms || !ms.setActionHandler) return;
    const set = (action: MediaSessionAction, fn: (details?: MediaSessionActionDetails) => void) => {
      try { ms.setActionHandler(action, fn); } catch { /* 不支持的 action */ }
    };
    set('play', () => this.play());
    set('pause', () => this.pause());
    set('previoustrack', () => this.prev());
    set('nexttrack', () => this.next());
    set('seekto', (details) => {
      if (details && typeof details.seekTime === 'number') this.el.currentTime = details.seekTime;
    });
  }
}
