# REPORT.md — `adVance`（B 站口播赞助跳过纯浏览器扩展）上线前审查报告

- **审查基准**：`REVIEW.md`
- **审查范围**：`adVance` 项目全量源码、模型配置、第三方依赖（`vendor/`）、打包脚本（`scripts/`）、测试套件（`tests/`）及打包产物（`dist/adVance-v0.2.0.zip`、`dist/unpacked/`）
- **审查模式**：严格只读审查（未修改任何源码、配置或打包产物；已执行只读静态扫描、ONNX 模型张量契约探针与 `node --test tests/verification.test.mjs` 自动化验证）
- **跨语言数值比对说明**：工作区内存在 `model_assets/inference_config.json`（已逐项核对一致），但**不存在 Python 参考脚本 `infer.py`**，因此按 `REVIEW.md` 第三节规则明确标注：**未做自动跨语言数值比对**。

---

## 执行摘要（Executive Summary）

### 总体结论：**有条件通过（0 项 `Blocker`，建议修复 1 项 `High` 后上线）**

项目整体工程质量较高，核心架构针对 Chrome Manifest V3 与本地 ONNX INT8 推理做了完整适配：
- **合规与隐私**：Manifest V3 字段完整、PNG 图标二进制尺寸合规、CSP 严格限定 `'wasm-unsafe-eval'`、无任何远程代码或 CDN 回退、权限收敛至最小集合（仅 `offscreen` + 两个必需域名），且向 `*.hdslb.com` 拉取字幕时显式设置 `credentials: "omit"` 剥离 B 站 Cookie，`dist/adVance-v0.2.0.zip`（压缩后 17.80 MB）无任何开发文件泄漏。
- **推理与参数一致性**：`InferenceSession` 运行在独立 Offscreen Document（单线程 WASM SIMD），规避了 MV3 Service Worker 30 秒回收掉模型与 B 站页面缺少 COOP/COEP 导致多线程 WASM 报错的问题；`tokenizer.json`（`lowercase: true`）、WordPiece 分词、512/128 滑窗、中心加权融合、双阈值（`0.85` / `0.55`）及 v1 防误杀熔断（`> 3` 段或占比 `> 35%`）均已对齐规格并通过 8 项自动化测试。
- **主要风险**：在 `content.js` 播放器状态机中发现 **1 项 `High` 级交互缺陷**（依赖 `timeupdate` 间隔猜测手动进度条跳转且在 `video.seeking` 期间提前覆盖时间基线，导致“用户手动点进广告段仍被强跳”与“2x/3x 倍速或后台标签页节流时广告漏跳”双向问题），以及 **4 项 `Medium`** 边界竞态/容错问题和 **4 项 `Low`** 优化建议。

### 问题分级统计

| 优先级 | 数量 | 状态概要 |
| :--- | :---: | :--- |
| `Blocker` | **0** | 无崩溃、主功能失效、隐私违规或高概率 CWS 拒审项 |
| `High` | **1** | `H-01`：手动寻道（Seek）与倍速/后台播放的 `timeupdate` 判定双向失效 |
| `Medium` | **4** | `M-01` Offscreen 空闲关闭竞态；`M-02` 片头广告回退解锁与 SPA 缓存抢跑；`M-03` 后端熔断 `videoDuration` 兜底契约不一致；`M-04` 出站 `fetch` 缺超时与取消中断 |
| `Low` | **4** | `L-01` 空/极短字幕触发 ONNX 冷启动；`L-02` SW 回收重置内存缓存；`L-03` 扩展阶段跨静音间隔激活；`L-04` `/festival/*` 路由覆盖与版本号确认 |

---

## 项目结构探查清单

