# adVance - AI Sponsor Skipper for Bilibili

基于本地两段式 ONNX 语义模型的 B 站（bilibili.com）口播赞助（恰饭）片段自动识别与跳过 Chrome 扩展（Manifest V3，当前版本 **`v1.0.0`**）。

无需云端众包数据库，不向任何第三方服务器上传观看历史或字幕数据——所有分词、语义编码与全局推理均在浏览器本地离线完成。

---

## 核心特性

- **100% 本地两段式 AI 推理（总模型体积 `23.87 MiB`）**：
  - **Stage 1（句级语义编码）**：经 326M 教师模型（`BAAI/bge-large-zh-v1.5`）半监督知识蒸馏的轻量学生模型（`BAAI/bge-small-zh-v1.5` 精细动态 INT8，分类头保留 FP32，`22.79 MiB`），采用 `512 / 256` 重叠滑窗与 `lowercase=True` 词表对齐，完整识别中英文品牌与数码型号。
  - **Stage 2（全片全局聚合）**：超轻量视频级残差双向 GRU（`video_global_head.onnx`，`1.08 MiB` FP32），显式建模每行相对整片主线的语义偏移（`h - video_mean`），突破 512 token 视野限制，精准识别 90 秒以上超长软广并压低硬核评测误报。
  - 运行在 MV3 Offscreen Document 中的 `onnxruntime-web`（单线程 WASM SIMD），不依赖 COOP/COEP 响应头，支持 10 分钟空闲自动释放双 Session 内存与残留文档自愈重试。
- **高准确度与极低误杀**（V7 模型，默认阈值 `trigger=0.80 / expand=0.60`，ONNX `batch_size=1` 端到端实测）：
  - **270 条冻结验证集**：行级 PR-AUC **`0.9804`**（INT8 量化零损），后处理行级 F1 **`0.9318`**，时间段重合度 `mIoU` **`0.8432`**；
  - **300 条未见闭卷评估集**：严格 BSB 真值子集（190 条）行级 PR-AUC **`0.9633`**、后处理行级 F1 **`0.9107`**（查准 `93.4%` / 查全 `88.9%`），40 条难负样本（`selfpromo / interaction / intro / outro`）**`0 / 40` 零误跳**，全部真无广视频真实误杀率 **`0.68%`**。
- **全场景 B 站页面支持**：覆盖标准视频页（`/video/BV*`、`/video/av*`）、多 P 分集（`?p=`）、稍后再看 / 合集列表（`/list/*`）及活动专题页（`/festival/*`）。
- **可视化标记与无感交互**：
  - 播放器进度条自动渲染琥珀黄赞助片段标记；
  - 进入赞助段自动跳过并弹出 **6 秒“撤销跳过”** 提示浮层（支持 `en` / `zh_CN` / `zh_TW` 多语言）；
  - 尊重用户手动拖动进度条回看意图，兼容 `2x`/`3x` 倍速与后台标签页节流，支持片头广告重播解锁及片尾安全缓冲防死循环。
- **分级防误杀熔断保护**：单段广告上限 `70%`、多段累计上限 `45%`、单视频最多 `3` 段，超限自动清空跳过区间。
- **严格隐私与最小权限**：仅声明 `offscreen` 权限及 `api.bilibili.com`、`*.hdslb.com` 域名权限（拉取字幕 CDN 时显式设置 `credentials: "omit"`）；详见 [隐私政策 / Privacy Policy](docs/PRIVACY.md)。

---

## 项目结构

| 路径 | 说明 |
| :--- | :--- |
| `manifest.json` | Chrome MV3 扩展清单（`v1.0.0`，`default_locale: "en"`） |
| `_locales/` | 多语言商店元数据与播放器提示文案（`en`、`zh_CN`、`zh_TW`） |
| `background.js` | Service Worker：WBI 签名、视频与字幕拉取、LRU 缓存、按 Tab 请求取消及 Offscreen 生命周期与自愈管理 |
| `offscreen.html` / `offscreen.js` | 离屏文档与双段 ONNX Runtime Web 推理引擎（含窗口让出取消、Tensor 显式释放与 10 分钟空闲回收） |
| `tokenizer.js` / `subtitle_segment.js` | 零依赖 WordPiece 分词器、`512/256` 滑窗、中心加权特征融合、双阈值后处理（默认 `0.80 / 0.60`）与分级熔断逻辑 |
| `content.js` | B 站 SPA 路由跟踪、进度条黄标渲染、自动跳过、撤销浮层与播放器状态机 |
| `model_assets/` | 本地模型资产目录（已加入 `.gitignore`，不随 Git 仓库托管，详见下方构建说明） |
| `vendor/` | 本地打包的 `onnxruntime-web` WASM 运行时与 `md5-lite.min.js` |
| `scripts/` | 图标生成脚本（`generate-icons.mjs`）、白名单打包脚本（`pack.mjs`）等开发工具 |
| `tests/` | 自动化单元与集成验证套件（`verification.test.mjs`，15 项全链路测试） |

---

## 本地开发与构建

### 1. 准备本地模型资产（`model_assets/`）

模型权重文件较大，已通过 `.gitignore` 排除在 Git 仓库之外。本地构建或运行完整测试前，请先将以下运行时文件放入 `model_assets/` 目录（可从发布包提取或由训练仓库导出）：

```text
model_assets/
├── inference_config.json
├── sponsor_tagger_int8.onnx
├── video_global_head.onnx
└── tokenizer/
    └── tokenizer.json
```

### 2. 安装依赖、打包与测试

```bash
# 安装开发依赖（用于运行本地 ONNX 自动化测试）
npm install

# 按白名单构建 dist/unpacked/ 与 Chrome Web Store 发布包 dist/adVance-v1.0.0.zip
npm run pack:ext

# 运行全部 15 项自动化验证测试（含双段 ONNX WASM 端到端推理与发布包校验）
npm test
```

### 3. 在 Chrome 中本地加载测试

1. 执行 `npm run pack:ext` 生成 `dist/unpacked/`；
2. 打开 `chrome://extensions/`，开启右上角 **开发者模式**；
3. 点击 **加载已解压的扩展程序**，选择 `dist/unpacked/` 即可在 B 站页面测试。

---

## 开源协议

本项目基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 开源。

---

## 致谢与数据来源

- **基座与蒸馏模型**：语义编码器基于 `BAAI/bge-small-zh-v1.5` 与 `BAAI/bge-large-zh-v1.5` 离线微调、半监督蒸馏与精细量化。
- **训练标注参考**：模型离线训练与评测阶段参考了 **BilibiliSponsorBlock（BSB）** 社区众包数据。本仓库**不包含、也不分发**任何 BSB 原始数据，扩展运行时亦不依赖或调用任何云端众包接口。
