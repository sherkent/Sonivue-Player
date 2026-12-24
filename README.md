<div align="center">

# 声线 WAVELINE · WaveLine Player

**本地音乐 · 四频段节奏轨迹 · Three.js + GLSL 实时可视化**

把本地音乐文件夹变成一座会随旋律折转前进的舞台：四条轨迹各自倾听一个频段的鼓点，速度跟随全曲强弱起伏，近景摄影机在轨迹后方、贴近与前方之间平滑游走。

![Version](https://img.shields.io/badge/version-0.5.1-4FD8C0?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows-67A8F5?style=flat-square)
![Tauri](https://img.shields.io/badge/Tauri-2.9.5-24C8DB?style=flat-square)
![Three.js](https://img.shields.io/badge/Three.js-0.170.0-black?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6.3-3178C6?style=flat-square)

</div>

---

## ✨ 项目简介

WaveLine Player 是一款面向 **Windows** 的本地可视化音乐播放器，基于 **Tauri 2 + WebView2 + Rust + TypeScript + Three.js + GLSL** 构建，使用 **NSIS** 打包安装程序。

它的核心思路不是画一张传统频谱，而是把音乐拆成四个频段的性格：

- **高频 / 中频 / 中低 / 低频** 分别驱动一条独立轨迹与头点；
- 轨迹只在 **自己频段的节奏瞬态（onset）** 到来时瞬时折向，安静时也有防跑飞保底；
- 播放速度由 **当前音量在整首歌曲动态范围中的位置** 决定：越响越快，越静越慢；
- 四个头点结伴前进，摄影机平滑跟随并动态调整视角，让四点尽量完整留在画面内；
- 出画的轨迹点立即从视野几何中剔除，不在世界里无限堆积。

所有音乐文件、标签、封面与曲库记录都留在本机。应用代码不上传音频，也不请求远端音乐服务。

> 同一份主前端也可以在普通浏览器中通过 Vite 直接运行，方便开发调试；另附纯视觉引擎调试页和早期 Canvas 2D 原型两个入口。

---

## 🎵 功能亮点

### 本地曲库与播放

- **三种扫描路径**：桌面端使用原生目录选择器 + Rust 递归扫描；Chromium 浏览器使用 File System Access API；不支持的浏览器自动退回目录输入框。
- **拖拽导入**：支持拖入多个音频文件，也支持拖入整个文件夹；桌面端走 Tauri 原生拖放（拿到绝对路径，可流播并读取同名 `.lrc`），浏览器端通过目录 entry 递归展开。
- **零第三方库解析标签与封面**：纯 TypeScript 按偏移读取文件，支持：
  - ID3v2.2 / 2.3 / 2.4、ID3v1
  - MP4 / M4A（`moov` / `ilst`）
  - FLAC（`STREAMINFO`、Vorbis Comment、`PICTURE`）
  - Ogg Vorbis / Opus 注释
  - WAV（`fmt`、`data`、`LIST INFO`）
  - JPEG / PNG / GIF / BMP / WEBP 封面魔数嗅探；无封面时显示占位图标。
- **完整播放控制**：播放/暂停、进度与缓冲显示、音量与静音、快退快进、上一首/下一首、单曲移除、清空曲库。
- **播放列表管理**：封面缩略图、歌曲元信息卡片、标题/艺术家/专辑搜索，以及默认顺序、标题、艺术家、时长四种排序。
- **随机与循环**：洗牌袋随机播放（避免短期重复）、列表循环、单曲循环、不循环。
- **曲库持久化**：元数据、封面 Blob 和目录信息保存在 IndexedDB；主题与界面显示选项保存在 localStorage，下次打开可一键恢复。

### 声音驱动的视觉引擎

- **离线特征时间线（默认主路径）**：整曲解码后以 60Hz 逐帧做 2048 点 FFT，生成 `11 个音频参数 + 4 个频段 onset` 的紧凑时间线（15 字节/帧），播放时按音频 `currentTime` 线性插值查表。
- **实时分析兜底**：离线解码失败或触发限制时，自动切换到 Web Audio `AnalyserNode` 实时分析链（`captureStream` → 隐藏探针元素 → 接管元素三级降级）。
- **有界聚集与连续近景机位**：四点相对群体质心做弹性有界约束；相机在后方、贴近、前方三种机位间连续混合，配合速度前馈、位移限幅和 NDC 视锥反馈自动校正 FOV。
- **3D 空间参照**：相机周围周期平铺的 3D 星尘与跟随世界坐标的地面网格，营造持续前行的视差感。
- **后处理辉光**：默认开启 Bloom（亮部提取 + 半分辨率双向高斯模糊 + 色调映射合成）；可选屏幕余晖（feedback ping-pong 反馈）。
- **帧率自适应与软件渲染降级**：帧时间 EMA 驱动低/中/高三档画质调节；检测到 WARP、Basic Render Driver、SwiftShader、llvmpipe 等软件光栅或高帧耗时，会自动关闭界面毛玻璃、改用实色面板。

### 界面与体验

- **五套主题预设**：深青舞台、午夜蓝、暖铜、森绿、纸白界面，支持自定义强调色；主题色同步下发到轨迹、头点、星尘、网格与背景光晕的着色器 uniforms。
- **同步歌词层**：屏幕空间 DOM 叠加层（不进 WebGL），支持行级高亮与逐字（增强型 A2 `<ts>` 词块与内联逐字）；歌词优先取音频同目录的同名 `.lrc`，没有则退回标签内嵌歌词（ID3 `USLT`/`SYLT`、Vorbis `LYRICS`、MP4 `©lyr`）；设置里可开关歌词层、做 ±2 秒时间偏移微调，并调节歌词字号（80%–200%）。
- **窗口级全屏与沉浸模式**：桌面端优先调用 Tauri 窗口全屏（覆盖系统标题栏），失败回退 HTML Fullscreen；全屏隐藏两侧栏，静止 3.2 秒后淡出控制浮层。
- **低配置/无独显友好**：WebGL 初始化失败时主界面自动降级为可用的纯音乐播放器。

---

## 🚀 快速开始

### 环境要求

构建 Windows 桌面版建议准备：

| 依赖 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| Node.js 与 npm | Vite 5.4.11 要求 Node `^18.0.0 \|\| >=20.0.0`（推荐 Node 20 或 22 LTS），npm 需支持 lockfileVersion 3 |
| Rust 工具链 | Rust ≥ `1.77.2`，推荐 `stable-x86_64-pc-windows-msvc`（MSRV 见 `src-tauri/Cargo.toml`） |
| C++ 生成工具 | Visual Studio 2022 Build Tools，勾选 **「使用 C++ 的桌面开发」**（含 MSVC 链接器与 Windows 10/11 SDK） |
| WebView2 Runtime | 桌面运行所需。Windows 11 通常已内置；缺失时 NSIS 安装包会通过在线 bootstrapper 静默引导安装 |

> 提示：首次执行 `npm install`、Cargo 拉取 crates 或 Tauri 下载 NSIS 打包组件时需要网络。请不要跨平台复制其他操作系统生成的 `node_modules`，原生 CLI 包和脚本会不匹配。

### 安装依赖与启动

在项目根目录执行：

```bash
# 推荐：严格按 package-lock.json 安装（也可使用 npm install）
npm ci
```

启动桌面开发模式（自动启动 Vite、编译 Rust debug 版本并打开窗口）：

```bash
npm run tauri dev
```

仅在浏览器中调试前端（`http://127.0.0.1:5173`）：

```bash
npm run dev
```

### 构建 Windows 安装包

```bash
npm run tauri build
```

`npm run tauri build` 会先运行 `tsc --noEmit && vite build` 做类型检查与前端构建，再编译 Rust release 并生成 NSIS 安装包。预期产物位置：

```text
src-tauri/target/release/waveline-player.exe                         # 可直接运行的 release 程序
src-tauri/target/release/bundle/nsis/WaveLine Player_0.5.1_x64-setup.exe  # NSIS 安装包
```

### 前端脚本一览

| 命令 | 作用 |
|---|---|
| `npm run dev` | 启动 Vite 开发服务器（固定 `127.0.0.1:5173`），浏览器直接调试 |
| `npm run build` | 执行 `tsc --noEmit && vite build`，生成三入口生产前端到 `dist/` |
| `npm run preview` | 预览已构建的 `dist/` 前端产物 |
| `npm run tauri dev` | 启动 Tauri 桌面开发窗口 |
| `npm run tauri build` | 构建 release 可执行文件与 NSIS 安装包（默认仅 `nsis`） |

### 调试入口

| 地址 | 用途 |
|---|---|
| `http://127.0.0.1:5173/` | 完整播放器主界面 |
| `http://127.0.0.1:5173/engine.html` | 纯视觉引擎调试页：直接使用实时 `AnalyserNode` 分析链，带参数面板与简化播放列表 |
| `http://127.0.0.1:5173/prototype.html` | 早期 Canvas 2D 单文件原型：波形线、频谱柱与低频扩散环 |

开发模式下，主页面和调试页还会在浏览器控制台暴露 `window.__waveline`，便于读取渲染器、参数和诊断状态；给页面 URL 加上 `capture` 查询参数（如 `?capture=1`）可让 WebGL 保留绘制缓冲，便于无头截图取证。

---

## 🕹️ 使用方法与快捷键

1. 打开应用后点击 **「扫描文件夹」** 选择本地音乐目录，或者点击 **「选择文件」**、直接把音频/文件夹拖进窗口。
2. 首次导入后应用会自动载入曲库第一首（不会自动播放）。点击列表曲目或按空格开始播放。
3. 第一次播放某首未缓存的歌曲前会先进行整曲离线特征分析，期间播放按钮会暂时禁用，**分析完成后会自动开始播放**；已分析过的曲目随后可直接播放。
4. 点击顶栏齿轮图标可切换主题、自定义强调色，或开关七项显示内容（曲库侧栏、引擎状态栏、歌曲信息与封面、四频段图例、歌词、主题色同步、自绘指针），并可拖动「歌词时间偏移」滑杆做 ±2 秒微调、拖动「歌词字号」滑杆在 80%–200% 之间缩放歌词；点击全屏按钮或按 `F` 进入沉浸式舞台。

### 主播放器快捷键

| 按键 | 功能 |
|---|---|
| `Space` | 播放 / 暂停（分析期间按下会记录为分析完成后自动播放） |
| `←` / `→` | 快退 / 快进 5 秒 |
| `↑` / `↓` | 音量减小 / 增大（每次 0.05） |
| `F` | 进入 / 退出全屏 |
| `S` | 开启 / 关闭随机播放 |
| `L` | 切换循环模式（列表循环 → 单曲循环 → 不循环） |
| `M` / `K` | 静音切换 |
| `Esc` | 关闭主题与显示设置抽屉 |

> 焦点位于输入框、搜索框或下拉框时，除 `Esc` 外的快捷键不会触发，避免误操作。

---

## 🧠 视觉与音频架构

### 播放、分析与渲染如何解耦

桌面端把“播放字节流”和“特征分析数据”分成两条独立通道，避免实时分析图接管播放时钟造成变速、卡顿或换歌无声：

```mermaid
flowchart LR
  F["本地音频文件"] -->|Rust 扫描 / asset 协议读取| FILE["JS File 对象"]
  F -->|media_url 注册路径| HTTP["本地回环 HTTP Range 服务<br/>127.0.0.1 随机端口"]
  HTTP -->|音频流地址| AUDIO["HTMLAudioElement<br/>原生媒体栈解码与外放"]
  FILE -.->|"HTTP 地址不可用时回退"| BLOB["blob: URL"] --> AUDIO

  FILE -->|arrayBuffer + decodeAudioData| PCM["离线 PCM 解码"]
  PCM --> FFT["60Hz 逐帧 FFT + 11参数 / 4频段 onset"]
  FFT --> TL["量化特征时间线 Timeline"]
  AUDIO --> CT["audio.currentTime"]
  TL --> SAMPLE["sampleTimeline 线性插值"]
  CT --> SAMPLE

  AUDIO -->|仅离线分析失败时| LIVE["AudioEngine 实时 AnalyserNode 兜底"] --> MP["MusicParams"]
  SAMPLE --> MP
  MP --> ENGINE["VisualEngine<br/>TrailStream + CameraRig + SpaceField"]
  ENGINE --> POST["PostChain：Feedback / Bloom / 合成"] --> GPU["WebGL 画面"]
```

### 四频段与四条轨迹

| 流编号 | 绑定频段 | 频率范围 | 折角弧度基础区间 | 色阶位置 |
|---|---|---|---|---|
| 0 | `high` 高频 | 2,000–8,000 Hz | `0.70–1.35` rad | 深青 `#4FD8C0` |
| 1 | `mid` 中频 | 500–2,000 Hz | `0.90–1.70` rad | 浅青绿 `#7FCFB0` |
| 2 | `lowMid` 中低频 | 160–500 Hz | `1.10–2.05` rad | 米黄 `#C7B778` |
| 3 | `bass` 低频 | 20–160 Hz | `1.30–2.45` rad | 暖铜 `#E8A85C` |

- **何时转向**：提取每个频带内的峰值做短时基线与帧间抬升检测，生成带冷却与重新武装机制的 `bandBeat` 包络；轨迹只认自己频段 onset 的上升沿，超过 1.6 秒未转向则保底折向一次。转向是瞬时赋值，不插值、不拉直折角。
- **移动多快**：速度公式为 `4.6 × (0.18 + loudness × 2.15) × 流步速系数`。`loudness` 来自全曲非静音 RMS 的 10%/90% 分位区间，因此副歌响度位置决定速度，而频带能量只影响亮度与脉冲。
- **为什么不跑出画面**：四点相对群体质心超出 2.0 半径的部分只保留 15% 弹性；相机按四头质心和群体速度平滑跟随；每帧检查四点最大 NDC，需要时平滑放宽 FOV（46°–72°）。

### 软件分层

```mermaid
flowchart TB
  subgraph UI["界面层（WebView2 / 浏览器）"]
    HTML["index.html + src/app/main.ts + app.css"]
  end
  subgraph APP["业务层（src/app）"]
    P["Player.ts 播放与曲库状态"]
    SC["scanner.ts 扫描归一化"]
    M["metadata.ts 标签/封面解析"]
    ST["store.ts IndexedDB / localStorage"]
    TH["theme.ts 主题与调色板"]
    N["native.ts Tauri 桥接"]
  end
  subgraph AU["音频特征层（src/audio）"]
    T["timeline.ts 离线 FFT 时间线"]
    F["features.ts 参数与 onset 算法"]
    A["AudioEngine.ts 实时兜底链"]
  end
  subgraph EN["可视化引擎（src/engine）"]
    V["VisualEngine.ts 渲染编排与画质"]
    TR["TrailStream.ts 轨迹模拟与裁剪"]
    C["CameraRig.ts 连续相机"]
    S["SpaceField.ts 星尘与网格"]
    PC["PostChain.ts 后处理"]
  end
  subgraph RS["Rust 桌面外壳（src-tauri）"]
    R["lib.rs：scan_music_dir / scan_audio_paths / read_text_file / media_url / HTTP 流服务"]
  end

  HTML --> APP
  P --> T & A
  T & A --> F
  HTML --> V
  V --> TR & C & S & PC
  SC --> N
  P --> M & N
  N -->|IPC invoke / asset fetch / localhost HTTP| R
```

---

## 📁 项目结构

```text
├── index.html                  完整播放器主入口
├── engine.html                 视觉引擎调试页入口
├── prototype.html              早期 Canvas 2D 单文件原型
├── package.json / vite.config.ts / tsconfig.json
├── src/
│   ├── app/                    主界面装配、播放状态、扫描、标签解析、存储、主题与 Tauri 桥接
│   │   ├── main.ts             UI 装配、事件绑定、全屏与 rAF 主循环
│   │   ├── Player.ts           播放列表、切歌、离线分析调度、Media Session
│   │   ├── scanner.ts          桌面/浏览器/拖放扫描归一化
│   │   ├── metadata.ts         零依赖标签与封面解析
│   │   ├── lyrics.ts           LRC 解析（行级 / 逐字）与歌词来源
│   │   ├── native.ts           Tauri 动态桥接（IPC、asset 读文件）
│   │   ├── store.ts            IndexedDB 曲库与 localStorage 设置
│   │   └── theme.ts            主题预设、CSS 变量与 shader 调色板
│   ├── audio/                  离线时间线、特征提取、实时分析兜底
│   │   ├── timeline.ts         自实现 radix-2 FFT 与 60Hz 时间线
│   │   ├── features.ts         11 个参数与 4 个频段 onset 算法
│   │   └── AudioEngine.ts      capture / probe / element 实时分析链
│   ├── engine/                 Three.js 场景、轨迹、相机、空间层、后处理与 14 份 GLSL
│   └── main.ts                 engine.html 调试页脚本
└── src-tauri/                  Rust 桌面外壳与 Tauri 配置
    ├── src/lib.rs              scan_music_dir、scan_audio_paths、read_text_file、media_url、本地 HTTP Range 服务与启动逻辑
    ├── tauri.conf.json         窗口、CSP、asset scope、NSIS 与 WebView2 安装配置
    ├── capabilities/           主窗口权限声明
    └── icons/                  Windows 多尺寸 icon.ico 与 PNG 资源
```

### 核心开源依赖

- **桌面与系统**：Tauri `2.9.5`（`protocol-asset`）、Tauri CLI `2.9.5`、`tauri-plugin-dialog` `2.4.2`（Rust/JS 均锁定对应版本）、WebView2、NSIS。
- **前端与渲染**：Three.js `0.170.0`、TypeScript `5.6.3`、Vite `5.4.11`；原生 HTML/CSS；UI 图标路径数据来自 Phosphor Icons（MIT，仅以 `<symbol>` 形式内联在 `index.html`，不是 npm 依赖）。
- **序列化与存储**：`serde` / `serde_json`（Rust）、浏览器原生 IndexedDB 与 localStorage。
- 不使用 React、PixiJS、Electron、FFmpeg/TagLib 第三方绑定、AudioWorklet 或 Web Worker。

---

## 🔒 隐私与安全设计

- **音频不离开本机**：应用不包含上传音乐或调用远端曲库服务的代码。
- **桌面播放只走回环地址**：进程内媒体流服务仅绑定 `127.0.0.1` 临时端口，URL 包含进程级 token 和内部文件编号，支持 HTTP `Range` 按需读取。
- **文件读取有范围约束**：前端通过 Tauri `asset:` 协议读取文件，范围受静态 scope（Home、音乐、桌面、文档、下载目录）加上用户扫描时动态授权目录的共同控制。旁挂 `.lrc` 走单独的 `read_text_file` 命令，只接受 `.lrc` / `.txt` 且上限 512 KB，刻意不受 asset scope 约束（scope 在恢复曲库后已失效，否则歌词会静默读不到）。
- **前端权限与 CSP**：主窗口只授予必要的 capability（核心能力、窗口全屏、目录打开对话框和 5 个自定义命令权限，共 16 条权限项），并配置了限制外部连接与资源来源的 Content Security Policy。
- **渲染与存储本地化**：主题和曲库数据写入 WebView2 自身的 IndexedDB / localStorage，不建立外部账号系统。

---

## ⚠️ 已知限制与使用须知

在把项目分享给用户前，建议了解以下边界（均来自当前代码实现）：

1. **平台与格式边界**
   - 当前只配置并支持 Windows + NSIS 打包（早期 Linux RPM 版本已作为历史形态结束）。浏览器模式可用于调试，但目录扫描能力取决于浏览器。
   - 目录扫描白名单为 `mp3 / wav / flac / m4a / aac / ogg / opus / mp4` 共 8 种扩展名，不提供 `wma / ape / aiff` 转码。文件选择或拖放时，MIME 以 `audio/` 开头的其他音频也可能进入列表，能否播放最终取决于目标机器上的 WebView2 媒体解码器。
2. **首次播放离线分析**
   - 未缓存的曲目需要先做整曲离线分析再自动开始有声播放（短曲很快，长无损曲会稍慢）；分析期间界面与轨迹动画仍可正常交互。
   - 超过 15 分钟的曲目设计上会转入实时分析，但预检查依赖解析出的曲目时长；部分 MP3/Ogg 首次载入时标签阶段尚未算出时长，超长保护可能延后，极长曲目会占用较多内存。
   - 暂停音乐时特征采样位置会停住，但视觉模拟不会完全静止——轨迹和镜头仍会按当前参数继续缓缓运动。
3. **曲库恢复的适用范围**
   - 通过 **「扫描文件夹」** 加入的曲目记录了绝对路径（或浏览器文件句柄），恢复后通常可以再次播放；其中位于 Home/音乐/桌面/文档/下载之外磁盘目录的曲目，**重启应用后如恢复播放失败，请重新点击「扫描文件夹」选择一次原目录**以刷新本进程的文件访问授权。
   - 桌面端 **拖放** 走 Tauri 原生拖放，拿到的是绝对路径，因此可以走本地回环流播放，也能读到音频同目录的同名 `.lrc`；但该路径不入库，刷新后点「恢复上次曲库」只恢复列表元数据与封面，需要重新拖入才能播放。
   - 浏览器端的 **「选择文件」**、拖放与非 `showDirectoryPicker` 目录兜底仍只有文件句柄语义，没有持久化路径，刷新后同样只恢复元数据与封面，需要重新导入文件才能播放。
   - 应用启动后默认显示空曲库，需要手动点击左下角 **「恢复上次曲库」**。
4. **系统级集成与安装**
   - 播放器使用标准 Web Media Session API；Windows 原生 SMTC（系统媒体浮层/部分硬件媒体键）尚未做 Rust 原生桥接，文件关联、单实例与窗口位置记忆也尚未实现。
   - NSIS 安装包目前未做代码签名，Windows SmartScreen 可能显示未知发布者提示。
   - 目标电脑缺少 WebView2 Runtime 时，安装包会在安装过程中联网下载安装引导组件。

---

## 🤝 参与开发与二次开发提示

- 四个频段顺序在 `src/engine/types.ts`（`STREAM_BANDS`）、`src/audio/features.ts` 和 `src/engine/TrailStream.ts` 之间是固定契约：`high / mid / lowMid / bass`，调整时不要改变顺序映射。
- 扫描上限（3000 首、8 层深度）和扩展名白名单在前端 `src/app/scanner.ts` 与 Rust `src-tauri/src/lib.rs` 各有一份常量，修改时需要两边同步。
- Rust 自定义命令共 5 个：`scan_music_dir(path)`（目录递归扫描，返回音频路径列表）、`scan_audio_paths(paths)`（拖放路径列表，目录递归、单文件按白名单过滤）、`read_text_file(path)`（按绝对路径读 `.lrc` / `.txt` 文本，上限 512 KB，返回文本）、`media_url(path)`（注册路径并返回本地回环播放地址）、`set_immersive_window(on)`（切换 Win32 无边框沉浸全屏）。其中 `scan_music_dir`、`scan_audio_paths`、`read_text_file` 的权限由 `src-tauri/build.rs` 的 `AppManifest::commands` 自动生成；`media_url`、`set_immersive_window` 的权限定义在 `src-tauri/permissions/*.toml`。若新增 IPC 命令，请同步配置权限文件并放入主窗口 capability。
- `src/engine/` 只消费 `MusicParams` 和 `EngineSettings`，不反向依赖 `src/app/`。如果想替换播放后端或接入其他音源，只需保证每帧提供符合契约的 `MusicParams` 给 `VisualEngine.render()`。

---

## 📄 License

本项目以 **Apache License 2.0** 发布，完整文本见根目录 [`LICENSE`](LICENSE)，版权归 © 2026 VeilCode。

你可以自由使用、修改、分发本项目，**包括商用和闭源二次开发**；需要遵守的义务是：保留版权、许可与 NOTICE 声明，并在修改过的文件中说明改动；同时获得贡献者的显式专利授权，软件按“现状”提供、不附带担保。

第三方依赖各自遵循自己的许可证（如 Three.js 为 MIT、Phosphor Icons 为 MIT、Tauri 为 Apache-2.0/MIT 双许可），均与 Apache-2.0 兼容；分发二进制时建议一并附上依赖许可证清单。