| 模块类别 | 路径 | 说明 |
| :--- | :--- | :--- |
| 扩展清单 | `manifest.json` | MV3 配置（`v0.2.0`），声明 `offscreen` 权限、SW、Content Script 与 CSP |
| 后台服务工作线程 | `background.js` | WBI 签名（依赖 `vendor/md5-lite.min.js`）、视频/字幕元数据拉取、LRU 缓存、按 Tab 任务取消及 Offscreen 生命周期管理 |
| 离屏推理文档 | `offscreen.html`、`offscreen.js` | 承载 `onnxruntime-web` 单线程 WASM SIMD INT8 推理、窗口级异步让出（取消响应）、`Tensor.dispose()` 与 10 分钟空闲释放 |
| 分词与后处理核心 | `tokenizer.js`、`subtitle_segment.js` | 零依赖 `BertWordPieceTokenizer`、字幕清洗排序、512/128 滑窗、中心加权融合、双阈值合并过滤与防误杀熔断 |
| 页面内容脚本 | `content.js` | URL/SPA 路由跟踪、进度条黄标渲染自愈、自动跳过、尾部钳制防死循环、“撤销跳过”浮层与前端二次熔断 |
| 模型与词表资产 | `model_assets/sponsor_tagger_int8.onnx`（23.95 MB）<br>`model_assets/tokenizer/tokenizer.json`（439 KB）<br>`model_assets/inference_config.json`（398 B） | `BAAI/bge-small-zh-v1.5` INT8 量化模型、WordPiece 词表（21128 词）及标定阈值配置 |
| 本地第三方运行时 | `vendor/ort.wasm.min.js`（v1.31.1）<br>`vendor/ort-wasm-simd-threaded.mjs`<br>`vendor/ort-wasm-simd-threaded.wasm`（14.85 MB）<br>`vendor/md5-lite.min.js` | 本地打包的 ONNX Runtime Web WASM 运行时与 MD5 实现 |
| 构建与测试 | `scripts/pack.mjs`、`scripts/generate-icons.mjs`、`tests/verification.test.mjs` | 白名单打包校验脚本、图标生成脚本、8 组单元/集成测试（全部通过） |
| 打包产物 | `dist/unpacked/`、`dist/adVance-v0.2.0.zip` | 未压缩总大小 37.57 MB，CWS 发布包 17.80 MB（21 个条目，与源码逐字节一致） |
| Python 参考脚本 | `infer.py`（**未找到**） | 工作区内不存在，跨语言数值一致性标记为待人工验证 |

---

## 问题详情（按优先级排序）

### `[High]` H-01：手动进度条跳转（Manual Seek）与倍速/后台播放的 `timeupdate` 判定双向失效

- **位置**：`content.js:379-389`、`content.js:405-409`、`content.js:464-466`
- **代码证据**：
  ```javascript
  // content.js:379-389
  if (boundVideoEl.seeking) {
    lastObservedTime = now;
    return;
  }

  const delta = now - lastObservedTime;
  // Detect if user manually seeked directly into the interior of a segment
  const isManualJump =
    !isInitialCheck &&
    Math.abs(delta) > MANUAL_SEEK_THRESHOLD_SEC &&
    Date.now() - lastSkipTimestampMs > 800;
  ```
- **触发条件与实际影响**：
  1. **用户主动点进广告段仍被强跳（正向失效）**：用户在段外（如 `50.0s`）点击进度条跳入广告段内部（如 `[60.0, 90.0]` 内的 `65.0s`）时，浏览器进入 MSE 异步寻道缓冲（`boundVideoEl.seeking === true`），并在此期间触发 `timeupdate`。`content.js:380` 直接将 `lastObservedTime` 覆盖为跳转后的目标时间 `65.0s` 并返回；待寻道完成、`seeking` 变为 `false` 后的下一次 `timeupdate`（如 `65.25s`），`delta = 65.25 - 65.0 = 0.25s <= 1.5s`，`isManualJump` 被误判为 `false`，导致播放器违背用户主动点击意图立即强跳到 `90.0s`。
  2. **2x/3x 倍速或后台标签页节流导致广告永久漏跳（反向误判）**：`content.js:464-466` 未监听 `<video>` 原生 `seeking` / `seeked` 事件，仅凭相邻 `timeupdate` 的媒体时间差 `Math.abs(delta) > 1.5` 推断手动跳转。当用户开启 B 站常用的 `2.0x` / 长按 `3.0x` 倍速，或切到后台标签页听视频（Chromium 对后台/遮挡页事件节流至 `>= 1s`）时，正常线性播放的相邻 `timeupdate` 差值极易超过 `1.5s`（如 `2x` 下 `0.85s` 墙钟间隔即推进 `1.7s`）。一旦采样点落在 `now > seg.start + 1.0`（`content.js:405`），该广告段即被加入 `dismissedSegments` 并在当前视频生命周期内永久不再自动跳过。
