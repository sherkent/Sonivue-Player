/**
 * 歌词：LRC 解析（行级 / 逐字）+ 时间轴查询 + 来源。
 *
 * 逐字支持两族写法，共同点是「每个字（词块）自带时间戳」：
 *  - 增强型 A2：`[00:12.30]<00:12.30>字<00:12.55>字`，行尾那个没有正文的 `<ts>` 是本行结束时间
 *  - 内联逐字：`[00:12.30]字[00:12.55]字`，末尾空标签同样是结束时间
 * 标准行级 LRC（行首若干个 [ts] + 一整句正文）照旧按整行高亮。
 *
 * 来源优先级：旁挂同名 .lrc → 内嵌标签（ID3 USLT/SYLT、Vorbis LYRICS、MP4 ©lyr）。
 */
import { isTauri, readTextFile } from './native';
import type { Track } from './types';

/** 一个字/词块的起始时间（秒） */
export interface LyricWord {
  time: number;
  text: string;
}

export interface LyricLine {
  /** 该行开始时间，秒 */
  time: number;
  text: string;
  /** 同一时间戳的第二行（翻译 / 罗马音），没有则为空串 */
  trans: string;
  /** 逐字时间；为空表示该行只有行级时间，按整行高亮 */
  words: LyricWord[];
  /** 行结束时间（LRC 末尾空时间戳）；没有则为 undefined，由界面层用下一行/兜底值推算 */
  end?: number;
}

export interface LyricTimeline {
  lines: LyricLine[];
  /** 与 lines 一一对应的毫秒精度时间戳，供二分查找，避免每帧读对象属性 */
  times: Float64Array;
}

/** [mm:ss]、[mm:ss.x]、[mm:ss.xx]、[mm:ss.xxx] 都认；一行可以挂多个时间标签 */
const TIME_TAG = /\[(\d{1,3}):(\d{1,5})(?:[.:](\d{1,3}))?\]/g;
/** 增强型 A2 的词块标签，写法同上但用尖括号 */
const ANGLE_TAG = /<(\d{1,3}):(\d{1,5})(?:[.:](\d{1,3}))?>/g;
const META_TAG = /^\[(ar|ti|al|by|offset|re|ve|length|tool|language|kana):\s*(.*)\]$/i;

function stampOf(m: RegExpExecArray): number {
  const frac = m[3] || '';
  return Number(m[1]) * 60 + Number(m[2]) + (frac ? Number(frac) / Math.pow(10, frac.length) : 0);
}

/** 把一行原始文本拆成一行或多行带时间的歌词；没有时间标签返回空数组 */
function parseTimedLine(line: string): LyricLine[] {
  // ── 增强型 A2：行首可选 [ts]，随后是 <ts>词块 重复 ──
  if (line.includes('<')) {
    const leads: number[] = [];
    TIME_TAG.lastIndex = 0;
    let p = 0;
    let m = TIME_TAG.exec(line);
    while (m && m.index === p) {
      leads.push(stampOf(m));
      p = TIME_TAG.lastIndex;
      m = TIME_TAG.exec(line);
    }

    const words: LyricWord[] = [];
    let endTime: number | null = null;
    ANGLE_TAG.lastIndex = 0;
    let a = ANGLE_TAG.exec(line);
    while (a) {
      const from = ANGLE_TAG.lastIndex;
      const next = line.indexOf('<', from);
      const seg = line.slice(from, next < 0 ? line.length : next);
      // 有正文才算词块；没有正文的 <ts> 是行尾结束标记，记录为行结束时间，供扫光算最后一个词的时长
      if (seg.trim()) words.push({ time: stampOf(a), text: seg });
      else endTime = stampOf(a);
      if (next < 0) break;
      ANGLE_TAG.lastIndex = next;
      a = ANGLE_TAG.exec(line);
    }
    if (!words.length) return [];

    const text = words.map((w) => w.text).join('');
    // 行首挂多个 [ts]（副歌复用同一串逐字时间）：按相对偏移整体平移
    const base = leads.length ? leads[0] : words[0].time;
    return (leads.length ? leads : [base]).map((t) => ({
      time: t,
      text,
      trans: '',
      words: words.map((w) => ({ time: t + (w.time - base), text: w.text })),
      end: endTime !== null && endTime > base ? t + (endTime - base) : undefined,
    }));
  }

  // ── 方括号标签：区分「行首多个时间共用一个正文」和「内联逐字」 ──
  const tags: Array<{ time: number; start: number; end: number }> = [];
  TIME_TAG.lastIndex = 0;
  let m = TIME_TAG.exec(line);
  while (m) {
    tags.push({ time: stampOf(m), start: m.index, end: TIME_TAG.lastIndex });
    m = TIME_TAG.exec(line);
  }
  if (!tags.length) return [];

  const gaps = tags.map((t, i) => line.slice(t.end, i + 1 < tags.length ? tags[i + 1].start : line.length));

  // 相邻标签之间全无正文 → 标准写法：[t1][t2]正文
  if (!gaps.slice(0, -1).some((g) => g.trim() !== '')) {
    const content = gaps[gaps.length - 1].trim();
    if (!content) return [];
    return tags.map((t) => ({ time: t.time, text: content, trans: '', words: [] }));
  }

  // 标签之间夹着正文 → 内联逐字；末尾空段天然不产生词块，其标签时间即行结束时间
  const words: LyricWord[] = [];
  tags.forEach((t, i) => {
    if (gaps[i].trim()) words.push({ time: t.time, text: gaps[i] });
  });
  if (!words.length) return [];
  const lastTag = tags[tags.length - 1];
  const endTime = tags.length > 1 && gaps[gaps.length - 1].trim() === '' ? lastTag.time : null;
  return [{
    time: tags[0].time,
    text: words.map((w) => w.text).join(''),
    trans: '',
    words,
    end: endTime !== null && endTime > tags[0].time ? endTime : undefined,
  }];
}

