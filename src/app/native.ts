/**
 * Tauri 2 桌面外壳桥接层。
 *
 * WebView2 与 WebKitGTK 都不提供 File System Access API，桌面端改由 Rust 侧扫描目录、
 * 经 asset 协议读取文件（用于元数据解析与整曲离线分析）。@tauri-apps/* 一律走动态
 * import + try/catch 兜底：同一份前端在普通浏览器里打开时，即便外壳依赖没装，
 * 模块本身也能正常加载，且 isTauri() 为 false 时下面这些函数根本不会被调用。
 */

/** Rust 命令 scan_music_dir 返回的单条记录（path 为文件绝对路径） */
export interface NativeEntry {
  name: string;
  path: string;
  size: number;
}

/** core 模块在本文件里实际用到的最小表面，避免依赖未安装时的类型包 */
interface CoreApi {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  convertFileSrc(path: string): string;
}

/** 环境检测：不依赖尚未安装的 @tauri-apps/api 类型包 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 取 core；包缺失、或不在 Tauri 环境里时返回 null，不把异常抛给调用方 */
async function coreApi(): Promise<CoreApi | null> {
  if (!isTauri()) return null;
  try {
    // @ts-ignore 依赖由外壳侧安装；不改 tsconfig / package.json
    return await import('@tauri-apps/api/core');
  } catch (e) {
    // 包缺失：降级为「原生能力不可用」，由调用方决定是否退回浏览器路径
    console.warn('[native] @tauri-apps/api/core 不可用', e);
    return null;
  }
}

/** 目录选择；用户取消或插件不可用时返回 null */
export async function pickMusicDir(): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    // @ts-ignore 依赖由外壳侧安装；不改 tsconfig / package.json
    const dialog = await import('@tauri-apps/plugin-dialog');
    const picked = await dialog.open({ directory: true, multiple: false });
    // 单选目录时 open 的返回是 string | null，这里仍做一次窄化
    return typeof picked === 'string' ? picked : null;
  } catch (e) {
    console.warn('[native] 目录选择不可用', e);
    return null;
  }
}

/** 调 Rust 命令递归扫描目录；跨进程返回值属于外部边界，先做结构归一化 */
export async function scanMusicDir(path: string): Promise<NativeEntry[]> {
  const core = await coreApi();
  if (!core) return [];
  try {
    const entries = await core.invoke<NativeEntry[]>('scan_music_dir', { path });
    if (!Array.isArray(entries)) return [];
    return entries.filter((e) => e
      && typeof e.name === 'string'
      && typeof e.path === 'string'
      && typeof e.size === 'number');
  } catch (e) {
    console.warn('[native] 扫描目录失败：' + path, e);
    return [];
  }
}

/** 拖放路径 → 音频条目：目录递归、单文件按白名单，判定与遍历都在 Rust 侧做 */
export async function scanAudioPaths(paths: string[]): Promise<NativeEntry[]> {
  const core = await coreApi();
  if (!core || !paths.length) return [];
  try {
    const entries = await core.invoke<NativeEntry[]>('scan_audio_paths', { paths });
    if (!Array.isArray(entries)) return [];
    return entries.filter((e) => e
      && typeof e.name === 'string'
      && typeof e.path === 'string'
      && typeof e.size === 'number');
  } catch (e) {
    console.warn('[native] 读取拖放路径失败', e);
    return [];
  }
}

/** 扩展名 → MIME；metadata.ts 靠文件名解析，type 只用于让 File 自解释 */
const MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', m4a: 'audio/mp4',
  aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/opus', mp4: 'audio/mp4',
};
function mimeOf(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/**
 * 取可直接交给 <audio src> 的本地播放地址（进程内 127.0.0.1 HTTP 流）。
 *
 * 不把整首歌读成 Blob 再播放：那样每首歌都要在内存里驻留一整份，seek 还要重解码。
 * 本地流按需按字节喂数据，支持 Range，换歌时旧连接直接断开。失败返回 null，
 * 调用方退回 blob（低码率 mp3 仍可用）。
 */
export async function mediaUrl(path: string): Promise<string | null> {
  const core = await coreApi();
  if (!core) return null;
  try {
    const url = await core.invoke<string>('media_url', { path });
    return typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(url) ? url : null;
  } catch (e) {
    console.warn('[native] 取媒体流地址失败：' + path, e);
    return null;
  }
}

/**
 * 读同目录的小文本（目前只用于旁挂 .lrc）。走 Rust 命令拿原始字节、前端再解码：
 * 中文 .lrc 有相当一部分是 GBK/ANSI 存的，按 UTF-8 解出替换符就换 GBK 再试一次。
 *
 * 不用 asset 协议读：它依赖 scope，用户自选目录只在扫描那一次被放行，恢复曲库后失效，
 * 失败时还是静默 403 —— 界面上只会表现为「没有歌词」，没法排查。
 */
export async function readTextFile(path: string): Promise<string | null> {
  const core = await coreApi();
  if (!core) return null;
  try {
    const raw = await core.invoke<ArrayBuffer>('read_text_file', { path });
    const bytes = new Uint8Array(raw);
    const utf8 = new TextDecoder('utf-8').decode(bytes);
    if (!utf8.includes('\uFFFD')) return utf8;
    try { return new TextDecoder('gbk').decode(bytes); } catch { return utf8; }
  } catch (e) {
    console.warn('[native] 读取文本失败：' + path, e);
    return null;
  }
}

/**
 * 把「关闭窗口时最小化到托盘」的偏好推给 Rust。
 * Rust 只把它镜像成一个原子量，供关窗回调同步读取；唯一事实来源仍是 localStorage。
 */
export async function setCloseToTray(on: boolean): Promise<void> {
  const core = await coreApi();
  if (!core) return;
  try {
    await core.invoke('set_close_to_tray', { on });
  } catch (e) {
    console.warn('[native] 同步托盘选项失败', e);
  }
}

/** 单个文件读失败返回 null，不阻断整次扫描 */
export async function fileFromNative(entry: NativeEntry): Promise<File | null> {
  const core = await coreApi();
  if (!core) return null;
  const ctrl = new AbortController();
  // asset URL 走本地协议，正常是内存级读取；仍设超时避免坏文件把整页挂住
  const timer = setTimeout(() => ctrl.abort(), 30000);
  try {
    const url = core.convertFileSrc(entry.path);
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    // 取舍：一次性把整首歌读进内存再构造 File，是为了复用 readTrackMetadata(file)
    // 与播放器既有的 File/Blob 链路；代价是并发 4 路时峰值内存约 4×单曲体积，
    // 超大 FLAC 会明显吃内存。若要支持流式，需改由 Rust 侧提供分段读取命令。
    return new File([buf], entry.name, { type: mimeOf(entry.name) });
  } catch (e) {
    console.warn('[native] 读取文件失败：' + entry.path, e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