- **修复建议**：
  - 在 `if (boundVideoEl.seeking) return;` 中**不要**更新 `lastObservedTime`；
  - 在 `boundVideoEl` 上绑定原生 `seeking` / `seeked` 事件，对比寻道前记录的媒体时间或用 `(wallNow - lastWallMs) * Math.max(1, boundVideoEl.playbackRate) + 容差` 区分“高倍速/后台节流的正常线性推进”与“用户真实拖动进度条”。

---

### `[Medium]` M-01：Offscreen 空闲回收与新推理请求之间的异步窗口竞态（TOCTOU）

- **位置**：`offscreen.js:34-56`、`background.js:288-311`、`background.js:328-348`
- **触发条件**：
  1. `offscreen.js:43-52` 在 10 分钟空闲定时器触发并 `await eng.session.release()` 后，未再次检查 `if (activeInferCount > 0) return;` 即发送 `OFFSCREEN_IDLE_CLOSE`。
  2. `background.js:289-304` 的 `closeOffscreenDocumentIfIdle()` 在首次校验 `inFlightOffscreenRequests === 0` 后执行异步 `await hasOffscreenDocument()`（此时 `closingOffscreenPromise` 仍为 `null`）。若在该异步微任务/IPC 间隙内有新视频进入 `sendToOffscreen()`：
     - `sendToOffscreen()` 看到 `closingOffscreenPromise === null` 且文档仍存在，直接发出 `OFFSCREEN_INFER`；
     - `closeOffscreenDocumentIfIdle()` 恢复执行后未二次检查 `inFlightOffscreenRequests > 0`，直接调用 `chrome.offscreen.closeDocument()` 将正在推理的 Offscreen 文档强行关闭；
     - `sendToOffscreen()` 的重试循环（`background.js:333-343`）仅在循环外调用过一次 `ensureOffscreenDocument()`，后续 11 次重试均不会重建文档，最终报错失败。
- **实际影响**：恰好在 10 分钟空闲释放临界窗口切换视频时，当次视频推理会因通道关闭而失败。
- **修复建议**：在 `offscreen.js:51` 发送关闭消息前二次校验 `activeInferCount === 0`；在 `background.js:296` 的 `await hasOffscreenDocument()` 之后二次校验 `if (inFlightOffscreenRequests > 0 || creatingOffscreenPromise) return false;`；并将 `await ensureOffscreenDocument()` 移入 `sendToOffscreen()` 的重试循环内。

---

### `[Medium]` M-02：片头广告（`seg.start <= 0.5s`）回退无法重置 `skippedSegments`，且 SPA 切回缓存视频时存在旧流抢跑风险

