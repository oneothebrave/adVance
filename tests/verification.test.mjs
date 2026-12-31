import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import ort from "onnxruntime-web/wasm";

import {
  applyCircuitBreaker,
  buildSlidingWindows,
  cleanLineText,
  fuseAdAware,
  fuseCenterWeighted,
  parseSubtitleBody,
  postprocessSegments,
  safeSigmoid,
} from "../subtitle_segment.js";
import { BertWordPieceTokenizer } from "../tokenizer.js";

const ROOT = process.cwd();
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = path.resolve(ROOT, "vendor") + "/";

const tokenizerJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, "model_assets/tokenizer/tokenizer.json"), "utf8"),
);
const inferenceConfigJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, "model_assets/inference_config.json"), "utf8"),
);
const onnxModelBuffer = fs.readFileSync(
  path.join(ROOT, "model_assets/sponsor_tagger_int8.onnx"),
);

// ---------------------------------------------------------------------------
// 1. Manifest, Icons & CWS Release Packaging (Bugs #1, #2, #3, #8)
// ---------------------------------------------------------------------------
test("Bugs #1, #2, #3, #8: manifest compliance, PNG icons, permissions & clean CWS archive", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

  // Bug #1: valid icons declared and matching PNG IHDR dimensions
  assert.ok(manifest.icons, "manifest.icons should exist");
  for (const size of [16, 48, 128]) {
    const rel = manifest.icons[String(size)];
    assert.ok(rel, `manifest.icons[${size}] should be declared`);
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.deepEqual(
      [...buf.subarray(0, 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
      `${rel} must have valid PNG header`,
    );
    assert.equal(buf.readUInt32BE(16), size, `${rel} width must be ${size}`);
    assert.equal(buf.readUInt32BE(20), size, `${rel} height must be ${size}`);
  }

  // Bug #2: unused "storage" permission removed
  assert.deepEqual(manifest.permissions, ["offscreen"]);

  // Bug #8: *.hdslb.com included in host_permissions
  assert.ok(
    manifest.host_permissions.includes("https://*.hdslb.com/*"),
    "host_permissions must cover https://*.hdslb.com/* for CC subtitles",
  );

  // Bug #3: clean dist packaging excludes node_modules, markdown docs, tests, scripts
  const archiveBaseName = (manifest.short_name || manifest.name).replace(/[^A-Za-z0-9._-]+/g, "-");
  const zipPath = path.join(ROOT, "dist", `${archiveBaseName}-v${manifest.version}.zip`);
  assert.ok(fs.existsSync(zipPath), "Release zip should be built by pack:ext");
  const zipList = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter(Boolean);

  assert.ok(zipList.includes("manifest.json"));
  assert.ok(zipList.includes("_locales/en/messages.json"));
  assert.ok(zipList.includes("_locales/zh_CN/messages.json"));
  assert.ok(zipList.includes("_locales/zh_TW/messages.json"));
  assert.ok(zipList.includes("icons/icon128.png"));
  assert.ok(zipList.includes("model_assets/sponsor_tagger_int8.onnx"));
  for (const entry of zipList) {
    assert.ok(!entry.startsWith("node_modules"), `Forbidden entry in zip: ${entry}`);
    assert.ok(!entry.endsWith(".md"), `Dev doc leaked into zip: ${entry}`);
    assert.ok(!entry.includes(".DS_Store"), `.DS_Store leaked into zip: ${entry}`);
    assert.ok(!entry.startsWith("tests"), `Tests leaked into zip: ${entry}`);
    assert.ok(!entry.startsWith("scripts"), `Scripts leaked into zip: ${entry}`);
    assert.notEqual(entry, "package.json");
    assert.notEqual(entry, "package-lock.json");
  }
});

// ---------------------------------------------------------------------------
// 2. Subtitle Parsing, Sorting, Zero-Width Filtering, Sigmoid & Circuit Breaker
//    (Bugs #4, #9, #11, #17)
// ---------------------------------------------------------------------------
test("Bugs #9 & #11: zero-width/control line filtering, negative clamp, chronological sort & overlap safety", () => {
  assert.equal(cleanLineText("\u200b\u200c \ufeff\u2060"), "");
  assert.equal(cleanLineText("\ufffd\u0000\u0007"), "");
  assert.equal(cleanLineText("  感谢\u200bOPPO\t赞助  "), "感谢OPPO 赞助");

  // Dual-track out-of-order CC body:
  // - pure zero-width noise lines
  // - negative start timestamp
  // - valid 25s ad segment [100, 125] with overlapping banner [100, 125] + short lines [102..108]
  // - top-screen annotation added at the end of JSON array at [10, 14]
  const rawBody = [
    { from: -2.5, to: 3.0, content: "开场白正常内容" },
    { from: 3.5, to: 6.0, content: "\u200b\u200c\ufeff" },
    { from: 100.0, to: 125.0, content: "【赞助横幅】下载转转APP领券" },
    { from: 101.0, to: 104.0, content: "感谢转转APP对本期视频的赞助" },
    { from: 104.2, to: 107.0, content: "旧手机上转转高价回收顺丰上门" },
    { from: 10, to: 14, content: "顶部后期勘误注释（原始排在数组末尾）" },
  ];

  const lines = parseSubtitleBody(rawBody);
  // Zero-width line must be removed -> 5 valid lines
  assert.equal(lines.length, 5);
  // Negative start clamped to 0 and sorted chronologically
  assert.equal(lines[0].from, 0);
  assert.equal(lines[1].from, 10);
  assert.equal(lines[2].from, 100);

  // Even if the early annotation [10, 14] and the ad [100, 125] both had high probs,
  // sorting + max-end tracking ensures [100, 125] is preserved (25s), NOT swallowed!
  const probs = [0.05, 0.92, 0.96, 0.97, 0.95];
  const res = postprocessSegments(lines, probs, { videoDuration: 300 });
  assert.equal(res.circuitBroken, false);
  assert.equal(res.segments.length, 1);
  assert.equal(res.segments[0].start, 100);
  assert.equal(res.segments[0].end, 125);
  assert.equal(res.segments[0].duration, 25);
});

test("Bug #4: tiered anti-false-positive circuit breaker (>3 segs, >70% single / >45% multi & NaN/0/Inf guard)", () => {
  // Case A: 4 distinct 10s segments in a 600s video -> >3 segments trips fuse
  const fourSegLines = [];
  const fourSegProbs = [];
  for (let s = 0; s < 4; s++) {
    const base = s * 100;
    for (let k = 0; k < 3; k++) {
      fourSegLines.push({
        line_idx: s * 3 + k,
        from: base + k * 4,
        to: base + k * 4 + 3.5,
        content: `候选片段${s}_${k}`,
      });
      fourSegProbs.push(0.92);
    }
  }
  const resCount = postprocessSegments(fourSegLines, fourSegProbs, { videoDuration: 600 });
  assert.equal(resCount.circuitBroken, true);
  assert.deepEqual(resCount.segments, []);

  // Case B1: 1 segment of 40s in a 100s short video (40% <= 70% single-segment cap) -> allowed
  const shortVideoLines = [
    { line_idx: 0, from: 10, to: 25, content: "段落一" },
    { line_idx: 1, from: 25, to: 38, content: "段落二" },
    { line_idx: 2, from: 38, to: 50, content: "段落三" },
    { line_idx: 3, from: 55, to: 100, content: "正常结尾" },
  ];
  const shortVideoProbs = [0.95, 0.96, 0.91, 0.05];
  const resShortOk = postprocessSegments(shortVideoLines, shortVideoProbs, { videoDuration: 100 });
  assert.equal(resShortOk.circuitBroken, false);
  assert.equal(resShortOk.segments.length, 1);

  // Case B2: 1 segment of 80s in a 100s video (80% > 70% single-segment cap, e.g. full-video ad) -> trips fuse
  const fullAdLines = [
    { line_idx: 0, from: 5, to: 35, content: "全片广告一" },
    { line_idx: 1, from: 35, to: 65, content: "全片广告二" },
    { line_idx: 2, from: 65, to: 85, content: "全片广告三" },
    { line_idx: 3, from: 90, to: 100, content: "结尾" },
  ];
  const fullAdProbs = [0.95, 0.96, 0.91, 0.05];
  const resFullAd = postprocessSegments(fullAdLines, fullAdProbs, { videoDuration: 100 });
  assert.equal(resFullAd.circuitBroken, true);
  assert.deepEqual(resFullAd.segments, []);

  // Case B3: 2 segments totaling 50s in a 100s video (50% > 45% multi-segment cap) -> trips fuse
  const multiSegLines = [
    { line_idx: 0, from: 0, to: 10, content: "广告1_1" },
    { line_idx: 1, from: 10, to: 20, content: "广告1_2" },
    { line_idx: 2, from: 20, to: 25, content: "广告1_3" },
    { line_idx: 3, from: 35, to: 50, content: "正常内容" },
    { line_idx: 4, from: 55, to: 65, content: "广告2_1" },
    { line_idx: 5, from: 65, to: 75, content: "广告2_2" },
    { line_idx: 6, from: 75, to: 80, content: "广告2_3" },
    { line_idx: 7, from: 85, to: 100, content: "正常结尾" },
  ];
  const multiSegProbs = [0.95, 0.95, 0.92, 0.05, 0.94, 0.93, 0.91, 0.05];
  const resMultiRatio = postprocessSegments(multiSegLines, multiSegProbs, { videoDuration: 100 });
  assert.equal(resMultiRatio.circuitBroken, true);
  assert.deepEqual(resMultiRatio.segments, []);

  // Case C: NaN / 0 / Infinity videoDuration falls back cleanly to maxSubtitleEnd (100s) without NaN
  for (const badDur of [NaN, 0, -10, Infinity]) {
    const resFallback = postprocessSegments(fullAdLines, fullAdProbs, { videoDuration: badDur });
    assert.equal(resFallback.circuitBroken, true);
    assert.deepEqual(resFallback.segments, []);
  }

  // Case D: 40s segment in a 200s video (20%) -> allowed
  const resOk = postprocessSegments(shortVideoLines, shortVideoProbs, { videoDuration: 200 });
  assert.equal(resOk.circuitBroken, false);
  assert.equal(resOk.segments.length, 1);

  // Direct applyCircuitBreaker with 0 duration & 0 fallback does not divide by zero
  const cbZero = applyCircuitBreaker([{ start: 0, end: 12 }], NaN, { fallbackDurationSec: 0 });
  assert.equal(cbZero.circuitBroken, false);
  assert.equal(cbZero.segments.length, 1);
});

test("Bug #17: safeSigmoid guards NaN and clamps +-Infinity cleanly", () => {
  assert.equal(safeSigmoid(NaN), 0);
  assert.equal(safeSigmoid(undefined), 0);
  assert.equal(safeSigmoid(Infinity), 1);
  assert.ok(safeSigmoid(-Infinity) >= 0 && safeSigmoid(-Infinity) < 1e-20);
  assert.ok(Math.abs(safeSigmoid(0) - 0.5) < 1e-12);
});

// ---------------------------------------------------------------------------
// 3. Tokenizer Lowercase Fix & Real INT8 ONNX Model Verification (Bug #10)
// ---------------------------------------------------------------------------
test("Bug #10: tokenizer.json lowercase=true resolves uppercase brands & eliminates ONNX tech-review false positives", async () => {
  const tokenizer = new BertWordPieceTokenizer(tokenizerJson);
  assert.equal(tokenizer.lowercase, true);

  // Uppercase brand words must match vocab IDs instead of [UNK] (100)
  for (const sample of ["OPPO", "APP", "VIP", "iPhone", "MacBook Pro", "ROG"]) {
    const ids = tokenizer.encodeIds(sample);
    assert.ok(ids.length > 0);
    assert.ok(!ids.includes(100), `"${sample}" should not degrade to [UNK] (got ${ids})`);
  }

  const session = await ort.InferenceSession.create(onnxModelBuffer, {
    executionProviders: ["wasm"],
  });

  async function inferLines(rawTexts, videoDuration = 120) {
    const body = rawTexts.map((content, idx) => ({
      from: idx * 3,
      to: idx * 3 + 2.8,
      content,
    }));
    const lines = parseSubtitleBody(body);
    const lineIds = lines.map((l) => tokenizer.encodeIds(l.content));
    const windows = buildSlidingWindows(lineIds, lines);
    const winPreds = [];
    for (const win of windows) {
      const seqLen = win.inputIds.length;
      const feeds = {
        input_ids: new ort.Tensor(
          "int64",
          BigInt64Array.from(win.inputIds.map(BigInt)),
          [1, seqLen],
        ),
        attention_mask: new ort.Tensor("int64", new BigInt64Array(seqLen).fill(1n), [1, seqLen]),
      };
      const out = await session.run(feeds);
      const logits = out.logits.data;
      winPreds.push(
        win.linePositions.map((p) => ({
          seqIdx: p.seqIdx,
          prob: safeSigmoid(logits[p.sepPos]),
        })),
      );
      feeds.input_ids.dispose();
      feeds.attention_mask.dispose();
      out.logits.dispose();
    }
    const { probs } = fuseCenterWeighted(lines.length, winPreds);
    return postprocessSegments(lines, probs, { videoDuration });
  }

  // 1) Pure tech review (NO sponsor ad) that previously false-triggered at 96.7% under lowercase=false
  const pureTechReview = [
    "大家好今天我们来评测新款MacBook Pro笔记本电脑",
    "它搭载了全新的M4芯片CPU和GPU性能都有明显提升",
    "屏幕依然是一块高素质的Mini LED材质支持120Hz刷新率",
    "我们用Final Cut Pro导出一段4K视频测试一下渲染速度",
    "可以看到相比上一代导出时间缩短了大约百分之二十",
    "在SSD读写测试中顺序读取速度超过了每秒5000MB",
    "日常使用Chrome浏览器打开几十个网页内存占用也很稳定",
    "如果你平时主要用来写Python代码或者跑本地AI小模型",
    "这台机器的续航表现依然是目前轻薄本里的第一梯队",
  ];
  const techRes = await inferLines(pureTechReview, 120);
  assert.deepEqual(techRes.segments, [], "Pure tech review must produce 0 false-positive ad segments");

  // 2) Mixed video with an uppercase English brand mid-roll ad (lines 5..8 -> 15.0s..26.8s)
  const mixedVideo = [
    "今天我们来测试一下这款显卡在2K分辨率下的表现",
    "首先看看古墓丽影暗影的自带基准测试帧率",
    "平均帧率达到了120帧整体非常流畅没有卡顿",
    "接下来我们拆开散热器看看内部供电用料如何",
    "可以看到核心周围采用了十相供电设计",
    "在继续测试之前先感谢转转APP对本期视频的赞助",
    "如果你手头有闲置的iPhone或者iPad想要出手回血",
    "现在上转转APP官方验机顺丰上门取件非常省心",
    "点击评论区置顶链接还能领取专属VIP高价回收券",
    "好我们回到显卡测试接下来看看赛博朋克2077",
    "开启光线追踪之后帧率下降到了65帧左右",
    "打开DLSS质量档之后帧率回升到了98帧",
    "功耗方面满载烤机稳定在220瓦温度68度",
    "总的来说这张卡的散热表现还是符合预期的",
  ];
  const mixedRes = await inferLines(mixedVideo, 180);
  assert.equal(mixedRes.segments.length, 1);
  assert.ok(mixedRes.segments[0].start <= 15, `Segment should cover ad start 15s (got ${mixedRes.segments[0].start})`);
  assert.ok(mixedRes.segments[0].end >= 26.8, `Segment should cover ad end 26.8s (got ${mixedRes.segments[0].end})`);
  assert.ok(mixedRes.segments[0].max_prob > 0.95, `Expected high max_prob, got ${mixedRes.segments[0].max_prob}`);
  assert.ok(mixedRes.segments[0].mean_prob > 0.8, `Expected high mean_prob, got ${mixedRes.segments[0].mean_prob}`);

  await session.release();
});

// ---------------------------------------------------------------------------
// 4. Offscreen Document Cancellation, Tensor.dispose() & Idle Teardown
//    (Bugs #12, #13, #17)
// ---------------------------------------------------------------------------
test("Bugs #12, #13, #17: Offscreen cancellation, explicit Tensor.dispose(), Inf resilience & idle close", async () => {
  // Rewrite ESM imports in offscreen.js to execute inside a controlled VM with real ORT + spy Tensor
  let createdTensors = 0;
  let disposedTensors = 0;
  let releasedSessions = 0;
  let injectInfOnce = false;

  class SpyTensor extends ort.Tensor {
    constructor(type, data, dims) {
      super(type, data, dims);
      createdTensors += 1;
    }
    dispose() {
      disposedTensors += 1;
      return super.dispose();
    }
  }

  const wrappedOrt = {
    ...ort,
    env: { wasm: { wasmPaths: "", numThreads: 1, simd: true } },
    Tensor: SpyTensor,
    InferenceSession: {
      async create(buf, opts) {
        const realSession = await ort.InferenceSession.create(
          new Uint8Array(buf),
          opts,
        );
        return {
          inputNames: realSession.inputNames,
          outputNames: realSession.outputNames,
          async run(feeds) {
            const realOut = await realSession.run(feeds);
            const realLogits = realOut.logits;
            const copy = Float32Array.from(realLogits.data);
            if (injectInfOnce && copy.length > 2) {
              copy[2] = Infinity; // Bug #17 single-point +Infinity resilience check
              injectInfOnce = false;
            }
            realLogits.dispose();
            const wrapped = {
              logits: new SpyTensor("float32", copy, realLogits.dims),
            };
            if (realOut.hidden_states) {
              const hsCopy = Float32Array.from(realOut.hidden_states.data);
              const hsDims = realOut.hidden_states.dims;
              realOut.hidden_states.dispose();
              wrapped.hidden_states = new SpyTensor("float32", hsCopy, hsDims);
            }
            return wrapped;
          },
          async release() {
            releasedSessions += 1;
            return realSession.release();
          },
        };
      },
    },
  };

  let onMessageListener = null;
  const sentMessages = [];
  const chromeMock = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      onMessage: {
        addListener(fn) {
          onMessageListener = fn;
        },
      },
      async sendMessage(msg) {
        sentMessages.push(msg);
        return { ok: true };
      },
    },
  };

  const fetchMock = async (url) => {
    if (url.endsWith("inference_config.json")) {
      return { json: async () => inferenceConfigJson };
    }
    if (url.endsWith("tokenizer.json")) {
      return { json: async () => tokenizerJson };
    }
    if (url.endsWith("sponsor_tagger_int8.onnx")) {
      return {
        arrayBuffer: async () =>
          onnxModelBuffer.buffer.slice(
            onnxModelBuffer.byteOffset,
            onnxModelBuffer.byteOffset + onnxModelBuffer.byteLength,
          ),
      };
    }
    if (
      inferenceConfigJson.global_head_onnx_file &&
      url.endsWith(inferenceConfigJson.global_head_onnx_file)
    ) {
      const headBuf = fs.readFileSync(
        path.join(ROOT, "model_assets", inferenceConfigJson.global_head_onnx_file),
      );
      return {
        arrayBuffer: async () =>
          headBuf.buffer.slice(headBuf.byteOffset, headBuf.byteOffset + headBuf.byteLength),
      };
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  // Link and evaluate offscreen.js as a real vm.SourceTextModule if available, or lightweight wrapper
  const offscreenSrc = fs
    .readFileSync(path.join(ROOT, "offscreen.js"), "utf8")
    .replace(/import\s+\{[^}]+\}\s+from\s+"\.\/tokenizer\.js";/, "")
    .replace(/import\s+\{[\s\S]*?\}\s+from\s+"\.\/subtitle_segment\.js";/, "");

  const sandbox = {
    globalThis: null,
    ort: wrappedOrt,
    chrome: chromeMock,
    fetch: fetchMock,
    performance,
    console,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    BigInt,
    BigInt64Array,
    Float32Array,
    Float64Array,
    Number,
    BertWordPieceTokenizer,
    DEFAULT_INFERENCE_OPTIONS: {
      maxLength: 512,
      overlapTokens: 128,
      clsTokenId: 101,
      sepTokenId: 102,
      padTokenId: 0,
      triggerTh: 0.85,
      expandTh: 0.5,
      temperature: 1.0,
      useTitle: false,
      titlePrefix: "标题: ",
      maxTitleTokens: 48,
      maxGapSec: 3.0,
      minDurationSec: 8.0,
      minLines: 3,
      maxSegments: 3,
      maxAdDurationRatio: 0.45,
      singleSegmentMaxAdRatio: 0.7,
    },
    buildSlidingWindows,
    cleanLineText,
    fuseAdAware,
    fuseCenterWeighted,
    parseSubtitleBody,
    postprocessSegments,
    safeSigmoid,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(offscreenSrc, sandbox, { filename: "offscreen.js" });
  assert.ok(onMessageListener, "offscreen.js must register onMessage listener");

  const invokeOffscreen = (msg) =>
    new Promise((resolve) => {
      const asyncReply = onMessageListener(msg, {}, resolve);
      if (!asyncReply) resolve(undefined);
    });

  // Build a long subtitle body (~160 lines -> 8+ windows at maxLength=128)
  const longBody = Array.from({ length: 160 }, (_, i) => ({
    from: i * 3,
    to: i * 3 + 2.5,
    content: `这是第${i}行长视频测试字幕内容用于产生多个滑窗检验中途取消能力`,
  }));

  // Launch long inference (requestId: 501) and cancel it 25ms later
  const longPromise = invokeOffscreen({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 501,
    body: longBody,
    options: { maxLength: 128, overlapTokens: 32, idleTimeoutMs: 60 },
  });

  await new Promise((r) => setTimeout(r, 25));
  onMessageListener(
    { target: "offscreen", type: "OFFSCREEN_CANCEL", requestId: 501 },
    {},
    () => {},
  );

  const cancelResp = await longPromise;
  assert.equal(cancelResp.ok, false);
  assert.equal(cancelResp.cancelled, true);

  // Immediately run a short inference with +Infinity injected (Bug #17 + Bug #13 dispose check)
  const tensorsBeforeShort = createdTensors;
  injectInfOnce = true;
  const shortResp = await invokeOffscreen({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 502,
    body: [
      { from: 0, to: 4, content: "感谢转转APP对本期视频的大力支持" },
      { from: 4, to: 8, content: "点击评论区置顶链接领取专属VIP优惠券" },
      { from: 8, to: 13, content: "旧手机卖转转官方验机顺丰上门取件" },
    ],
    options: { videoDuration: 120, idleTimeoutMs: 60 },
  });

  assert.equal(shortResp.ok, true, `Short inference should succeed even with +Infinity logit`);
  assert.ok(createdTensors > tensorsBeforeShort, "Tensors must have been allocated");
  assert.equal(
    disposedTensors,
    createdTensors,
    `Every allocated Tensor must be disposed (${disposedTensors} === ${createdTensors})`,
  );

  // Wait for 60ms idle timer -> session.release() and OFFSCREEN_IDLE_CLOSE sent
  await new Promise((r) => setTimeout(r, 110));
  const expectedReleased = inferenceConfigJson.global_head_onnx_file ? 2 : 1;
  assert.equal(
    releasedSessions,
    expectedReleased,
    `Idle Offscreen should release all ${expectedReleased} InferenceSession(s)`,
  );
  assert.ok(
    sentMessages.some((m) => m.type === "OFFSCREEN_IDLE_CLOSE"),
    "Idle Offscreen should notify background via OFFSCREEN_IDLE_CLOSE",
  );
});

// ---------------------------------------------------------------------------
// 5. Background Service Worker: Lowercase BVID, *.hdslb.com CC Subtitles,
//    Multi-P Duration, Per-Tab Cancellation & Idle Close (Bugs #4, #8, #12, #13, #16)
// ---------------------------------------------------------------------------
test("Bugs #4, #8, #12, #13, #16: background.js BVID normalization, *.hdslb.com CC fetch, multi-P duration & per-tab cancel", async () => {
  const md5Src = fs.readFileSync(path.join(ROOT, "vendor/md5-lite.min.js"), "utf8");
  const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

  let bgListener = null;
  const fetchCalls = [];
  const offscreenMessages = [];
  let offscreenOpen = false;
  let closeDocumentCalls = 0;

  const fetchMock = async (urlStr, init = {}) => {
    fetchCalls.push({ url: urlStr, credentials: init.credentials });
    const u = new URL(urlStr);
    if (u.pathname === "/x/web-interface/nav") {
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            wbi_img: {
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
            },
          },
        }),
      };
    }
    if (u.pathname === "/x/web-interface/view") {
      const reqBvid = u.searchParams.get("bvid");
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            bvid: `BV${reqBvid.slice(2)}`, // API always returns uppercase BV
            aid: 998877,
            cid: 1001,
            title: "多P测试视频",
            duration: 6000, // Total multi-P sum
            pages: [
              { page: 1, cid: 1001, duration: 5880 },
              { page: 2, cid: 1002, duration: 120 }, // Part 2 is 120s
            ],
          },
        }),
      };
    }
    if (u.pathname === "/x/player/wbi/v2") {
      const cid = u.searchParams.get("cid");
      const bvid = u.searchParams.get("bvid");
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            bvid,
            aid: 998877,
            cid: Number(cid),
            subtitle: {
              subtitles: [
                {
                  lan: "zh-CN",
                  // Protocol-http on i0.hdslb.com CC CDN (Bug #8)
                  subtitle_url: "http://i0.hdslb.com/bfs/subtitle/manual_cc_track.json",
                },
              ],
            },
          },
        }),
      };
    }
    if (u.hostname === "i0.hdslb.com") {
      return {
        ok: true,
        json: async () => ({
          body: [
            { from: 10, to: 22, content: "人工CC中文字幕恰饭段" },
          ],
        }),
      };
    }
    throw new Error(`Unexpected fetch in background test: ${urlStr}`);
  };

  let slowFirstInferResolve = null;
  const chromeMock = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      getContexts: async () => (offscreenOpen ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : []),
      onMessage: {
        addListener(fn) {
          bgListener = fn;
        },
      },
      async sendMessage(payload) {
        offscreenMessages.push(payload);
        if (payload.type === "OFFSCREEN_CANCEL") {
          if (slowFirstInferResolve) {
            slowFirstInferResolve({ ok: false, cancelled: true });
            slowFirstInferResolve = null;
          }
          return { ok: true };
        }
        if (payload.type === "OFFSCREEN_INFER") {
          if (payload.requestId === 1 && slowFirstInferResolve === "WAIT") {
            return new Promise((resolve) => {
              slowFirstInferResolve = resolve;
            });
          }
          return {
            ok: true,
            segments: [{ start: 10, end: 22, duration: 12, mean_prob: 0.96, max_prob: 0.98 }],
            maxSubtitleEnd: 22,
            circuitBroken: false,
            lineCount: 1,
            timing: { tokenize_ms: 1, inference_ms: 10, total_ms: 11, num_windows: 1, avg_window_ms: 10 },
          };
        }
        return undefined;
      },
    },
    offscreen: {
      async createDocument() {
        offscreenOpen = true;
      },
      async closeDocument() {
        offscreenOpen = false;
        closeDocumentCalls += 1;
      },
    },
  };

  const bgSandbox = {
    importScripts: (rel) => {
      assert.equal(rel, "vendor/md5-lite.min.js");
      vm.runInContext(md5Src, bgSandbox);
    },
    chrome: chromeMock,
    fetch: fetchMock,
    URL,
    console,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    Date,
    Math,
    Map,
    Set,
    Promise,
    encodeURIComponent,
  };
  vm.createContext(bgSandbox);
  vm.runInContext(
    `globalThis.self = globalThis;
     globalThis.WorkerGlobalScope = class WorkerGlobalScope {
       static [Symbol.hasInstance](x) { return x === globalThis; }
     };`,
    bgSandbox,
  );
  vm.runInContext(bgSrc, bgSandbox, { filename: "background.js" });

  const sendToBg = (msg, sender = { tab: { id: 42 } }) =>
    new Promise((resolve) => {
      bgListener(msg, sender, resolve);
    });

  // 1) Lowercase `bv` prefix + multi-P page=2 + i0.hdslb.com manual CC track
  const resp = await sendToBg({
    type: "ANALYZE_VIDEO",
    bvid: "bv1xx411c7mD",
    page: 2,
  });
  assert.equal(resp.ok, true);
  assert.equal(resp.bvid, "BV1xx411c7mD", "Lowercase bv prefix normalized to uppercase BV while preserving Base58 case");
  assert.equal(resp.cid, 1002);
  assert.equal(resp.duration, 120, "Multi-P must use matchedPage.duration (120s), not total sum (6000s)");
  assert.equal(resp.lan, "zh-CN");

  const ccFetch = fetchCalls.find((c) => c.url.includes("i0.hdslb.com"));
  assert.ok(ccFetch, "Must fetch CC subtitle from i0.hdslb.com");
  assert.ok(ccFetch.url.startsWith("https://i0.hdslb.com/"), "Must upgrade http: to https:");
  assert.equal(ccFetch.credentials, "omit", "Must omit cookies on *.hdslb.com CDN");

  // Untrusted domain check
  await assert.rejects(
    () => vm.runInContext(`fetchSubtitleBodyJson("https://evil.example.com/sub.json")`, bgSandbox),
    /不允许的字幕域名/,
  );

  // 2) Per-tab cancellation when Tab 77 switches from video 1 to video 2
  // Reset request counter test on fresh uncached BVIDs
  slowFirstInferResolve = "WAIT";
  // Wait: requestId=1 already ran above, so make the next slow one wait:
  chromeMock.runtime.sendMessage = async (payload) => {
    offscreenMessages.push(payload);
    if (payload.type === "OFFSCREEN_CANCEL") {
      if (typeof slowFirstInferResolve === "function") {
        slowFirstInferResolve({ ok: false, cancelled: true });
      }
      return { ok: true };
    }
    if (payload.type === "OFFSCREEN_INFER" && payload.requestId === 2) {
      return new Promise((resolve) => {
        slowFirstInferResolve = resolve;
      });
    }
    return {
      ok: true,
      segments: [],
      maxSubtitleEnd: 22,
      circuitBroken: false,
      lineCount: 1,
      timing: { tokenize_ms: 1, inference_ms: 5, total_ms: 6, num_windows: 1, avg_window_ms: 5 },
    };
  };

  const pOld = sendToBg({ type: "ANALYZE_VIDEO", bvid: "BV1oldVid001", page: 1 }, { tab: { id: 77 } });
  await new Promise((r) => setTimeout(r, 20));
  const pNew = sendToBg({ type: "ANALYZE_VIDEO", bvid: "BV1newVid002", page: 1 }, { tab: { id: 77 } });

  const [resOld, resNew] = await Promise.all([pOld, pNew]);
  assert.equal(resOld.cancelled, true, "Superseded request on same tab must be cancelled");
  assert.equal(resNew.ok, true, "Latest request on same tab must complete");
  assert.ok(
    offscreenMessages.some((m) => m.type === "OFFSCREEN_CANCEL" && m.requestId === 2),
    "Background must send OFFSCREEN_CANCEL for superseded requestId",
  );

  // 3) Idle close message closes Offscreen Document
  const closeResp = await sendToBg({ type: "OFFSCREEN_IDLE_CLOSE" }, {});
  assert.equal(closeResp.ok, true);
  assert.equal(closeResp.closed, true);
  assert.equal(closeDocumentCalls, 1);
});

