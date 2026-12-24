import type { ScannedFile } from './types';
import { isTauri, pickMusicDir, scanMusicDir, scanAudioPaths, fileFromNative, type NativeEntry } from './native';

/** 与 Rust 侧 AUDIO_EXTENSIONS 保持一致：只收 WebView2 能解码的格式 */
const AUDIO_EXT = /\.(mp3|wav|flac|m4a|aac|ogg|opus|mp4)$/i;
const MAX_FILES = 3000;
const MAX_DEPTH = 8;

export function isAudioName(name: string): boolean {
  return AUDIO_EXT.test(name);
}
export function isAudioFile(f: File): boolean {
  return (f.type && f.type.startsWith('audio/')) || isAudioName(f.name);
}

/** 拖放目录项的最小类型（webkitGetAsEntry 返回的对象） */
interface DragEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file(cb: (f: File) => void, err?: (e: unknown) => void): void;
  createReader(): { readEntries(cb: (entries: DragEntry[]) => void, err?: (e: unknown) => void): void };
}

function sortFiles(files: ScannedFile[]): ScannedFile[] {
  return files.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true }));
}

/** 兜底选择器上一次未完成的等待，供新一次扫描先取消 */
let pendingCancel: (() => void) | null = null;

/** 主路径：File System Access API（Chromium / Edge，Windows 桌面首选） */
async function walkHandle(
  dir: FileSystemDirectoryHandle, prefix: string, depth: number,
  out: ScannedFile[], onProgress?: (n: number) => void,
): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  for await (const entry of dir.values()) {
    if (out.length >= MAX_FILES) break;
    const path = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.kind === 'directory') {
      await walkHandle(entry, path, depth + 1, out, onProgress);
    } else if (isAudioName(entry.name)) {
      try {
        const file = await entry.getFile();
        out.push({ file, path, handle: entry, srcPath: null });
        if (onProgress && out.length % 20 === 0) onProgress(out.length);
      } catch { /* 单个文件读失败不影响整次扫描 */ }
    }
  }
}

/** Rust 侧条目 → ScannedFile：一次只读 4 个，避免整库 FLAC 全量驻留内存 */
async function readNativeEntries(
  entries: NativeEntry[], onProgress?: (n: number) => void,
): Promise<ScannedFile[]> {
  const files: ScannedFile[] = [];
  for (let i = 0; i < entries.length; i += 4) {
    const batch = entries.slice(i, i + 4);
    const built = await Promise.all(batch.map(async (e): Promise<ScannedFile | null> => {
      const file = await fileFromNative(e);
      return file ? { file, path: e.path, handle: null, srcPath: e.path } : null;
    }));
    for (const f of built) if (f) files.push(f);
    if (onProgress) onProgress(files.length);
  }
  if (onProgress) onProgress(files.length);
  return files;
}

export interface ScanResult {
  files: ScannedFile[];
  dirHandle: FileSystemDirectoryHandle | null;
  dirName: string;
  /** Tauri 下为所选目录的绝对路径；浏览器来源为 null */
  dirPath: string | null;
}

/**
 * 扫描本地音乐文件夹。优先 showDirectoryPicker；不支持时退回 webkitdirectory 输入框。
 * 用户取消返回 null。
 */