- **位置**：`content.js:372-377`、`content.js:555-559`
- **触发条件**：
  1. **片头广告重播锁死**：`content.js:374` 通过 `now < seg.start - 0.5` 解锁已跳过的片段以支持回退重跳。当片头广告起点 `seg.start <= 0.5`（如 `[0.0, 25.0]`）时，`seg.start - 0.5 <= -0.5`，而 `video.currentTime` 恒 `>= 0`，不等式永远不成立，导致重播或拖回 `00:00` 后片头广告不再自动跳过。
  2. **SPA 命中缓存时读取旧流 `currentTime`**：从视频 A（如正播放到 `15.0s`）通过浏览器后退或点击切换到**已命中 `background.js` `resultCache`** 的视频 B（含片头广告 `[0.0, 25.0]`）时，IPC 在约 1ms 内立即返回，而 B 站 SPA 播放器此时可能尚未完成新流加载与 `currentTime` 归零（复用 `<video>` 上仍残留视频 A 的 `currentTime = 15.0s`）。`content.js:559` 立即执行 `checkAndSkipSegments({ isInitialCheck: true })`，会在旧流上误触发跳过、弹出提示浮层并置位 `skippedSegments.add(0)`；随后视频 B 真正从 `0.0s` 起播时因 `0 < -0.5` 为假，导致视频 B 片头广告漏跳。
- **实际影响**：起点在 `0.5s` 以内的片头口播广告在重播或 SPA 快速切回已缓存视频时可能漏跳或提前闪出 Toast。
- **修复建议**：对 `seg.start <= 0.5` 的片头片段在监听到 `emptied` / `loadstart` 或播放曾越过 `targetEnd` 后回到 `< 0.3s` 时允许重置；SPA 切换路由时记录旧 `boundVideoEl.currentSrc`，在媒体源切换完成前暂缓执行新视频的 `isInitialCheck` 跳过。

---

### `[Medium]` M-03：`offscreen.js` 与 `subtitle_segment.js` 的 `videoDuration` 兜底契约不一致，后端 35% 占比熔断在时长缺失时被绕过并缓存

- **位置**：`offscreen.js:270-273`、`subtitle_segment.js:368-373`、`background.js:472`
- **触发条件**：当 `/view` 接口返回 `duration` 为 `0` 或异常值时，`offscreen.js:270-273` 将非正数转为 `undefined` 传给 `postprocessSegments`；但 `subtitle_segment.js:368` 的判断是 `const fallbackDurationSec = videoDuration !== undefined ? maxSubtitleEnd : 0;`，收到 `undefined` 后将兜底时长设为 `0`，导致后端 `applyCircuitBreaker` 的 35% 时长占比熔断未生效，并将 `circuitBroken: false` 写入 `background.js` 的 `resultCache`。（注：前端 `content.js:242-295` 的 `reconcileActiveSegments()` 会用 `boundVideoEl.duration` 或 `maxSubtitleEndSec` 做二次熔断拦截，因此未酿成前端误跳，但前后端熔断状态不一致。）
- **实际影响**：服务端元数据缺少时长时，缓存项中的 `circuitBroken` 状态失真，完全依赖前端二次熔断兜底。
- **修复建议**：统一 `offscreen.js` 与 `postprocessSegments` 的参数契约，明确无效 `videoDuration` 时的降级策略并保持单测与真实调用入口一致。

---

### `[Medium]` M-04：后台 B 站 API 与字幕下载 `fetch` 缺少超时控制与取消中断（`AbortController`）

- **位置**：`background.js:89-91`、`background.js:149-151`、`background.js:192`、`background.js:240-242`、`background.js:357-365`
- **触发条件**：弱网环境或 `api.bilibili.com` / `*.hdslb.com` 节点响应挂起，或用户在字幕下载阶段连续快速切视频。当前 `activeTabInferMap` 仅通过 `isSuperseded()` 在 `await fetch(...)` 结束后丢弃结果，未中断进行中的 HTTP 请求，也无超时上限。
- **实际影响**：单次网络挂起会长时间卡住分析流程；连续切集时旧请求继续占用连接和带宽直至系统级超时。
- **修复建议**：为每次 `analyzeVideo` 绑定 `AbortController`（存入 `activeTabInferMap` 以便新请求到来时立即 `abort()`，并结合 `AbortSignal.timeout(8000)` 限制单请求最大等待时间）。

