use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

/// 与 src/app/scanner.ts 的 MAX_DEPTH / MAX_FILES 保持一致
const MAX_DEPTH: usize = 8;
const MAX_FILES: usize = 3000;
/// 与 src/app/scanner.ts 的 AUDIO_EXT 白名单保持一致。
/// 只收 WebView2（Chromium）媒体栈能解码的格式：wma / ape / aiff 已剔除。
const AUDIO_EXTENSIONS: [&str; 8] = [
  "mp3", "wav", "flac", "m4a", "aac", "ogg", "opus", "mp4",
];
/// 系统目录：扫进来既没有音乐，又会让遍历变慢（Windows 上这些目录往往还带隐藏/系统属性）
const SKIP_DIRS: [&str; 6] = [
  "$recycle.bin", "system volume information", "config.msi", "recovery",
  "$windows.~bt", "$windows.~ws",
];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicFile {
  pub name: String,
  /// 文件绝对路径，前端 convertFileSrc 直接消费
  pub path: String,
  pub size: u64,
}

fn is_audio(name: &str) -> bool {
  let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
  AUDIO_EXTENSIONS.iter().any(|a| ext.eq_ignore_ascii_case(a))
}

/// 是否跳过该目录名（Windows 系统目录，大小写不敏感）
fn is_skipped_dir(name: &str) -> bool {
  SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// Windows 的隐藏/系统属性判断。Unix 上退化为无操作（由 `.` 前缀负责）。
#[cfg(windows)]
fn is_hidden(meta: &std::fs::Metadata) -> bool {
  use std::os::windows::fs::MetadataExt;
  const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
  const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
  meta.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
}
#[cfg(not(windows))]
fn is_hidden(_meta: &std::fs::Metadata) -> bool {
  false
}

/// `canonicalize` 在 Windows 上返回 `\\?\C:\...`（UNC 是 `\\?\UNC\...`），
/// 这个前缀直接拼进 asset / http 地址会失效，统一剥掉。
fn portable_path(path: &Path) -> String {
  let s = path.to_string_lossy().into_owned();
  if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
    return format!(r"\\{rest}");
  }
  if let Some(rest) = s.strip_prefix(r"\\?\") {
    return rest.to_string();
  }
  s
}

/// 递归遍历。`seen` 记录已进入目录的 canonical 路径：Windows 上 `C:\Users\X\Music`
/// 常是指向别处的 junction，跟随它才能扫到音乐，而跟随就必须防环。
fn walk(dir: &Path, depth: usize, seen: &mut HashSet<PathBuf>, out: &mut Vec<MusicFile>) {
  if depth > MAX_DEPTH || out.len() >= MAX_FILES {
    return;
  }
  let key = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
  if !seen.insert(key) {
    return; // 同一个真实目录已经走过（符号链接 / junction 成环）
  }
  let entries = match std::fs::read_dir(dir) {
    Ok(entries) => entries,
    Err(_) => return, // 不可读目录跳过，不中断整次扫描
  };
  for entry in entries.flatten() {
    if out.len() >= MAX_FILES {
      break;
    }
    let file_name = entry.file_name();
    let name = match file_name.to_str() {
      Some(name) => name.to_string(),
      None => continue,
    };
    if name.starts_with('.') || is_skipped_dir(&name) {
      continue;
    }
    // 用 fs::metadata（跟随链接）而不是 DirEntry::file_type（不跟随）：
    // 否则 junction 目录会被当成「非目录」直接丢掉。
    let meta = match std::fs::metadata(entry.path()) {
      Ok(meta) => meta,
      Err(_) => continue,
    };
    if is_hidden(&meta) {
      continue;
    }
    if meta.is_dir() {
      walk(&entry.path(), depth + 1, seen, out);
    } else if meta.is_file() && is_audio(&name) {
      out.push(MusicFile {
        name,
        path: portable_path(&entry.path()),
        size: meta.len(),
      });
    }
  }
}

