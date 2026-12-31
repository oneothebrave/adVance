# adVance AI - Sponsor Skip for Bilibili

基于本地 ONNX INT8 语义模型的 B 站（bilibili.com）口播赞助（恰饭）片段自动识别与跳过 Chrome 扩展（Manifest V3）。

无需云端众包数据库，不向任何第三方服务器上传观看历史或字幕数据——所有分词与语义推理均在浏览器本地完成。

---

## 核心特性

- **100% 本地 AI 推理**：使用 `onnxruntime-web`（单线程 WASM SIMD）与本地量化模型（`BAAI/bge-small-zh-v1.5` INT8，23.95 MB）在 MV3 Offscreen Document 中运行，不依赖 COOP/COEP 响应头，也不受 Service Worker 30 秒空闲回收卸载影响。
- **全场景 B 站页面支持**：覆盖标准视频页（`/video/BV*`、`/video/av*`）、多 P 分集（`?p=`）、稍后再看 / 合集列表（`/list/*`）及活动专题页（`/festival/*`）。
- **可视化标记与无感交互**：
  - 播放器进度条自动渲染琥珀黄赞助片段标记；
  - 进入赞助段自动跳过并弹出 **6 秒“撤销跳过”** 提示浮层；
  - 尊重用户手动拖动进度条进入广告段内的回看意图，兼容 `2x`/`3x` 倍速与后台标签页节流，支持片头广告重播解锁及片尾安全缓冲防死循环。
- **防误杀熔断保护**：单视频检出超过 `3` 段或累计占比超过 `35%` 时自动清空跳过区间。
- **严格隐私与最小权限**：仅声明 `offscreen` 权限及 `api.bilibili.com`、`*.hdslb.com` 域名权限（拉取字幕 CDN 时显式设置 `credentials: "omit"`）；详见 [隐私政策 / Privacy Policy](docs/PRIVACY.md)。

---

## 项目结构

| 路径 | 说明 |
| :--- | :--- |
| `manifest.json` | Chrome MV3 扩展清单（`v0.2.2`，`default_locale: "en"`） |
| `_locales/` | 多语言元数据与播放器提示文案（`en`、`zh_CN`、`zh_TW`） |
| `background.js` | Service Worker：WBI 签名、视频与字幕拉取、LRU 缓存、按 Tab 请求取消及 Offscreen 生命周期管理 |
| `offscreen.html` / `offscreen.js` | 离屏文档与 ONNX Runtime Web 推理引擎（含窗口让出取消与 10 分钟空闲释放） |
| `tokenizer.js` / `subtitle_segment.js` | 零依赖 WordPiece 分词器、512/256 滑窗、ad-aware 融合、双阈值后处理与熔断逻辑 |
| `content.js` | B 站 SPA 路由跟踪、进度条黄标渲染、自动跳过、撤销浮层与播放器状态机 |
| `model_assets/` | INT8 ONNX 模型、WordPiece 词表及推理阈值配置 |
| `vendor/` | 本地打包的 `onnxruntime-web` WASM 运行时与 `md5-lite.min.js` |
| `scripts/` | 图标生成脚本（`generate-icons.mjs`）、白名单打包脚本（`pack.mjs`）等开发工具 |
| `tests/` | 自动化单元与集成验证套件（`verification.test.mjs`） |

---

## 本地开发与构建

```bash
# 安装开发依赖（用于运行本地 ONNX 自动化测试）
npm install

# 运行全部自动化验证测试
npm test

# 按白名单构建 dist/unpacked/ 与 Chrome Web Store 发布包 dist/adVance-v0.2.2.zip
npm run pack:ext
```

### 在 Chrome 中本地加载测试
1. 执行 `npm run pack:ext` 生成 `dist/unpacked/`；
2. 打开 `chrome://extensions/`，开启右上角 **开发者模式**；
3. 点击 **加载已解压的扩展程序**，选择 `dist/unpacked/` 即可在 B 站页面测试。

---

## 开源协议

本项目（包括源代码与模型权重）均基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 开源。

---

## 致谢与数据来源

- **基座模型**：语义编码器基于 `BAAI/bge-small-zh-v1.5` 微调与量化。
- **训练标注参考**：模型离线训练/标注阶段参考了 **BilibiliSponsorBlock（BSB）** 社区众包数据。本仓库**不包含、也不分发**任何 BSB 原始数据，扩展运行时亦不依赖或调用任何云端众包接口。
