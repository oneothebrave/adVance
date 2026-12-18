# adVance 隐私政策 / Privacy Policy

**最后更新日期 / Last Updated**: 2026-12-18  
**适用版本 / Applies To**: adVance v0.2.0+ Chrome Extension  
**开源仓库 / Source Repository**: https://github.com/oneothebrave/adVance

---

## 中文声明

### 1. 数据收集声明
**adVance 不收集、不存储、不出售、也不向任何第三方或开发者服务器传输任何用户个人数据或浏览记录。**

本扩展程序未接入任何统计分析（Analytics）、遥测（Telemetry）、埋点或错误上报服务，也没有任何自建后端服务器。

### 2. 本地处理与网络请求说明
为了在哔哩哔哩（`bilibili.com`）视频播放页面实现“自动识别并跳过口播商业赞助片段”的单一功能，本扩展仅在用户访问 B 站视频页面时执行以下操作：
1. **读取当前视频元数据与字幕**：仅向 B 站官方接口（`https://api.bilibili.com/*`）与 B 站字幕 CDN（`https://*.hdslb.com/*`）发起只读 `GET` 请求以获取当前视频的公开字幕文本与时长。向 `*.hdslb.com` 拉取字幕文件时显式设置 `credentials: "omit"`，不附带用户 Cookie。
2. **纯本地 AI 模型推理**：所有字幕分词与神经网络语义推理（`onnxruntime-web` WASM + 本地打包的 INT8 ONNX 模型）均完全在用户设备的浏览器内存（Offscreen Document）中本地执行。
3. **零持久化存储**：本扩展未申请 `"storage"` 权限，不会在硬盘或云端持久化保存用户的观看历史或字幕内容；所有临时内存缓存会在标签页关闭或浏览器 Service Worker / Offscreen 文档空闲回收后自动销毁。

### 3. 权限用途说明
- `offscreen`：用于在独立的 MV3 Offscreen Document 中运行本地 WebAssembly 模型推理，避免干扰页面播放性能。
- `https://api.bilibili.com/*`、`https://*.hdslb.com/*`：仅用于获取当前播放 B 站视频的字幕轨道与字幕文本，不涉及任何其他网站。

### 4. 联系我们
如有任何隐私或合规疑问，欢迎通过公开仓库 Issue 联系：[https://github.com/oneothebrave/adVance/issues](https://github.com/oneothebrave/adVance/issues)。

---

## English Version

### 1. Data Collection Statement
**adVance does NOT collect, store, sell, or transmit any personal user data, browsing history, or telemetry to any developer server or third party.**

This extension contains no analytics, tracking scripts, crash reporting, or remote backend servers.

### 2. Local Processing & Network Requests
To fulfill its single purpose—automatically detecting and skipping spoken sponsor segments on Bilibili (`bilibili.com`)—the extension performs only the following operations on active Bilibili video pages:
1. **Read-Only Video Metadata & Subtitles**: Sends read-only `GET` requests solely to official Bilibili endpoints (`https://api.bilibili.com/*`) and Bilibili subtitle CDNs (`https://*.hdslb.com/*`) for the video currently open in the active tab. Requests to `*.hdslb.com` explicitly set `credentials: "omit"` so no user cookies are transmitted to CDN hosts.
2. **100% On-Device AI Inference**: All subtitle tokenization and neural semantic inference (`onnxruntime-web` WebAssembly + bundled INT8 ONNX model) run strictly locally inside a browser MV3 Offscreen Document.
3. **Zero Persistent Storage**: The extension does not request the `"storage"` permission and never persists watch history or subtitle contents to disk. In-memory caches are automatically discarded when the Service Worker or Offscreen Document becomes idle.

### 3. Permission Justifications
- `offscreen`: Hosts the local WebAssembly inference session outside the 30-second Service Worker lifecycle and independently of page COOP/COEP headers.
- `https://api.bilibili.com/*`, `https://*.hdslb.com/*`: Used exclusively to retrieve video metadata (`cid`/`duration`) and subtitle JSON tracks for the active Bilibili video.

### 4. Contact
If you have any questions about this privacy policy, please open an issue at [https://github.com/oneothebrave/adVance/issues](https://github.com/oneothebrave/adVance/issues).
