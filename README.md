# 声线 WAVELINE · 本地音乐播放器

扫描本地音乐文件夹 → 读取标签与封面 → 播放列表 / 切歌 / 进度 / 全屏 / 主题 →
Web Audio FFT 提取十一组参数与四频段 onset → 四个点按各自频段节奏瞬时折向、速度随全曲音量变化、
有界聚集且全程完整入画 → 近景摄影机贴着轨迹平滑游走 → GLSL 后处理。

## 跑起来

最终交付形态是 **Windows 桌面软件（Tauri 2 + WebView2）**，可由 Tauri 内置 bundler 打出 **NSIS 安装包**。
同一份前端仍能在浏览器里直接跑，方便对比调试。

```bash
npm i
npm run tauri dev       # 起 Vite dev server + Rust 外壳窗口
npm run tauri build     # 产出 src-tauri/target/release/bundle/nsis/*.exe
```

构建环境：Rust ≥ 1.77.2（`stable-x86_64-pc-windows-msvc`）、Visual Studio 生成工具
「使用 C++ 的桌面开发」（含 Windows 10/11 SDK）、Node ≥ 18。
目标机需要 WebView2 运行时（Win11 自带；Win10 缺失时安装包会联网拉取引导器静默安装）。

纯浏览器调试：

```bash
npm run dev       # http://127.0.0.1:5173/ 完整播放器
npm run build     # tsc --noEmit + vite build（三入口）
npm run preview   # 预览构建产物
```

`http://127.0.0.1:5173/engine.html` 是纯视觉引擎调试页，`/prototype.html` 是最早的 Canvas 2D 原型。

依赖版本写死：three 0.170.0 / @types/three 0.170.0 / vite 5.4.11 / typescript 5.6.3 /
tauri 2.9.5 / tauri-build 2.5.3 / tauri-plugin-dialog 2.4.2 / @tauri-apps/cli 2.9.5。
不使用 React、PixiJS 或 AudioWorklet；所有数据留在本机，不上传。

## 应用功能

| 需求 | 实现 |
|---|---|
| 本地音乐扫描 | **桌面外壳**：原生目录选择器 + Rust 侧 `scan_music_dir` 递归扫描（跟随 junction、跳过隐藏/系统项），经 `asset://` 协议读文件；**浏览器**：`showDirectoryPicker` 递归扫描子目录，Firefox / Safari 退回 `webkitdirectory`；两者都支持拖放文件与整个文件夹、`选择文件`。上限 3000 首 / 8 层深度，按路径（大小写不敏感）去重 |
| 曲库持久化 | IndexedDB 保存曲目元数据、封面 Blob 与目录信息；桌面端存绝对路径 `srcPath`（恢复后用 `convertFileSrc` 直接播放），浏览器端存 `FileSystemDirectoryHandle`（重新授权后 `getFile()`） |
| 播放列表 | 封面缩略图、标题 / 艺术家 / 专辑、时长、当前项高亮、搜索、四种排序、单曲移除、清空；随机播放用洗牌袋避免重复，循环支持列表 / 单曲 / 不循环 |
| 歌曲切换 | 上一首 / 下一首 / 列表点击 / 播放结束自动切歌 / 系统媒体键（Media Session API） |
| 暂停与进度 | 播放 / 暂停 / 继续、`input` 事件实时拖动进度、缓冲进度显示、音量与静音、快退快进 5 秒 |
| 歌曲信息与封面 | 零依赖解析 ID3v2/v1、MP4/M4A ilst、FLAC Vorbis comment + PICTURE、Ogg Vorbis/Opus、WAV INFO；封面 blob URL 与降级占位；展示格式、采样率、声道、大小、时长、年份、曲目、流派 |
| 全屏 | 窗口级全屏（Tauri window API，覆盖标题栏）+ 沉浸模式（隐藏两侧栏、鼠标静止 3.2s 隐藏控制条），失败时回退 HTML Fullscreen API 并提示 |
| 主题配置 | 五套预设（深青 / 午夜蓝 / 暖铜 / 森绿 / 纸白界面）、自定义强调色、五个显示开关；强调色与预设调色板同步到 GLSL 轨迹 / 头点 / 星尘 / 网格 / 背景光晕；设置存 localStorage |

可视化舞台保持深色以获得发光效果，浅色主题只作用于界面层。

快捷键：`空格` 播放/暂停 · `← →` 跳转 5 秒 · `↑ ↓` 音量 · `F` 全屏 · `S` 随机 · `L` 循环 · `M`/`K` 静音。

## 目录

