# adVance — Chrome Web Store 上架物料与多语言提审指南（v0.2.2 · 公开版）

> 本文档仅供开发者在 [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) 填写提审信息使用，**不会被打包进扩展安装包**（`scripts/pack.mjs` 仅打包白名单中的 20 个运行时文件）。

---

## 一、本地安装包核对（Package 标签页）

1. **上传文件**：点击 **Upload new package**，上传 `dist/adVance-v0.2.2.zip`
2. **预期解析元数据**：
   - 默认语言（`default_locale`）：`en`（English）
   - 支持的语言包（`_locales/`）：`en`、`zh_CN`、`zh_TW`
   - 扩展名称（按语言自动读取）：
     - `en`：`adVance - AI Sponsor Skip for Bilibili`
     - `zh_CN`：`adVance - B站 AI 自动跳过恰饭赞助 (Bilibili)`
     - `zh_TW`：`adVance - B站 AI 自動跳過恰飯贊助 (Bilibili)`
   - 简称（`short_name`）：`adVance`
   - 版本：`0.2.2`
   - Manifest：`3`
   - 权限：`offscreen`
   - 主机权限：`https://api.bilibili.com/*`、`https://*.hdslb.com/*`
   - 匹配页面：`https://www.bilibili.com/video/*`、`https://www.bilibili.com/list/*`、`https://www.bilibili.com/festival/*`

---

## 二、多语言商店详情页配置（Store Listing 标签页）

> 上传包含 `_locales/` 的新包并刷新页面后，**Store listing** 页面会自动解锁多语言切换器，可分别为 **English**、**Chinese (China)** 与 **Chinese (Taiwan)** 维护详情页文案，从而同时进入中英文 Chrome Web Store 搜索索引。

### 操作步骤
1. 进入 **Store listing** 标签页，在页面顶部的语言下拉栏（或 **Additional languages** 区域）依次切换以下 3 种语言；
2. 每种语言的 **Title（名称）** 与 **Summary（简短摘要）** 会自动从对应 `_locales/<locale>/messages.json` 读取，无需手动填写；
3. 为每种语言分别粘贴下方对应的 **Detailed Description（详细说明）**；
4. **Global assets（Screenshots / Small promo tile / Marquee）** 继续复用现有 4 张图即可，CWS 会自动作为所有语言的默认展示图；
5. 全部保存草稿（**Save draft**）后点击 **Submit for Review**。

---

### 1. English（默认语言 `en`）

- **自动读取的 Title（38 chars）**：`adVance - AI Sponsor Skip for Bilibili`
- **自动读取的 Summary（108 chars）**：`Auto-skip Bilibili spoken sponsor segments with a local ONNX AI model. 100% on-device, zero data collection.`
- **Detailed Description（可直接复制）**：

```text
adVance is a 100% on-device AI extension designed for Bilibili (bilibili.com) that automatically detects and skips spoken sponsor segments (also known as "恰饭" / in-video ad-reads) — without relying on any crowd-sourced cloud database or external backend server.

Key Features:
1. Local ONNX INT8 AI Inference: Runs a quantized semantic model directly inside your browser via WebAssembly SIMD in an MV3 Offscreen Document. No cloud API calls, no account required.
2. Full Bilibili Route Coverage: Works seamlessly on standard video pages (/video/BV*, /video/av*), multi-part episodes (?p=), Watch Later & playlists (/list/*), and festival pages (/festival/*).
3. Visual Progress Markers & 1-Click Undo: Highlights detected sponsor segments in amber on the player timeline and shows a 6-second "Undo" toast after auto-skipping so you can jump back anytime.
4. Smart Playback Protection:
   - Respects manual scrubbing if you intentionally seek inside a sponsor segment;
   - Compatible with 2x/3x playback speed and background tab throttling;
   - Built-in anti-false-positive circuit breaker (aborts skipping if >3 segments or >35% of video duration is flagged) plus end-of-video safe buffer.
5. Strict Privacy by Design: Only requests current video metadata and subtitle tracks from official Bilibili endpoints (with credentials: "omit" on *.hdslb.com CDN). Zero telemetry, zero analytics, zero browsing history stored.

Open-source under GNU GPL-3.0: https://github.com/oneothebrave/adVance
```