// ---------------------------------------------------------------------------
// 6. Content Script Player State Machine: Cold-Start Opening Ad, SPA Switch,
//    0ms pushState Race Guard, Tail Clamp & Async Progress Bar Mount
//    (Bugs #4, #5, #6, #7, #14, #16)
// ---------------------------------------------------------------------------
test("Bugs #4, #5, #6, #7, #14, #16: content.js opening ad skip, SPA pushState guard, tail clamp & async marker mount", async () => {
  const contentSrc = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");

  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName;
      this.className = "";
      this.id = "";
      this.style = { position: "relative" };
      this.dataset = {};
      this.children = [];
      this.listeners = new Map();
      this.parentNode = null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, evt = { stopPropagation() {} }) {
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (sel.startsWith(".") && child.className.split(/\s+/).includes(sel.slice(1))) {
            results.push(child);
          } else if (sel.startsWith("#") && child.id === sel.slice(1)) {
            results.push(child);
          } else if (child.tagName.toLowerCase() === sel.toLowerCase()) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return results;
    }
  }

  const head = new FakeElement("head");
  const body = new FakeElement("body");
  const playerArea = new FakeElement("div");
  playerArea.className = "bpx-player-video-area";
  const videoEl = new FakeElement("video");
  videoEl.currentTime = 0;
  videoEl.duration = 300;
  videoEl.seeking = false;
  playerArea.appendChild(videoEl);
  body.appendChild(playerArea);

  let progressBarEl = null; // Intentionally unmounted initially to test Bug #14!

  const documentMock = {
    head,
    body,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => head.querySelector(`#${id}`) || body.querySelector(`#${id}`),
    querySelector(sel) {
      if (sel === ".bpx-player-video-area video") return videoEl;
      if (sel === ".bpx-player-progress-schedule-wrap") return progressBarEl;
      return body.querySelector(sel) || head.querySelector(sel);
    },
    querySelectorAll(sel) {
      const list = [...head.querySelectorAll(sel), ...body.querySelectorAll(sel)];
      if (progressBarEl) list.push(...progressBarEl.querySelectorAll(sel));
      return list;
    },
  };

  const locationState = { href: "https://www.bilibili.com/video/bv1openAd001" };
  const pendingResponders = new Map();
  const analyzeRequests = [];
  const intervals = [];

  const chromeMock = {
    runtime: {
      sendMessage(msg) {
        analyzeRequests.push(msg);
        return new Promise((resolve) => {
          pendingResponders.set(msg.bvid, resolve);
        });
      },
    },
  };

  const windowListeners = new Map();
  const contentSandbox = {
    location: locationState,
    document: documentMock,
    window: {
      addEventListener(type, fn) {
        windowListeners.set(type, fn);
      },
    },
    getComputedStyle: (el) => ({ position: el.style.position || "relative" }),
    chrome: chromeMock,
    URL,
    console: { log() {}, warn() {}, error() {} },
    Date,
    Math,
    Number,
    String,
    Array,
    Set,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    setInterval(fn) {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval() {},
  };
  contentSandbox.globalThis = contentSandbox;

  vm.runInNewContext(contentSrc, contentSandbox, { filename: "content.js" });

  // Bug #16: lowercase bv1openAd001 normalized to BV1openAd001
  assert.equal(analyzeRequests.length, 1);
  assert.equal(analyzeRequests[0].bvid, "BV1openAd001");

  // Bug #5: Simulate cold-start linear playback for 2.5s while awaiting inference!
  for (const t of [0.5, 1.0, 1.5, 2.0, 2.5]) {
    videoEl.currentTime = t;
    videoEl.dispatch("timeupdate");
  }

  // Resolve opening ad [0, 25] + tail ad [275, 301.2] (overshooting duration=300 for Bug #7!)
  pendingResponders.get("BV1openAd001")({
    ok: true,
    status: "ready",
    duration: 300,
    maxSubtitleEnd: 301.2,
    segments: [
      { start: 0, end: 25, duration: 25, mean_prob: 0.98 },
      { start: 275, end: 301.2, duration: 26.2, mean_prob: 0.96 },
    ],
    lineCount: 80,
    timing: { num_windows: 2, inference_ms: 140 },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Opening ad MUST have been skipped to 25s (NOT misjudged as manual seek!)
  assert.equal(
    videoEl.currentTime,
    25,
    "Cold-start opening ad at t=2.5s must auto-skip to 25s instead of being dismissed",
  );

  // Bug #14: Progress bar was NOT in DOM when response arrived; mount it 100ms later!
  assert.equal(documentMock.querySelectorAll(".advance-marker").length, 0);
  progressBarEl = new FakeElement("div");
  progressBarEl.className = "bpx-player-progress-schedule-wrap";
  body.appendChild(progressBarEl);

  await new Promise((r) => setTimeout(r, 320));
  assert.equal(
    progressBarEl.querySelectorAll(".advance-marker").length,
    2,
    "Async-mounted progress bar must self-heal and render 2 yellow markers",
  );

  // Bug #7: Tail ad [275, 301.2] on a 300s video -> clamps to 300 - 0.8 = 299.2s and NEVER loops!
  const originalNow = Date.now;
  let fakeNow = originalNow() + 5000;
  contentSandbox.Date.now = () => fakeNow;

  videoEl.currentTime = 276.0;
  videoEl.dispatch("timeupdate");
  assert.ok(
    Math.abs(videoEl.currentTime - 299.2) < 1e-6,
    `Tail skip must clamp to duration - 0.8 (299.2), got ${videoEl.currentTime}`,
  );

  // Simulate MSE clamping currentTime back to 298.0s (< 299.2 - 0.35) after cooldown expires!
  fakeNow += 5000;
  videoEl.currentTime = 298.0;
  videoEl.dispatch("timeupdate");
  assert.equal(
    videoEl.currentTime,
    298.0,
    "Already-skipped tail segment must NOT infinite-loop re-skip when clamped",
  );

  // Bug #6: SPA pushState to a new video -> immediate timeupdate BEFORE 800ms interval!
  locationState.href = "https://www.bilibili.com/video/BV1nextVd002";
  videoEl.currentTime = 1.2; // Inside old video's [0, 25] segment!
  fakeNow += 5000;
  videoEl.dispatch("timeupdate");

  assert.equal(
    videoEl.currentTime,
    1.2,
    "0ms route guard must prevent stale segments from skipping new video after pushState",
  );
  assert.equal(analyzeRequests[analyzeRequests.length - 1].bvid, "BV1nextVd002");

  // Bug #4 (frontend live duration fuse): Backend didn't know duration (0), returns 25s ad,
  // then <video> metadata reveals duration = 50s (50% > 35%) -> frontend trips fuse!
  videoEl.duration = NaN;
  pendingResponders.get("BV1nextVd002")({
    ok: true,
    status: "ready",
    duration: 0,
    maxSubtitleEnd: 0,
    segments: [{ start: 10, end: 35, duration: 25, mean_prob: 0.95 }],
    lineCount: 20,
    timing: { num_windows: 1, inference_ms: 50 },
  });
  await new Promise((r) => setTimeout(r, 20));

  videoEl.duration = 50; // 25 / 50 = 50% > 35%
  videoEl.dispatch("loadedmetadata");
  fakeNow += 5000;
  videoEl.currentTime = 12.0;
  videoEl.dispatch("timeupdate");
  assert.equal(
    videoEl.currentTime,
    12.0,
    "Frontend circuit breaker must clear segments when live video.duration reveals >35% ratio",
  );

  contentSandbox.Date.now = originalNow;
});

// ---------------------------------------------------------------------------
// 7. REPORT.md Regression Suite: H-01, M-01, M-02, M-03, M-04, L-01, L-04
// ---------------------------------------------------------------------------
test("REPORT H-01 & M-02: manual seek during MSE seeking, 3x/background playback skip, opening ad replay & SPA cached stream guard", async () => {
  const contentSrc = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");

  class FakeElement {
    constructor(tagName) {
      this.tagName = tagName;
      this.className = "";
      this.id = "";
      this.style = { position: "relative" };
      this.dataset = {};
      this.children = [];
      this.listeners = new Map();
      this.parentNode = null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, evt = { stopPropagation() {} }) {
      for (const fn of this.listeners.get(type) || []) {
        fn(evt);
      }
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const results = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (sel.startsWith(".") && child.className.split(/\s+/).includes(sel.slice(1))) {
            results.push(child);
          } else if (sel.startsWith("#") && child.id === sel.slice(1)) {
            results.push(child);
          } else if (child.tagName.toLowerCase() === sel.toLowerCase()) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return results;
    }
  }

  const head = new FakeElement("head");
  const body = new FakeElement("body");
  const playerArea = new FakeElement("div");
  playerArea.className = "bpx-player-video-area";
  const progressBarEl = new FakeElement("div");
  progressBarEl.className = "bpx-player-progress-schedule-wrap";
  body.appendChild(progressBarEl);

  const videoEl = new FakeElement("video");
  videoEl.currentTime = 0;
  videoEl.duration = 300;
  videoEl.playbackRate = 1.0;
  videoEl.seeking = false;
  videoEl.readyState = 4;
  videoEl.currentSrc = "blob:https://www.bilibili.com/stream-video-1";
  playerArea.appendChild(videoEl);
  body.appendChild(playerArea);

  const documentMock = {
    head,
    body,
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => head.querySelector(`#${id}`) || body.querySelector(`#${id}`),
    querySelector(sel) {
      if (sel === ".bpx-player-video-area video") return videoEl;
      if (sel === ".bpx-player-progress-schedule-wrap") return progressBarEl;
      return body.querySelector(sel) || head.querySelector(sel);
    },
    querySelectorAll(sel) {
      return [
        ...head.querySelectorAll(sel),
        ...body.querySelectorAll(sel),
        ...progressBarEl.querySelectorAll(sel),
      ];
    },
  };

  const locationState = { href: "https://www.bilibili.com/festival/2026newyear?bvid=BV1seekTest1" };
  const responders = new Map();
  let fakeNow = 1_700_000_000_000;
  const windowListeners = new Map();

  const contentSandbox = {
    location: locationState,
    document: documentMock,
    window: {
      addEventListener(type, fn) {
        windowListeners.set(type, fn);
      },
    },
    getComputedStyle: (el) => ({ position: el.style.position || "relative" }),
    chrome: {
      runtime: {
        sendMessage(msg) {
          return new Promise((resolve) => {
            responders.set(msg.bvid, resolve);
          });
        },
      },
    },
    URL,
    console: { log() {}, warn() {}, error() {} },
    Date: { now: () => fakeNow },
    Math,
    Number,
    String,
    Array,
    Set,
    Boolean,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval() {},
  };
  contentSandbox.globalThis = contentSandbox;

  vm.runInNewContext(contentSrc, contentSandbox, { filename: "content.js" });

  // Video 1 has 3 segments: opening [0, 20], mid-roll [60, 85], second mid-roll [120, 145] (duration 300s -> 70/300 = 23.3% <= 35%)
  responders.get("BV1seekTest1")({
    ok: true,
    status: "ready",
    duration: 300,
    maxSubtitleEnd: 295,
    segments: [
      { start: 0, end: 20, duration: 20, mean_prob: 0.97 },
      { start: 60, end: 85, duration: 25, mean_prob: 0.96 },
      { start: 120, end: 145, duration: 25, mean_prob: 0.95 },
    ],
    lineCount: 90,
    timing: { num_windows: 2, inference_ms: 80 },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Initial opening ad [0, 20] skipped immediately to 20s
  assert.equal(videoEl.currentTime, 20);

  // 1) H-01 Forward: User watches at 50.0s, then clicks progress bar at 65.0s (inside [60, 85]).
  // Browser sets video.seeking = true and fires `seeking` + `timeupdate` BEFORE `seeked`.
  fakeNow += 5000;
  videoEl.currentTime = 50.0;
  videoEl.dispatch("timeupdate");

  fakeNow += 100;
  videoEl.currentTime = 65.0;
  videoEl.seeking = true;
  videoEl.dispatch("seeking");
  videoEl.dispatch("timeupdate"); // Previously overwrote lastObservedTime = 65.0!

  fakeNow += 400;
  videoEl.seeking = false;
  videoEl.dispatch("seeked");
  fakeNow += 250;
  videoEl.currentTime = 65.25;
  videoEl.dispatch("timeupdate");

  assert.equal(
    videoEl.currentTime,
    65.25,
    "H-01: User deliberate manual seek into [60, 85] must NOT be forcibly skipped after MSE seeking=true timeupdate",
  );

  // 2) H-01 Reverse: User watches at 3.0x speed in a background-throttled tab (1.2s wall clock -> 3.6s media jump > 1.5s)
  videoEl.playbackRate = 3.0;
  fakeNow += 3000;
  videoEl.currentTime = 118.0;
  videoEl.dispatch("timeupdate");

  fakeNow += 1200; // 1.2s wall-clock elapsed -> 3.6s linear advance at 3.0x
  videoEl.currentTime = 121.6; // > seg.start (120) + 1.0, delta = 3.6 > 1.5
  videoEl.dispatch("timeupdate");

  assert.equal(
    videoEl.currentTime,
    145,
    "H-01: 3.0x playback / background tab throttled timeupdate (delta=3.6s) must still auto-skip [120, 145]",
  );
  videoEl.playbackRate = 1.0;

  // 3) M-02 Part 1: Replay / rewind back to 00:00 unlocks opening ad [0, 20] (seg.start <= 0.5s)
  fakeNow += 5000;
  videoEl.currentTime = 200.0;
  videoEl.dispatch("timeupdate");

  fakeNow += 300;
  videoEl.currentTime = 0.1;
  videoEl.seeking = true;
  videoEl.dispatch("seeking");
  videoEl.seeking = false;
  videoEl.dispatch("seeked");

  assert.equal(
    videoEl.currentTime,
    20,
    "M-02: Replaying or rewinding to 0.1s must unlock and re-skip opening ad [0, 20]",
  );

  // 4) M-02 Part 2: SPA navigation to cached Video 2 while reused <video> still holds Video 1's stream at 15.0s
  fakeNow += 5000;
  videoEl.currentTime = 15.0; // Playing Video 1 at 15.0s
  videoEl.dispatch("timeupdate");

  locationState.href = "https://www.bilibili.com/video/BV1cachedVd2";
  windowListeners.get("popstate")();

  // Cached response returns in ~1ms while videoEl STILL has stream-video-1 and currentTime = 15.0s!
  responders.get("BV1cachedVd2")({
    ok: true,
    cached: true,
    status: "ready",
    duration: 240,
    maxSubtitleEnd: 235,
    segments: [{ start: 0, end: 25, duration: 25, mean_prob: 0.98 }],
    lineCount: 70,
    timing: { num_windows: 2, inference_ms: 0 },
  });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(
    videoEl.currentTime,
    15.0,
    "M-02: Cached SPA response must wait for <video> media swap instead of skipping old stream at 15.0s",
  );

  // Old stream fires one final timeupdate before teardown -> still ignored
  fakeNow += 100;
  videoEl.currentTime = 15.2;
  videoEl.dispatch("timeupdate");
  assert.equal(videoEl.currentTime, 15.2);

  // Now Bilibili player attaches Video 2's new MSE blob stream and loads metadata at t=0.2s
  videoEl.currentSrc = "blob:https://www.bilibili.com/stream-video-2";
  videoEl.readyState = 0;
  videoEl.currentTime = 0.2;
  videoEl.dispatch("loadstart");
  assert.equal(videoEl.currentTime, 0.2, "Wait until readyState >= 1 (loadedmetadata) before seeking");

  videoEl.readyState = 1;
  videoEl.duration = 240;
  videoEl.dispatch("loadedmetadata");

  assert.equal(
    videoEl.currentTime,
    25,
    "M-02: Once new stream metadata loads, opening ad [0, 25] on cached Video 2 must auto-skip to 25s",
  );
});

test("REPORT L-01, M-01 & M-03: Offscreen short-subtitle cold-start bypass, idle release TOCTOU guard & duration=0 fuse", async () => {
  let modelFetchCount = 0;
  let sessionCreateCount = 0;
  let releaseGateResolve = null;

  const mockOrt = {
    env: { wasm: { wasmPaths: "", numThreads: 1, simd: true } },
    Tensor: ort.Tensor,
    InferenceSession: {
      async create() {
        sessionCreateCount += 1;
        return {
          inputNames: ["input_ids", "attention_mask"],
          outputNames: ["logits"],
          async run(feeds) {
            const seqLen = feeds.input_ids.dims[1];
            // Emit high positive logits (8.0 -> prob ~0.9997) for every token so ad lines trigger
            const data = new Float32Array(seqLen).fill(8.0);
            return { logits: new ort.Tensor("float32", data, [1, seqLen]) };
          },
          async release() {
            if (releaseGateResolve === "HOLD") {
              await new Promise((resolve) => {
                releaseGateResolve = resolve;
              });
            }
          },
        };
      },
    },
  };

  let listener = null;
  const sentMessages = [];
  const offscreenSrc = fs
    .readFileSync(path.join(ROOT, "offscreen.js"), "utf8")
    .replace(/import\s+\{[^}]+\}\s+from\s+"\.\/tokenizer\.js";/, "")
    .replace(/import\s+\{[\s\S]*?\}\s+from\s+"\.\/subtitle_segment\.js";/, "");

  const sandbox = {
    globalThis: null,
    ort: mockOrt,
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        onMessage: { addListener: (fn) => { listener = fn; } },
        async sendMessage(msg) {
          sentMessages.push(msg);
          return { ok: true };
        },
      },
    },
    fetch: async (url) => {
      modelFetchCount += 1;
      if (url.endsWith("inference_config.json")) {
        return { json: async () => ({ ...inferenceConfigJson, global_head_onnx_file: null }) };
      }
      if (url.endsWith("tokenizer.json")) return { json: async () => tokenizerJson };
      if (url.endsWith("sponsor_tagger_int8.onnx")) return { arrayBuffer: async () => new ArrayBuffer(16) };
      throw new Error(`Unexpected URL ${url}`);
    },
    performance,
    console,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    BigInt,
    BigInt64Array,
    Float32Array,
    Float64Array,
    Number,
    BertWordPieceTokenizer,
    DEFAULT_INFERENCE_OPTIONS: {
      maxLength: 512,
      overlapTokens: 128,
      clsTokenId: 101,
      sepTokenId: 102,
      padTokenId: 0,
      triggerTh: 0.85,
      expandTh: 0.5,
      temperature: 1.0,
      useTitle: false,
      titlePrefix: "标题: ",
      maxTitleTokens: 48,
      maxGapSec: 3.0,
      minDurationSec: 8.0,
      minLines: 3,
      maxSegments: 3,
      maxAdDurationRatio: 0.45,
      singleSegmentMaxAdRatio: 0.7,
    },
    buildSlidingWindows,
    cleanLineText,
    fuseAdAware,
    fuseCenterWeighted,
    parseSubtitleBody,
    postprocessSegments,
    safeSigmoid,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(offscreenSrc, sandbox, { filename: "offscreen.js" });

  const invoke = (msg) =>
    new Promise((resolve) => {
      const asyncReply = listener(msg, {}, resolve);
      if (!asyncReply) resolve(undefined);
    });

  // 1) L-01: Empty body [] and 2-line body (< minLines=3) MUST NOT trigger getEngine() / ONNX load
  const emptyResp = await invoke({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 1,
    body: [],
    options: { idleTimeoutMs: 5000 },
  });
  assert.equal(emptyResp.ok, true);
  assert.equal(emptyResp.segments.length, 0);
  assert.equal(sessionCreateCount, 0, "L-01: Empty subtitle body must not load ONNX session");
  assert.equal(modelFetchCount, 0, "L-01: Empty subtitle body must not fetch model assets");

  const twoLineResp = await invoke({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 2,
    body: [
      { from: 0, to: 5, content: "第一句短字幕" },
      { from: 5, to: 12, content: "第二句短字幕" },
    ],
    options: { idleTimeoutMs: 5000 },
  });
  assert.equal(twoLineResp.ok, true);
  assert.equal(twoLineResp.lineCount, 2);
  assert.equal(sessionCreateCount, 0, "L-01: < minLines (2 < 3) subtitles must bypass ONNX cold start");

  // 2) M-03: videoDuration=0 in offscreen.js falls back to maxSubtitleEnd (50s) and trips 70% single-segment ratio fuse (40s / 50s = 80%)
  releaseGateResolve = "HOLD";
  const fuseResp = await invoke({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 3,
    body: [
      { from: 10, to: 25, content: "恰饭口播第一句测试" },
      { from: 25, to: 38, content: "恰饭口播第二句测试" },
      { from: 38, to: 50, content: "恰饭口播第三句测试" },
    ],
    options: { videoDuration: 0, idleTimeoutMs: 40 },
  });
  assert.equal(sessionCreateCount, 1);
  assert.equal(fuseResp.ok, true);
  assert.equal(
    fuseResp.circuitBroken,
    true,
    "M-03: Offscreen with videoDuration=0 must fall back to maxSubtitleEnd and trip 70% single-segment circuit breaker",
  );
  assert.equal(fuseResp.segments.length, 0);

  // 3) M-01: Wait 55ms so idle timer fires and pauses inside session.release(), then start a new inference!
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(typeof releaseGateResolve, "function", "Idle timer should be awaiting session.release()");

  const concurrentInferPromise = invoke({
    target: "offscreen",
    type: "OFFSCREEN_INFER",
    requestId: 4,
    body: [
      { from: 10, to: 14, content: "并发恢复第一句" },
      { from: 14, to: 18, content: "并发恢复第二句" },
      { from: 18, to: 23, content: "并发恢复第三句" },
    ],
    options: { videoDuration: 120, idleTimeoutMs: 5000 },
  });

  // Allow old session.release() to finish while requestId=4 is active
  releaseGateResolve();
  const concurrentResp = await concurrentInferPromise;
  assert.equal(concurrentResp.ok, true);
  assert.equal(concurrentResp.segments.length, 1);
  assert.equal(
    sentMessages.some((m) => m.type === "OFFSCREEN_IDLE_CLOSE"),
    false,
    "M-01: Offscreen must NOT send OFFSCREEN_IDLE_CLOSE when a new request arrived during session.release()",
  );
  assert.equal(sessionCreateCount, 2, "M-01: New engine cleanly recreated after prior release finished");
});

test("REPORT M-01, M-04, L-01 & L-04: manifest /festival/* route, WBI query-string key, AbortController timeout/cancel & Offscreen close TOCTOU", async () => {
  // L-04(a): /festival/* route covered in manifest.json
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.ok(
    manifest.content_scripts[0].matches.includes("https://www.bilibili.com/festival/*"),
    "L-04(a): manifest content_scripts.matches must include https://www.bilibili.com/festival/*",
  );

  const md5Src = fs.readFileSync(path.join(ROOT, "vendor/md5-lite.min.js"), "utf8");
  const bgSrc = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

  let bgListener = null;
  let offscreenOpen = false;
  let createDocCount = 0;
  let closeDocCount = 0;
  let holdGetContextsResolve = null;
  const abortedUrls = [];

  const fetchMock = async (urlStr, init = {}) => {
    const u = new URL(urlStr);
    const signal = init.signal;
    if (signal) {
      if (signal.aborted) {
        abortedUrls.push(urlStr);
        throw new Error("Aborted");
      }
    }

    if (u.pathname === "/x/web-interface/nav") {
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            wbi_img: {
              // L-04(b): WBI image URLs with query string dots and hash fragments
              img_url: "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png?v=1.2.3#hash.ext",
              sub_url: "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png?ts=9.9",
            },
          },
        }),
      };
    }

    if (u.pathname === "/x/web-interface/view") {
      const bvid = u.searchParams.get("bvid");
      if (bvid === "BV1hangView1" || bvid === "BV1hangTab01") {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              abortedUrls.push(urlStr);
              reject(new Error("Fetch aborted"));
            },
            { once: true },
          );
        });
      }
      const cidMap = {
        BV1emptySub1: 3001,
        BV1fastTab02: 3002,
        BV1toctouVd1: 3003,
      };
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            bvid,
            aid: 12345,
            cid: cidMap[bvid] || 3999,
            title: bvid,
            duration: 180,
          },
        }),
      };
    }

    if (u.pathname === "/x/player/wbi/v2") {
      const bvid = u.searchParams.get("bvid");
      const cid = Number(u.searchParams.get("cid"));
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            bvid,
            aid: 12345,
            cid,
            subtitle: {
              subtitles: [
                {
                  lan: "ai-zh",
                  subtitle_url: `https://aisubtitle.hdslb.com/bfs/ai_subtitle/${bvid}.json`,
                },
              ],
            },
          },
        }),
      };
    }

    if (u.hostname === "aisubtitle.hdslb.com") {
      if (u.pathname.endsWith("BV1emptySub1.json")) {
        return { ok: true, json: async () => ({ body: [] }) };
      }
      return {
        ok: true,
        json: async () => ({
          body: [
            { from: 10, to: 14, content: "测试字幕一" },
            { from: 14, to: 18, content: "测试字幕二" },
            { from: 18, to: 22, content: "测试字幕三" },
          ],
        }),
      };
    }

    throw new Error(`Unexpected URL: ${urlStr}`);
  };

  let failFirstSendOnce = false;
  const chromeMock = {
    runtime: {
      getURL: (p) => `chrome-extension://test/${p}`,
      async getContexts() {
        if (holdGetContextsResolve === "HOLD") {
          await new Promise((resolve) => {
            holdGetContextsResolve = resolve;
          });
        }
        return offscreenOpen ? [{ contextType: "OFFSCREEN_DOCUMENT" }] : [];
      },
      onMessage: {
        addListener(fn) {
          bgListener = fn;
        },
      },
      async sendMessage(payload) {
        if (payload.type === "OFFSCREEN_INFER") {
          if (failFirstSendOnce) {
            failFirstSendOnce = false;
            offscreenOpen = false; // Simulate closed channel on first attempt
            throw new Error("Receiving end does not exist");
          }
          if (!offscreenOpen) {
            throw new Error("Offscreen closed!");
          }
          return {
            ok: true,
            segments: [],
            maxSubtitleEnd: 22,
            circuitBroken: false,
            lineCount: 3,
            timing: { tokenize_ms: 1, inference_ms: 4, total_ms: 5, num_windows: 1, avg_window_ms: 4 },
          };
        }
        return { ok: true };
      },
    },
    offscreen: {
      async createDocument() {
        offscreenOpen = true;
        createDocCount += 1;
      },
      async closeDocument() {
        offscreenOpen = false;
        closeDocCount += 1;
      },
    },
  };

  const bgSandbox = {
    importScripts: () => vm.runInContext(md5Src, bgSandbox),
    chrome: chromeMock,
    fetch: fetchMock,
    AbortController,
    URL,
    Error,
    Number,
    String,
    Boolean,
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    Date,
    Math,
    Map,
    Set,
    Promise,
    encodeURIComponent,
  };
  vm.createContext(bgSandbox);
  vm.runInContext(
    `globalThis.self = globalThis;
     globalThis.WorkerGlobalScope = class WorkerGlobalScope {
       static [Symbol.hasInstance](x) { return x === globalThis; }
     };`,
    bgSandbox,
  );
  vm.runInContext(bgSrc, bgSandbox, { filename: "background.js" });

  const sendToBg = (msg, sender = { tab: { id: 88 } }) =>
    new Promise((resolve) => {
      bgListener(msg, sender, resolve);
    });

  // 1) L-04(b) + L-01: WBI URLs with `?v=1.2.3#hash.ext` parse cleanly AND empty body [] skips Offscreen creation
  const emptySubResp = await sendToBg({
    type: "ANALYZE_VIDEO",
    bvid: "BV1emptySub1",
    page: 1,
  });
  assert.equal(emptySubResp.ok, true, `L-04(b): WBI key extraction failed: ${emptySubResp.error}`);
  assert.equal(emptySubResp.segments.length, 0);
  assert.equal(createDocCount, 0, "L-01: Empty subtitle body=[] must not create Offscreen Document");

  // 2) M-04 Timeout: Hanging /view request aborts cleanly after fetchTimeoutMs (50ms)
  const timeoutResp = await sendToBg(
    {
      type: "ANALYZE_VIDEO",
      bvid: "BV1hangView1",
      page: 1,
      options: { fetchTimeoutMs: 50 },
    },
    { tab: { id: 89 } },
  );
  assert.equal(timeoutResp.ok, false);
  assert.match(timeoutResp.error, /网络请求超时/);
  assert.ok(
    abortedUrls.some((u) => u.includes("BV1hangView1")),
    "M-04: Timed-out fetch must receive AbortSignal abort",
  );

  // 3) M-04 Per-Tab HTTP Abort: Hanging fetch on Tab 90 is immediately aborted when Tab 90 navigates
  const pHanging = sendToBg(
    { type: "ANALYZE_VIDEO", bvid: "BV1hangTab01", page: 1, options: { fetchTimeoutMs: 5000 } },
    { tab: { id: 90 } },
  );
  await new Promise((r) => setTimeout(r, 20));
  const pNext = sendToBg(
    { type: "ANALYZE_VIDEO", bvid: "BV1fastTab02", page: 1 },
    { tab: { id: 90 } },
  );
  const [resHanging, resNext] = await Promise.all([pHanging, pNext]);
  assert.equal(resHanging.cancelled, true, "M-04: Superseded in-flight HTTP fetch must return cancelled");
  assert.ok(
    abortedUrls.some((u) => u.includes("BV1hangTab01")),
    "M-04: Superseded tab request must immediately abort underlying fetch signal",
  );
  assert.equal(resNext.ok, true);
  assert.equal(offscreenOpen, true);

  // 4) M-01 Background TOCTOU & Retry Recreation:
  // Pause OFFSCREEN_IDLE_CLOSE mid-flight inside getContexts(), then start a new inference request!
  holdGetContextsResolve = "HOLD";
  const idleClosePromise = sendToBg({ type: "OFFSCREEN_IDLE_CLOSE" }, {});
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(typeof holdGetContextsResolve, "function");

  failFirstSendOnce = true; // Also verify retry loop recreates Offscreen if channel dropped!
  const toctouGate = holdGetContextsResolve;
  holdGetContextsResolve = null;
  const inferDuringClosePromise = sendToBg(
    { type: "ANALYZE_VIDEO", bvid: "BV1toctouVd1", page: 1 },
    { tab: { id: 91 } },
  );
  // Let ANALYZE_VIDEO finish mock metadata fetches and enter sendToOffscreen (inFlightOffscreenRequests === 1)
  await new Promise((r) => setTimeout(r, 10));
  toctouGate(); // Resume closeOffscreenDocumentIfIdle while inFlightOffscreenRequests > 0

  const [idleCloseResp, inferDuringCloseResp] = await Promise.all([
    idleClosePromise,
    inferDuringClosePromise,
  ]);
  assert.equal(
    idleCloseResp.closed,
    false,
    "M-01: closeOffscreenDocumentIfIdle must abort closing when inFlightOffscreenRequests > 0 after await",
  );
  assert.equal(closeDocCount, 0);
  assert.equal(
    inferDuringCloseResp.ok,
    true,
    "M-01: sendToOffscreen retry loop must re-ensure Offscreen Document and succeed",
  );
});