---

### `[Low]` L-01：空字幕或极短字幕（`< 3` 行）仍会先触发 24 MB ONNX 模型与 WASM 冷启动

- **位置**：`background.js:418-446`、`offscreen.js:116`、`offscreen.js:152-181`
- **触发条件与影响**：当视频字幕 JSON 的 `body` 为 `[]` 或清洗后有效行数 `< minLines (3)`（后处理必返回空片段）时，`offscreen.js:116` 仍在 `parseSubtitleBody(body)` 之前先执行 `await getEngine()`，触发 Offscreen 创建及约 23.95 MB ONNX + 14.85 MB WASM 的冷启动内存加载。
- **修复建议**：在 `await getEngine()` 之前先执行 `parseSubtitleBody(body)`，若 `parsedLines.length < minLines` 直接返回空结果。

---

### `[Low]` L-02：MV3 Service Worker 30 秒空闲回收会清空内存态 `wbiCache` 与 `resultCache`

- **位置**：`background.js:16`、`background.js:22`
- **触发条件与影响**：观看视频超过约 30 秒后 Service Worker 被浏览器空闲回收，内存态 `wbiCache`（1 小时 TTL）和 `resultCache`（50 条上限）随之清空（但 10 分钟内的 Offscreen `InferenceSession` 仍常驻内存无需重载模型）。再次切回已看过的分 P 时会多发一次 `/nav` + 字幕请求并跑一次热态推理（耗时约百毫秒级）。当前为避免申请 `"storage"` 权限属于合理取舍，仅作记录。

---

### `[Low]` L-03：双阈值左右扩展未校验行间静音间隔 `maxGapSec`

- **位置**：`subtitle_segment.js:272-306`
- **触发条件与影响**：代码按 `REVIEW.md` 规格对 `probs[i] >= 0.85` 向左右相邻下标扩展 `probs >= 0.55`，随后再按 `maxGapSec (3.0s)` 切分候选段。若触发行后隔着 `> 3.0s` 无字幕静音段，紧跟 ≥3 行且持续 ≥8s 的 `0.55 ~ 0.84` 字幕行，后者会被跨静音段激活并独立成段。建议后续与训练侧 `infer.py` 同步评估是否在扩展循环内同步施加 `gap <= maxGapSec` 约束。

---

### `[Low]` L-04：活动专题页路由覆盖范围、`extractWbiKey` URL 解析与发布版本号确认

- **位置**：`manifest.json:4`、`manifest.json:26-29`、`background.js:50-56`
- **触发条件与影响**：
  1. `content_scripts.matches` 当前精确覆盖 `/video/*` 与 `/list/*`，未覆盖 B 站活动专题页 `https://www.bilibili.com/festival/*`（同样通过 `?bvid=BV...` 播放正片）；
  2. `background.js:50-56` 的 `extractWbiKey` 直接用 `lastIndexOf(".")` 定位扩展名，若未来 B 站 `wbi_img` URL 附带含 `.` 的查询串（如 `?v=1.2`）会截取失败，建议先取 `new URL(url).pathname`；
  3. `manifest.json:4` 当前版本号为 `"0.2.0"`（符合 SemVer 且无 `dev`/`debug`/`test` 残留），若本次按 `v1` 正式版发布，请确认是否保留 `0.2.0` 或更新为 `1.0.0`。

---

## 分模块逐项核查结果对照表

### 一、Manifest V3 与 Chrome Web Store 合规检查

