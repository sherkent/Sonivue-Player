/**
 * 本地音频元数据 / 封面解析，零外部依赖。
 * 定位逻辑速记：
 * - ID3v2：文件头 10 字节头 → 按帧遍历；ID3v1：文件尾 128 字节 TAG。
 * - MP4/M4A：只按顶层 atom 头跳跃到 moov，再逐层 udta/meta/ilst 取值。
 * - FLAC：fLaC 之后是 metadata block 链（4 字节头 + 定长内容）。
 * - Ogg：拼头部若干 OggS 页的载荷，找 identification / comment 包。
 * - WAV：只按 chunk 头偏移跳跃，data chunk 不读内容，用声明长度算时长。
 * 全程 File.slice().arrayBuffer() 按偏移读，单文件读取量有硬预算。
 */

export interface TrackMeta {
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
  cover: string | null;
  coverMime: string;
  /** 内嵌歌词原文（LRC 文本；SYLT 已转成 LRC，无内嵌歌词时为空串） */
  lyrics: string;
}

type FieldKey = 'title' | 'artist' | 'album' | 'year' | 'trackNo' | 'genre' | 'albumArtist';

interface Draft {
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
  albumArtist: string;
  coverMime: string;
  coverBytes: Uint8Array | null;
  lyrics: string;
}

const MAX_SINGLE_READ = 8 * 1024 * 1024;   // 单次偏移读取上限
const TOTAL_BUDGET = 20 * 1024 * 1024;     // 单文件总读取预算
const HEAD_WINDOW = 4 * 1024 * 1024;       // ID3 / FLAC 头部窗口
const OGG_WINDOW = 512 * 1024;             // Ogg 页窗口
const MAX_TAG = 12 * 1024 * 1024;          // ID3v2 标签上限
const V1_LEN = 128;

const ID3V1_GENRES = [
  'Blues', 'Classic Rock', 'Country', 'Dance', 'Disco', 'Funk', 'Grunge', 'Hip-Hop',
  'Jazz', 'Metal', 'New Age', 'Oldies', 'Other', 'Pop', 'R&B', 'Rap', 'Reggae',
  'Rock', 'Techno', 'Industrial', 'Alternative', 'Ska', 'Death Metal', 'Pranks',
  'Soundtrack', 'Euro-Techno', 'Ambient', 'Trip-Hop', 'Vocal', 'Jazz+Funk', 'Fusion',
  'Trance', 'Classical', 'Instrumental', 'Acid', 'House', 'Game', 'Sound Clip',
  'Gospel', 'Noise', 'AlternRock', 'Bass', 'Soul', 'Punk', 'Space', 'Meditative',
  'Instrumental Pop', 'Instrumental Rock', 'Ethnic', 'Gothic', 'Darkwave',
  'Techno-Industrial', 'Electronic', 'Pop-Folk', 'Eurodance', 'Dream', 'Southern Rock',
  'Comedy', 'Cult', 'Gangsta', 'Top 40', 'Christian Rap', 'Pop/Funk', 'Jungle',
  'Native American', 'Cabaret', 'New Wave', 'Psychedelic', 'Rave', 'Showtunes',
  'Trailer', 'Lo-Fi', 'Tribal', 'Acid Punk', 'Acid Jazz', 'Polka', 'Retro', 'Musical',
  'Rock & Roll', 'Hard Rock', 'Folk', 'Folk-Rock', 'National Folk', 'Swing',
  'Fast Fusion', 'Bebop', 'Latin', 'Revival', 'Celtic', 'Bluegrass', 'Avantgarde',
  'Gothic Rock', 'Progressive Rock', 'Psychedelic Rock', 'Symphonic Rock', 'Slow Rock',
  'Big Band', 'Chorus', 'Easy Listening', 'Acoustic', 'Humour', 'Speech', 'Chanson',
  'Opera', 'Chamber Music', 'Sonata', 'Symphony', 'Booty Bass', 'Primus', 'Porn Groove',
  'Satire', 'Slow Jam', 'Club', 'Tango', 'Samba', 'Folklore', 'Ballad', 'Power Ballad',
  'Rhythmic Soul', 'Freestyle', 'Duet', 'Punk Rock', 'Drum Solo', 'A cappella',
  'Euro-House', 'Dance Hall', 'Goa', 'Drum & Bass', 'Club-House', 'Hardcore', 'Terror',
  'Indie', 'BritPop', 'Afro-Punk', 'Polsk Punk', 'Beat', 'Christian Gangsta Rap',
  'Heavy Metal', 'Black Metal', 'Crossover', 'Contemporary Christian', 'Christian Rock',
  'Merengue', 'Salsa', 'Thrash Metal', 'Anime', 'Jpop', 'Synthpop',
];