// ---------------------------------------------------------------------------
// 12. Ad-Aware Fusion (Sighted-Window Priority for Lead-In Preservation)
// ---------------------------------------------------------------------------
test("Ad-Aware fusion preserves sighted-window lead-in scores without inflating triggers", () => {
  const lines = [
    { line_idx: 0, from: 0, to: 4, content: "正常开头" },
    { line_idx: 1, from: 4, to: 8, content: "丝滑转折引入" },
    { line_idx: 2, from: 8, to: 12, content: "继续铺垫痛点" },
    { line_idx: 3, from: 12, to: 16, content: "正式口播品牌" },
    { line_idx: 4, from: 16, to: 20, content: "点击评论区领券" },
  ];

  // Window 0 is "blind" (max_prob=0.10 < 0.85) and puts high center weight on line 1 & 2.
  // Window 1 is "sighted" (sees the ad body: line 3=0.96, line 4=0.95) and recognizes line 1=0.52, line 2=0.68.
  const windowPredictions = [
    [
      { seqIdx: 0, prob: 0.01 },
      { seqIdx: 1, prob: 0.05 },
      { seqIdx: 2, prob: 0.10 },
    ],
    [
      { seqIdx: 1, prob: 0.52 },
      { seqIdx: 2, prob: 0.68 },
      { seqIdx: 3, prob: 0.96 },
      { seqIdx: 4, prob: 0.95 },
    ],
  ];

  const { triggerProbs, expandProbs } = fuseAdAware(lines.length, windowPredictions, {
    sightedTh: 0.85,
  });

  // Trigger probs stay equal to baseline center-weighted fusion (no extra trigger inflation)
  const baseline = fuseCenterWeighted(lines.length, windowPredictions).probs;
  for (let i = 0; i < lines.length; i++) {
    assert.ok(Math.abs(triggerProbs[i] - baseline[i]) < 1e-12);
  }

  // Expand probs for lines 1 & 2 use only the sighted window (Window 1), avoiding dilution by Window 0
  assert.ok(Math.abs(expandProbs[1] - 0.52) < 1e-12 && baseline[1] < 0.30, "Line 1 lead-in must not be diluted by blind window");
  assert.ok(Math.abs(expandProbs[2] - 0.68) < 1e-12 && baseline[2] < 0.50, "Line 2 lead-in must not be diluted by blind window");

  // Postprocess with expandProbs expands cleanly back to line 1 (4.0s)
  const res = postprocessSegments(lines, triggerProbs, {
    triggerTh: 0.85,
    expandTh: 0.45,
    expandProbs,
    minDurationSec: 8.0,
    minLines: 3,
    videoDuration: 300,
  });
  assert.equal(res.segments.length, 1);
  assert.equal(res.segments[0].start, 4);
  assert.equal(res.segments[0].end, 20);
  assert.deepEqual(res.segments[0].line_range, [1, 4]);
});