export async function scanDirectory(
  fallbackInput: HTMLInputElement,
  onProgress?: (n: number) => void,
): Promise<ScanResult | null> {
  // 桌面外壳（WebView2 / WebKitGTK 都没有 File System Access API）：目录与文件都走 Rust 侧
  if (isTauri()) {
    const dir = await pickMusicDir();
    if (!dir) return null; // 用户取消选择器
    const entries = (await scanMusicDir(dir)).slice(0, MAX_FILES);
    const files = await readNativeEntries(entries, onProgress);
    const parts = dir.split(/[\\/]/).filter(Boolean);
    return { files: sortFiles(files), dirHandle: null, dirName: parts[parts.length - 1] || '本地文件夹', dirPath: dir };
  }

  if (window.showDirectoryPicker) {
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await window.showDirectoryPicker({ id: 'waveline-music', mode: 'read' });
    } catch (e) {
      // 用户取消选择器
      if (e instanceof DOMException && e.name === 'AbortError') return null;
      throw e;
    }
    const files: ScannedFile[] = [];
    await walkHandle(dir, '', 0, files, onProgress);
    if (onProgress) onProgress(files.length);
    return { files: sortFiles(files), dirHandle: dir, dirName: dir.name, dirPath: null };
  }

  // Firefox / Safari 兜底：webkitdirectory 一次性拿到目录下所有文件
  if (pendingCancel) pendingCancel();
  return new Promise((resolve) => {
    let done = false;
    const cleanup = () => {
      fallbackInput.removeEventListener('change', onChange);
      if (pendingCancel === cancel) pendingCancel = null;
    };
    const cancel = () => { if (done) return; done = true; cleanup(); resolve(null); };
    pendingCancel = cancel;
    const onChange = () => {
      if (done) return;
      done = true;
      cleanup();
      const list = Array.from(fallbackInput.files || []);
      const files: ScannedFile[] = list.filter((f) => isAudioFile(f)).map((f) => ({
        file: f,
        path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
        handle: null,
        srcPath: null,
      })).slice(0, MAX_FILES);
      fallbackInput.value = '';
      resolve({ files: sortFiles(files), dirHandle: null, dirName: list[0]
        ? ((list[0] as File & { webkitRelativePath?: string }).webkitRelativePath || '').split('/')[0] || '本地文件夹'
        : '本地文件夹', dirPath: null });
    };
    fallbackInput.addEventListener('change', onChange);
    // 取消选择时浏览器不触发 change；下次点扫描会先 cancel 掉这次的等待，不会累加监听。
    fallbackInput.click();
  });
}

/** 拖放：既接单文件，也递归展开拖进来的文件夹 */
export async function scanDropped(dt: DataTransfer): Promise<ScannedFile[]> {
  const out: ScannedFile[] = [];
  const entries: DragEntry[] = [];
  for (const item of Array.from(dt.items)) {
    const get = (item as DataTransferItem & { webkitGetAsEntry?: () => DragEntry | null }).webkitGetAsEntry;
    const entry = get ? get.call(item) : null;
    if (entry) entries.push(entry);
  }

  if (entries.length) {
    const readFile = (e: DragEntry, path: string): Promise<void> => new Promise((resolve) => {
      e.file((f) => {
        if (isAudioFile(f) && out.length < MAX_FILES) out.push({ file: f, path, handle: null, srcPath: null });
        resolve();
      }, () => resolve());
    });
    const readDir = (e: DragEntry, prefix: string, depth: number): Promise<void> => new Promise((resolve) => {
      if (depth > MAX_DEPTH) { resolve(); return; }
      const reader = e.createReader();
      const batches: DragEntry[][] = [];
      const pump = () => reader.readEntries((chunk) => {
        if (!chunk.length) {
          (async () => {
            for (const batch of batches) {
              for (const child of batch) {
                const path = prefix ? prefix + '/' + child.name : child.name;
                if (child.isDirectory) await readDir(child, path, depth + 1);
                else if (child.isFile && isAudioName(child.name)) await readFile(child, path);
              }
            }
            resolve();
          })();
          return;
        }
        batches.push(chunk);
        pump();
      }, () => resolve());
      pump();
    });
    for (const e of entries) {
      if (e.isDirectory) await readDir(e, e.name, 0);
      else if (e.isFile && isAudioName(e.name)) await readFile(e, e.name);
    }
  } else if (dt.files.length) {
    for (const f of Array.from(dt.files)) {
      if (isAudioFile(f)) out.push({ file: f, path: f.name, handle: null, srcPath: null });
      if (out.length >= MAX_FILES) break;
    }
  }
  return sortFiles(out);
}

/**
 * 桌面端拖放：Tauri 原生拖放给的是真实路径，因此拖进来的曲目和扫描进来的完全等价
 * —— 能走本地流播放，也能按路径找同名 .lrc 歌词。浏览器侧拿不到路径，只能用下面的
 * HTML5 版本（srcPath 为 null）。
 */
export async function scanDroppedNative(paths: string[]): Promise<ScannedFile[]> {
  const entries = (await scanAudioPaths(paths)).slice(0, MAX_FILES);
  return sortFiles(await readNativeEntries(entries));
}

export function fromFileList(list: FileList | File[]): ScannedFile[] {
  return sortFiles(Array.from(list).filter(isAudioFile).map((f) => ({
    file: f,
    path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
    handle: null,
    srcPath: null,
  })).slice(0, MAX_FILES));
}