const V22_TEXT: Record<string, FieldKey> = {
  TT2: 'title', TP1: 'artist', TAL: 'album', TP2: 'albumArtist',
  TYE: 'year', TRK: 'trackNo', TCO: 'genre',
};
const V23_TEXT: Record<string, FieldKey> = {
  TIT2: 'title', TPE1: 'artist', TALB: 'album', TPE2: 'albumArtist',
  TYER: 'year', TDRC: 'year', TRCK: 'trackNo', TCON: 'genre',
};

/** 按偏移、带总预算的读取器；越界自动截断，异常吞掉。 */
class Reader {
  private used = 0;
  constructor(private readonly file: File, private readonly budget = TOTAL_BUDGET) {}
  async read(offset: number, length: number): Promise<Uint8Array> {
    if (!Number.isFinite(offset) || offset < 0 || length <= 0) return new Uint8Array(0);
    if (offset >= this.file.size || this.used >= this.budget) return new Uint8Array(0);
    const n = Math.min(length, MAX_SINGLE_READ, this.budget - this.used, this.file.size - offset);
    if (n <= 0) return new Uint8Array(0);
    this.used += n;
    try {
      return new Uint8Array(await this.file.slice(offset, offset + n).arrayBuffer());
    } catch {
      return new Uint8Array(0);
    }
  }
}