// ---------------------------------------------------------------------------
// 13. Chrome i18n Multi-Language Store Listing & Content UI Localization
// ---------------------------------------------------------------------------
test("Chrome i18n: multi-language _locales metadata limits & content.js UI localization", async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.default_locale, "en", "default_locale should be 'en' for English & global CWS discoverability");
  assert.equal(manifest.name, "__MSG_extName__");
  assert.equal(manifest.description, "__MSG_extDescription__");
  assert.ok(manifest.short_name && manifest.short_name.length <= 12);

  const locales = ["en", "zh_CN", "zh_TW"];
  const requiredKeys = ["extName", "extDescription", "markerTooltip", "toastSkipped", "toastUndo"];
  for (const locale of locales) {
    const msgPath = path.join(ROOT, "_locales", locale, "messages.json");
    assert.ok(fs.existsSync(msgPath), `Missing ${msgPath}`);
    const messages = JSON.parse(fs.readFileSync(msgPath, "utf8"));
    for (const key of requiredKeys) {
      assert.ok(
        messages[key] && typeof messages[key].message === "string" && messages[key].message.trim().length > 0,
        `Locale ${locale} missing non-empty "${key}"`,
      );
    }
    assert.ok(
      messages.extName.message.length <= 75,
      `Locale ${locale} extName length (${messages.extName.message.length}) exceeds CWS 75-char limit`,
    );
    assert.ok(
      messages.extDescription.message.length <= 132,
      `Locale ${locale} extDescription length (${messages.extDescription.message.length}) exceeds CWS 132-char limit`,
    );
  }

  // Verify content.js renders English UI text when chrome.i18n.getMessage returns English strings
  const enMessages = JSON.parse(
    fs.readFileSync(path.join(ROOT, "_locales/en/messages.json"), "utf8"),
  );
  const fakeEnI18n = {
    getMessage(key, substitutions) {
      const entry = enMessages[key];
      if (!entry) return "";
      let text = entry.message;
      const subs = Array.isArray(substitutions) ? substitutions : substitutions ? [substitutions] : [];
      if (entry.placeholders) {
        for (const [phName, phDef] of Object.entries(entry.placeholders)) {
          const idx = Number(String(phDef.content).replace("$", "")) - 1;
          const val = subs[idx] ?? "";
          text = text.replace(new RegExp(`\\$${phName}\\$`, "gi"), val);
        }
      }
      return text;
    },
  };

  function makeMiniEl(tagName) {
    const listeners = {};
    const children = [];
    return {
      tagName: tagName.toUpperCase(),
      className: "",
      id: "",
      title: "",
      type: "",
      textContent: "",
      style: {},
      dataset: {},
      children,
      appendChild(child) {
        children.push(child);
        return child;
      },
      addEventListener(ev, fn) {
        (listeners[ev] ||= []).push(fn);
      },
      removeEventListener() {},
      remove() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
  }

  const videoEl = makeMiniEl("video");
  videoEl.currentTime = 105;
  videoEl.duration = 600;
  videoEl.readyState = 4;
  videoEl.playbackRate = 1;
  videoEl.currentSrc = "blob:https://www.bilibili.com/en-i18n-test";
  const progressWrap = makeMiniEl("div");
  const playerArea = makeMiniEl("div");
  const bodyEl = makeMiniEl("body");
  const headEl = makeMiniEl("head");

  const documentStub = {
    head: headEl,
    body: bodyEl,
    getElementById: () => null,
    createElement: (tag) => makeMiniEl(tag),
    querySelector(sel) {
      if (sel === "video") return videoEl;
      if (sel === ".bpx-player-progress-schedule-wrap") return progressWrap;
      if (sel === ".bpx-player-video-area") return playerArea;
      return null;
    },
    querySelectorAll: () => [],
  };

  const sandbox = {
    window: {
      location: { href: "https://www.bilibili.com/video/BV1i18nTst12" },
      addEventListener() {},
      removeEventListener() {},
    },
    location: { href: "https://www.bilibili.com/video/BV1i18nTst12" },
    document: documentStub,
    getComputedStyle: () => ({ position: "relative" }),
    chrome: {
      i18n: fakeEnI18n,
      runtime: {
        lastError: null,
        async sendMessage() {
          return {
            ok: true,
            status: "ready",
            circuitBroken: false,
            duration: 600,
            maxSubtitleEnd: 590,
            segments: [{ start: 100, end: 130 }],
          };
        },
      },
    },
    console: { log() {}, warn() {}, error() {} },
    URL,
    Date,
    Math,
    Number,
    Set,
    Array,
    Object,
    String,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
  };

  const contentCode = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
  vm.runInNewContext(contentCode, sandbox);
  await new Promise((r) => setTimeout(r, 20));

  const markerLayer = progressWrap.children.find((c) => c.className === "advance-marker-layer");
  assert.ok(markerLayer && markerLayer.children.length === 1, "Progress marker should be rendered");
  assert.equal(
    markerLayer.children[0].title,
    "Possible sponsor segment 01:40 - 02:10",
    "Marker tooltip should use English i18n message",
  );

  const toastEl = playerArea.children.find((c) => c.className === "advance-toast");
  assert.ok(toastEl && toastEl.children.length === 2, "Skip toast should be rendered");
  assert.equal(
    toastEl.children[0].textContent,
    "Auto-skipped sponsor (01:40 - 02:10)",
    "Toast text should use English i18n message",
  );
  assert.equal(toastEl.children[1].textContent, "Undo", "Undo button should use English i18n message");
});

