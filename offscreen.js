/**
 * Chrome MV3 Offscreen Document running `onnxruntime-web` (WASM SIMD INT8)
 * for local Bilibili sponsor segment detection.
 */
import { BertWordPieceTokenizer } from "./tokenizer.js";
import {
  DEFAULT_INFERENCE_OPTIONS,
  buildSlidingWindows,
  cleanLineText,
  fuseAdAware,
  parseSubtitleBody,
  postprocessSegments,
  safeSigmoid,
} from "./subtitle_segment.js";

const OFFSCREEN_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // Release WASM & ONNX memory after 10 min idle

let enginePromise = null;
let releasingEnginePromise = null;
let activeInferCount = 0;
let idleTimer = null;

const activeRequestIds = new Set();
const cancelledRequestIds = new Set();

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleClose(timeoutMs = OFFSCREEN_IDLE_TIMEOUT_MS) {
  clearIdleTimer();
  if (activeInferCount > 0) return;
  idleTimer = setTimeout(async () => {
    idleTimer = null;
    if (activeInferCount > 0) return;

    const currentEnginePromise = enginePromise;
    enginePromise = null;
    if (currentEnginePromise) {
      releasingEnginePromise = (async () => {
        try {
          const eng = await currentEnginePromise;
          if (eng?.session && typeof eng.session.release === "function") {
            await eng.session.release();
          }
          if (eng?.globalHeadSession && typeof eng.globalHeadSession.release === "function") {
            await eng.globalHeadSession.release();
          }
        } catch (_) {
          // Ignore release errors during teardown
        }
      })().finally(() => {
        releasingEnginePromise = null;
      });
      await releasingEnginePromise;
    }

    // Guard against TOCTOU race if a new inference arrived while session.release() was awaiting
    if (activeInferCount > 0 || enginePromise !== null) {
      return;
    }

    try {
      await chrome.runtime.sendMessage({ type: "OFFSCREEN_IDLE_CLOSE" });
    } catch (_) {
      // Service worker may already have closed document
    }
  }, timeoutMs);
}

function yieldMacrotask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function disposeTensorMap(tensorMap) {
  if (!tensorMap || typeof tensorMap !== "object") return;
  for (const tensor of Object.values(tensorMap)) {
    if (tensor && typeof tensor.dispose === "function") {
      try {
        tensor.dispose();
      } catch (_) {
        // Ignore double-dispose or non-disposable tensor errors
      }
    }
  }
}