---

### 2. Chinese (China)（简体中文 `zh_CN`）

- **自动读取的 Title（34 字符）**：`adVance - B站 AI 自动跳过恰饭赞助 (Bilibili)`
- **自动读取的 Summary（65 字符）**：`基于本地 ONNX AI 语义模型自动识别并跳过 B 站（Bilibili）视频口播恰饭与赞助片段，纯浏览器本地运行、零数据收集。`
- **Detailed Description（可直接复制）**：

```text
adVance 是一款专为 B 站（Bilibili / bilibili.com）设计的纯本地 AI 口播赞助跳过扩展。无需依赖云端众包数据库，完全在你的浏览器本地实时分析当前视频字幕，自动识别并跳过口播恰饭 / 商业赞助广告片段。

【核心特性】
1. 纯本地 ONNX INT8 语义推理：内置量化语义识别模型（基于 WebAssembly SIMD），在浏览器 Offscreen 文档中本地运行，无需连接任何开发者服务器。
2. 全场景路由支持：覆盖 B 站标准视频页（/video/BV*、/video/av*）、多 P 分集（?p=）、稍后再看/合集播放列表（/list/*）与活动专题页（/festival/*）。
3. 进度条可视化与便捷撤销：在播放器进度条上以琥珀黄标记疑似赞助区间；自动跳过后弹出 6 秒“撤销跳过”提示，随时一键回看。
4. 防误跳与防死循环保护：
   - 尊重用户主动拖动进度条进入片段内的观看意图；
   - 兼容 2x/3x 高倍速与后台标签页播放；
   - 内置防误杀熔断机制（单视频片段数 > 3 或占比 > 35% 自动中止跳过）及片尾安全缓冲，防止触发异常连播。
5. 严格隐私收敛：仅在必要时访问 B 站官方接口与字幕 CDN 读取当前视频字幕，向 *.hdslb.com 请求字幕时主动剥离 Cookie（credentials: "omit"），零遥测、零埋点、零本地浏览记录存储。

开源地址（GNU GPL-3.0）：https://github.com/oneothebrave/adVance
```

---

### 3. Chinese (Taiwan)（繁体中文 `zh_TW`）

- **自动读取的 Title（34 字元）**：`adVance - B站 AI 自動跳過恰飯贊助 (Bilibili)`
- **自动读取的 Summary（65 字元）**：`基於本地 ONNX AI 語意模型自動辨識並跳過 B 站（Bilibili）影片口播恰飯與贊助片段，純瀏覽器本地運作、零資料收集。`
- **Detailed Description（可直接复制）**：

```text
adVance 是一款專為 B 站（Bilibili / bilibili.com）設計的純本地 AI 口播贊助跳過擴充功能。無需依賴雲端群眾外包資料庫，完全在你的瀏覽器本地即時分析目前影片字幕，自動辨識並跳過口播恰飯 / 業配廣告片段。

【核心特色】
1. 純本地 ONNX INT8 語意推論：內建量化語意辨識模型（基於 WebAssembly SIMD），於瀏覽器 Offscreen 文件中本地運作，無需連線至任何開發者伺服器。
2. 全場景路由支援：支援 B 站標準影片頁（/video/BV*、/video/av*）、多 P 分集（?p=）、稍後再看/合集播放清單（/list/*）與活動專題頁（/festival/*）。
3. 進度條視覺化與一鍵復原：在播放器進度條以琥珀黃標記疑似贊助區間；自動跳過後顯示 6 秒「復原跳過」提示，隨時一鍵回看。
4. 防誤跳與防無窮迴圈保護：
   - 尊重使用者主動拖曳進度條進入片段內的觀看意圖；
   - 相容 2x/3x 高倍速與背景分頁播放；
   - 內建防誤殺熔斷機制（單支影片片段數 > 3 或占比 > 35% 自動中止跳過）與片尾安全緩衝。
5. 嚴格隱私保護：僅於必要時讀取 B 站官方介面與字幕 CDN（向 *.hdslb.com 請求字幕時主動設定 credentials: "omit"），零遙測、零追蹤、零瀏覽紀錄儲存。

開源專案（GNU GPL-3.0）：https://github.com/oneothebrave/adVance
```