test("V4 title context injection: buildSlidingWindows prepends [CLS] title [SEP] cleanly without scoring title SEP", () => {
  const tokenizer = new BertWordPieceTokenizer(tokenizerJson);
  const titleIds = tokenizer.encodeIds("标题: 《复联5》剧透点评！").slice(0, 48);
  assert.ok(titleIds.length > 3, "Title should encode into >3 tokens");

  const lines = Array.from({ length: 12 }, (_, i) => ({
    line_idx: i,
    from: i * 3,
    to: i * 3 + 2.8,
    content: `测试字幕第${i}行内容用于验证滑动切窗标题前缀对齐`,
  }));
  const lineTokenIds = lines.map((l) => tokenizer.encodeIds(l.content));

  const winsWithTitle = buildSlidingWindows(lineTokenIds, lines, {
    clsTokenId: 101,
    sepTokenId: 102,
    maxLength: 80,
    overlapTokens: 20,
    titleTokenIds: titleIds,
  });
  const winsNoTitle = buildSlidingWindows(lineTokenIds, lines, {
    clsTokenId: 101,
    sepTokenId: 102,
    maxLength: 80,
    overlapTokens: 20,
  });

  assert.ok(winsWithTitle.length >= 2, "Should split into multiple windows under maxLength=80");
  const expectedHeaderLen = 1 + titleIds.length + 1; // [CLS] + titleIds + [SEP]
  for (const w of winsWithTitle) {
    assert.ok(w.inputIds.length <= 80, `Window length ${w.inputIds.length} must stay <= 80`);
    assert.equal(w.inputIds[0], 101);
    assert.deepEqual(w.inputIds.slice(1, 1 + titleIds.length), titleIds);
    assert.equal(w.inputIds[1 + titleIds.length], 102, "Title must end with [SEP]");
    assert.ok(w.linePositions.length > 0);
    // Title's trailing [SEP] MUST NOT be in linePositions
    for (const lp of w.linePositions) {
      assert.ok(lp.sepPos >= expectedHeaderLen, "Subtitle sepPos must come strictly after title header");
      assert.equal(w.inputIds[lp.sepPos], 102);
    }
  }
  assert.equal(winsNoTitle[0].inputIds[0], 101);
  assert.ok(
    winsNoTitle[0].linePositions[0].sepPos < winsWithTitle[0].linePositions[0].sepPos,
    "With-title sepPos must shift right by title header length",
  );
});