```
index.html                  完整播放器入口（主入口）
engine.html                 视觉引擎调试页
prototype.html              Canvas 2D 原型（保留）
vite.config.ts              三入口构建
src/
  app/
    main.ts                  UI 装配、事件绑定、主循环
    app.css                  应用界面样式与主题变量
    Player.ts                播放列表状态、播放控制、切歌、媒体键
    scanner.ts               目录扫描 / 拖放 / 文件列表归一化（含 isTauri 分支）
    native.ts                Tauri 桥接：目录选择、invoke 扫描、convertFileSrc
    metadata.ts              零依赖标签与封面解析
    store.ts                 IndexedDB 曲库 + localStorage 设置
    theme.ts                 主题状态、CSS 变量、shader 调色板
    types.ts                 Track / 主题预设 / 应用选项
    fs-access.d.ts           File System Access API 类型补充
  audio/
    AudioEngine.ts           <audio> → AnalyserNode → GainNode
    features.ts              十一组参数 + 全曲音量动态范围 + 四频段自适应 onset
  engine/
    types.ts                 MusicParams / EngineSettings / 画质档位 / ShaderPalette
    VisualEngine.ts          渲染器、场景装配、画质自适应、调色板下发
    TrailStream.ts           4 个频段头点 + 节奏折向 + 视锥内折线几何 + 发光头点
    CameraRig.ts             近景连续机位 + 四点完整入画
    SpaceField.ts            无限平铺星尘 + 世界坐标网格
    PostChain.ts             可选屏幕余晖 + 亮部提取 + 双向高斯 + 合成
    shaders/*.glsl           14 份 GLSL 源码（Vite ?raw 导入）
src-tauri/
  Cargo.toml / build.rs    Rust 工程与 tauri-build
  src/lib.rs               scan_music_dir 命令 + 本地播放流服务 + Builder/dialog 插件注册
  src/main.rs              桌面入口（release 不弹控制台窗口）
  tauri.conf.json          窗口、CSP、asset 协议、NSIS bundle 配置
  capabilities/default.json  core:default + dialog:allow-open + allow-scan-music-dir
  icons/                   应用图标（icon.ico 为 Windows 打包必需）
```

### 桌面外壳要点

- WebView2 与 WebKitGTK **都不提供 File System Access API**，所以目录选择与文件读取全部走 Rust 侧 +
  `protocol-asset`；`@tauri-apps/*` 一律动态 import，浏览器里加载同一份前端不会报错。
- `dragDropEnabled: false`：wry 的原生拖放会吞掉 `DataTransfer`，关掉才能用前端 `webkitGetAsEntry` 递归展开文件夹。
- `assetProtocol.scope` 只覆盖常见音乐位置（`$HOME` / `$AUDIO` / 桌面 / 文档 / 下载）；
  用户自选的任意目录在 `scan_music_dir` 里用 `asset_protocol_scope().allow_directory()` 按需放行。
- **播放走进程内 127.0.0.1 HTTP 流**：`media_url` 登记文件并返回带 token 的地址，服务端支持 Range，
  媒体栈按需拉数据、seek 不必整首重下；`<audio>` 因此不需要把整首歌读进内存。
- **读文件走 asset 协议**（元数据解析 + 整曲离线分析），扫描当次已带 `File`，
  只有刷新恢复出来的曲目才按需读盘，一次只驻留一首。
- **播放与分析解耦（`AudioEngine`）**：Web Audio 只做分析、不外放，三级降级
  （`captureStream` 旁路 → 隐藏 `<audio>` 探针 → `createMediaElementSource` 接管）。
  正常播放走离线特征时间线，这条链只在离线分析失败时兜底。