// 必须是私有 fn：tauri-macros 2.5.2 对 pub 命令同时生成 #[macro_export]
// macro_rules! __cmd__scan_music_dir 与 `pub use __cmd__scan_music_dir;`，
// 在 crate 根模块会触发 E0255。generate_handler! 与本函数同模块，私有即可。
#[tauri::command]
fn scan_music_dir(app: tauri::AppHandle, path: String) -> Result<Vec<MusicFile>, String> {
  let root = std::fs::canonicalize(PathBuf::from(&path))
    .map_err(|e| format!("目录无法解析：{e}"))?;
  if !root.is_dir() {
    return Err("选择的路径不是目录".into());
  }
  // 静态 asset scope 只覆盖常见音乐位置；用户自选的任意目录在这里按需放行
  let _ = app.asset_protocol_scope().allow_directory(&root, true);

  let mut files = Vec::new();
  let mut seen = HashSet::new();
  walk(&root, 0, &mut seen, &mut files);
  // Windows 路径大小写不敏感，排序也按小写走，避免 C:\ 与 c:\ 混排
  files.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
  Ok(files)
}

/// 拖放进来的路径列表：目录递归扫描，单个文件按音频白名单收下。
/// 与 `scan_music_dir` 的差别只在入口——拖放拿到的是路径，可能混着文件和目录。
#[tauri::command]
fn scan_audio_paths(app: tauri::AppHandle, paths: Vec<String>) -> Result<Vec<MusicFile>, String> {
  let mut files = Vec::new();
  let mut seen = HashSet::new();
  for raw in paths {
    let path = PathBuf::from(&raw);
    if path.is_dir() {
      let root = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
      let _ = app.asset_protocol_scope().allow_directory(&root, true);
      walk(&root, 0, &mut seen, &mut files);
    } else {
      let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string();
      if !is_audio(&name) {
        continue;
      }
      let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
      files.push(MusicFile { name, path: portable_path(&path), size });
    }
  }
  files.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
  Ok(files)
}

/* ────────────────────────── 本地播放流服务 ──────────────────────────
 * 为什么需要它：把整首歌读成 Blob 再交给 <audio>，意味着每个并发曲目都要在内存里
 * 驻留一整份（实测 46MB 的单曲 FLAC 会明显吃内存，且 seek 要重解码整段）。
 * 改由进程内一个只监听 127.0.0.1 的小 HTTP 服务按字节喂数据：媒体栈按需拉取、
 * 支持 Range 的 seek、换歌时旧连接直接断开，内存只跟当前播放位置有关。
 *
 * 只用标准库：不引入新依赖；支持 Range，seek 才不会整段重下。
 * 安全：只绑定回环地址，URL 里带一次性随机 token，且只能访问前端登记过的文件。
 */
const MEDIA_CHUNK: usize = 64 * 1024;
/// 请求头上限，防止异常客户端把内存撑爆
const MAX_HEADER_BYTES: usize = 32 * 1024;

struct MediaServer {
  port: u16,
  token: String,
  /// id → 已登记的文件绝对路径；id 自增，URL 里看不到真实路径
  files: Mutex<HashMap<u64, PathBuf>>,
  /// 路径 → id：同一文件重复登记时复用同一个 id，避免多次扫描后索引无界增长
  ids: Mutex<HashMap<PathBuf, u64>>,
  next: AtomicU64,
}

static MEDIA_SERVER: OnceLock<Arc<MediaServer>> = OnceLock::new();

fn mime_of(name: &str) -> &'static str {
  let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("").to_ascii_lowercase();
  match ext.as_str() {
    "mp3" => "audio/mpeg",
    "wav" => "audio/wav",
    "flac" => "audio/flac",
    "m4a" | "mp4" => "audio/mp4",
    "aac" => "audio/aac",
    "ogg" => "audio/ogg",
    "opus" => "audio/opus",
    _ => "application/octet-stream",
  }
}

