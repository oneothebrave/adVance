import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const ROOT = process.cwd();
const OUT_DIR = path.join(ROOT, "docs", "cws_assets");
const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeRgb24Png(width, height, rgb) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit per channel
  ihdr[9] = 2; // Color type 2 = Truecolor RGB (24-bit, NO alpha)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgb.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", compressed),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngToRgb24(pngBuffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBuffer.subarray(0, 8).equals(sig)) {
    throw new Error("Invalid PNG signature");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];

  while (offset < pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset);
    const type = pngBuffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = pngBuffer.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prevOut = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const rawByte = inflated[rowIn + x];
      const a = x >= bpp ? pixels[rowOut + x - bpp] : 0;
      const b = y > 0 ? pixels[prevOut + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[prevOut + x - bpp] : 0;

      let recon = rawByte;
      if (filter === 1) recon = (rawByte + a) & 0xff;
      else if (filter === 2) recon = (rawByte + b) & 0xff;
      else if (filter === 3) recon = (rawByte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) recon = (rawByte + paethPredictor(a, b, c)) & 0xff;
      pixels[rowOut + x] = recon;
    }
  }

  if (colorType === 2) {
    return { width, height, rgb: pixels };
  }

  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) {
    rgb[j] = pixels[i];
    rgb[j + 1] = pixels[i + 1];
    rgb[j + 2] = pixels[i + 2];
  }
  return { width, height, rgb };
}

const masterIconPath = fs.existsSync(path.join(OUT_DIR, "icon_master_512.png"))
  ? path.join(OUT_DIR, "icon_master_512.png")
  : path.join(ROOT, "icons", "icon128.png");
const ICON_DATA_URI = `data:image/png;base64,${fs.readFileSync(masterIconPath).toString("base64")}`;

const VECTOR_ICON_SVG = (sizePx) =>
  `<img src="${ICON_DATA_URI}" width="${sizePx}" height="${sizePx}" style="display:block;flex-shrink:0;" alt="adVance AI icon"/>`;

const BASE_STYLES = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "SF Pro Display", sans-serif;
    background: #141826;
    color: #ffffff;
    -webkit-font-smoothing: antialiased;
  }
`;

function htmlSmallPromo440x280() {
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  ${BASE_STYLES}
  .canvas {
    position: relative;
    width: 440px;
    height: 280px;
    background:
      radial-gradient(circle at 22% 28%, rgba(250, 173, 20, 0.14), transparent 52%),
      radial-gradient(circle at 86% 82%, rgba(251, 114, 153, 0.10), transparent 48%),
      linear-gradient(135deg, #1b2238 0%, #111524 100%);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px 30px;
    gap: 22px;
  }
  .grid-bg {
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(255,255,255,0.05) 1px, transparent 1px);
    background-size: 18px 18px;
    opacity: 0.65;
  }
  .icon-wrap {
    position: relative;
    z-index: 2;
    flex-shrink: 0;
    filter: drop-shadow(0 12px 24px rgba(0, 0, 0, 0.45));
  }
  .copy {
    position: relative;
    z-index: 2;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .title {
    font-size: 34px;
    font-weight: 800;
    letter-spacing: -0.6px;
    line-height: 1.05;
    color: #ffffff;
  }
  .title span {
    color: #FAAD14;
  }
  .title small {
    font-size: 22px;
    color: #FB7299;
    margin-left: 4px;
  }
  .subtitle {
    font-size: 16px;
    font-weight: 600;
    color: rgba(255, 255, 255, 0.88);
    line-height: 1.35;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    margin-top: 2px;
    padding: 5px 11px;
    border-radius: 999px;
    background: rgba(250, 173, 20, 0.14);
    border: 1px solid rgba(250, 173, 20, 0.45);
    color: #FFD666;
    font-size: 12px;
    font-weight: 600;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #FAAD14;
  }
  </style></head><body>
    <div class="canvas">
      <div class="grid-bg"></div>
      <div class="icon-wrap">${VECTOR_ICON_SVG(104)}</div>
      <div class="copy">
        <div class="title">ad<span>V</span>ance<small>AI</small></div>
        <div class="subtitle">Sponsor Skip for Bilibili</div>
        <div class="pill"><span class="dot"></span>B 站口播恰饭 · 100% 本地跳过</div>
      </div>
    </div>
  </body></html>`;
}

