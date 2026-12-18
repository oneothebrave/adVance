# REVIEW.md — B 站口播赞助跳过纯浏览器扩展（v1）上线前审查

## 执行规则
- **只读审查**：本轮审查禁止修改源码、配置或打包产物，仅读取文件、运行检查命令（安装依赖或执行有副作用的命令前先确认）并输出报告。
- **证据优先**：每条问题必须附带 `文件路径:行号`、触发条件与实际影响；未在代码中找到证据的风险标记为“待人工验证”，不要臆测。
- **优先级分级**：
  - `Blocker`：会导致扩展崩溃、主功能失效、数据/隐私违规或大概率被 Chrome Web Store 驳回的问题。
  - `High`：高频场景 Bug（SPA 串台、死循环强跳、内存泄漏、阈值错配、误杀熔断失效）。
  - `Medium`：边界容错不足、兼容性或体积冗余问题。
  - `Low`：代码清理、日志或可维护性建议。
- **先探查项目结构**：开始审查前，先定位 `manifest.json`、构建配置、源码目录、模型资产路径、打包产物目录及（若存在的）Python 参考脚本 `infer.py` / `inference_config.json`。

---

## 一、Manifest V3 与 Chrome Web Store 合规检查

1. **Manifest 基础与字段**
   - `manifest_version` 为 `3`，`name`、`version`（符合语义化版本）、`description` 齐全；`icons` 至少包含有效的 `128x128` PNG 且文件实际存在。
   - 确认发布版 `version`、`name` 中无 `dev` / `debug` / `test` 残留。
2. **CSP 与零远程代码**
   - 确认扩展内无任何从 CDN/外部域名动态拉取的 JS、`.mjs`、`.wasm`、字体脚本或模型文件。
   - 检查 `content_security_policy.extension_pages`：仅按需声明 `'wasm-unsafe-eval'`，不得包含 `'unsafe-eval'` 或放宽 `script-src` 到外部域名。
3. **最小权限原则**
   - 逐项核对 `permissions` 与 `host_permissions` 是否在源码中被实际调用，排查并标记未使用的权限（如多余的 `cookies`、`tabs`、`webRequest`、`scripting`、`storage`）。
   - 禁止 `<all_urls>`；`host_permissions` 应严格收敛到实际需要的域名（如 `*://*.bilibili.com/*` 与实际字幕拉取域名如 `https://*.hdslb.com/*`）。
   - 若使用 `web_accessible_resources`，检查 `matches` 是否限定在 `*://*.bilibili.com/*`，且仅暴露页面上下文确实需要加载的资源。
4. **隐私一致性与源码可读性**
   - 全量检索 `fetch`、`XMLHttpRequest`、`sendBeacon`、`WebSocket`、`chrome.runtime.sendMessage`，列出**所有出站网络目标**，确认除 B 站页面/字幕资源外无遥测、埋点、错误上报或模型下载请求。
   - 确认构建产物是常规压缩（minify），未做恶意或易触发拒审的字符串混淆（obfuscation）。

---

## 二、ONNX Runtime Web 运行环境与生命周期 Bug

1. **推理执行上下文**
   - 核查 `InferenceSession.create` 运行在 Web Worker、Offscreen Document、Content Script 还是 MV3 Service Worker 中：
     - 若放在 MV3 **Service Worker**，检查空闲回收（通常约 30 秒）后的状态丢失与冷启动延迟风险，以及部分 API/WASM 兼容性。
     - 若启用了多线程（`numThreads > 1`）或 `ort.env.wasm.proxy = true`，核查在无 COOP/COEP 响应头的 B 站页面或扩展页中是否会因缺少 `SharedArrayBuffer` 静默降级或直接报错。
     - 核查 `ort.env.wasm.wasmPaths` 是否指向包内合法路径，避免依赖默认 CDN。
2. **张量类型、资源释放与并发竞态**
   - 输入 `input_ids` 与 `attention_mask` 必须为 `BigInt64Array`（`int64`）；输出 `logits` 形状 `[batch_size, seq_len]` 需对齐解析。
   - 检查是否重复创建 `InferenceSession`（应复用单例，避免每次切视频重新加载约 23 MB 模型）；排查长时间连续切视频时是否存在未释放的 `ort.Tensor` 或不断增长的全局数组/缓存。
   - **关键竞态**：用户在大视频推理尚未完成时快速切换下一视频，检查是否有取消机制或 `requestId` / `bvid+cid` 校验，确保过期推理结果不会覆盖当前视频的跳过区间或进度条 DOM。