/// 解析 Range 头，返回 (start, end) 闭区间；无法解析或越界返回 None（按整段发送）
fn parse_range(header: &str, total: u64) -> Option<(u64, u64)> {
  let spec = header.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
  if total == 0 {
    return None;
  }
  let (a, b) = spec.split_once('-')?;
  let last = total - 1;
  if a.is_empty() {
    // bytes=-N：最后 N 字节
    let n: u64 = b.trim().parse().ok()?;
    if n == 0 {
      return None;
    }
    return Some((total.saturating_sub(n), last));
  }
  let start: u64 = a.trim().parse().ok()?;
  if start > last {
    return None;
  }
  let end = if b.trim().is_empty() { last } else { b.trim().parse::<u64>().ok()?.min(last) };
  if end < start {
    return None;
  }
  Some((start, end))
}

fn respond_text(stream: &mut TcpStream, code: &str, body: &str) -> std::io::Result<()> {
  let head = format!(
    "HTTP/1.1 {code}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
    body.len()
  );
  stream.write_all(head.as_bytes())?;
  stream.write_all(body.as_bytes())
}

fn serve_media(mut stream: TcpStream, srv: &MediaServer) -> std::io::Result<()> {
  stream.set_nodelay(true).ok();
  let mut reader = BufReader::new(stream.try_clone()?);

  let mut request_line = String::new();
  if reader.read_line(&mut request_line)? == 0 {
    return Ok(());
  }
  let mut parts = request_line.split_whitespace();
  let method = parts.next().unwrap_or("").to_string();
  let target = parts.next().unwrap_or("/").to_string();

  let mut range: Option<String> = None;
  let mut consumed = request_line.len();
  loop {
    let mut line = String::new();
    let n = reader.read_line(&mut line)?;
    if n == 0 || line == "\r\n" || line == "\n" {
      break;
    }
    consumed += n;
    if consumed > MAX_HEADER_BYTES {
      break;
    }
    if let Some((k, v)) = line.split_once(':') {
      if k.trim().eq_ignore_ascii_case("range") {
        range = Some(v.trim().to_string());
      }
    }
  }

  // 只认 /m/<token>/<id>
  let path = target.split('?').next().unwrap_or("/");
  let mut seg = path.trim_start_matches('/').split('/');
  let (kind, token, id_text) = (
    seg.next().unwrap_or(""),
    seg.next().unwrap_or(""),
    seg.next().unwrap_or(""),
  );
  if kind != "m" || token != srv.token {
    return respond_text(&mut stream, "404 Not Found", "not found");
  }
  let id = match id_text.parse::<u64>() {
    Ok(v) => v,
    Err(_) => return respond_text(&mut stream, "404 Not Found", "not found"),
  };
  let file_path = srv.files.lock().ok().and_then(|m| m.get(&id).cloned());
  let file_path = match file_path {
    Some(p) => p,
    None => return respond_text(&mut stream, "404 Not Found", "not found"),
  };
  let mut file = match std::fs::File::open(&file_path) {
    Ok(f) => f,
    Err(_) => return respond_text(&mut stream, "404 Not Found", "not found"),
  };
  let total = match file.metadata() {
    Ok(m) => m.len(),
    Err(_) => return respond_text(&mut stream, "500 Internal Server Error", "io error"),
  };
  let name = file_path.file_name().and_then(|s| s.to_str()).unwrap_or("");

  let (start, end) = match range.as_deref().and_then(|h| parse_range(h, total)) {
    Some(r) => (r.0, r.1),
    None => (0, total.saturating_sub(1)),
  };
  let len = if total == 0 { 0 } else { end - start + 1 };
  let partial = range.is_some();

  let mut head = String::with_capacity(256);
  head.push_str(if partial { "HTTP/1.1 206 Partial Content\r\n" } else { "HTTP/1.1 200 OK\r\n" });
  head.push_str(&format!("Content-Type: {}\r\n", mime_of(name)));
  head.push_str(&format!("Content-Length: {len}\r\n"));
  head.push_str("Accept-Ranges: bytes\r\n");
  if partial {
    head.push_str(&format!("Content-Range: bytes {start}-{end}/{total}\r\n"));
  }
  head.push_str("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
  stream.write_all(head.as_bytes())?;
  if method.eq_ignore_ascii_case("HEAD") {
    return Ok(());
  }

  file.seek(SeekFrom::Start(start))?;
  let mut left = len;
  let mut buf = vec![0u8; MEDIA_CHUNK];
  while left > 0 {
    let want = MEDIA_CHUNK.min(left as usize);
    let n = file.read(&mut buf[..want])?;
    if n == 0 {
      break;
    }
    // 客户端 seek 时会主动断开连接，写失败属于正常路径
    if stream.write_all(&buf[..n]).is_err() {
      break;
    }
    left -= n as u64;
  }
  Ok(())
}

fn make_token() -> String {
  let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
  let pid = std::process::id() as u128;
  format!("{:032x}", nanos ^ (pid << 64) ^ 0x9e37_79b9_7f4a_7c15_u128)
}

/// 绑定 127.0.0.1 的随机端口并起监听线程；失败返回 None，前端会退回 blob 播放
fn start_media_server() -> Option<Arc<MediaServer>> {
  let listener = TcpListener::bind("127.0.0.1:0").ok()?;
  let port = listener.local_addr().ok()?.port();
  let srv = Arc::new(MediaServer {
    port,
    token: make_token(),
    files: Mutex::new(HashMap::new()),
    ids: Mutex::new(HashMap::new()),
    next: AtomicU64::new(1),
  });
  let worker = srv.clone();
  std::thread::Builder::new()
    .name("sonivue-media".into())
    .spawn(move || {
      for incoming in listener.incoming() {
        if let Ok(stream) = incoming {
          let s = worker.clone();
          // 每个连接一个线程：播放器并发很低（播放 + seek 各一条）
          std::thread::spawn(move || {
            let _ = serve_media(stream, &s);
          });
        }
      }
    })
    .ok()?;
  Some(srv)
}

/// 给前端返回可直接交给 <audio src> 的播放地址
#[tauri::command]
fn media_url(path: String) -> Result<String, String> {
  let srv = MEDIA_SERVER.get().ok_or_else(|| "本地媒体服务未启动".to_string())?;
  let real = std::fs::canonicalize(PathBuf::from(&path))
    .map_err(|e| format!("文件无法解析：{e}"))?;
  if !real.is_file() {
    return Err("选择的路径不是文件".into());
  }
  let name = real.file_name().and_then(|s| s.to_str()).unwrap_or("");
  if !is_audio(name) {
    return Err("不支持的音频格式".into());
  }
  // 同一路径复用同一个 id：重复扫描不会让索引无界增长
  let mut ids = srv.ids.lock().map_err(|_| "媒体索引不可用".to_string())?;
  if let Some(existing) = ids.get(&real) {
    return Ok(format!("http://127.0.0.1:{}/m/{}/{}", srv.port, srv.token, existing));
  }
  let id = srv.next.fetch_add(1, Ordering::Relaxed);
  srv.files.lock().map_err(|_| "媒体索引不可用".to_string())?.insert(id, real.clone());
  ids.insert(real, id);
  Ok(format!("http://127.0.0.1:{}/m/{}/{}", srv.port, srv.token, id))
}

/// 读旁挂歌词这类小文本，直接把字节交给前端解码（GBK 编码的 .lrc 很常见）。
///
/// 刻意不走 asset 协议：asset 依赖 scope，用户自选目录只在扫描那一次被放行，
/// 恢复曲库后失效；失败时是一个静默的 403，界面上只会表现为「没有歌词」。
#[tauri::command]
fn read_text_file(path: String) -> Result<tauri::ipc::Response, String> {
  const MAX_BYTES: u64 = 512 * 1024;
  let p = PathBuf::from(&path);
  let ext = p
    .extension()
    .and_then(|e| e.to_str())
    .unwrap_or("")
    .to_ascii_lowercase();
  // 只放开小文本类型：不给前端留一个任意文件读取的口子
  if !matches!(ext.as_str(), "lrc" | "txt") {
    return Err(format!("不支持的文本类型：{ext}"));
  }
  let meta = std::fs::metadata(&p).map_err(|e| format!("无法读取：{e}"))?;
  if !meta.is_file() {
    return Err("选择的路径不是文件".into());
  }
  if meta.len() > MAX_BYTES {
    return Err("文本文件过大".into());
  }
  let bytes = std::fs::read(&p).map_err(|e| format!("无法读取：{e}"))?;
  Ok(tauri::ipc::Response::new(bytes))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// 沉浸全屏的窗口样式开关。
///
/// 只靠前端 setDecorations(false) 去不掉边框：窗口仍保留 WS_THICKFRAME，屏幕边缘既留一条
/// 不可见的非客户区（在那里按鼠标能拖动窗口），又逼得客户区必须移到负坐标才能铺满；
/// 实测负坐标会让 DWM 走另一条合成路径 —— 多画一个指针、帧率砍半。这里直接把样式换成 WS_POPUP。
/// 首次进入时记住原样式，退出时原样还回去（0 表示还没保存过）。
static IMMERSIVE_STYLE: AtomicIsize = AtomicIsize::new(0);

/// 沉浸全屏样式开关的实际实现。命令与「关窗隐藏」路径共用：
/// 隐藏到托盘前必须先还原样式，否则从托盘恢复的是无边框、无法拖动的窗口。
fn apply_immersive(window: &tauri::Window, on: bool) -> Result<(), String> {
  use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SWP_FRAMECHANGED,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE, SWP_NOZORDER, WS_BORDER,
    WS_CAPTION, WS_DLGFRAME, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
    WS_VISIBLE,
  };

  let handle = window.hwnd().map_err(|e| format!("取不到窗口句柄：{e}"))?;
  unsafe {
    let hwnd = handle;
    let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as isize;
    let target = if on {
      if IMMERSIVE_STYLE.load(Ordering::Relaxed) == 0 {
        IMMERSIVE_STYLE.store(style, Ordering::Relaxed);
      }
      let strip = (WS_CAPTION.0
        | WS_THICKFRAME.0
        | WS_MINIMIZEBOX.0
        | WS_MAXIMIZEBOX.0
        | WS_SYSMENU.0
        | WS_BORDER.0
        | WS_DLGFRAME.0) as isize;
      ((style & !strip) as u32 | WS_POPUP.0 | WS_VISIBLE.0) as isize
    } else {
      let saved = IMMERSIVE_STYLE.swap(0, Ordering::Relaxed);
      if saved == 0 { style } else { saved }
    };
    if target != style {
      SetWindowLongPtrW(hwnd, GWL_STYLE, target);
      SetWindowPos(
        hwnd,
        None,
        0, 0, 0, 0,
        SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_NOACTIVATE,
      ).map_err(|e| format!("重设窗口样式失败：{e}"))?;
    }
  }
  Ok(())
}

#[tauri::command]
fn set_immersive_window(window: tauri::Window, on: bool) -> Result<(), String> {
  apply_immersive(&window, on)
}

/// 「关闭窗口时最小化到系统托盘」。唯一事实来源是前端的 localStorage，
/// 这里只是把它镜像成一个能在关窗回调里同步读到的值，不做持久化。
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_close_to_tray(on: bool) {
  CLOSE_TO_TRAY.store(on, Ordering::Relaxed);
}

/// WebView2 控制器当前是否已被标成不可见（由 set_webview_hidden 维护，避免重复调用）
static WEBVIEW_HIDDEN: AtomicBool = AtomicBool::new(false);

/// 同步 WebView2 控制器的可见性。最小化与隐藏到托盘时必须显式置 false：
/// wry 的 WM_SIZE 处理跳过了 SIZE_MINIMIZED，WebView2 不会自动把页面判成 hidden，
/// 于是 rAF 继续跑、GPU 继续满载。置 false 后 Chromium 才会暂停渲染并节流定时器。
fn set_webview_hidden(app: &AppHandle, hidden: bool) {
  if WEBVIEW_HIDDEN.load(Ordering::Relaxed) == hidden {
    return;
  }
  let Some(win) = app.get_webview_window("main") else { return };
  let wv: &tauri::Webview<_> = win.as_ref();
  let res = if hidden { wv.hide() } else { wv.show() };
  if res.is_ok() {
    WEBVIEW_HIDDEN.store(hidden, Ordering::Relaxed);
  }
}

/// 把主窗口从托盘/最小化状态拉回前台
fn show_main(app: &AppHandle) {
  if let Some(w) = app.get_webview_window("main") {
    let _ = w.show();
    let _ = w.unminimize();
    set_webview_hidden(app, false);
    let _ = w.set_focus();
  }
}

/// 建托盘图标与右键菜单。全部在 Rust 侧完成，前端不调用任何 tray/menu API。
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
  let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
  let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
  let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
  let menu = Menu::with_items(app, &[&show, &hide, &quit])?;
  // 用 32x32.png 而不是 default_window_icon()：bundle.icon 只配了 .ico，解它还要额外开 image-ico
  let icon = Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
  TrayIconBuilder::with_id("main")
    .icon(icon)
    .tooltip("Sonivue Player")
    .menu(&menu)
    // Windows 默认左键也弹菜单，关掉它才能「左键点击 = 显示窗口」
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| match event.id.as_ref() {
      "show" => show_main(app),
      "hide" => {
        if let Some(w) = app.get_webview_window("main") {
          let _ = w.hide();
        }
        set_webview_hidden(app, true);
      }
      // app.exit 绕过 CloseRequested，天然不受「关闭到托盘」拦截
      "quit" => app.exit(0),
      _ => {}
    })
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        show_main(tray.app_handle());
      }
    })
    .build(app)?;
  Ok(())
}