- Windows 特有的扫描语义都收在 `scan_music_dir` 里：读 `FILE_ATTRIBUTE_HIDDEN` / `SYSTEM` 跳过隐藏项、
  用 `fs::metadata` 跟随 junction（`C:\Users\X\Music` 常是指向别处的链接）并记录已访问真实路径防环、
  `canonicalize` 的 `\\?\` 前缀统一剥掉，避免路径拼进地址后失效。

## 视觉链（每帧场景 draw + 4~5 个全屏 pass）

1. 场景（透视摄影机）：屏幕底色 → 3D 世界网格 → 无限平铺星尘 → 四条视锥内折线 → 四个发光头点
2. `feedback.frag`（**默认跳过**）：可选屏幕余晖，与轨迹保留策略无关
3. `bright.frag`：亮部提取（阈值 0.30）
4. `blur.frag`：水平 + 垂直 5-tap 高斯（半分辨率）
5. `composite.frag`：辉光叠加 + 暗角 + 简易色调映射 → 屏幕

### 分频段节奏决定何时折向、折得多狠

`high` 高频 2k–8k · `mid` 中频 500–2k · `lowMid` 中低 160–500 · `bass` 低频 20–160。
**转向时机只认自己频段的 onset**，不用全局 `beat` / `flux`，也不再用随机计时器：

- `features.ts` 对每个频段取**频带内峰值**（不按带宽平均，避免稀释窄带高频瞬态），
  与各自短时基线（tau 0.07/0.09/0.12/0.16s）和帧间抬升比较，超阈值就发一个 onset 包络
  （衰减 0.10s、不应期 0.055/0.065/0.08/0.11s）。`AnalyserNode` 平滑降到 0.2 保留瞬态。
- `TrailStream` 用 onset 包络的**上升沿**触发转向（密节奏时包络不会回落，靠「回落后重新武装」会漏拍）。
- 折角量级按频段分层：`high 0.70–1.35` / `mid 0.90–1.70` / `lowMid 1.10–2.05` / `bass 1.30–2.45` rad，
  再乘「折角幅度」增益与 onset 强度；越出前进轴 ±1.65 rad 时重新随机取角，不夹成固定值、不掉头。
- 基础速度 4.6 单位/秒，实际速度 = `4.6 × (0.18 + loudness×2.15) × 流步速系数`。
  `loudness` 是**当前音量在整首歌动态范围内的相对位置**，越响越快、越静越慢；
  `band` / `beat` 不再影响速度，只管转向。实测 `corr(loudness, speed) = 0.997`，全曲最静约 0.8 u/s、最响约 9.7 u/s。

### 四点有界聚集与近景连续机位

`TrailStream.advance()` 每子步结束后，对四个头点相对**群体质心**的偏移做径向压缩：
超出 `COHESION_R = 2.0` 的部分只保留 15% 弹性，只动位置，不改 `heading` / 折角 / onset 时机 / 速度公式。

`CameraRig` 按**基准视角**的视锥半角反算距离 `radius/half×1.45 + 1.7`，FOV 基准 46°。
四点完整入画靠四件事：取景中心直接用四头质心 + 群体速度前馈；视线统一瞄准群体中心；
连续标量 `vantage ∈ [-1,1]` 混合后方 / 贴近 / 前方三套模板（4–7.5s 随机换目标、3.2s tau 过渡、
四元数 slerp、20 u/s 位移限幅）；每帧按四头最大 `|NDC|` 反算回到 0.80 安全框所需 FOV 并连续趋近。
实测 25s 宽屏 `maxAbsNDC ≤ 0.93`、420×900 窄屏 `≤ 0.97`。

### 视锥即动态边界：轨迹不累积

轨迹是 3D billboard ribbon 几何，不是屏幕拖影，也**不累积历史**：每帧相机更新后把每个点
`project(camera)` 投到 NDC，超出 `|x|,|y| ≤ 1.08` 或近远平面**当帧立即丢弃**；
剩下的点重写入预分配数组（单流容量 900，仅作保护）。
**裁切只作用于轨迹点，四个头点始终完整可见**。

## 音乐驱动参数

`bass` 20–160 · `lowMid` 160–500 · `mid` 500–2k · `high` 2k–8k · `air` 8k–16k
`rms` 时域能量 · `peak` 频谱峰值 · `flux` 频谱通量 · `beat` 自适应节拍包络 · `centroid` 频谱重心
`loudness` 当前音量在整首歌动态范围内的相对位置 · `bandBeat[4]` 四频段各自的 onset 包络

频段用快起慢落包络（attack 45ms / release 220ms，按 dt 计算，与帧率无关）；
全局节拍由低频近期均值 ×1.35 触发、170ms 冷却、160ms 衰减，不是固定阈值。
右侧面板显示十一项参数、四频段图例（圆点随 onset 脉冲）、四个通道开关与四项增益。

## 60 FPS 的做法

- 单个全屏 quad 复用；反馈通道关闭时直接跳过该 pass，少一次全屏绘制
- 轨迹几何预分配 + 有效前缀局部上传、无逐帧对象分配；每帧只做 4×可见点数的 NDC 投影
- `antialias:false`、无 depth/stencil buffer，后处理自带柔和边缘
- 帧时间 EMA 驱动三档画质自适应：>20.5ms 降档，<17.6ms 且稳定 180 帧后升档
- **软件渲染降级**：检测到 WARP / Basic Render Driver / SwiftShader / llvmpipe 或帧时间 >30ms 时
  关掉界面毛玻璃、浮层改实色。
  实测无头软件渲染从 16 FPS 回到 60 FPS / 画质高

## 已知边界

- 音频解码能力取决于 WebView2（Chromium 媒体栈）：支持 mp3 / wav / flac / m4a / aac / ogg / opus / mp4，
  **不支持 wma / ape / aiff**，扫描白名单已按此收窄，这类文件不会被扫进曲库
- 首次播放需要一次用户点击才能唤醒 AudioContext（浏览器策略）
- 目录扫描：桌面端由原生选择器授权、Rust 侧递归；浏览器端 `showDirectoryPicker` 只在 Chromium 系可用，其余走 `webkitdirectory`
- 系统媒体键：`navigator.mediaSession` 在 WebView2 里存在但**不接 Windows SMTC**，
  键盘播放键与任务栏媒体浮层不生效（要支持需在 Rust 侧实现 SMTC）
- 安装包未做代码签名，首次运行会被 SmartScreen 拦一次
- 桌面端刷新恢复曲库后不会自动载入第一首，需先在列表里点一首再按播放键
- 无 GPU 或驱动受限时 WebView2 回退到 WARP / Basic Render Driver，画质自适应会降到「低」，
  并自动关闭界面毛玻璃；不影响播放与可视化功能
