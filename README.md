# VideoGrab

轻量、零卡顿、纯本地运行的 Chrome Manifest V3 视频 / 音频 / 字幕下载扩展。

> **无录制臃肿模块 · 无统计上报 · 无云端依赖 · 对普通网页零脚本注入**

---

## 核心特性

- **极速零卡顿架构**
  - 不向 `<all_urls>` 注入臃肿内容脚本；仅在已适配的视频平台按域名加载极简（2–12 KB）适配器，日常浏览零性能损耗。
  - **双引擎无损合流**：
    - **MP4（H.264 / AV1 / HEVC）+ AAC**：内置纯 JS 零拷贝 ISOBMFF 合流器（`lib/mp4merge.js`），毫秒级合并，**不启动 WASM**。
    - **WebM（VP9）+ Opus / 跨封装 / 音频转 MP3**：按需懒加载单线程 FFmpeg WASM Worker，平时 0 内存占用，空闲 60 秒自动销毁释放内存。
- **全网通用嗅探 + 主流平台专项适配**
  - 通用支持：MP4 / WebM / MOV / M4S、HLS（`.m3u8` + AES-128 解密 + TS 无损转 MP4）、DASH（`.mpd`）、防盗链 Referer 自动回退、大文件并发 Range 提速。
  - 模块化平台适配（`sites/` 与 `yt-hook.js`）：**YouTube**（4K AV1/VP9 全清晰度 + 多语种/自动字幕）、**Bilibili**（全清晰度封面 + 一键合流 + 字幕）、**抖音 / TikTok**（去特效碎片、1 视频 1 最佳 H264、封面与「当前播放」自动置顶）、**Instagram / Facebook / X(Twitter) / Vimeo / Dailymotion / Twitch / SoundCloud / Naver**。
- **全平台首帧/封面预览与清晰交互**
  - 弹窗列表按分辨率高→低排列并显式标注像素分辨率（如 `3840×2160`、`1920×1080`）、封面缩略图与时长，支持点击缩略图放大预览。
  - 任务区置顶展示百分比、实时网速、当前阶段，支持**真暂停 / 断点续传 / 失败重试**。
- **全网字幕抓取 & 自动转 SRT**
  - 自动捕获 `.vtt` / `.srt` / `.ass` / HLS 字幕轨 / YouTube 官方与自动字幕 / B站 JSON 字幕 / 网页 `<track>`，一键导出标准 UTF-8 `.srt`。

---

## 安装使用

### 方式一：直接下载预打包 ZIP（推荐）

1. 前往本仓库右侧 **[Releases](../../releases)** 下载最新的 `VideoGrab-v*.zip` 并解压。
2. 打开 Chrome 地址栏输入 `chrome://extensions/`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择解压后的文件夹即可使用。

### 方式二：从源码运行

```bash
git clone https://github.com/uernamezzj/VideoGrab.git
cd VideoGrab
# 拉取官方单线程 FFmpeg WASM（仅用于 WebM/VP9 合流与音频转 MP3）
node scripts/fetch-ffmpeg.mjs
```

然后在 `chrome://extensions/` 中点击 **加载已解压的扩展程序** 选择本目录即可。

---

## 项目结构

```text
VideoGrab/
├── manifest.json             # MV3 清单（按域名精准注入，CSP 仅对扩展页开启 wasm-unsafe-eval）
├── background.js             # Service Worker：全网嗅探、DNR 请求头管理、任务调度、YouTube 聚合解析
├── offscreen.html / .js      # 并发分片下载、暂停续传、AES-128 解密、双引擎合流与字幕转换
├── popup.html / .css / .js   # 轻量弹窗：置顶进度条、分类筛选（全部/视频/音频/字幕）、首帧预览
├── yt-hook.js                # YouTube MAIN-world 轻量钩子
├── sites/                    # 一站点一文件模块化适配器（易于独立维护升级）
│   ├── bridge.js             # 站点数据桥接（仅加载在已适配域名）
│   ├── tiktok.js             # 抖音 & TikTok
│   ├── instagram.js          # Instagram
│   ├── facebook.js           # Facebook
│   └── social-extra.js       # Bilibili / X(Twitter) / Vimeo / Dailymotion / Twitch / SoundCloud / Naver
├── lib/
│   ├── mp4merge.js           # ~180 行纯 JS 零拷贝 fMP4 音视频无损合流器
│   ├── parsers.js            # M3U8 / 内联 MPD / 多格式字幕转 SRT 解析器
│   ├── mux.min.js            # mux.js（Apache-2.0）TS → MP4 封装
│   └── ffmpeg/               # 按需懒加载 FFmpeg WASM Worker 客户端
└── scripts/
    └── fetch-ffmpeg.mjs      # 官方 @ffmpeg/core 一键拉取脚本
```

---

## 开源协议与免责声明

- 本项目基于 [GNU GPL-3.0](LICENSE) 协议开源。第三方组件 `mux.js` 遵循 Apache-2.0，`@ffmpeg/core` 遵循其各自开源许可。
- **免责声明**：本扩展仅用于个人学习、技术研究及下载您拥有合法访问与使用权限的公开媒体资源。本项目不支持且不会绕过任何 DRM（如 Widevine / FairPlay）版权保护机制。请严格遵守所在地区法律法规及各网站服务条款。