---

### 4. 商店图片与视频素材对照表（Global Assets，复用现有 4 张图）

| 后台字段 | 规格要求 | 对应操作 / 上传文件路径（均为 24-bit RGB PNG 无透明通道） |
| :--- | :--- | :--- |
| **Store icon（必填）** | `128 × 128` PNG | `icons/icon128.png` |
| **Global promo video** | YouTube 链接（选填） | **留空不填** |
| **Screenshots \*（必填，1~5 张）** | `1280 × 800` 24-bit PNG | **中文（`zh_CN` / `zh_TW`）上传**：<br>1. `docs/cws_assets/screenshot_1_skip_player_1280x800.png`<br>2. `docs/cws_assets/screenshot_2_local_privacy_1280x800.png`<br>**英文（`en`）上传**：<br>1. `docs/cws_assets/screenshot_1_en_skip_player_1280x800.png`<br>2. `docs/cws_assets/screenshot_2_en_local_privacy_1280x800.png` |
| **Small promo tile** | `440 × 280` 24-bit PNG | `docs/cws_assets/small_promo_440x280.png` |
| **Marquee promo tile (optional)** | `1400 × 560` 24-bit PNG | `docs/cws_assets/marquee_1400x560.png` |

### 5. Additional fields 对照表（Public 仓库版）

| 后台字段 | 填写内容 | 说明 |
| :--- | :--- | :--- |
| **Official URL** | **留空** | 无 Search Console 验证域名时保持为空 |
| **Homepage URL** | `https://github.com/oneothebrave/adVance` | 指向公开仓库主页 |
| **Support URL** | `https://github.com/oneothebrave/adVance/issues` | 指向公开仓库 Issue 反馈页 |
| **Mature content** | **关闭（OFF）** | 必须保持灰色关闭 |

---

## 三、隐私与权限审核声明（Privacy Practices 标签页，沿用不变）

### 1. Single Purpose Description（单一用途声明）
```text
Automatically detect and skip spoken sponsor segments in Bilibili videos purely on-device.
(自动识别并跳过哔哩哔哩（bilibili.com）视频中的口播商业赞助片段。)
```

### 2. Permission Justifications（权限理由）

- **`offscreen` 权限理由**：
  ```text
  Used exclusively to host a local WebAssembly (onnxruntime-web) InferenceSession inside an MV3 Offscreen Document to analyze the current video's subtitle text locally. Running inference in an Offscreen Document avoids Service Worker 30-second idle termination reloading the 24 MB ONNX model and works independently of Bilibili page COOP/COEP headers.
  ```
- **Host permissions（`https://api.bilibili.com/*`、`https://*.hdslb.com/*`）理由**：
  ```text
  Used solely to fetch video metadata (cid/duration) and subtitle JSON tracks for the Bilibili video currently open in the active tab. Requests to *.hdslb.com explicitly set credentials: "omit" so no user cookies are sent to subtitle CDN hosts. No other domains are contacted.
  ```
- **Are you using remote code?**：选择 **`No, I am not using Remote code`**

### 3. Data Usage & Privacy Policy URL
- 全部勾选 **不收集 / 不存储 / 不出售 / 不向第三方传输任何用户数据**。
- **Privacy policy URL \***：`https://github.com/oneothebrave/adVance/blob/main/docs/PRIVACY.md`

---

## 四、提审前检查单

- [ ] 如本次合并更新模型，先替换 `model_assets/` 后重新运行 `npm run pack:ext && npm test`；
- [ ] 在 **Package** 标签页上传 `dist/adVance-v0.2.2.zip`；
- [ ] 在 **Store listing** 标签页分别填写 **English**、**Chinese (China)**、**Chinese (Taiwan)** 三语 Detailed Description；
- [ ] 确认 Global assets 4 张配图、Homepage/Support/Privacy URL 均已保留；
- [ ] 点击 **Submit for Review** 提交审核（过审后 CWS 搜索引擎约需 24–72 小时完成新语言索引）。
