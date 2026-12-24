import type { Track } from './types';

const DB_NAME = 'waveline';
const DB_VER = 1;
const STORE_TRACKS = 'tracks';
const STORE_KV = 'kv';

/** IndexedDB 里的曲目记录：去掉运行时字段，File 不落库（用 handle 重新取） */
type StoredTrack = Omit<Track, 'file' | 'cover' | 'url'>;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_TRACKS)) db.createObjectStore(STORE_TRACKS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_KV)) db.createObjectStore(STORE_KV, { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function reqDone<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface SavedDir {
  handle: FileSystemDirectoryHandle | null;
  name: string;
  /** Tauri 下所选目录的绝对路径；浏览器来源为 null */
  path: string | null;
}

export async function saveLibrary(tracks: Track[], dir: SavedDir): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction([STORE_TRACKS, STORE_KV], 'readwrite');
    const ts = tx.objectStore(STORE_TRACKS);
    ts.clear();
    for (const t of tracks) {
      const rec: StoredTrack = {
        id: t.id, name: t.name, path: t.path, size: t.size, addedAt: t.addedAt,
        title: t.title, artist: t.artist, album: t.album, year: t.year,
        genre: t.genre, trackNo: t.trackNo, duration: t.duration,
        sampleRate: t.sampleRate, channels: t.channels, format: t.format,
        coverMime: t.coverMime, coverBlob: t.coverBlob, handle: t.handle,
        srcPath: t.srcPath, lyricsText: t.lyricsText,
      };
      ts.put(rec);
    }
    tx.objectStore(STORE_KV).put({ key: 'dir', value: { name: dir.name, handle: dir.handle, path: dir.path } });
    await txDone(tx);
  } finally { db.close(); }
}

export interface RestoredLibrary {
  tracks: Track[];
  dir: SavedDir;
}

/** 恢复曲库：封面 blob 转回 objectURL，handle 重新 getFile()（失败置 null，播放时再试） */
export async function loadLibrary(): Promise<RestoredLibrary> {
  const db = await openDb();
  try {
    const tx = db.transaction([STORE_TRACKS, STORE_KV], 'readonly');
    const recs = await reqDone(tx.objectStore(STORE_TRACKS).getAll() as IDBRequest<StoredTrack[]>);
    const kv = await reqDone(tx.objectStore(STORE_KV).get('dir') as IDBRequest<{ key: string; value: SavedDir } | undefined>);
    // 持久化读取属于外部边界：旧版本记录可能没有 path 字段，这里归一化
    const dir: SavedDir = kv
      ? { handle: kv.value.handle ?? null, name: kv.value.name || '', path: kv.value.path ?? null }
      : { handle: null, name: '', path: null };

    // 目录权限：浏览器要求用户手势后重新授权；桌面端 handle 为 null，不能调 queryPermission
    if (dir.handle && dir.handle.queryPermission && dir.handle.requestPermission) {
      try {
        const state = await dir.handle.queryPermission({ mode: 'read' });
        if (state !== 'granted') await dir.handle.requestPermission({ mode: 'read' });
      } catch { /* 权限被拒时仍保留元数据，播放时再试 */ }
    }

    const tracks: Track[] = [];
    for (const rec of recs) {
      let file: File | null = null;
      if (rec.handle) {
        try { file = await rec.handle.getFile(); } catch { /* 稍后播放时再取 */ }
      }
      tracks.push({
        ...rec,
        srcPath: rec.srcPath ?? null, // 兼容没有该字段的旧 IndexedDB 记录
        lyricsText: rec.lyricsText ?? '',
        file,
        cover: rec.coverBlob ? URL.createObjectURL(rec.coverBlob) : null,
        url: null,
      });
    }
    return { tracks: tracks.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN', { numeric: true })), dir };
  } finally { db.close(); }
}

export async function clearLibrary(): Promise<void> {
  const db = await openDb();
  try {
    const tx = db.transaction([STORE_TRACKS, STORE_KV], 'readwrite');
    tx.objectStore(STORE_TRACKS).clear();
    tx.objectStore(STORE_KV).delete('dir');
    await txDone(tx);
  } finally { db.close(); }
}

/* ── 轻量设置：localStorage，读不到时退回默认值 ── */
export function getSetting<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem('waveline.' + key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch { return fallback; }
}
export function setSetting(key: string, value: unknown): void {
  try { localStorage.setItem('waveline.' + key, JSON.stringify(value)); } catch { /* 隐私模式下忽略 */ }
}