function latin1(b: Uint8Array, s: number, e: number): string {
  const end = Math.min(e, b.length);
  let out = '';
  for (let i = Math.max(0, s); i < end; i++) out += String.fromCharCode(b[i]);
  return out;
}
function tag(b: Uint8Array, s: number, n: number): string { return latin1(b, s, s + n); }
function utf8(b: Uint8Array, s: number, e: number): string {
  try { return new TextDecoder('utf-8').decode(b.subarray(s, e)); }
  catch { return latin1(b, s, e); }
}
function utf16le(b: Uint8Array, s: number, e: number): string {
  let out = '';
  for (let i = s; i + 1 < e && i + 1 < b.length; i += 2) out += String.fromCharCode(b[i] | (b[i + 1] << 8));
  return out;
}
function utf16be(b: Uint8Array, s: number, e: number): string {
  let out = '';
  for (let i = s; i + 1 < e && i + 1 < b.length; i += 2) out += String.fromCharCode((b[i] << 8) | b[i + 1]);
  return out;
}
/** ID3 文本编码字节：0=Latin1 1=UTF-16(BOM) 2=UTF-16BE 3=UTF-8 */
function decodeEncoded(b: Uint8Array, enc: number): string {
  if (enc === 1) {
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return utf16le(b, 2, b.length);
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return utf16be(b, 2, b.length);
    return utf16le(b, 0, b.length);
  }
  if (enc === 2) return utf16be(b, 0, b.length);
  if (enc === 3) return utf8(b, 0, b.length);
  return latin1(b, 0, b.length);
}
function clean(s: string): string {
  return s.replace(/^\uFEFF/, '').split('\0')[0].replace(/\0+$/, '').trim();
}
function stripLatin1(s: string): string { return s.replace(/[\0\s]+$/, '').trim(); }
function u16be(b: Uint8Array, o: number): number {
  if (o + 2 > b.length) return 0;
  return ((b[o] << 8) | b[o + 1]) >>> 0;
}
function u32be(b: Uint8Array, o: number): number {
  if (o + 4 > b.length) return 0;
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function u32le(b: Uint8Array, o: number): number {
  if (o + 4 > b.length) return 0;
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
function u64be(b: Uint8Array, o: number): number {
  if (o + 8 > b.length) return NaN;
  const hi = u32be(b, o);
  if (hi > 0x1fffff) return NaN;
  return hi * 4294967296 + u32be(b, o + 4);
}
function syncsafe(b: Uint8Array, o: number): number {
  if (o + 4 > b.length) return 0;
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}
function fromChars(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}
function findBytes(h: Uint8Array, n: Uint8Array, from = 0): number {
  for (let i = Math.max(0, from); i + n.length <= h.length; i++) {
    let ok = true;
    for (let j = 0; j < n.length; j++) if (h[i + j] !== n[j]) { ok = false; break; }
    if (ok) return i;
  }
  return -1;
}
/** 图片魔数嗅探：JPEG / PNG / GIF / BMP / WEBP */
function sniffImage(b: Uint8Array): string | null {
  if (b.length < 4) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (tag(b, 0, 4) === 'GIF8') return 'image/gif';
  if (b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp';
  if (tag(b, 0, 4) === 'RIFF' && tag(b, 8, 4) === 'WEBP') return 'image/webp';
  return null;
}

function emptyDraft(format: string): Draft {
  return {
    title: '', artist: '', album: '', year: '', genre: '', trackNo: '',
    duration: 0, sampleRate: 0, channels: 0, format, albumArtist: '',
    coverMime: '', coverBytes: null, lyrics: '',
  };
}
/** 只填空缺：ID3v2 > ID3v1 > 文件名 的优先级靠它保证 */
function setField(d: Draft, key: Exclude<FieldKey, 'albumArtist'>, value: string): void {
  if (value && !d[key]) d[key] = value;
}
function normalizeGenre(s: string): string {
  const m = /^\(?(\d{1,3})\)?(.*)$/.exec(s);
  if (m) {
    const name = ID3V1_GENRES[Number(m[1])];
    if (name) return (m[2] && !/^\s*$/.test(m[2]) ? m[2].replace(/^[\s)]+/, '') : name).trim() || name;
  }
  return s;
}
async function safe(fn: () => Promise<void>): Promise<void> {
  try { await fn(); } catch { /* 单个解析分支异常一律吞掉 */ }
}
/** MP4 atom 遍历：支持 size=0 / size=1(64位) */
function eachAtom(
  b: Uint8Array, start: number, end: number,
  cb: (type: string, payloadStart: number, payloadEnd: number) => void,
): void {
  let p = start, guard = 0;
  while (p + 8 <= end && guard++ < 100000) {
    let size = u32be(b, p);
    let hdr = 8;
    if (size === 1) { size = u64be(b, p + 8); hdr = 16; }
    else if (size === 0) size = end - p;
    if (!Number.isFinite(size) || size < hdr || p + size > end) break;
    cb(tag(b, p + 4, 4), p + hdr, p + size);
    p += size;
  }
}

/* ── ID3v2 ────────────────────────────────────────────── */

function deunsync(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    out[n++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0x00) i++;
  }
  return out.subarray(0, n);
}
function decodeTextFrame(f: Uint8Array): string {
  if (f.length < 2) return '';
  return clean(decodeEncoded(f.subarray(1), f[0]));
}
function skipDescription(f: Uint8Array, p: number, enc: number): number {
  if (enc === 1 || enc === 2) {
    for (let i = p; i + 1 < f.length; i += 2) if (f[i] === 0 && f[i + 1] === 0) return i + 2;
    return p;
  }
  for (let i = p; i < f.length; i++) if (f[i] === 0) return i + 1;
  return p;
}
function parseID3Picture(f: Uint8Array, v22: boolean, d: Draft): void {
  if (f.length < 4 || d.coverBytes) return;
  const enc = f[0];
  let p = 1, mime = '';
  if (v22) {
    // PIC：编码 + 3 字符图片格式 + 图片类型 + 描述 + 图片数据
    mime = tag(f, p, 3).toUpperCase() === 'PNG' ? 'image/png' : 'image/jpeg';
    p += 3;
  } else {
    // APIC：编码 + NUL 结尾的 MIME + 图片类型 + 描述 + 图片数据
    let z = p;
    while (z < f.length && f[z] !== 0) z++;
    mime = latin1(f, p, z);
    p = z + 1;
  }
  p += 1; // picture type
  p = skipDescription(f, p, enc);
  const img = f.subarray(p);
  if (img.length < 8) return;
  d.coverMime = sniffImage(img) || mime || 'image/jpeg';
  d.coverBytes = img.slice();
}
async function parseID3v2(r: Reader, d: Draft): Promise<void> {
  const h = await r.read(0, 10);
  if (h.length < 10 || tag(h, 0, 3) !== 'ID3') return;
  const ver = h[3];
  if (ver < 2 || ver > 4) return;
  const flags = h[5];
  const tagSize = syncsafe(h, 6);
  if (tagSize <= 0 || tagSize > MAX_TAG) return;
  let body = await r.read(10, tagSize);
  if (body.length === 0) return;
  if (flags & 0x80) body = deunsync(body); // 标签级 unsynchronisation
  const v22 = ver === 2;
  const hdrLen = v22 ? 6 : 10;
  let p = 0;
  if (flags & 0x40) { // 扩展头
    if (ver === 3) p = 4 + u32be(body, 0);
    else if (ver === 4) p = syncsafe(body, 0); // v2.4 长度含自身
  }
  const textMap = v22 ? V22_TEXT : V23_TEXT;
  let guard = 0;
  while (p + hdrLen <= body.length && guard++ < 10000) {
    const id = tag(body, p, v22 ? 3 : 4);
    if (!/^[A-Z0-9]{3,4}$/.test(id)) break; // padding
    const size = v22
      ? ((body[p + 3] << 16) | (body[p + 4] << 8) | body[p + 5])
      : (ver === 4 ? syncsafe(body, p + 4) : u32be(body, p + 4));
    const fl = v22 ? 0 : u16be(body, p + 8);
    const start = p + hdrLen;
    if (size < 0 || start + size > body.length) break;
    let f = body.subarray(start, start + size);
    p = start + size;
    const compressed = v22 ? false : (ver === 3 ? (fl & 0x8000) : (fl & 0x2000));
    const encrypted = v22 ? false : (ver === 3 ? (fl & 0x4000) : (fl & 0x1000));
    const grouping = v22 ? false : (fl & (ver === 3 ? 0x2000 : 0x4000));
    if (compressed || encrypted) continue; // 压缩/加密帧跳过
    if (!v22 && ver === 4 && (fl & 0x0040)) f = deunsync(f);
    let q = grouping ? 1 : 0;
    if (!v22 && ver === 4 && (fl & 0x0008)) q += 4; // data length indicator
    if (q > f.length) continue;
    const payload = f.subarray(q);
    if (id === 'APIC' || (v22 && id === 'PIC')) { parseID3Picture(payload, v22, d); continue; }
    if (id === 'USLT' || (v22 && id === 'ULT')) { parseID3Lyrics(payload, d); continue; }
    if (id === 'SYLT' || (v22 && id === 'SLT')) { parseID3SyncLyrics(payload, d); continue; }
    const key = textMap[id];
    if (key === undefined) continue;
    const value = decodeTextFrame(payload);
    if (!value) continue;
    if (key === 'albumArtist') { if (!d.albumArtist) d.albumArtist = value; continue; }
    setField(d, key, key === 'genre' ? normalizeGenre(value) : key === 'trackNo' ? value.split('/')[0].trim() : value);
  }
}

/**
 * USLT：编码 + 语言(3) + 内容描述 + 正文。正文本身经常就是一段 LRC，
 * 这里原样留下，是否有时间轴交给 lyrics.ts 判断。
 */
function parseID3Lyrics(f: Uint8Array, d: Draft): void {
  if (f.length < 5 || d.lyrics) return;
  const enc = f[0];
  const p = skipDescription(f, 4, enc);
  if (p >= f.length) return;
  const text = decodeEncoded(f.subarray(p), enc).replace(/\r\n?/g, '\n').trim();
  if (text) d.lyrics = text;
}

/** 毫秒 → LRC 时间标签（mm:ss.SSS，lyrics.ts 的时间正则认 1~3 位小数） */
function lrcStamp(ms: number): string {
  const t = Math.max(0, Math.round(ms));
  const m = Math.floor(t / 60000);
  const s = Math.floor((t % 60000) / 1000);
  const frac = t % 1000;
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0') + '.' + String(frac).padStart(3, '0');
}

/**
 * SYLT：编码 + 语言(3) + 时间格式(1) + 内容类型(1) + 描述 + 重复的 [文本 + NUL + 时间戳 u32]。
 * 直接拼成 LRC 文本，让歌词层只认一种输入格式。
 * 时间格式为「MPEG 帧数」时转换需要码率表，这里跳过（宁可没有歌词，也不给错位的时间）。
 */
function parseID3SyncLyrics(f: Uint8Array, d: Draft): void {
  if (f.length < 7 || d.lyrics) return;
  const enc = f[0];
  if (f[4] !== 2) return;
  let p = skipDescription(f, 6, enc);
  const out: string[] = [];
  let guard = 0;
  while (p < f.length && guard++ < 5000) {
    const next = skipDescription(f, p, enc); // 同一编码的 NUL 结束当前文本
    if (next <= p || next + 4 > f.length) break;
    const text = clean(decodeEncoded(f.subarray(p, next), enc));
    const ms = u32be(f, next);
    p = next + 4;
    if (text) out.push('[' + lrcStamp(ms) + ']' + text);
  }
  if (out.length) d.lyrics = out.join('\n');
}

/* ── ID3v1（尾部 128 字节） ───────────────────────────── */

async function parseID3v1(r: Reader, file: File, d: Draft): Promise<void> {
  if (file.size < V1_LEN) return;
  const b = await r.read(file.size - V1_LEN, V1_LEN);
  if (b.length < V1_LEN || tag(b, 0, 3) !== 'TAG') return;
  const s = (a: number, e: number): string => stripLatin1(latin1(b, a, e));
  setField(d, 'title', s(3, 33));
  setField(d, 'artist', s(33, 63));
  setField(d, 'album', s(63, 93));
  setField(d, 'year', s(93, 97));
  if (b[125] === 0 && b[126] !== 0) setField(d, 'trackNo', String(b[126]));
  const g = b[127];
  if (g < ID3V1_GENRES.length) setField(d, 'genre', ID3V1_GENRES[g]);
}

/* ── MP4 / M4A ────────────────────────────────────────── */

function mp4Text(v: Uint8Array): string { return clean(utf8(v, 0, v.length)); }
function parseILST(b: Uint8Array, key: string, s: number, e: number, d: Draft): void {
  const found: Uint8Array[] = [];
  eachAtom(b, s, e, (t, ds, de) => {
    // data atom 的前 8 字节是 version/flags + reserved，之后才是值
    if (t === 'data' && found.length === 0 && de - ds >= 8) found.push(b.subarray(ds + 8, de));
  });
  const value = found[0];
  if (!value || value.length === 0) return;
  switch (key) {
    case '\u00a9nam': setField(d, 'title', mp4Text(value)); break;
    case '\u00a9ART': setField(d, 'artist', mp4Text(value)); break;
    case '\u00a9alb': setField(d, 'album', mp4Text(value)); break;
    case 'aART': if (!d.albumArtist) d.albumArtist = mp4Text(value); break;
    case '\u00a9day': setField(d, 'year', mp4Text(value)); break;
    case '\u00a9gen': setField(d, 'genre', mp4Text(value)); break;
    case 'trkn': {
      if (value.length < 4) break;
      const n = u16be(value, 2); // 值的第 3/4 字节是曲目号
      if (n > 0) setField(d, 'trackNo', String(n));
      break;
    }
    case '\u00a9lyr': if (!d.lyrics) d.lyrics = mp4Text(value); break;
    case 'covr':
      if (!d.coverBytes) {
        d.coverMime = sniffImage(value) || 'image/jpeg';
        d.coverBytes = value.slice();
      }
      break;
  }
}
function parseMoov(b: Uint8Array, d: Draft): void {
  eachAtom(b, 0, b.length, (type, s, e) => {
    if (type === 'mvhd') { // mvhd：timescale / duration 给时长
      const ver = s < b.length ? b[s] : 0;
      if (ver === 1 && e - s >= 32) {
        const ts = u32be(b, s + 20), dur = u64be(b, s + 24);
        if (ts > 0 && Number.isFinite(dur)) d.duration = dur / ts;
      } else if (e - s >= 20) {
        const ts = u32be(b, s + 12), dur = u32be(b, s + 16);
        if (ts > 0 && dur > 0 && dur !== 0xffffffff) d.duration = dur / ts;
      }
    } else if (type === 'udta') {
      eachAtom(b, s, e, (t2, s2, e2) => {
        if (t2 !== 'meta') return;
        // meta 内容开头有 4 字节 version/flags
        eachAtom(b, s2 + 4, e2, (t3, s3, e3) => {
          if (t3 !== 'ilst') return;
          eachAtom(b, s3, e3, (key, ks, ke) => parseILST(b, key, ks, ke, d));
        });
      });
    }
  });
}
async function parseMP4(r: Reader, file: File, d: Draft): Promise<void> {
  // 只按顶层 atom 头偏移跳跃，moov 在文件尾也能定位到
  let off = 0, guard = 0;
  while (off + 8 <= file.size && guard++ < 4096) {
    const h = await r.read(off, 16);
    if (h.length < 8) break;
    let size = u32be(h, 0);
    let hdr = 8;
    if (size === 1) { size = u64be(h, 8); hdr = 16; }
    else if (size === 0) size = file.size - off;
    const type = tag(h, 4, 4);
    if (!Number.isFinite(size) || size < hdr || off + size > file.size) break;
    if (type === 'moov') parseMoov(await r.read(off + hdr, Math.min(size - hdr, MAX_SINGLE_READ)), d);
    off += size;
  }
}

/* ── FLAC / Vorbis comment ─────────────────────────────── */

function parseStreamInfo(b: Uint8Array, d: Draft): void {
  if (b.length < 18) return;
  const w0 = u32be(b, 10), w1 = u32be(b, 14);
  const sr = w0 >>> 12;
  const channels = ((w0 >>> 9) & 0x07) + 1;
  const totalSamples = (w0 & 0x0f) * 4294967296 + w1; // 36 位打包字段
  d.sampleRate = sr;
  d.channels = channels;
  if (sr > 0 && totalSamples > 0) d.duration = totalSamples / sr;
}
function parseFLACPicture(b: Uint8Array, d: Draft): void {
  // type(4) + mimeLen/mime + descLen/desc + width/height/depth/colors(16) + dataLen + data
  if (b.length < 32 || d.coverBytes) return;
  let q = 4;
  const mimeLen = u32be(b, q); q += 4;
  if (mimeLen > b.length) return;
  const mime = latin1(b, q, q + mimeLen); q += mimeLen;
  if (q + 4 > b.length) return;
  const descLen = u32be(b, q); q += 4 + descLen + 16;
  if (q + 4 > b.length) return;
  const dataLen = u32be(b, q); q += 4;
  if (dataLen === 0 || q + dataLen > b.length) return;
  const img = b.subarray(q, q + dataLen);
  d.coverMime = sniffImage(img) || mime || 'image/jpeg';
  d.coverBytes = img.slice();
}
function tryBase64Picture(v: string, d: Draft): void {
  if (d.coverBytes) return;
  try {
    const bin = atob(v);
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    if (b.length > 8 && (b[0] & 0x7f) === 6) parseFLACPicture(b.subarray(4), d);
  } catch { /* 非法 base64 忽略 */ }
}
/** little-endian 的 vendor + count + KEY=VALUE */
function parseVorbisComment(b: Uint8Array, start: number, d: Draft): void {
  let q = start;
  if (q + 4 > b.length) return;
  const vendor = u32le(b, q); q += 4;
  if (vendor > b.length || q + vendor + 4 > b.length) return;
  q += vendor;
  const count = u32le(b, q); q += 4;
  const limit = Math.min(count, 4096);
  for (let i = 0; i < limit; i++) {
    if (q + 4 > b.length) break;
    const len = u32le(b, q); q += 4;
    if (len > b.length - q) break;
    const entry = utf8(b, q, q + len); q += len;
    const eq = entry.indexOf('=');
    if (eq < 1) continue;
    const key = entry.slice(0, eq).toUpperCase();
    const val = clean(entry.slice(eq + 1));
    if (!val) continue;
    switch (key) {
      case 'TITLE': setField(d, 'title', val); break;
      case 'ARTIST': setField(d, 'artist', val); break;
      case 'ALBUM': setField(d, 'album', val); break;
      case 'DATE': case 'YEAR': setField(d, 'year', val.slice(0, 10)); break;
      case 'GENRE': setField(d, 'genre', val); break;
      case 'TRACKNUMBER': case 'TRACK': setField(d, 'trackNo', val.split('/')[0].trim()); break;
      case 'ALBUMARTIST': if (!d.albumArtist) d.albumArtist = val; break;
      case 'METADATA_BLOCK_PICTURE': tryBase64Picture(val, d); break;
      // 常见写法：LYRICS / UNSYNCEDLYRICS 里直接塞一段 LRC；换行有时被转义成字面 \n
      case 'LYRICS': case 'UNSYNCEDLYRICS': case 'LYRIC':
        if (!d.lyrics) d.lyrics = val.replace(/\\n/g, '\n');
        break;
    }
  }
}
async function parseFLAC(r: Reader, file: File, d: Draft): Promise<void> {
  const head = await r.read(0, Math.min(file.size, HEAD_WINDOW));
  if (head.length < 4 || tag(head, 0, 4) !== 'fLaC') return;
  let p = 4, guard = 0;
  while (p + 4 <= file.size && guard++ < 4096) {
    const hdr = p + 4 <= head.length ? head.subarray(p, p + 4) : await r.read(p, 4);
    if (hdr.length < 4) break;
    const last = (hdr[0] & 0x80) !== 0;
    const type = hdr[0] & 0x7f;
    const len = (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    const s = p + 4, e = s + len;
    if (len < 0 || e > file.size) break;
    // block 超出头部窗口时按偏移单独读这一段
    const block = e <= head.length ? head.subarray(s, e) : await r.read(s, Math.min(len, MAX_SINGLE_READ));
    if (block.length >= Math.min(len, 4)) {
      if (type === 0) parseStreamInfo(block, d);
      else if (type === 4) parseVorbisComment(block, 0, d);
      else if (type === 6) parseFLACPicture(block, d);
    }
    p = e;
    if (last) break;
  }
}

/* ── Ogg Vorbis / Opus ─────────────────────────────────── */

const VORBIS_ID = fromChars('\x01vorbis');
const VORBIS_COMMENT = fromChars('\x03vorbis');
const OPUS_HEAD = fromChars('OpusHead');
const OPUS_TAGS = fromChars('OpusTags');
async function parseOgg(r: Reader, file: File, d: Draft): Promise<void> {
  const win = await r.read(0, Math.min(file.size, OGG_WINDOW));
  const parts: Uint8Array[] = [];
  let total = 0, p = 0, guard = 0;
  // OggS 页头 27 字节 + segment table + 载荷；把头部窗口内的页载荷拼起来找包
  while (p + 27 <= win.length && guard++ < 4096) {
    if (tag(win, p, 4) !== 'OggS') break;
    const n = win[p + 26], ts = p + 27;
    if (ts + n > win.length) break;
    let payloadLen = 0;
    for (let i = 0; i < n; i++) payloadLen += win[ts + i];
    const ds = ts + n, de = ds + payloadLen;
    if (de > win.length || total + payloadLen > OGG_WINDOW) break;
    parts.push(win.subarray(ds, de));
    total += payloadLen;
    p = de;
  }
  if (total === 0) return;
  const s = new Uint8Array(total);
  let q = 0;
  for (const part of parts) { s.set(part, q); q += part.length; }
  const vId = findBytes(s, VORBIS_ID);
  const oId = findBytes(s, OPUS_HEAD);
  if (vId >= 0 && vId + 16 <= s.length) {
    d.channels = s[vId + 11] || 0;
    d.sampleRate = u32le(s, vId + 12) || 0;
    const c = findBytes(s, VORBIS_COMMENT, vId + 7);
    if (c >= 0) parseVorbisComment(s, c + 7, d);
  } else if (oId >= 0 && oId + 19 <= s.length) {
    d.channels = s[oId + 9] || 0;
    const sr = u32le(s, oId + 12); // OpusHead 记录的输入采样率
    if (sr > 0) d.sampleRate = sr;
    const t = findBytes(s, OPUS_TAGS, oId + 8);
    if (t >= 0) parseVorbisComment(s, t + 8, d);
  }
}

/* ── WAV ───────────────────────────────────────────────── */

function parseINFO(b: Uint8Array, s: number, e: number, d: Draft): void {
  let p = s;
  while (p + 8 <= e) {
    const id = tag(b, p, 4), len = u32le(b, p + 4);
    const ds = p + 8, de = Math.min(ds + len, e);
    if (de < ds) break;
    const val = stripLatin1(latin1(b, ds, de));
    if (val) {
      switch (id) {
        case 'INAM': setField(d, 'title', val); break;
        case 'IART': setField(d, 'artist', val); break;
        case 'IPRD': setField(d, 'album', val); break;
        case 'ICRD': { const y = /(\d{4})/.exec(val); setField(d, 'year', y ? y[1] : val); break; }
        case 'IGNR': setField(d, 'genre', val); break;
        case 'ITRK': setField(d, 'trackNo', val); break;
      }
    }
    p = ds + len + (len & 1); // chunk 按偶数字节对齐
    if (p > e) break;
  }
}
async function parseWAV(r: Reader, file: File, d: Draft): Promise<void> {
  let byteRate = 0, dataLen = 0;
  let p = 12, guard = 0;
  while (p + 8 <= file.size && guard++ < 4096) {
    const h = await r.read(p, 8);
    if (h.length < 8) break;
    const id = tag(h, 0, 4), size = u32le(h, 4);
    const s = p + 8;
    if (size < 0 || !Number.isSafeInteger(size) || s + size > file.size) break;
    if (id === 'fmt ') {
      const f = await r.read(s, Math.min(size, 40));
      if (f.length >= 12) {
        d.channels = ((f[2] | (f[3] << 8)) >>> 0) || 0;
        d.sampleRate = u32le(f, 4);
        byteRate = f.length >= 16 ? u32le(f, 8) : 0;
      }
    } else if (id === 'data') {
      dataLen = size; // 不读取 data 内容
    } else if (id === 'LIST') {
      const l = await r.read(s, Math.min(size, 256 * 1024));
      if (tag(l, 0, 4) === 'INFO') parseINFO(l, 4, l.length, d);
    }
    if (byteRate > 0 && dataLen > 0) d.duration = dataLen / byteRate;
    p = s + size + (size & 1);
  }
}

/* ── 分派与导出 ────────────────────────────────────────── */

const EXT_FORMAT: Record<string, string> = {
  mp3: 'MP3', flac: 'FLAC', m4a: 'M4A', m4b: 'M4A', mp4: 'M4A',
  ogg: 'OGG', oga: 'OGG', opus: 'OGG', wav: 'WAV', wave: 'WAV', aac: 'AAC',
};
function formatFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  return EXT_FORMAT[ext] ?? ext.toUpperCase();
}
function formatFromMagic(m: Uint8Array): string {
  if (tag(m, 0, 4) === 'fLaC') return 'FLAC';
  if (tag(m, 0, 4) === 'OggS') return 'OGG';
  if (tag(m, 0, 4) === 'RIFF' && tag(m, 8, 4) === 'WAVE') return 'WAV';
  if (tag(m, 4, 4) === 'ftyp') return 'M4A';
  if (tag(m, 0, 3) === 'ID3' || (m.length >= 2 && m[0] === 0xff && (m[1] & 0xe0) === 0xe0)) return 'MP3';
  return '';
}
type Kind = 'MP3' | 'AAC' | 'MP4' | 'FLAC' | 'OGG' | 'WAV' | '';
function detectKind(m: Uint8Array, format: string): Kind {
  const byMagic = formatFromMagic(m);
  if (byMagic === 'FLAC') return 'FLAC';
  if (byMagic === 'OGG') return 'OGG';
  if (byMagic === 'WAV') return 'WAV';
  if (byMagic === 'M4A') return 'MP4';
  if (byMagic === 'MP3') return format === 'AAC' ? 'AAC' : 'MP3';
  switch (format) {
    case 'FLAC': return 'FLAC';
    case 'OGG': return 'OGG';
    case 'WAV': return 'WAV';
    case 'M4A': case 'MP4': return 'MP4';
    case 'AAC': return 'AAC';
    case 'MP3': return 'MP3';
    default: return '';
  }
}
function finite(n: number): number { return Number.isFinite(n) && n > 0 ? n : 0; }

/** 去扩展名、下划线换空格；优先 "Artist - Title"，其次去掉前导曲目号。 */
export function metaFromFilename(name: string): { title: string; artist: string } {
  try {
    const raw = name.replace(/^.*[\\/]/, '');
    let base = raw.replace(/\.[^./\\]+$/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    if (!base) base = raw.trim();
    const sep = base.indexOf(' - ');
    if (sep > 0) {
      const left = base.slice(0, sep).trim(), right = base.slice(sep + 3).trim();
      if (left && right && !/^\d{1,3}$/.test(left)) return { title: right, artist: left };
    }
    const title = base.replace(/^\s*\d{1,3}\s*[-.)\]]?\s+/, '').trim() || base;
    return { title: title || name, artist: '' };
  } catch {
    return { title: name, artist: '' };
  }
}