| 检查项 | 结论 | 代码与产物证据 |
| :--- | :---: | :--- |
| 1. Manifest 基础字段与图标 | **通过** | `manifest.json:2-10`：`manifest_version: 3`，`name: "adVance"`，`version: "0.2.0"`（无 `dev`/`debug`/`test`），`description` 清晰；`icons` 声明 `16`/`48`/`128` PNG，文件均存在且 IHDR 宽高严格匹配（`scripts/pack.mjs:29-42` 二进制校验通过）。 |
| 2. CSP 与零远程代码 | **通过** | `manifest.json:21-23`：`script-src 'self' 'wasm-unsafe-eval'; object-src 'self'`，无 `'unsafe-eval'` 或外部域。全量扫描所有源码与 `vendor/*` 无任何 CDN（`jsdelivr`/`unpkg` 等）或远程脚本/模型拉取；`scripts/pack.mjs:81-86` 校验无 `eval` / `new Function`。 |
| 3. 最小权限原则 | **通过** | `manifest.json:11-17`：`permissions` 仅 `["offscreen"]`（已在 `background.js:275` 实际调用，已移除多余 `storage` 等）；`host_permissions` 严格收敛为 `https://api.bilibili.com/*` 与 `https://*.hdslb.com/*`，无 `<all_urls>`，未使用 `web_accessible_resources` 暴露内部资产。 |
| 4. 隐私一致性与源码可读性 | **通过** | 全量检索 `fetch` / `XMLHttpRequest` / `sendBeacon` / `WebSocket` / `chrome.runtime.sendMessage`（详见下方出站清单），零遥测、零埋点、零外部上报；`background.js:240-242` 对 `*.hdslb.com` 强制 `credentials: "omit"` 不发送 Cookie。自有源码保持高可读未混淆原貌，`vendor/*` 为标准开源压缩版，`dist/adVance-v0.2.0.zip` 纯净无开发垃圾文件。 |

#### 全量出站网络请求与扩展内消息清单

1. `https://api.bilibili.com/x/web-interface/nav`（`background.js:89`，`GET`，`credentials: "include"`）：提取 WBI 签名 `img_url` / `sub_url`。
2. `https://api.bilibili.com/x/web-interface/view?bvid=...` 或 `aid=...`（`background.js:149`，`GET`，`credentials: "include"`）：解析视频 `cid` 与分 P `duration`。
3. `https://api.bilibili.com/x/player/wbi/v2?...`（`background.js:190-192`，`GET`，`credentials: "include"`）：获取当前 `bvid+cid` 的字幕轨列表。
4. `https://*.hdslb.com/...`（或 `https://api.bilibili.com/...`）（`background.js:228-242`，`GET`，`*.hdslb.com` 强制 `credentials: "omit"` 且校验 `isAllowedSubtitleHost`）：下载字幕 JSON `body`。
5. `chrome-extension://<id>/model_assets/*`（`offscreen.js:97-103`）：扩展包内本地读取 `inference_config.json`、`tokenizer.json`、`sponsor_tagger_int8.onnx`（非外部网络请求）。
6. `chrome.runtime.sendMessage`（`content.js:502` `ANALYZE_VIDEO`；`background.js:317` `OFFSCREEN_CANCEL`；`background.js:335` `OFFSCREEN_INFER`；`offscreen.js:52` `OFFSCREEN_IDLE_CLOSE`）：全部为扩展内部上下文通信。

---

### 二、ONNX Runtime Web 运行环境与生命周期检查

| 检查项 | 结论 | 代码证据 |
| :--- | :---: | :--- |
| 1. 推理执行上下文与 WASM 配置 | **通过** | `offscreen.js:92-111`：运行在 MV3 **Offscreen Document**，不受 SW 30 秒超时直接中断，也不受 B 站页面无 COOP/COEP 响应头限制；显式配置 `ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/")`、`numThreads = 1`、`simd = true`，零 CDN 依赖且不依赖 `SharedArrayBuffer`。 |
| 2. 张量类型、单例复用、释放与取消竞态 | **通过（含 M-01 边界项）** | `offscreen.js:76-84` 单例复用 `enginePromise`；`offscreen.js:207-220` 使用 `BigInt64Array` 构造 `int64` 的 `input_ids` 与 `attention_mask`（形状 `[1, seqLen]`），与实测模型输入 `[input_ids, attention_mask]` / 输出 `logits [1, seqLen] (float32)` 完全对齐；`offscreen.js:244-247` 在 `finally` 中逐窗调用 `tensor.dispose()` 零泄漏；具备 `content.js` `activeSessionId` + `background.js` `activeTabInferMap` + `offscreen.js` 窗口间 `yieldMacrotask()` 三级取消校验（仅 10 分钟空闲关闭临界点存在 `M-01` 竞态）。 |
| 3. 加载失败静默降级 | **通过** | `offscreen.js:78-81` 初始化失败重置 `enginePromise = null`；`offscreen.js:330-332`、`background.js:507-510`、`content.js:508-519` 全链路 `try/catch` 捕获并仅打印 `console.warn/error` 后安全退出，绝不阻塞 B 站播放器。 |

