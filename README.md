<div align="center">

# 声形 SONIVUE · Sonivue Player

**本地音乐 · 四频段节奏轨迹 · Three.js + GLSL 实时可视化**

把本地音乐文件夹变成一座会随旋律折转前进的舞台：四条轨迹各自倾听一个频段的鼓点，速度跟随全曲强弱起伏。

![Version](https://img.shields.io/badge/version-1.0.1-4FD8C0?style=flat-square)
![Platform](https://img.shields.io/badge/platform-Windows-67A8F5?style=flat-square)
![Tauri](https://img.shields.io/badge/Tauri-2.9.5-24C8DB?style=flat-square)
![Three.js](https://img.shields.io/badge/Three.js-0.170.0-black?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6.3-3178C6?style=flat-square)

</div>

---

## ✨ 项目简介

Sonivue Player 是一款面向 **Windows** 的本地可视化音乐播放器，基于 **Tauri 2 + WebView2 + Rust + TypeScript + Three.js + GLSL** 构建，使用 **NSIS** 打包安装程序。

它的核心思路不是画一张传统频谱，而是把音乐拆成四个频段的性格：

- **高频 / 中频 / 中低 / 低频** 分别驱动一条独立轨迹与头点；
- 轨迹只在**自己频段的节奏瞬态（onset）** 到来时瞬时折向，安静时也有防跑飞保底；
- 播放速度由**当前音量在整首歌曲动态范围中的位置**决定：越响越快，越静越慢；
- 四个头点结伴前进，摄影机平滑跟随并动态调整视角，出画的轨迹点立即从几何中剔除。

所有音乐文件、标签、封面与曲库记录都留在本机，应用不上传音频，也不请求远端音乐服务。同一份主前端也可通过 Vite 在浏览器中运行，便于开发调试。

## 🎵 功能亮点

- **三种扫描路径**：桌面端原生目录选择器 + Rust 递归扫描；Chromium 浏览器用 File System Access API；不支持的浏览器回退目录输入框。
- **拖拽导入**：支持多个音频文件与整个文件夹；桌面端走 Tauri 原生拖放，拿到绝对路径，可流播并读取同名 `.lrc`。
- **零第三方库标签解析**：纯 TypeScript 按偏移读取文件，覆盖 ID3v2 / ID3v1、MP4 / M4A、FLAC、Ogg Vorbis / Opus、WAV 的标签与封面，含封面魔数嗅探与无封面占位图标。
- **播放与列表管理**：播放 / 暂停、进度与缓冲、音量与静音、快退快进、上下首、单曲移除与清空；封面缩略图、标题 / 艺术家 / 专辑搜索、四种排序。
- **随机、循环与持久化**：洗牌袋随机（避免短期重复）、列表循环、单曲循环、不循环；元数据与封面 Blob 存 IndexedDB，主题与显示选项存 localStorage，下次可一键恢复。
- **离线特征时间线（默认主路径）**：整曲解码后逐帧做 FFT，生成「音频参数 + 频段 onset」紧凑时间线，播放时按 `currentTime` 插值查表；离线失败或超限时自动切到 Web Audio `AnalyserNode` 三级降级链。
- **连续近景机位**：四点相对群体质心做有界弹性聚集，相机在后方、贴近、前方三机位间连续混合，并用 NDC 视锥反馈校正 FOV。
- **空间参照与后处理**：3D 星尘与跟随世界坐标的地面网格营造前行视差；默认开启 Bloom 辉光，可选屏幕余晖。
- **帧率自适应与降级**：帧时间 EMA 驱动低 / 中 / 高三档画质；识别到软件光栅或高帧耗时时关闭界面毛玻璃、改用实色面板。
- **五套主题预设**：深青舞台、午夜蓝、暖铜、森绿、纸白，支持自定义强调色，并同步下发到轨迹、头点、星尘、网格与背景的着色器 uniforms。
- **两套可视化场景（可切换）**：默认「四频段轨迹」；另一套「浮空柱跳跃」里，一个发光球在程序化延伸的浮空柱之间跳跃——节拍倒排起跳时机使落地压在拍上，低频经阻尼弹簧塑造柱高，全曲相对音量决定起跳力度，高频驱动粒子。设置页切换或按 `V`，选择随选项持久化。
- **同步歌词层**：屏幕空间 DOM 叠加层（不进 WebGL），支持行级高亮与逐字；优先取音频同目录同名 `.lrc`，否则退回标签内嵌歌词；可开关、做 ±2 秒时间偏移、按 80%–200% 调节字号。
- **全屏与低配置兜底**：桌面端走 Win32 无边框沉浸全屏，全屏隐藏两侧栏、静止 3.2 秒淡出控制浮层；WebGL 初始化失败时主界面自动降级为纯音乐播放器。

## 🚀 快速开始

### 环境要求

| 依赖 | 要求 |
|---|---|
| 操作系统 | Windows 10 / 11 |
| Node.js 与 npm | Node `^18.0.0 \|\| >=20.0.0`（推荐 20 或 22 LTS） |
| Rust 工具链 | `stable-x86_64-pc-windows-msvc`（MSRV 见 `src-tauri/Cargo.toml`） |
| C++ 生成工具 | Visual Studio 2022 Build Tools，勾选 **「使用 C++ 的桌面开发」** |
| WebView2 Runtime | Windows 11 通常内置；缺失时 NSIS 安装包会在线引导安装 |

> 首次 `npm install`、Cargo 拉取 crates 或 Tauri 下载 NSIS 组件需要网络；不要跨平台复制其他系统生成的 `node_modules`。

### 安装与启动

```bash
npm ci              # 严格按 package-lock.json 安装（也可用 npm install）
npm run tauri dev   # 桌面开发：自动起 Vite、编译 Rust debug 并打开窗口
npm run dev         # 仅浏览器调试前端 http://127.0.0.1:5173
```

`npm run build` 执行 `tsc --noEmit && vite build`，生成三入口生产前端到 `dist/`；`npm run preview` 用于预览该产物。

### 构建 Windows 安装包

```bash
npm run tauri build
```

依次完成类型检查与前端构建、Rust release 编译、NSIS 打包，预期产物：

```text
src-tauri/target/release/sonivue-player.exe                            # 可直接运行的程序
src-tauri/target/release/bundle/nsis/Sonivue Player_1.0.1_x64-setup.exe  # NSIS 安装包
```

### 调试入口

- `http://127.0.0.1:5173/engine.html`：纯视觉引擎调试页，使用实时分析链，带参数面板与简化播放列表。
- `http://127.0.0.1:5173/prototype.html`：早期 Canvas 2D 单文件原型，仅历史保留。

开发模式下控制台暴露 `window.__sonivue` 便于读取渲染器与诊断状态；URL 加上 `?capture=1` 可让 WebGL 保留绘制缓冲，便于无头截图取证。

## 🕹️ 使用方法与快捷键

1. 打开应用后点击 **「扫描文件夹」** 选择本地音乐目录，或点击 **「选择文件」**、直接把音频 / 文件夹拖进窗口。
2. 首次导入会自动载入第一首（不自动播放），点击列表曲目或按空格开始播放。
3. 未缓存的曲目首次播放前会做整曲离线特征分析，期间播放按钮暂时禁用，**分析完成后自动开始播放**。
4. 顶栏齿轮可切换主题与强调色、选择可视化模式、开关七项显示内容（曲库侧栏、引擎状态栏、歌曲信息与封面、四频段图例、歌词、主题色同步、自绘指针），并调整歌词时间偏移与字号；点全屏按钮或按 `F` 进入舞台。
5. 设置页的「全屏与窗口」可开启 **「关闭窗口时最小化到系统托盘」**：开启后点关闭不会退出，音乐与系统媒体控制继续可用，退出请用托盘图标右键「退出」，左键单击托盘图标可唤回窗口。应用为单实例，重复启动只会唤起已有窗口。

| 按键 | 功能 |
|---|---|
| `Space` | 播放 / 暂停（分析期间按下会记为分析完成后自动播放） |
| `←` / `→` | 快退 / 快进 5 秒 |
| `↑` / `↓` | 音量减小 / 增大（每次 0.05） |
| `F` | 进入 / 退出全屏 |
| `V` | 切换可视化（四频段轨迹 / 浮空柱跳跃） |
| `S` | 开启 / 关闭随机播放 |
| `L` | 切换循环模式（列表循环 → 单曲循环 → 不循环） |
| `M` / `K` | 静音切换 |
| `Esc` | 在设置/关于页返回舞台；沉浸态不退出全屏 |

> 焦点位于输入框、搜索框或下拉框时，除 `Esc` 外的快捷键不会触发。

## 🧠 架构速览

桌面端把「播放字节流」与「特征分析数据」分成两条独立通道，避免实时分析图接管播放时钟造成变速、卡顿或换歌无声：

```mermaid
flowchart LR
  F["本地音频文件"] -->|Rust 扫描 / asset 协议| FILE["JS File 对象"]
  F -->|media_url 注册路径| HTTP["本地回环 HTTP Range 服务"]
  HTTP --> AUDIO["HTMLAudioElement 原生解码与外放"]
  FILE -.->|地址不可用时回退| BLOB["blob: URL"] --> AUDIO
  FILE -->|decodeAudioData| PCM["离线 PCM"] --> FFT["逐帧 FFT 特征时间线"]
  FFT --> SAMPLE["按 currentTime 插值查表"]
  AUDIO -->|currentTime| SAMPLE
  AUDIO -->|仅离线分析失败时| LIVE["实时 AnalyserNode 兜底"] --> MP["MusicParams"]
  SAMPLE --> MP --> ENGINE["VisualEngine<br/>Trail + Camera + SpaceField"]
  ENGINE --> POST["PostChain 后处理"] --> GPU["WebGL 画面"]
```

四条轨迹固定绑定 `high / mid / lowMid / bass` 四个频段，各自只响应本频段的 onset；速度由全曲动态范围中的响度位置决定，频带能量只影响亮度与脉冲。有界聚集与机位跟随保证四个头点始终留在画面内。

浮空柱跳跃模式走另一套场景与相机：柱子沿程序化缓弯路径排布在 32 槽环形缓冲里，角色永远跳向下一根柱中心；跳跃时刻按「下一拍 − 蓄力 − 腾空」倒排（腾空时长由拍间隔决定，慢歌更久），因此落地压在拍上而不是听到拍子才起跳。有离线时间线时直接用未来 2 秒的真实拍点；只有实时分析链时改用 onset 上升沿测得的间隔预测下一拍。两套场景共用同一份音频特征与渲染宿主（画质档位、后处理、主题调色板），但各自的深度与混合假设独立。

## 📁 项目结构

```text
├── index.html                   播放器主入口（含图标 sprite）
├── engine.html / prototype.html 视觉引擎调试页 / Canvas 2D 原型
├── src/
│   ├── app/                     主界面装配、播放、扫描、标签、存储、主题、桥接
│   ├── audio/                   时间线、特征提取、实时分析链
│   ├── engine/                  Three.js 场景与 GLSL
│   │   └── modes/               可视化模式：宿主契约 / 轨迹 / 浮空柱跳跃
│   └── main.ts                  engine.html 调试页脚本
└── src-tauri/                   Rust 桌面外壳
    ├── src/lib.rs               扫描、读文本、回环流服务、沉浸全屏、托盘与单实例
    ├── tauri.conf.json          窗口、CSP、asset scope、NSIS
    ├── capabilities/            主窗口权限声明
    └── icons/                   Windows 图标资源
```

**核心依赖**：Tauri 2.9.5（含 dialog、opener、single-instance 插件）、Three.js 0.170.0、TypeScript 5.6.3、Vite 5.4.11、serde；界面为原生 HTML/CSS，图标取自 Phosphor Icons（MIT），以 `<symbol>` 内联于 `index.html`。不使用 React、Electron、PixiJS、FFmpeg/TagLib 绑定、AudioWorklet 或 Web Worker。

## 🔒 本地优先与已知限制

- **数据不出本机**：不包含上传音乐或调用远端曲库服务的代码；主题与曲库写入 WebView2 自身的 IndexedDB / localStorage，不建立外部账号体系。
- **播放只走回环地址**：进程内媒体流服务仅绑定 `127.0.0.1` 临时端口，URL 含进程级 token 与内部文件编号，支持 HTTP `Range` 按需读取。
- **文件访问受控**：`asset:` 协议读取受静态 scope（Home、音乐、桌面、文档、下载）与扫描时动态授权目录的共同限制；旁挂 `.lrc` 走独立的 `read_text_file` 命令，仅接受 `.lrc` / `.txt` 且上限 512 KB。
- **平台与格式边界**：仅配置 Windows + NSIS 打包；扫描白名单为 `mp3 / wav / flac / m4a / aac / ogg / opus / mp4`，不提供转码，以 `audio/` 开头的其他文件能否播放取决于本机 WebView2 解码器。
- **影响使用的已知边界**：
  - 首次播放未缓存的曲目需等待整曲离线分析，之后才自动开始有声播放。
  - 位于 Home / 音乐 / 桌面 / 文档 / 下载之外的目录，重启后若恢复播放失败，请重新点「扫描文件夹」选一次原目录以刷新授权。
  - 拖放与浏览器端「选择文件」的曲目不记录持久路径，刷新后只恢复元数据与封面，需重新导入才能播放。
  - 应用启动后默认显示空曲库，需手动点击左下角「恢复上次曲库」。
  - 系统媒体控制（封面、曲目、上一首/播放/暂停/下一首）由 WebView2 内置的 Media Session 提供，Rust 侧没有自研 SMTC 桥；文件关联与窗口位置记忆尚未实现。
  - NSIS 安装包未做代码签名，SmartScreen 可能提示未知发布者。

---

## 👥 贡献者名单 (Contributors)

我们感谢所有为这个项目做出贡献的人！

<a href="https://github.com/sherkent/Sonivue-Player/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=sherkent/Sonivue-Player" />
</a>

<p align="center">
  <sub>GitHub</sub>
</p>

---

## 致谢（Acknowledgments）

感谢以下用户为项目提供建议、反馈和支持：

<table>
  <tr>
    <td align="center">
      <a href="https://github.com/Night-Snow">
        <img src="https://github.com/Night-Snow.png" width="80" alt="Night-Snow"/>
        <br />
        <sub><b>Night-Snow</b></sub>
      </a>
      <br />
      💡 Ideas & Suggestions
    </td>
  </tr>
</table>

---

## 🤝 二次开发提示

- 四频段顺序 `high / mid / lowMid / bass` 在 `src/engine/types.ts`、`src/audio/features.ts`、`src/engine/TrailStream.ts` 之间是固定契约，调整时不要改变顺序映射。
- 扫描上限（3000 首、8 层深度）与扩展名白名单在前端 `src/app/scanner.ts` 与 `src-tauri/src/lib.rs` 各有一份，修改时需两边同步。
- Rust 自定义命令共 6 个：`scan_music_dir`、`scan_audio_paths`、`read_text_file`、`set_close_to_tray`、`media_url`、`set_immersive_window`；前四个的权限由 `src-tauri/build.rs` 自动生成，后两个定义在 `src-tauri/permissions/*.toml`。新增 IPC 命令须同步权限文件并挂进主窗口 capability。
- 托盘与单实例都在 Rust 侧完成：`tauri-plugin-single-instance` 必须注册在其他插件之前；关闭到托盘由 `CloseRequested` 拦截 + `apply_immersive(false)` 还原窗口样式后 `hide()` 实现，退出走托盘菜单的 `app.exit(0)`（绕过拦截）。
- `src/engine/` 只消费 `MusicParams` 与 `EngineSettings`，不反向依赖 `src/app/`；替换播放后端只需每帧提供符合契约的 `MusicParams`。

## 📄 License

本项目以 **Apache License 2.0** 发布，完整文本见根目录 [`LICENSE`](LICENSE)，版权归 © 2026 VeilCode。

可自由使用、修改、分发，**包括商用和闭源二次开发**；需保留版权、许可与 NOTICE 声明，并在修改过的文件中说明改动。第三方依赖各自遵循自己的许可证（Three.js 与 Phosphor Icons 为 MIT、Tauri 为 Apache-2.0/MIT 双许可），均与 Apache-2.0 兼容。