async function getEngine() {
  if (releasingEnginePromise) {
    await releasingEnginePromise;
  }
  if (!enginePromise) {
    enginePromise = initEngine().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

async function initEngine() {
  const ort = globalThis.ort;
  if (!ort) {
    throw new Error("onnxruntime-web (globalThis.ort) 未加载");
  }

  // Configure local extension WASM paths & single-thread SIMD (MV3 CSP-safe without COOP/COEP)
  ort.env.wasm.wasmPaths = chrome.runtime.getURL("vendor/");
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.simd = true;

  const [configJson, tokenizerJson, modelBuffer] = await Promise.all([
    fetch(chrome.runtime.getURL("model_assets/inference_config.json")).then((r) => r.json()),
    fetch(chrome.runtime.getURL("model_assets/tokenizer/tokenizer.json")).then((r) => r.json()),
    fetch(chrome.runtime.getURL("model_assets/sponsor_tagger_int8.onnx")).then((r) =>
      r.arrayBuffer(),
    ),
  ]);

  const tokenizer = new BertWordPieceTokenizer(tokenizerJson);
  const session = await ort.InferenceSession.create(modelBuffer, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });

  let globalHeadSession = null;
  if (configJson.global_head_onnx_file) {
    const headBuffer = await fetch(
      chrome.runtime.getURL(`model_assets/${configJson.global_head_onnx_file}`),
    ).then((r) => r.arrayBuffer());
    globalHeadSession = await ort.InferenceSession.create(headBuffer, {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    });
  }

  return { ort, config: configJson, tokenizer, session, globalHeadSession };
}

async function runSubtitleInference(body, overrides = {}, requestId = null) {
  const tTotalStart = performance.now();

  if (requestId !== null && cancelledRequestIds.has(requestId)) {
    return { cancelled: true };
  }

  const minLines = Number(overrides.minLines ?? DEFAULT_INFERENCE_OPTIONS.minLines);
  const parsedLines = parseSubtitleBody(body);

  // Short-circuit empty or too-short subtitles (< minLines) before loading 24MB ONNX + WASM
  if (
    parsedLines.length === 0 ||
    (Number.isFinite(minLines) && minLines > 0 && parsedLines.length < minLines)
  ) {
    let maxSubtitleEnd = 0;
    for (let i = 0; i < parsedLines.length; i++) {
      if (parsedLines[i].to > maxSubtitleEnd) maxSubtitleEnd = parsedLines[i].to;
    }
    return {
      segments: [],
      circuitBroken: false,
      circuitBreakReason: null,
      maxSubtitleEnd: Number(maxSubtitleEnd.toFixed(3)),
      lineCount: parsedLines.length,
      timing: {
        tokenize_ms: 0,
        inference_ms: 0,
        total_ms: Number((performance.now() - tTotalStart).toFixed(2)),
        num_windows: 0,
        avg_window_ms: 0,
      },
    };
  }

  const { ort, config, tokenizer, session, globalHeadSession } = await getEngine();

  if (requestId !== null && cancelledRequestIds.has(requestId)) {
    return { cancelled: true };
  }

  const maxLength = Number(
    overrides.maxLength ?? config.max_length ?? DEFAULT_INFERENCE_OPTIONS.maxLength,
  );
  const overlapTokens = Number(
    overrides.overlapTokens ??
      config.overlap_tokens ??
      DEFAULT_INFERENCE_OPTIONS.overlapTokens,
  );
  const clsTokenId = Number(config.cls_token_id ?? DEFAULT_INFERENCE_OPTIONS.clsTokenId);
  const sepTokenId = Number(config.sep_token_id ?? DEFAULT_INFERENCE_OPTIONS.sepTokenId);
  const triggerTh = Number(
    overrides.triggerTh ??
      config.thresholds?.recommended_trigger ??
      DEFAULT_INFERENCE_OPTIONS.triggerTh,
  );
  const expandTh = Number(
    overrides.expandTh ??
      config.thresholds?.recommended_expand ??
      DEFAULT_INFERENCE_OPTIONS.expandTh,
  );
  const maxGapSec = Number(overrides.maxGapSec ?? DEFAULT_INFERENCE_OPTIONS.maxGapSec);
  const minDurationSec = Number(
    overrides.minDurationSec ?? DEFAULT_INFERENCE_OPTIONS.minDurationSec,
  );
  const maxSegments = Number(overrides.maxSegments ?? DEFAULT_INFERENCE_OPTIONS.maxSegments);
  const maxAdDurationRatio = Number(
    overrides.maxAdDurationRatio ?? DEFAULT_INFERENCE_OPTIONS.maxAdDurationRatio,
  );
  const singleSegmentMaxAdRatio = Number(
    overrides.singleSegmentMaxAdRatio ?? DEFAULT_INFERENCE_OPTIONS.singleSegmentMaxAdRatio,
  );
  const rawTemp = Number(
    overrides.temperature ?? config.temperature ?? DEFAULT_INFERENCE_OPTIONS.temperature ?? 1.0,
  );
  const temperature = Number.isFinite(rawTemp) && rawTemp > 0 ? rawTemp : 1.0;
  const useTitle = Boolean(
    overrides.useTitle ?? config.use_title ?? DEFAULT_INFERENCE_OPTIONS.useTitle,
  );
  const titlePrefix = String(
    overrides.titlePrefix ?? config.title_prefix ?? DEFAULT_INFERENCE_OPTIONS.titlePrefix,
  );
  const rawMaxTitleTokens = Number(
    overrides.maxTitleTokens ??
      config.max_title_tokens ??
      DEFAULT_INFERENCE_OPTIONS.maxTitleTokens,
  );
  const maxTitleTokens =
    Number.isFinite(rawMaxTitleTokens) && rawMaxTitleTokens > 0
      ? Math.floor(rawMaxTitleTokens)
      : DEFAULT_INFERENCE_OPTIONS.maxTitleTokens;
  const cleanedVideoTitle = cleanLineText(overrides.videoTitle ?? "");
  const videoDuration =
    overrides.videoDuration !== undefined ? Number(overrides.videoDuration) : undefined;

  // 1. Tokenize & drop any degenerate lines that yield 0 tokens after normalization
  const tTokStart = performance.now();
  const lines = [];
  const lineTokenIds = [];
  for (const line of parsedLines) {
    const ids = tokenizer.encodeIds(line.content);
    if (ids.length > 0) {
      lines.push(line);
      lineTokenIds.push(ids);
    }
  }

  if (lines.length === 0) {
    return {
      segments: [],
      circuitBroken: false,
      circuitBreakReason: null,
      maxSubtitleEnd: 0,
      lineCount: 0,
      timing: {
        tokenize_ms: Number((performance.now() - tTokStart).toFixed(2)),
        inference_ms: 0,
        total_ms: Number((performance.now() - tTotalStart).toFixed(2)),
        num_windows: 0,
        avg_window_ms: 0,
      },
    };
  }

  const titleTokenIds =
    useTitle && cleanedVideoTitle
      ? tokenizer.encodeIds(`${titlePrefix}${cleanedVideoTitle}`).slice(0, maxTitleTokens)
      : [];

  const windows = buildSlidingWindows(lineTokenIds, lines, {
    clsTokenId,
    sepTokenId,
    maxLength,
    overlapTokens,
    titleTokenIds,
  });
  const tokenizeMs = performance.now() - tTokStart;

  // 2. Sequential ONNX INT8 window inference with macrotask yielding & Tensor disposal
  const tInfStart = performance.now();
  const windowPredictions = [];
  const inputNames = session.inputNames || ["input_ids", "attention_mask"];
  const useGlobalHead = Boolean(globalHeadSession);
  let hiddenSize = Number(config.hidden_size) || 0;
  let embSum = useGlobalHead && hiddenSize > 0 ? new Float32Array(lines.length * hiddenSize) : null;
  const logitSum = useGlobalHead ? new Float64Array(lines.length) : null;
  const weightSum = useGlobalHead ? new Float64Array(lines.length) : null;

  for (let wIdx = 0; wIdx < windows.length; wIdx++) {
    if (wIdx > 0) {
      // Yield to event loop so pending OFFSCREEN_CANCEL IPC messages can be delivered
      await yieldMacrotask();
    }
    if (requestId !== null && cancelledRequestIds.has(requestId)) {
      return { cancelled: true };
    }

    const win = windows[wIdx];
    const seqLen = win.inputIds.length;
    const inputIdsArr = new BigInt64Array(seqLen);
    const maskArr = new BigInt64Array(seqLen);
    for (let i = 0; i < seqLen; i++) {
      inputIdsArr[i] = BigInt(win.inputIds[i]);
      maskArr[i] = 1n;
    }

    const feeds = {
      input_ids: new ort.Tensor("int64", inputIdsArr, [1, seqLen]),
      attention_mask: new ort.Tensor("int64", maskArr, [1, seqLen]),
    };
    if (inputNames.includes("token_type_ids")) {
      feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(seqLen), [1, seqLen]);
    }

    let outputs = null;
    try {
      outputs = await session.run(feeds);
      const logitsTensor = outputs.logits ?? outputs[session.outputNames[0]];
      const logits = logitsTensor.data;

      if (useGlobalHead) {
        const hiddenTensor = outputs.hidden_states ?? outputs[session.outputNames[1]];
        if (!hiddenTensor) {
          throw new Error("Stage 1 ONNX 缺少 hidden_states 输出");
        }
        const hData = hiddenTensor.data;
        if (!hiddenSize) {
          hiddenSize = Number(hiddenTensor.dims?.[hiddenTensor.dims.length - 1]) || 0;
        }
        if (!embSum && hiddenSize > 0) {
          embSum = new Float32Array(lines.length * hiddenSize);
        }
        const nWin = win.linePositions.length;
        const half = (nWin - 1) / 2.0;
        let nanCount = 0;
        for (let k = 0; k < nWin; k++) {
          const pos = win.linePositions[k];
          const rawLogit = Number(logits[pos.sepPos]);
          if (Number.isNaN(rawLogit)) {
            nanCount += 1;
          }
          const w = nWin <= 1 ? 1.0 : 1.0 - 0.5 * (Math.abs(k - half) / half);
          logitSum[pos.seqIdx] += (Number.isFinite(rawLogit) ? rawLogit : 0) * w;
          weightSum[pos.seqIdx] += w;
          const srcOffset = pos.sepPos * hiddenSize;
          const dstOffset = pos.seqIdx * hiddenSize;
          for (let d = 0; d < hiddenSize; d++) {
            embSum[dstOffset + d] += hData[srcOffset + d] * w;
          }
        }
        if (nWin > 0 && nanCount === nWin) {
          throw new Error("ONNX Stage 1 推理输出全为 NaN");
        }
      } else {
        const preds = [];
        let nanCount = 0;
        for (const pos of win.linePositions) {
          const rawLogit = Number(logits[pos.sepPos]);
          if (Number.isNaN(rawLogit)) {
            nanCount += 1;
          }
          preds.push({
            seqIdx: pos.seqIdx,
            prob: safeSigmoid(rawLogit / temperature),
          });
        }
        if (win.linePositions.length > 0 && nanCount === win.linePositions.length) {
          throw new Error("ONNX 推理输出全为 NaN");
        }
        windowPredictions.push(preds);
      }
    } finally {
      disposeTensorMap(feeds);
      disposeTensorMap(outputs);
    }
  }

  if (requestId !== null && cancelledRequestIds.has(requestId)) {
    return { cancelled: true };
  }

  let triggerProbs;
  let expandProbs;
  if (useGlobalHead) {
    const nLines = lines.length;
    const lineEmbs = new Float32Array(nLines * hiddenSize);
    const baseLogits = new Float32Array(nLines);
    for (let i = 0; i < nLines; i++) {
      const denom = weightSum[i] > 0 ? weightSum[i] : 1.0;
      baseLogits[i] = logitSum[i] / denom;
      const offset = i * hiddenSize;
      for (let d = 0; d < hiddenSize; d++) {
        lineEmbs[offset + d] = embSum[offset + d] / denom;
      }
    }
    const headFeeds = {
      line_embs: new ort.Tensor("float32", lineEmbs, [1, nLines, hiddenSize]),
      base_logits: new ort.Tensor("float32", baseLogits, [1, nLines]),
    };
    let headOutputs = null;
    try {
      headOutputs = await globalHeadSession.run(headFeeds);
      const finalTensor = headOutputs.logits ?? headOutputs[globalHeadSession.outputNames[0]];
      const finalData = finalTensor.data;
      const probs = new Float64Array(nLines);
      for (let i = 0; i < nLines; i++) {
        probs[i] = safeSigmoid(Number(finalData[i]) / temperature);
      }
      triggerProbs = probs;
      expandProbs = probs;
    } finally {
      disposeTensorMap(headFeeds);
      disposeTensorMap(headOutputs);
    }
  } else {
    const fused = fuseAdAware(lines.length, windowPredictions, {
      sightedTh: triggerTh,
    });
    triggerProbs = fused.triggerProbs;
    expandProbs = fused.expandProbs;
  }
  const inferenceMs = performance.now() - tInfStart;

  // 3. Dual-threshold post-processing & tiered circuit breaker
  let maxSubtitleEnd = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].to > maxSubtitleEnd) maxSubtitleEnd = lines[i].to;
  }

  const { segments, circuitBroken, circuitBreakReason } = postprocessSegments(lines, triggerProbs, {
    triggerTh,
    expandTh,
    expandProbs,
    maxGapSec,
    minDurationSec,
    minLines,
    maxSegments,
    maxAdDurationRatio,
    singleSegmentMaxAdRatio,
    videoDuration,
  });

  const totalMs = performance.now() - tTotalStart;
  const numWindows = windows.length;

  return {
    segments,
    circuitBroken,
    circuitBreakReason,
    maxSubtitleEnd: Number(maxSubtitleEnd.toFixed(3)),
    lineCount: lines.length,
    timing: {
      tokenize_ms: Number(tokenizeMs.toFixed(2)),
      inference_ms: Number(inferenceMs.toFixed(2)),
      total_ms: Number(totalMs.toFixed(2)),
      num_windows: numWindows,
      avg_window_ms: Number((numWindows > 0 ? inferenceMs / numWindows : 0).toFixed(2)),
    },
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") {
    return false;
  }

  if (message.type === "OFFSCREEN_CANCEL") {
    const reqId = message.requestId ?? null;
    if (reqId !== null && activeRequestIds.has(reqId)) {
      cancelledRequestIds.add(reqId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === "OFFSCREEN_INFER") {
    const reqId = message.requestId ?? null;
    const idleTimeoutMs = Number(message.options?.idleTimeoutMs) || OFFSCREEN_IDLE_TIMEOUT_MS;
    activeInferCount += 1;
    clearIdleTimer();
    if (reqId !== null) {
      activeRequestIds.add(reqId);
    }

    (async () => {
      try {
        const result = await runSubtitleInference(
          message.body,
          message.options || {},
          reqId,
        );
        if (result?.cancelled) {
          sendResponse({ ok: false, cancelled: true, error: "推理已取消" });
          return;
        }
        sendResponse({ ok: true, ...result });
      } catch (error) {
        console.error("[adVance Offscreen] 推理失败:", error);
        sendResponse({ ok: false, error: error?.message || String(error) });
      } finally {
        if (reqId !== null) {
          activeRequestIds.delete(reqId);
          cancelledRequestIds.delete(reqId);
        }
        activeInferCount = Math.max(0, activeInferCount - 1);
        if (activeInferCount === 0) {
          scheduleIdleClose(idleTimeoutMs);
        }
      }
    })();
    return true;
  }

  return false;
});