---

### 三、推理管线与参数一致性检查

> **注**：已与 `model_assets/inference_config.json` 逐项比对一致；因工作区无 `infer.py`，**未做自动跨语言数值比对**。

| 检查项 | 结论 | 代码证据 |
| :--- | :---: | :--- |
| 1. INT8 标定阈值与配置同步 | **通过** | `model_assets/inference_config.json:8-12`、`subtitle_segment.js:7-20`、`offscreen.js:122-149` 三处完全一致：`triggerTh = 0.85`、`expandTh = 0.55`（`best_f1 = 0.65`）、`maxLength = 512`、`cls = 101`、`sep = 102`，无 `0.90/0.60` 或 `0.50` 旧值残留。 |
| 2. WordPiece 分词与 512/128 滑窗 | **通过** | `model_assets/tokenizer/tokenizer.json` 已开启 `lowercase: true`（`OPPO`/`APP`/`iPhone` 等大写词正常命中词表不退化为 `[UNK]`）；`tokenizer.js:100-189` 基于 Unicode 码点迭代，正确处理 UTF-16 Emoji 代理对、CJK 切分、标点切分与 `[UNK]` 回退；`subtitle_segment.js:22-32` 过滤 `\u200b` 等 `\p{Cf}` 零宽/控制字符及空行；`subtitle_segment.js:69-142` 严格按 `[CLS] line_1 [SEP] ... [SEP]` 打包，上限 `512`、行边界重叠 `128`、超长单行截断至 `510` 并保留独立结尾 `[SEP]`，`sepPos` 按精确入栈下标记录无偏移。 |
| 3. Sigmoid、中心加权融合与行号对齐 | **通过** | `subtitle_segment.js:62-67`：`safeSigmoid` 裁剪至 `[-50, 50]`，`NaN` 安全返回 `0`，`±Infinity` 平滑饱和；`subtitle_segment.js:144-169`：`nWin === 1` 时 `w = 1.0`（无除零），否则 `w = 1.0 - 0.5 * (Math.abs(k - half) / half)`，并对非有限概率兜底；`offscreen.js:156-164` 同步过滤后 `lines[seqIdx]` 与 `probs[seqIdx]` 时间戳严格一一对应。 |
| 4. 双阈值后处理与 v1 防误杀熔断 | **基本通过（含 M-03 / L-03）** | `subtitle_segment.js:271-361`：触发 `>= 0.85`、扩展 `>= 0.55`、间隔合并 `<= 3.0s`、剔除 `< 8.0s` 或 `< 3` 行；`subtitle_segment.js:177-245` & `content.js:255-297`：片段数 `> 3` 或广告总时长占比 `> 35%` 时清空跳过区间，具备 `NaN`/`0`/`Infinity` 分母保护（仅 `offscreen.js:270` 向 `postprocessSegments` 传 `undefined` 存在 `M-03` 后端兜底不一致）。 |

---

### 四、B 站字幕获取、SPA 导航与播放器状态机检查