pub fn run() {
  if let Some(srv) = start_media_server() {
    let _ = MEDIA_SERVER.set(srv);
  }
  tauri::Builder::default()
    // 必须是第一个注册的插件：第二次启动要在其余插件初始化前就把新进程挡掉
    .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
      show_main(app);
    }))
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .invoke_handler(tauri::generate_handler![
      scan_music_dir,
      scan_audio_paths,
      media_url,
      read_text_file,
      set_immersive_window,
      set_close_to_tray
    ])
    .setup(|app| {
      build_tray(app.handle())?;
      Ok(())
    })
    .on_window_event(|window, event| match event {
      tauri::WindowEvent::CloseRequested { api, .. } => {
        if window.label() == "main" && CLOSE_TO_TRAY.load(Ordering::Relaxed) {
          // 拦截后进程与 WebView2 都留着，音频与系统媒体会话继续可用；
          // 真正的退出走托盘菜单的 app.exit(0)，不经过这条路径。
          api.prevent_close();
          // 沉浸态下窗口是 WS_POPUP 且几何被拉成全屏：先还原样式再隐藏，
          // 否则从托盘恢复出来的是无边框、拖不动的窗口。
          let _ = apply_immersive(window, false);
          // 让前端把 fullscreen / savedGeom 这些本地状态一并复位
          let _ = window.emit("tray://hidden", ());
          let _ = window.hide();
          set_webview_hidden(window.app_handle(), true);
        }
      }
      // 最小化时 tao 仍会派发 Resized（0×0），用 is_minimized() 区分最小化与普通缩放
      tauri::WindowEvent::Resized(_) => {
        if window.label() == "main" {
          let minimized = window.is_minimized().unwrap_or(false);
          set_webview_hidden(window.app_handle(), minimized);
        }
      }
      _ => {}
    })
    .run(tauri::generate_context!())
    .expect("error while running tauri application")
}
