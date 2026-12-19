# adVance AI — Chrome Web Store 上架物料与提审指南（v0.2.1 · 公开版）

> 本文档仅供开发者在 [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) 填写提审信息使用，**不会被打包进扩展安装包**（`scripts/pack.mjs` 仅打包白名单中的 17 个运行时文件）。

---

## 一、本地安装包核对（Package 标签页）

1. **上传文件**：`dist/adVance-v0.2.1.zip`
2. **预期解析元数据**：
   - 扩展名称：`adVance AI - Sponsor Skip for Bilibili`（`short_name`: `adVance`）
   - 版本：`0.2.1`
   - Manifest：`3`
   - 权限：`offscreen`
   - 主机权限：`https://api.bilibili.com/*`、`https://*.hdslb.com/*`
   - 匹配页面：`https://www.bilibili.com/video/*`、`https://www.bilibili.com/list/*`、`https://www.bilibili.com/festival/*`

---

## 二、商店详情页文案（Store Listing 标签页）

### 1. 基础信息
- **扩展名称**：`adVance AI - Sponsor Skip for Bilibili`
- **主分类（Category）**：`Productivity`（生产力工具）或 `Tools`（工具）
- **默认语言（Language）**：`Chinese (Simplified)`（简体中文）

### 2. 简短摘要（Summary，≤ 132 字符，可直接复制）

**中文版（62 字符）：**
> 基于本地 ONNX AI 模型自动识别并跳过 B 站视频口播赞助（恰饭）片段。纯浏览器本地推理，不收集或上传任何用户数据。

**English Version（128 chars, if adding an `en` locale）：**
> Automatically detects and skips spoken sponsor segments in Bilibili videos using a local ONNX AI model. 100% on-device, zero tracking.

### 3. 详细说明（Detailed Description，可直接复制）

```text
adVance 是一款专为 B 站（bilibili.com）设计的纯本地 AI 口播赞助跳过扩展。无需依赖云端众包数据库，完全在你的浏览器本地实时分析当前视频字幕并自动跳过口播恰饭片段。

【核心特性】
1. 纯本地 ONNX INT8 语义推理：内置量化语义识别模型（基于 WebAssembly SIMD），在浏览器 Offscreen 文档中本地运行，无需连接任何开发者服务器。
2. 全场景路由支持：覆盖 B 站标准视频页（/video/BV*、/video/av*）、多 P 分集（?p=）、稍后再看/合集播放列表（/list/*）与活动专题页（/festival/*）。
3. 进度条可视化与便捷撤销：在播放器进度条上以琥珀黄标记疑似赞助区间；自动跳过后弹出 6 秒“撤销跳过”提示，随时一键回看。
4. 防误跳与防死循环保护：
   - 尊重用户主动拖动进度条进入片段内的观看意图；
   - 兼容 2x/3x 高倍速与后台标签页播放；
   - 内置防误杀熔断机制（单视频片段数 > 3 或占比 > 35% 自动中止跳过）及片尾安全缓冲，防止触发异常连播。
5. 严格隐私收敛：仅在必要时访问 B 站官方接口与字幕 CDN 读取当前视频字幕，向 *.hdslb.com 请求字幕时主动剥离 Cookie（credentials: "omit"），零遥测、零埋点、零本地浏览记录存储。
```

### 4. 商店图片与视频素材对照表（Graphic Assets）

| 后台字段 | 规格要求 | 对应操作 / 上传文件路径（均为 24-bit RGB PNG 无透明通道） |
| :--- | :--- | :--- |
| **Store icon（必填）** | `128 × 128` PNG | 上传 `icons/icon128.png` |
| **Global promo video** | YouTube 链接（选填） | **留空不填** |
| **Screenshots \*（必填，1~5 张）** | `1280 × 800` 24-bit PNG | 上传以下 2 张：<br>1. `docs/cws_assets/screenshot_1_skip_player_1280x800.png`<br>2. `docs/cws_assets/screenshot_2_local_privacy_1280x800.png` |
| **Small promo tile** | `440 × 280` 24-bit PNG | 上传 `docs/cws_assets/small_promo_440x280.png` |
| **Marquee promo tile (optional)** | `1400 × 560` 24-bit PNG | 上传 `docs/cws_assets/marquee_1400x560.png` |

### 5. Additional fields 对照表（Public 仓库版）

| 后台字段 | 填写内容 | 说明 |
| :--- | :--- | :--- |
| **Official URL** | **留空** | 无 Search Console 验证域名时保持为空 |
| **Homepage URL** | `https://github.com/oneothebrave/adVance` | 指向公开仓库主页 |
| **Support URL** | `https://github.com/oneothebrave/adVance/issues` | 指向公开仓库 Issue 反馈页 |
| **Mature content** | **关闭（OFF）** | 必须保持灰色关闭 |

---

## 三、隐私与权限审核声明（Privacy Practices 标签页）

> 以下内容针对 Chrome Web Store 审核员的逐项合规核查编写，可直接复制填入对应文本框。

### 1. Single Purpose Description（单一用途声明）
```text
自动识别并跳过哔哩哔哩（bilibili.com）视频中的口播商业赞助片段。
(Automatically detect and skip spoken sponsor segments in Bilibili videos purely on-device.)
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
- **Are you using remote code?（是否使用远程代码）**：
  - 选择：**`No, I am not using Remote code`**
  - 如需补充说明，可填写：
    ```text
    All JavaScript, WebAssembly runtimes (vendor/ort*.wasm / .mjs), tokenizer vocabulary, and the ONNX INT8 model (model_assets/sponsor_tagger_int8.onnx) are bundled locally inside the extension package. Content Security Policy restricts script-src to 'self' and 'wasm-unsafe-eval' solely to instantiate the bundled local WebAssembly runtime.
    ```

### 3. Data Usage & Privacy Policy URL（数据收集与隐私政策链接）
- 全部勾选 **不收集 / 不存储 / 不出售 / 不向第三方传输任何用户数据**（遵循 Limited Use 政策）。
- **Privacy policy URL \***（确保先将本仓库推至 GitHub Public 后再提交审核）：
  ```text
  https://github.com/oneothebrave/adVance/blob/main/docs/PRIVACY.md
  ```

---

## 四、分发设置与提审检查单（Distribution 标签页）

1. **Visibility（可见性）**：选择 **`Public`（公开）**。
2. **Distribution（分发区域）**：选择 **All regions**（或按需选择目标地区）。
3. **提审前最后自检**：
   - [ ] 已创建公开 GitHub 仓库 `https://github.com/oneothebrave/adVance` 并完成 `git push`，确认浏览器无痕模式下可直接打开 `https://github.com/oneothebrave/adVance/blob/main/docs/PRIVACY.md`；
   - [ ] 已在 `chrome://extensions/` 加载 `dist/unpacked` 完成 B 站登录态（`ai-zh`）与未登录态（`zh-CN`）真机跳过测试；
   - [ ] 已上传 `dist/adVance-v0.2.1.zip`、`icons/icon128.png` 及 `docs/cws_assets/` 下 4 张 24-bit PNG；
   - [ ] 已按上表填入 `Homepage URL`、`Support URL`、`Privacy policy URL *` 及权限/零远程代码理由，`Global promo video` 与 `Official URL` 留空，`Mature content` 保持关闭；
   - [ ] 点击右上角 **Submit for Review** 提交审核。