| 检查项 | 结论 | 代码证据 |
| :--- | :---: | :--- |
| 1. 字幕主动拉取与异常数据容错 | **通过** | 采用后台主动调用 `/x/web-interface/view` + WBI 签名 `/x/player/wbi/v2` 架构（非页面 `fetch`/`XHR` 注入劫持），天然免疫 `document_idle` 晚注入、刷新或 bfcache 漏抓问题；支持 WBI `-403`/`-352` 自动刷新密钥重试及返回 `bvid`/`cid` 一致性校验（`background.js:198-217`）；`background.js:225-237` 自动补全 `//` 为 `https:` 并升级 `http:` 为 `https:`；按 `ai-zh > zh-CN > zh-Hans > ...` 排序并支持空轨自动回退下一候选中文轨（`background.js:12, 413-427`）；`subtitle_segment.js:34-60` 完整处理未登录、无中文字幕、空 `body`、负数时间戳钳制、`from >= to` 修正及双轨乱序/重叠字幕稳定排序。 |
| 2. SPA 切集、多 P `cid` 缓存键与状态重置 | **通过** | 覆盖 `/video/BV*`、`/video/av*`、`/list/*?bvid=*` 及 `?p=` 分 P，结合 `popstate`、`hashchange`、`navigation.addEventListener("navigatesuccess")`、媒体事件 `0ms` 同步路由守卫 `isCurrentRouteStillMatching()` 与 `800ms` 轮询兜底（`content.js:50-92, 571-577`）；`background.js:369` 缓存键为 `${info.bvid || info.aid}:${info.cid}`（含 `cid`，且多 P 取单 P 独立 `matchedPage.duration`，容量上限 LRU 50 条）；每次切视频完整重置区间、已忽略/已跳集合、进度条 DOM、Toast 定时器及会话 ID（`content.js:478-492`）。 |
| 3. 自动跳过、尾部边界与防死循环交互 | **需修复 H-01（其余通过）** | `content.js:351-359`：当 `seg.end >= mediaDuration - 0.8` 时钳制到 `Math.max(seg.start, mediaDuration - 0.8)`，配合 `skippedSegments` 集合与 `2500ms` 冷却期，彻底避免跳到片尾触发异常连播或被 MSE 回弹陷入死循环强跳（已由单测验证）；提供 6 秒“撤销跳过”浮层按钮（`content.js:307-349`）。**但手动拖进度条与倍速/后台节流的判定存在 `H-01` 缺陷，片头 `<= 0.5s` 重置存在 `M-02` 边界问题。** |

---

## 待人工验证清单（未在静态代码/本地单测中覆盖的外部环境项）

1. **Python `infer.py` 跨语言逐行数值对齐验证**：工作区未包含训练仓库的 `infer.py`，上线前请在训练环境中选取 10+ 条真实 B 站字幕 JSON（含中英混排品牌词、长视频多滑窗、Emoji 与双轨 CC 字幕），比对 Python 与 `offscreen.js` 输出的 `probs`（误差应 `< 1e-5`）及最终 `segments`。
2. **真实 Chrome + B 站线上环境端到端回归**：
   - 验证登录态（`ai-zh` AI 字幕）与未登录态（UP 主上传 `zh-CN` CC 字幕及 `need_login_subtitle` 静默退化）下的真实 WBI 接口响应；
   - 验证 `/list/watchlater`（稍后再看）首次进入 URL 不带 `?bvid=` 参数时，B 站前端更新 URL 或播放列表切集后的识别触发时机；
   - 验证全屏、网页全屏、宽屏模式切换及窗口缩放下的 `.advance-marker` 黄标对齐与“撤销跳过”浮层层级（`z-index`）无遮挡。
3. **Chrome Web Store 提审元数据核对**：在开发者控制台确认单一用途声明、权限理由（`offscreen` 用于本地 WASM 语义模型推理；`api.bilibili.com` 与 `*.hdslb.com` 用于读取当前播放视频的字幕文本）及“不收集/不传输任何用户数据”隐私声明与代码行为一致。