function htmlMarquee1400x560() {
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  ${BASE_STYLES}
  .canvas {
    position: relative;
    width: 1400px;
    height: 560px;
    background:
      radial-gradient(circle at 18% 22%, rgba(250, 173, 20, 0.16), transparent 46%),
      radial-gradient(circle at 82% 78%, rgba(251, 114, 153, 0.12), transparent 45%),
      linear-gradient(135deg, #1a2136 0%, #0f1320 100%);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 56px 76px;
    gap: 54px;
  }
  .grid-bg {
    position: absolute;
    inset: 0;
    background-image: radial-gradient(rgba(255,255,255,0.045) 1px, transparent 1px);
    background-size: 24px 24px;
  }
  .left {
    position: relative;
    z-index: 2;
    max-width: 590px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 18px;
  }
  .brand-name {
    font-size: 30px;
    font-weight: 800;
    letter-spacing: -0.3px;
  }
  .brand-name span { color: #FAAD14; }
  .badge {
    padding: 5px 12px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.16);
    font-size: 13px;
    color: rgba(255,255,255,0.85);
    font-weight: 600;
  }
  .headline {
    font-size: 46px;
    font-weight: 800;
    line-height: 1.24;
    letter-spacing: -0.4px;
  }
  .headline em {
    font-style: normal;
    color: #FAAD14;
  }
  .desc {
    font-size: 19px;
    line-height: 1.55;
    color: rgba(255, 255, 255, 0.78);
  }
  .chips {
    display: grid;
    grid-template-columns: repeat(2, max-content);
    gap: 10px 12px;
    margin-top: 6px;
  }
  .chip {
    padding: 8px 14px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid rgba(255, 255, 255, 0.12);
    font-size: 14px;
    font-weight: 600;
    color: #e9eefb;
  }
  .right {
    position: relative;
    z-index: 2;
    width: 600px;
    height: 396px;
    border-radius: 18px;
    background: #0b0e17;
    border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 28px 60px rgba(0,0,0,0.55);
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  .video-stage {
    position: relative;
    flex: 1;
    background:
      radial-gradient(circle at 65% 40%, rgba(250, 173, 20, 0.14), transparent 55%),
      linear-gradient(160deg, #1d263d 0%, #101522 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .skip-arc-box {
    display: flex;
    align-items: center;
    gap: 16px;
    padding: 16px 24px;
    border-radius: 14px;
    background: rgba(15, 19, 32, 0.72);
    border: 1px solid rgba(250, 173, 20, 0.35);
    margin-bottom: 24px;
  }
  .skip-arc-text {
    font-size: 17px;
    font-weight: 700;
    color: #ffd666;
  }
  .skip-arc-sub {
    font-size: 13px;
    color: rgba(255,255,255,0.7);
    margin-top: 3px;
  }
  .toast {
    position: absolute;
    right: 20px;
    bottom: 64px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 16px;
    border-radius: 10px;
    background: rgba(24, 25, 28, 0.94);
    border: 1px solid rgba(255,255,255,0.14);
    font-size: 14px;
    font-weight: 500;
    box-shadow: 0 8px 24px rgba(0,0,0,0.45);
  }
  .toast-btn {
    padding: 4px 10px;
    border-radius: 6px;
    background: rgba(255,255,255,0.12);
    border: 1px solid rgba(255,255,255,0.28);
    color: #ffd666;
    font-size: 13px;
    font-weight: 600;
  }
  .player-bar {
    height: 48px;
    background: rgba(12, 14, 20, 0.96);
    padding: 8px 18px 12px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .track {
    position: relative;
    height: 6px;
    border-radius: 999px;
    background: rgba(255,255,255,0.2);
  }
  .played {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 39%;
    border-radius: 999px;
    background: #00AEEC;
  }
  .ad-mark {
    position: absolute;
    left: 24%;
    width: 14%;
    top: -1px;
    bottom: -1px;
    border-radius: 2px;
    background: rgba(250, 173, 20, 0.92);
    box-shadow: 0 0 10px rgba(250, 173, 20, 0.55);
  }
  .scrubber {
    position: absolute;
    left: 39%;
    top: 50%;
    transform: translate(-50%, -50%);
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 0 8px rgba(0,0,0,0.6);
  }
  .controls {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    color: rgba(255,255,255,0.72);
  }
  </style></head><body>
    <div class="canvas">
      <div class="grid-bg"></div>
      <div class="left">
        <div class="brand-row">
          ${VECTOR_ICON_SVG(68)}
          <div class="brand-name">ad<span>V</span>ance AI</div>
          <div class="badge">Sponsor Skip for Bilibili</div>
        </div>
        <div class="headline">跨过这碗饭，<br/><em>丝滑跳过</em>口播赞助</div>
        <div class="desc">内置本地 ONNX INT8 语义模型，在浏览器内实时识别 B 站字幕中的恰饭段落，进度条黄标提示并自动跳过。</div>
        <div class="chips">
          <div class="chip">⚡ 纯本地 WASM 推理</div>
          <div class="chip">🎯 进度条黄标可视化</div>
          <div class="chip">↩️ 6 秒一键撤销</div>
          <div class="chip">🔒 零追踪 · 零 Cookie 发送</div>
        </div>
      </div>
      <div class="right">
        <div class="video-stage">
          <div class="skip-arc-box">
            ${VECTOR_ICON_SVG(46)}
            <div>
              <div class="skip-arc-text">已精准跳过 47 秒口播赞助</div>
              <div class="skip-arc-sub">01:28 → 02:15 · ONNX 局部语义置信度 0.97</div>
            </div>
          </div>
          <div class="toast">
            <span>已自动跳过疑似赞助 (01:28 - 02:15)</span>
            <span class="toast-btn">撤销跳过</span>
          </div>
        </div>
        <div class="player-bar">
          <div class="track">
            <div class="played"></div>
            <div class="ad-mark"></div>
            <div class="scrubber"></div>
          </div>
          <div class="controls">
            <span>▶  02:16 / 06:00</span>
            <span>1080P 高清 · 1.0x</span>
          </div>
        </div>
      </div>
    </div>
  </body></html>`;
}

function htmlScreenshot1_1280x800(lang = "zh") {
  const copy =
    lang === "en"
      ? {
          h1: "<em>adVance</em> · AI Sponsor Skip for Bilibili",
          sub: "Marks sponsor segments on the timeline, auto-skips on entry, with 6s 1-click Undo",
          pills: ["Timeline Markers", "2x/3x &amp; Multi-P", "Manual Scrub Safe"],
          extReady: "adVance Ready",
          vidTitle: "[In-Depth Review] 2026 Flagship Ultrabook Comparison: Performance &amp; Battery",
          vidMeta: "184 Chinese subtitle lines · 2 sliding windows · 42ms local inference",
          callout: "✓ 2 sponsor segments detected, auto-skipped #1",
          skipStrong: "Auto-skipped sponsor 01:28 → 02:15",
          skipSub: "Back to main video: thermal stress test &amp; display color accuracy benchmarks",
          subtitleLine: "Alright, back to our lab test—let's check the color accuracy of this panel",
          toastHint: "6s Undo Toast Overlay",
          toastMsg: "Auto-skipped sponsor (01:28 - 02:15)",
          toastBtn: "Undo",
          markerCallout: "Amber Zone: AI-detected spoken sponsor",
          barRight: "1080P HD · 1.5x · Danmaku On",
        }
      : {
          h1: "<em>adVance AI</em> · Sponsor Skip for Bilibili",
          sub: "自动标记进度条黄标区间，播放进入后丝滑跳过，支持 6 秒一键撤销",
          pills: ["进度条黄标提示", "支持倍速 &amp; 多 P", "手动拖回可看"],
          extReady: "adVance AI 已就绪",
          vidTitle: "【硬核评测】2026 旗舰轻薄本深度对比：性能与续航实测",
          vidMeta: "共 184 行中文字幕 · 2 个滑窗 · 本地推理耗时 42ms",
          callout: "✓ 检出 2 段口播赞助，已自动跳过第 1 段",
          skipStrong: "已跳过口播赞助 01:28 → 02:15",
          skipSub: "回归正片：接下来我们看拷机功耗与屏幕色准实测数据",
          subtitleLine: "好，我们回到正片实测，看看这块屏幕的色准表现",
          toastHint: "6 秒可撤销提示浮层",
          toastMsg: "已自动跳过疑似赞助 (01:28 - 02:15)",
          toastBtn: "撤销跳过",
          markerCallout: "黄色区间：AI 检出口播恰饭段",
          barRight: "1080P 高清 · 1.5x · 弹幕已开启",
        };
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  ${BASE_STYLES}
  .canvas {
    position: relative;
    width: 1280px;
    height: 800px;
    background:
      radial-gradient(circle at 15% 15%, rgba(250, 173, 20, 0.13), transparent 45%),
      radial-gradient(circle at 85% 85%, rgba(0, 174, 236, 0.10), transparent 45%),
      linear-gradient(155deg, #192034 0%, #0f1320 100%);
    padding: 36px 52px 42px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .title-block {
    display: flex;
    align-items: center;
    gap: 16px;
  }
  .h1 {
    font-size: 30px;
    font-weight: 800;
    letter-spacing: -0.3px;
  }
  .h1 em { font-style: normal; color: #FAAD14; }
  .sub {
    font-size: 15px;
    color: rgba(255,255,255,0.72);
    margin-top: 3px;
  }
  .feature-pills {
    display: flex;
    gap: 10px;
    flex-shrink: 0;
  }
  .pill {
    padding: 7px 13px;
    border-radius: 999px;
    background: rgba(255,255,255,0.07);
    border: 1px solid rgba(255,255,255,0.13);
    font-size: 13px;
    font-weight: 600;
    color: #dbe4fb;
    white-space: nowrap;
  }
  .browser-frame {
    width: 100%;
    height: 626px;
    border-radius: 16px;
    background: #141720;
    border: 1px solid rgba(255,255,255,0.14);
    box-shadow: 0 28px 64px rgba(0,0,0,0.6);
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
  .browser-bar {
    height: 44px;
    background: #1d212e;
    border-bottom: 1px solid rgba(255,255,255,0.08);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 18px;
  }
  .dots { display: flex; gap: 7px; }
  .dot-r { width: 11px; height: 11px; border-radius: 50%; background: #ff5f57; }
  .dot-y { width: 11px; height: 11px; border-radius: 50%; background: #febc2e; }
  .dot-g { width: 11px; height: 11px; border-radius: 50%; background: #28c840; }
  .url-bar {
    width: 560px;
    height: 28px;
    border-radius: 8px;
    background: #12151f;
    border: 1px solid rgba(255,255,255,0.08);
    display: flex;
    align-items: center;
    padding: 0 14px;
    font-size: 13px;
    color: rgba(255,255,255,0.68);
  }
  .ext-icon {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #ffd666;
    font-weight: 600;
  }
  .player-area {
    position: relative;
    flex: 1;
    background:
      radial-gradient(circle at 50% 42%, rgba(45, 62, 102, 0.45), rgba(11, 14, 22, 0.96)),
      #0c0f18;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding: 28px 36px 0;
  }
  .video-top-tag {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
  }
  .vid-title-box {
    background: rgba(0, 0, 0, 0.45);
    border: 1px solid rgba(255,255,255,0.1);
    border-radius: 10px;
    padding: 10px 16px;
  }
  .vid-title { font-size: 16px; font-weight: 700; color: #f5f7ff; }
  .vid-meta { font-size: 12px; color: rgba(255,255,255,0.62); margin-top: 3px; }
  .callout-card {
    background: rgba(250, 173, 20, 0.14);
    border: 1px solid rgba(250, 173, 20, 0.48);
    border-radius: 10px;
    padding: 10px 16px;
    font-size: 13px;
    color: #ffe58f;
    font-weight: 600;
    line-height: 1.45;
  }
  .scene-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    margin-bottom: 18px;
  }
  .skip-badge-big {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 14px 24px;
    border-radius: 14px;
    background: rgba(20, 24, 38, 0.85);
    border: 1px solid rgba(250, 173, 20, 0.45);
    box-shadow: 0 12px 30px rgba(0,0,0,0.4);
  }
  .skip-badge-big strong {
    font-size: 20px;
    color: #FAAD14;
    display: block;
  }
  .skip-badge-big span {
    font-size: 13px;
    color: rgba(255,255,255,0.75);
  }
  .subtitle-line {
    padding: 7px 18px;
    border-radius: 6px;
    background: rgba(0,0,0,0.62);
    font-size: 20px;
    font-weight: 600;
    color: #ffffff;
    letter-spacing: 0.3px;
  }
  .toast-wrap {
    position: absolute;
    right: 28px;
    bottom: 94px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 8px;
  }
  .toast-hint {
    font-size: 12px;
    font-weight: 700;
    color: #ffd666;
    background: rgba(250, 173, 20, 0.16);
    border: 1px solid rgba(250, 173, 20, 0.4);
    padding: 3px 10px;
    border-radius: 999px;
  }
  .advance-toast {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 11px 18px;
    border-radius: 10px;
    background: rgba(24, 25, 28, 0.94);
    border: 1px solid rgba(255,255,255,0.16);
    color: #fff;
    font-size: 15px;
    font-weight: 500;
    box-shadow: 0 8px 28px rgba(0,0,0,0.5);
  }
  .advance-toast-btn {
    border: 1px solid rgba(255, 255, 255, 0.32);
    background: rgba(255, 255, 255, 0.13);
    color: #ffd666;
    border-radius: 6px;
    padding: 4px 12px;
    font-size: 13px;
    font-weight: 600;
  }
  .bpx-controls {
    margin: 0 -36px;
    padding: 12px 24px 14px;
    background: linear-gradient(180deg, rgba(12,14,20,0.2) 0%, rgba(12,14,20,0.96) 40%);
  }
  .progress-wrap {
    position: relative;
    height: 8px;
    border-radius: 999px;
    background: rgba(255,255,255,0.22);
    margin-bottom: 12px;
  }
  .progress-played {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 39.5%;
    border-radius: 999px;
    background: #00AEEC;
  }
  .advance-marker {
    position: absolute;
    left: 24.4%;
    width: 13.1%;
    top: -2px;
    bottom: -2px;
    border-radius: 2px;
    background: rgba(250, 173, 20, 0.92);
    box-shadow: 0 0 12px rgba(250, 173, 20, 0.65);
  }
  .advance-marker-2 {
    position: absolute;
    left: 72%;
    width: 6.5%;
    top: -2px;
    bottom: -2px;
    border-radius: 2px;
    background: rgba(250, 173, 20, 0.85);
  }
  .scrubber {
    position: absolute;
    left: 39.5%;
    top: 50%;
    transform: translate(-50%, -50%);
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 0 8px rgba(0,0,0,0.7);
  }
  .marker-callout {
    position: absolute;
    left: 24.4%;
    top: -34px;
    font-size: 12px;
    font-weight: 700;
    color: #ffd666;
    background: rgba(24, 25, 28, 0.9);
    border: 1px solid rgba(250, 173, 20, 0.5);
    padding: 2px 9px;
    border-radius: 6px;
  }
  .bar-bottom {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 13px;
    color: rgba(255,255,255,0.8);
  }
  </style></head><body>
    <div class="canvas">
      <div class="header">
        <div class="title-block">
          ${VECTOR_ICON_SVG(54)}
          <div>
            <div class="h1">${copy.h1}</div>
            <div class="sub">${copy.sub}</div>
          </div>
        </div>
        <div class="feature-pills">
          ${copy.pills.map((p) => `<div class="pill">${p}</div>`).join("")}
        </div>
      </div>

      <div class="browser-frame">
        <div class="browser-bar">
          <div class="dots"><span class="dot-r"></span><span class="dot-y"></span><span class="dot-g"></span></div>
          <div class="url-bar">https://www.bilibili.com/video/BV1xx411c7mD?p=1</div>
          <div class="ext-icon">${VECTOR_ICON_SVG(20)} ${copy.extReady}</div>
        </div>
        <div class="player-area">
          <div class="video-top-tag">
            <div class="vid-title-box">
              <div class="vid-title">${copy.vidTitle}</div>
              <div class="vid-meta">${copy.vidMeta}</div>
            </div>
            <div class="callout-card">${copy.callout}</div>
          </div>

          <div class="scene-center">
            <div class="skip-badge-big">
              ${VECTOR_ICON_SVG(44)}
              <div>
                <strong>${copy.skipStrong}</strong>
                <span>${copy.skipSub}</span>
              </div>
            </div>
            <div class="subtitle-line">${copy.subtitleLine}</div>
          </div>

          <div class="toast-wrap">
            <div class="toast-hint">${copy.toastHint}</div>
            <div class="advance-toast">
              <span>${copy.toastMsg}</span>
              <span class="advance-toast-btn">${copy.toastBtn}</span>
            </div>
          </div>

          <div class="bpx-controls">
            <div class="progress-wrap">
              <div class="marker-callout">${copy.markerCallout}</div>
              <div class="progress-played"></div>
              <div class="advance-marker"></div>
              <div class="advance-marker-2"></div>
              <div class="scrubber"></div>
            </div>
            <div class="bar-bottom">
              <span>⏸  02:16 / 06:00</span>
              <span>${copy.barRight}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </body></html>`;
}

function htmlScreenshot2_1280x800(lang = "zh") {
  const copy =
    lang === "en"
      ? {
          h1: "<em>100% On-Device AI</em> · Zero-Cloud Privacy",
          sub: "All subtitle analysis runs locally in Chrome Offscreen WASM — zero tracking, zero uploads",
          tagZero: "✓ MV3 Minimal Permission (offscreen only)",
          cards: [
            {
              title: "Fetch Active Video Subtitles",
              desc: "Reads Chinese subtitle tracks only for the active Bilibili video (/video, multi-P, /list, /festival).",
              code: 'hdslb.com CDN: credentials = "omit"',
            },
            {
              title: "Local ONNX INT8 Inference",
              desc: "Bundled bge-small-zh INT8 model &amp; WordPiece tokenizer with 512/256 ad-aware fusion in milliseconds.",
              code: "Offscreen WASM SIMD · numThreads = 1",
            },
            {
              title: "Dual-Threshold &amp; Fuse Guard",
              desc: "0.85 trigger + 0.50 expand; circuit breaker aborts skipping if &gt;3 segments or &gt;35% video duration.",
              code: "trigger=0.85 · expand=0.50 · fuse=35%",
            },
          ],
          leftTitle: "Per-Line Semantic Scoring Example (Dual-Threshold)",
          rows: [
            ["01:22-01:28", "Let's open the chassis and inspect the thermal module", "0.04", false, "Content"],
            ["01:28-01:36", "Before continuing, thanks to today's video sponsor", "0.96", true, "Trigger"],
            ["01:36-02:04", "Verified trade-in with free courier pickup and coupon", "0.98", true, "Sponsor"],
            ["02:04-02:15", "Tap the pinned comment link to claim the promo deal", "0.89", true, "Expanded"],
            ["02:15-02:21", "Now let's check core temps after 15 mins of stress test", "0.06", false, "Resumed"],
          ],
          rightTitle: "Playback State Machine Safeguards",
          guards: [
            ["Manual Scrub Respected", "Won't force-skip when you seek back into a sponsor segment"],
            ["Speed &amp; Tab Compatible", "Accurate under 2x/3x speed and background tab throttling"],
            ["Tail Safe Buffer", "Clamps near-end skips cleanly to prevent accidental next-video loops"],
            ["Zero Cross-Video Bleed", "SPA route switch cancels stale inference and waits for new stream"],
          ],
        }
      : {
          h1: "<em>100% 本地推理</em> · 不依赖云端数据库的隐私架构",
          sub: "所有字幕分析在本地 Chrome Offscreen WASM 中完成，无埋点、无账号绑定、零数据外泄",
          tagZero: "✓ Manifest V3 最小权限（仅 offscreen）",
          cards: [
            {
              title: "安全获取当前视频字幕",
              desc: "仅针对当前正在播放的 B 站视频（支持标准视频、多 P、稍后再看、活动页）读取中文字幕轨道。",
              code: 'hdslb.com CDN: credentials = "omit"',
            },
            {
              title: "本地 ONNX INT8 语义推理",
              desc: "内置 bge-small-zh 量化模型与 WordPiece 分词器，512/256 滑窗 ad-aware 融合，毫秒级本地完成。",
              code: "Offscreen WASM SIMD · numThreads = 1",
            },
            {
              title: "双阈值合并与防误杀熔断",
              desc: "0.85 触发 + 0.45 邻域扩展；若检出超过 3 段或总时长占比 &gt; 35%，自动熔断放弃跳过。",
              code: "trigger=0.85 · expand=0.45 · fuse=35%",
            },
          ],
          leftTitle: "本地逐句语义打分示例（双阈值扩段）",
          rows: [
            ["01:22-01:28", "下面我们把电脑拆开看看内部散热模组", "0.04", false, "正片保留"],
            ["01:28-01:36", "在继续测试之前先感谢本期视频的赞助商", "0.96", true, "触发跳过"],
            ["01:36-02:04", "官方验机顺丰上门取件下单还能领大额券", "0.98", true, "跳过区间"],
            ["02:04-02:15", "点击评论区置顶链接即可直达活动会场", "0.89", true, "扩展合并"],
            ["02:15-02:21", "好，接着看烤机 15 分钟后的核心温度", "0.06", false, "正片恢复"],
          ],
          rightTitle: "播放器状态机安全护栏",
          guards: [
            ["手动回看尊重", "用户主动拖进度条进入广告段内时不再强跳"],
            ["倍速/后台兼容", "2x/3x 倍速及后台页节流下依然精准跳过"],
            ["片尾防死循环", "贴近片尾的广告自动钳制，不触发错误连播"],
            ["切集零串台", "SPA 秒切分 P 立即取消过期推理并等待新流就绪"],
          ],
        };
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  ${BASE_STYLES}
  .canvas {
    position: relative;
    width: 1280px;
    height: 800px;
    background:
      radial-gradient(circle at 82% 18%, rgba(250, 173, 20, 0.14), transparent 44%),
      radial-gradient(circle at 18% 82%, rgba(0, 174, 236, 0.12), transparent 44%),
      linear-gradient(155deg, #192034 0%, #0f1320 100%);
    padding: 44px 58px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .top {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .title-wrap {
    display: flex;
    align-items: center;
    gap: 18px;
  }
  .h1 {
    font-size: 32px;
    font-weight: 800;
  }
  .h1 em { font-style: normal; color: #FAAD14; }
  .sub {
    font-size: 16px;
    color: rgba(255,255,255,0.75);
    margin-top: 4px;
  }
  .tag-zero {
    padding: 9px 16px;
    border-radius: 10px;
    background: rgba(40, 200, 64, 0.12);
    border: 1px solid rgba(40, 200, 64, 0.4);
    color: #95f2a2;
    font-size: 14px;
    font-weight: 700;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .pipeline {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 22px;
  }
  .card {
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.11);
    padding: 24px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .card-step {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    background: rgba(250, 173, 20, 0.18);
    color: #ffd666;
    font-weight: 800;
    font-size: 16px;
  }
  .card-title {
    font-size: 20px;
    font-weight: 700;
  }
  .card-desc {
    font-size: 14px;
    line-height: 1.65;
    color: rgba(255,255,255,0.76);
  }
  .card-code {
    margin-top: auto;
    padding: 10px 12px;
    border-radius: 8px;
    background: rgba(10, 13, 22, 0.72);
    border: 1px solid rgba(255,255,255,0.08);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: #9ecbff;
  }
  .bottom-grid {
    display: grid;
    grid-template-columns: 1.35fr 1fr;
    gap: 22px;
  }
  .panel {
    border-radius: 16px;
    background: rgba(13, 17, 29, 0.82);
    border: 1px solid rgba(255,255,255,0.12);
    padding: 22px 26px;
  }
  .panel-title {
    font-size: 18px;
    font-weight: 700;
    margin-bottom: 14px;
    color: #ffd666;
  }
  .prob-rows {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .prob-row {
    display: grid;
    grid-template-columns: 100px 1fr 56px 76px;
    align-items: center;
    gap: 12px;
    font-size: 13px;
  }
  .ts { font-family: ui-monospace, Menlo, monospace; color: rgba(255,255,255,0.65); white-space: nowrap; }
  .line-txt { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #eef2ff; }
  .prob-val { font-family: ui-monospace, Menlo, monospace; font-weight: 700; text-align: right; }
  .prob-high { color: #FAAD14; }
  .prob-low { color: #8c9bb8; }
  .badge-hit {
    text-align: center;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 700;
    background: rgba(250,173,20,0.18);
    color: #ffd666;
  }
  .badge-pass {
    text-align: center;
    padding: 3px 8px;
    border-radius: 6px;
    font-size: 11px;
    background: rgba(255,255,255,0.08);
    color: rgba(255,255,255,0.65);
  }
  .guard-list {
    display: flex;
    flex-direction: column;
    gap: 11px;
    font-size: 14px;
    color: rgba(255,255,255,0.85);
  }
  .guard-item {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    line-height: 1.45;
  }
  .ok { color: #52c41a; font-weight: 800; }
  </style></head><body>
    <div class="canvas">
      <div class="top">
        <div class="title-wrap">
          ${VECTOR_ICON_SVG(56)}
          <div>
            <div class="h1">${copy.h1}</div>
            <div class="sub">${copy.sub}</div>
          </div>
        </div>
        <div class="tag-zero">${copy.tagZero}</div>
      </div>

      <div class="pipeline">
        ${copy.cards
          .map(
            (c, i) => `<div class="card">
          <div class="card-step">${i + 1}</div>
          <div class="card-title">${c.title}</div>
          <div class="card-desc">${c.desc}</div>
          <div class="card-code">${c.code}</div>
        </div>`,
          )
          .join("")}
      </div>

      <div class="bottom-grid">
        <div class="panel">
          <div class="panel-title">${copy.leftTitle}</div>
          <div class="prob-rows">
            ${copy.rows
              .map(
                ([ts, txt, val, hit, badge]) =>
                  `<div class="prob-row"><span class="ts">${ts}</span><span class="line-txt">${txt}</span><span class="prob-val ${hit ? "prob-high" : "prob-low"}">${val}</span><span class="${hit ? "badge-hit" : "badge-pass"}">${badge}</span></div>`,
              )
              .join("")}
          </div>
        </div>
        <div class="panel">
          <div class="panel-title">${copy.rightTitle}</div>
          <div class="guard-list">
            ${copy.guards
              .map(
                ([title, desc]) =>
                  `<div class="guard-item"><span class="ok">✓</span><span><strong>${title}</strong>${lang === "en" ? ": " : "："}${desc}</span></div>`,
              )
              .join("")}
          </div>
        </div>
      </div>
    </div>
  </body></html>`;
}

const ASSETS = [
  {
    name: "screenshot_1_skip_player_1280x800.png",
    width: 1280,
    height: 800,
    html: htmlScreenshot1_1280x800("zh"),
  },
  {
    name: "screenshot_2_local_privacy_1280x800.png",
    width: 1280,
    height: 800,
    html: htmlScreenshot2_1280x800("zh"),
  },
  {
    name: "screenshot_1_en_skip_player_1280x800.png",
    width: 1280,
    height: 800,
    html: htmlScreenshot1_1280x800("en"),
  },
  {
    name: "screenshot_2_en_local_privacy_1280x800.png",
    width: 1280,
    height: 800,
    html: htmlScreenshot2_1280x800("en"),
  },
  {
    name: "small_promo_440x280.png",
    width: 440,
    height: 280,
    html: htmlSmallPromo440x280(),
  },
  {
    name: "marquee_1400x560.png",
    width: 1400,
    height: 560,
    html: htmlMarquee1400x560(),
  },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "advance-cws-"));

try {
  for (const asset of ASSETS) {
    const htmlPath = path.join(tmpDir, `${asset.name}.html`);
    const rawPngPath = path.join(tmpDir, `${asset.name}.raw.png`);
    const finalPngPath = path.join(OUT_DIR, asset.name);

    fs.writeFileSync(htmlPath, asset.html, "utf8");
    execFileSync(
      CHROME_BIN,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--force-device-scale-factor=1",
        `--window-size=${asset.width},${asset.height}`,
        `--screenshot=${rawPngPath}`,
        `file://${htmlPath}`,
      ],
      { stdio: "pipe" },
    );

    const decoded = decodePngToRgb24(fs.readFileSync(rawPngPath));
    if (decoded.width !== asset.width || decoded.height !== asset.height) {
      throw new Error(
        `Dimension mismatch for ${asset.name}: got ${decoded.width}x${decoded.height}, expected ${asset.width}x${asset.height}`,
      );
    }

    const rgb24Png = encodeRgb24Png(decoded.width, decoded.height, decoded.rgb);
    fs.writeFileSync(finalPngPath, rgb24Png);

    // Binary verify IHDR
    const outBuf = fs.readFileSync(finalPngPath);
    const w = outBuf.readUInt32BE(16);
    const h = outBuf.readUInt32BE(20);
    const depth = outBuf[24];
    const colorType = outBuf[25];
    console.log(
      `Generated ${path.relative(ROOT, finalPngPath)} -> ${w}x${h}, bitDepth=${depth}, colorType=${colorType} (24-bit RGB no alpha), ${(outBuf.length / 1024).toFixed(1)} KB`,
    );
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