3. **加载失败降级**
   - 模拟 `.onnx`、`.wasm` 或分词器词表加载失败时，确认扩展静默记录错误并退出，不阻断或拖慢 B 站播放器正常工作。

---

## 三、推理管线与参数一致性审查

若工作区存在 `infer.py` 或 `inference_config.json`，逐项与 JS 实现对照；若不存在，按以下规格核查并在报告中标注“未做自动跨语言数值比对”。

1. **阈值与配置同步（高发错配）**
   - 检查实际生效阈值是否为 INT8 标定后的推荐值：`trigger_th = 0.85`、`expand_th = 0.55`（`best_f1 = 0.65`），而非残留的 FP32 旧值（`0.90` / `0.60` / `0.70`）或默认 `0.50`。
   - 检查 `inference_config.json` 与代码硬编码默认值是否存在两处不一致。
2. **分词与切窗（WordPiece + 滑窗）**
   - 核查小写转换、CJK 字符切分、标点切分、空白/控制字符清理、`[UNK]` 回退、以及 B 站字幕中可能出现的零宽字符（如 `\u200b`）、Emoji（UTF-16 代理对）、纯空格或空行过滤。
   - 核查格式 `[CLS] line_1 [SEP] line_2 [SEP] ... [SEP]`：总长度上限 `512` token，相邻窗口按行边界保留约 `128` token 重叠；单行超长时是否正确截断且每行仍严格对应 1 个结尾 `[SEP]`，无越界或 `sep_pos` 偏移错误。
3. **Sigmoid、中心加权融合与数值安全**
   - 检查 Sigmoid 防溢出处理（如输入裁剪至 `[-50, 50]`），并对 `NaN` / `Infinity` 做保护。
   - 核查融合权重：`n_lines <= 1` 时 `w = 1.0`；否则 `rel_dist = abs(k - (n_lines - 1) / 2.0) / ((n_lines - 1) / 2.0)`，`w = 1.0 - 0.5 * rel_dist`；检查除零保护。
   - 核查原始 `line_idx` 与 `from` / `to` 时间戳在过滤空行后是否一一对应，避免跳过时间整体错位。
4. **双阈值后处理与防误杀熔断**
   - 触发行 `prob >= 0.85`，向左右扩展 `prob >= 0.55` 的连续相邻行；相邻候选段间隔 `<= 3.0s` 时合并；剔除持续时间 `< 8.0s` 或行数 `< 3` 的孤立片段（核对边界比较符与排序）。
   - **v1 熔断逻辑**：单视频检出广告总时长占比 `> 35%` 或独立片段数 `> 3` 时，确认确实清空自动跳过区间（并检查分母使用 `video.duration` 时，若元数据未加载导致 `NaN` / `0` / `Infinity` 的兜底处理）。

---

## 四、B 站字幕拦截、SPA 导航与播放器状态机 Bug

1. **字幕获取与异常数据**
   - 若拦截 `x/player/wbi/v2`：检查同时兼容 `fetch` 与 `XMLHttpRequest`（或确认实际注入时机为 `document_start`），排查协议相对地址 `//aisubtitle.hdslb.com/...` 是否补全 `https:`。
   - 若页面先于脚本完成请求、用户刷新或从 bfcache 恢复，确认是否有漏抓处理或明确退化行为。
   - 检查字幕轨道选择优先级（如 `zh-CN` / `ai-zh`），以及以下异常场景：未登录导致空列表、纯外语字幕、无字幕、`body` 为空、JSON 解析失败、时间戳为负数、`from >= to`、乱序或重叠字幕。
2. **SPA 切集与缓存键**
   - 检查覆盖的路由变化路径：点击推荐视频、分 P 切换（`?p=1` -> `?p=2`）、合集切换、搜索跳转、浏览器前进/后退（`popstate`）、`pushState`/`replaceState`。
   - **缓存键必须包含 `cid`**（如 `${bvid}_${cid}`），严禁仅用 `bvid` 缓存导致多 P 视频串台；检查缓存容量上限（防止长会话内存膨胀）。
   - 每次切视频时，是否完整重置：跳过区间列表、已忽略区间集合、进度条高亮 DOM、提示浮层/定时器、以及进行中的推理任务标识。
3. **自动跳过与防死循环交互**
   - 检查跳转边界：当 `segment.end` 接近或超过 `video.duration` 时，避免