/** 释放封面 URL；null / 已失效 / 非对象 URL 都安全。 */
export function releaseCover(url: string | null): void {
  if (!url) return;
  try { URL.revokeObjectURL(url); } catch { /* 忽略 */ }
}

export async function readTrackMetadata(file: File): Promise<TrackMeta> {
  const d = emptyDraft('');
  try {
    d.format = formatFromName(file.name);
    const reader = new Reader(file);
    const magic = await reader.read(0, 16);
    if (!d.format) d.format = formatFromMagic(magic);
    const kind = detectKind(magic, d.format);
    // 任何以 ID3 开头的文件都先吃 ID3v2（AAC/WAV 也常见带 ID3 标签）
    if (tag(magic, 0, 3) === 'ID3') await safe(() => parseID3v2(reader, d));
    switch (kind) {
      case 'MP3':
      case 'AAC': break; // ID3v2 已处理，ID3v1 在下面统一兜底
      case 'MP4': await safe(() => parseMP4(reader, file, d)); break;
      case 'FLAC': await safe(() => parseFLAC(reader, file, d)); break;
      case 'OGG': await safe(() => parseOgg(reader, file, d)); break;
      case 'WAV': await safe(() => parseWAV(reader, file, d)); break;
      default: break;
    }
    // ID3v1 在尾部，作为 MP3/AAC 的文本兜底（tag 有值时不覆盖）
    if (kind === 'MP3' || kind === 'AAC') await safe(() => parseID3v1(reader, file, d));
  } catch { /* 顶层异常同样吞掉，绝不阻塞调用方 */ }

  const fb = metaFromFilename(file.name);
  if (!d.title) d.title = fb.title;
  if (!d.artist) d.artist = d.albumArtist || fb.artist;
  let cover: string | null = null;
  if (d.coverBytes && d.coverBytes.length > 0) {
    try {
      const copy = new Uint8Array(d.coverBytes.length);
      copy.set(d.coverBytes);
      cover = URL.createObjectURL(new Blob([copy], { type: d.coverMime || 'image/jpeg' }));
    } catch { cover = null; }
  }
  return {
    title: d.title,
    artist: d.artist,
    album: d.album,
    year: d.year,
    genre: d.genre,
    trackNo: d.trackNo,
    duration: finite(d.duration),
    sampleRate: finite(d.sampleRate),
    channels: Math.round(finite(d.channels)),
    format: d.format,
    cover,
    coverMime: cover ? (d.coverMime || 'image/jpeg') : '',
    lyrics: d.lyrics,
  };
}