test("V5 two-stage video global head: offscreen.js fuses Stage 1 hidden_states + base_logits into Stage 2 and disposes all tensors", async () => {
  const offscreenSrc = fs
    .readFileSync(path.join(ROOT, "offscreen.js"), "utf8")
    .replace(/^import[\s\S]*?from\s+["'][^"']+["'];\s*/gm, "");

  let created = 0;
  let disposed = 0;
  let stage2Called = 0;
  let stage2Shape = null;

  class MockTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
      created += 1;
    }
    dispose() {
      disposed += 1;
    }
  }

  let onMessageListener = null;
  const H = 4;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    performance,
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    BigInt,
    BigInt64Array,
    Float32Array,
    Float64Array,
    Int32Array,
    Number,
    Math,
    Array,
    Object,
    Set,
    String,
    Promise,
    Error,
    fetch: async (url) => {
      if (url.endsWith("inference_config.json")) {
        return {
          json: async () => ({
            ...inferenceConfigJson,
            global_head_onnx_file: "video_global_head.onnx",
            hidden_size: H,
            use_title: false,
          }),
        };
      }
      if (url.endsWith("tokenizer.json")) {
        return { json: async () => tokenizerJson };
      }
      return { arrayBuffer: async () => new ArrayBuffer(16) };
    },
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://test/${p}`,
        sendMessage: async () => ({ ok: true }),
        onMessage: { addListener: (fn) => { onMessageListener = fn; } },
      },
    },
    ort: {
      env: { wasm: {} },
      Tensor: MockTensor,
      InferenceSession: {
        create: async (_buf) => {
          const isHead = stage2Called === -1; // first create is Stage 1, second is Stage 2
          if (!isHead && created === 0 && stage2Shape === null) {
            stage2Shape = "S1_CREATED";
            return {
              inputNames: ["input_ids", "attention_mask"],
              outputNames: ["logits", "hidden_states"],
              run: async (feeds) => {
                const seqLen = feeds.input_ids.dims[1];
                const logits = new Float32Array(seqLen).fill(-2.0);
                const hidden = new Float32Array(seqLen * H).fill(0.5);
                return {
                  logits: new MockTensor("float32", logits, [1, seqLen]),
                  hidden_states: new MockTensor("float32", hidden, [1, seqLen, H]),
                };
              },
              release: async () => {},
            };
          }
          return {
            inputNames: ["line_embs", "base_logits"],
            outputNames: ["logits"],
            run: async (feeds) => {
              stage2Called += 1;
              stage2Shape = feeds.line_embs.dims;
              const nLines = feeds.base_logits.dims[1];
              // Stage 2 rescues lines 1..4 into a clear sponsor segment!
              const out = new Float32Array(nLines).fill(-4.0);
              for (let i = 1; i <= 4 && i < nLines; i++) out[i] = 4.0;
              return { logits: new MockTensor("float32", out, [1, nLines]) };
            },
            release: async () => {},
          };
        },
      },
    },
    BertWordPieceTokenizer,
    DEFAULT_INFERENCE_OPTIONS: {
      maxLength: 512,
      overlapTokens: 256,
      clsTokenId: 101,
      sepTokenId: 102,
      padTokenId: 0,
      triggerTh: 0.85,
      expandTh: 0.5,
      temperature: 1.0,
      useTitle: false,
      titlePrefix: "标题: ",
      maxTitleTokens: 48,
      maxGapSec: 3.0,
      minDurationSec: 8.0,
      minLines: 3,
      maxSegments: 3,
      maxAdDurationRatio: 0.45,
      singleSegmentMaxAdRatio: 0.7,
    },
    buildSlidingWindows,
    cleanLineText,
    fuseAdAware,
    fuseCenterWeighted,
    parseSubtitleBody,
    postprocessSegments,
    safeSigmoid,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(offscreenSrc, sandbox, { filename: "offscreen.js" });

  const body = Array.from({ length: 8 }, (_, i) => ({
    from: i * 3,
    to: i * 3 + 2.8,
    content: `测试全局聚合第${i}句字幕`,
  }));

  const resp = await new Promise((resolve) => {
    onMessageListener(
      { target: "offscreen", type: "OFFSCREEN_INFER", requestId: 99, body, options: { videoDuration: 120, idleTimeoutMs: 20 } },
      {},
      resolve,
    );
  });

  assert.equal(resp.ok, true);
  assert.equal(stage2Called, 1, "Stage 2 VideoGlobalHead must be invoked once per video");
  assert.deepEqual(Array.from(stage2Shape), [1, 8, H], "Stage 2 line_embs shape must be [1, numLines, hiddenSize]");
  assert.equal(resp.segments.length, 1, "Stage 2 rescued logits should yield 1 sponsor segment");
  assert.equal(resp.segments[0].start, 3);
  assert.equal(resp.segments[0].end, 14.8);
  assert.equal(disposed, created, `All created tensors (${created}) must be disposed (got ${disposed})`);
});