/**
 * 解析 LRC 文本。返回 null 表示没有任何带时间标签的歌词行
 * （纯文本歌词也按无歌词处理：没有时间轴就无法跟唱）。
 */
export function parseLrc(raw: string): LyricTimeline | null {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const parsed: LyricLine[] = [];
  let offsetMs = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const meta = line.match(META_TAG);
    if (meta) {
      if (meta[1].toLowerCase() === 'offset') {
        const v = Number(meta[2]);
        if (isFinite(v)) offsetMs = v;
      }
      continue;
    }
    for (const l of parseTimedLine(line)) parsed.push(l);
  }
  if (!parsed.length) return null;

  // 稳定排序（ES2019 起 sort 保证稳定）：同时间戳保持文件里的先后顺序，原文在前、翻译在后
  parsed.sort((a, b) => a.time - b.time);
  // 通行约定：offset 为正表示歌词应提前出现，显示时间 = 标签时间 - offset
  const shift = -offsetMs / 1000;

  const lines: LyricLine[] = [];
  for (const l of parsed) {
    const t = Math.max(0, l.time + shift);
    const words = l.words.length
      ? l.words.map((w) => ({ time: Math.max(0, w.time + shift), text: w.text }))
      : [];
    const prev = lines[lines.length - 1];
    // 翻译行没有逐字时间，只有这种行才并进上一行
    if (prev && Math.abs(prev.time - t) < 0.02 && !prev.trans && !words.length) {
      prev.trans = l.text;
      continue;
    }
    lines.push({ time: t, text: l.text, trans: '', words, end: l.end !== undefined ? Math.max(0, l.end + shift) : undefined });
  }

  const times = new Float64Array(lines.length);
  for (let i = 0; i < lines.length; i++) times[i] = lines[i].time;
  return { lines, times };
}

/**
 * 取 t 时刻应高亮的行号；早于第一行返回 -1。
 * hint 传上一帧的行号：正常播放只会前后挪一格，命中就直接返回，跳转/拖动时才退化成二分。
 */
export function lyricIndexAt(tl: LyricTimeline, t: number, hint: number): number {
  const times = tl.times;
  const n = times.length;
  if (!n) return -1;
  if (hint >= 0 && hint < n) {
    if (times[hint] <= t && (hint + 1 >= n || times[hint + 1] > t)) return hint;
    if (hint + 1 < n && times[hint + 1] <= t && (hint + 2 >= n || times[hint + 2] > t)) return hint + 1;
    if (hint - 1 >= 0 && times[hint - 1] <= t && times[hint] > t) return hint - 1;
  }
  let lo = 0;
  let hi = n - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** 与音频同名的 .lrc：只支持桌面外壳（srcPath 是绝对路径） */
function lrcPathOf(track: Track): string | null {
  if (!track.srcPath || !isTauri()) return null;
  const dot = track.srcPath.lastIndexOf('.');
  const base = dot > 0 ? track.srcPath.slice(0, dot) : track.srcPath;
  return base + '.lrc';
}

let demo: LyricTimeline | null = null;

/** 当前曲目的歌词：先旁挂 .lrc，再内嵌标签；都没有返回 null（界面层据此隐藏歌词层） */
export async function loadLyrics(track: Track | null): Promise<LyricTimeline | null> {
  if (!track) return null;
  const path = lrcPathOf(track);
  if (path) {
    const text = await readTextFile(path);
    if (text) {
      const tl = parseLrc(text);
      if (tl) return tl;
    }
  }
  // 内嵌标签：扫描时已经从 ID3 USLT/SYLT、Vorbis LYRICS、MP4 ©lyr 里取出来了
  if (track.lyricsText) {
    const tl = parseLrc(track.lyricsText);
    if (tl) return tl;
  }
  // 开发期手边没有 .lrc 时，用它验证排版与同步：/ ?lyricdemo=1
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('lyricdemo')) {
    demo ??= parseLrc(DEMO_LRC);
    return demo;
  }
  return null;
}

const DEMO_LRC = `[ti:示例歌词]
[ar:Sonivue Player]
[offset:0]
[00:00.00]（前奏）
[00:04.00]这是一行用来验证滚动与居中的歌词
[00:08.50]每一行都在换行时被重新居中
[00:13.00]下面开始验证翻译行的排版
[00:13.00]the next line is its translation
[00:18.20]长句子会折行，居中计算必须按实际行高来算，而不是固定值
[00:18.20]long lines wrap, so the centring uses measured height
[00:24.00][00:36.00]一行挂两个时间标签，会分别在两个位置出现
[00:30.00]中文字形与数字 1234 混排
[00:42.00]最后一行
`;
