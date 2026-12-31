/**
 * Sliding-window packing, center-weighted line fusion, dual-threshold post-processing,
 * and v1 anti-false-positive circuit breaker.
 * Strictly aligned 1:1 with `infer.py` in `sponser-skipper-trainer`.
 */

export const DEFAULT_INFERENCE_OPTIONS = {
  maxLength: 512,
  overlapTokens: 256,
  clsTokenId: 101,
  sepTokenId: 102,
  padTokenId: 0,
  triggerTh: 0.8,
  expandTh: 0.6,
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
};

const RE_INVISIBLE_OR_CONTROL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD\p{Cf}]+/gu;
const RE_WHITESPACE_RUN = /[\s\p{Zs}]+/gu;

export function cleanLineText(text) {
  if (text === null || text === undefined) return "";
  return String(text)
    .replace(RE_INVISIBLE_OR_CONTROL, "")
    .replace(RE_WHITESPACE_RUN, " ")
    .trim();
}

export function parseSubtitleBody(body) {
  if (!Array.isArray(body)) {
    throw new Error("Subtitle body must be an array");
  }
  const lines = [];
  for (let rawIdx = 0; rawIdx < body.length; rawIdx++) {
    const item = body[rawIdx];
    if (!item || typeof item !== "object") continue;
    const content = cleanLineText(item.content ?? "");
    if (!content) continue;
    const rawStart = Number(item.from ?? 0);
    if (!Number.isFinite(rawStart)) continue;
    const start = Math.max(0, rawStart);
    const rawEnd = Number(item.to ?? start);
    const end = Number.isFinite(rawEnd) && rawEnd >= start ? rawEnd : start;
    lines.push({
      line_idx: rawIdx,
      from: start,
      to: end,
      content,
    });
  }

  // Chronological stable sort to guard against dual-track / out-of-order CC annotations
  lines.sort(
    (a, b) => a.from - b.from || a.to - b.to || a.line_idx - b.line_idx,
  );
  return lines;
}

export function safeSigmoid(logit) {
  const num = Number(logit);
  if (Number.isNaN(num)) return 0;
  const clipped = Math.max(-50, Math.min(50, num));
  return 1 / (1 + Math.exp(-clipped));
}

export function buildSlidingWindows(
  lineTokenIds,
  lines,
  {
    clsTokenId = 101,
    sepTokenId = 102,
    maxLength = 512,
    overlapTokens = 128,
    titleTokenIds = [],
  } = {},
) {
  const nTotal = lines.length;
  if (nTotal === 0) return [];

  const hasTitle = Array.isArray(titleTokenIds) && titleTokenIds.length > 0;
  const headerIds = hasTitle
    ? [clsTokenId, ...titleTokenIds, sepTokenId]
    : [clsTokenId];
  const subtitleBudget = maxLength - headerIds.length;
  const maxLineTokens = subtitleBudget - 1;
  if (maxLineTokens <= 0) {
    throw new Error(
      `maxLength (${maxLength}) too small for header (${headerIds.length})`,
    );
  }

  const windows = [];
  let start = 0;

  while (start < nTotal) {
    const inputIds = headerIds.slice();
    // Each entry: { seqIdx, lineIdx, sepPos }
    const linePositions = [];

    let idx = start;
    while (idx < nTotal) {
      const rawToks = lineTokenIds[idx];
      const len = Math.min(rawToks.length, maxLineTokens);
      const needed = len + 1; // line tokens + trailing [SEP]
      if (inputIds.length + needed > maxLength) {
        break;
      }
      for (let t = 0; t < len; t++) {
        inputIds.push(rawToks[t]);
      }
      const sepPos = inputIds.length;
      inputIds.push(sepTokenId);
      linePositions.push({
        seqIdx: idx,
        lineIdx: lines[idx].line_idx,
        sepPos,
      });
      idx += 1;
    }

    const end = idx;
    windows.push({ inputIds, linePositions });

    if (end >= nTotal) {
      break;
    }

    const nextLineCost = Math.min(lineTokenIds[end].length, maxLineTokens) + 1;
    const maxAllowedOverlap = Math.min(
      overlapTokens,
      subtitleBudget - nextLineCost,
    );

    let accOverlap = 0;
    let nextStart = end;
    for (let j = end - 1; j > start; j--) {
      const cost = Math.min(lineTokenIds[j].length, maxLineTokens) + 1;
      if (accOverlap + cost <= maxAllowedOverlap) {
        accOverlap += cost;
        nextStart = j;
      } else {
        break;
      }
    }

    start = nextStart;
  }

  return windows;
}

export function fuseCenterWeighted(numLines, windowPredictions) {
  const probSum = new Float64Array(numLines);
  const weightSum = new Float64Array(numLines);
  const counts = new Int32Array(numLines);

  for (const winPreds of windowPredictions) {
    const nWin = winPreds.length;
    if (nWin === 0) continue;
    const half = (nWin - 1) / 2.0;

    for (let k = 0; k < nWin; k++) {
      const w = nWin === 1 ? 1.0 : 1.0 - 0.5 * (Math.abs(k - half) / half);
      const { seqIdx, prob } = winPreds[k];
      const safeProb = Number.isFinite(prob) ? prob : 0;
      probSum[seqIdx] += safeProb * w;
      weightSum[seqIdx] += w;
      counts[seqIdx] += 1;
    }
  }

  const probs = new Float64Array(numLines);
  for (let i = 0; i < numLines; i++) {
    probs[i] = weightSum[i] > 0 ? probSum[i] / weightSum[i] : 0;
  }
  return { probs, counts };
}

/**
 * Ad-aware sighted-window fusion:
 * - `triggerProbs`: baseline center-weighted fusion (preserves zero extra false triggers).
 * - `expandProbs`: for lines covered by at least one 'sighted' window (`max_prob >= sightedTh`),
 *   fuse across sighted windows only so blind pre/post windows do not dilute lead-in/tail scores;
 *   otherwise fall back to `triggerProbs`.
 */
export function fuseAdAware(
  numLines,
  windowPredictions,
  { sightedTh = 0.85 } = {},
) {
  const { probs: triggerProbs, counts } = fuseCenterWeighted(
    numLines,
    windowPredictions,
  );

  const sProbSum = new Float64Array(numLines);
  const sWeightSum = new Float64Array(numLines);

  for (const winPreds of windowPredictions) {
    const nWin = winPreds.length;
    if (nWin === 0) continue;
    let winMax = -Infinity;
    for (let k = 0; k < nWin; k++) {
      const p = Number.isFinite(winPreds[k].prob) ? winPreds[k].prob : 0;
      if (p > winMax) winMax = p;
    }
    if (winMax < sightedTh) continue;

    const half = (nWin - 1) / 2.0;
    for (let k = 0; k < nWin; k++) {
      const w = nWin === 1 ? 1.0 : 1.0 - 0.5 * (Math.abs(k - half) / half);
      const { seqIdx, prob } = winPreds[k];
      const safeProb = Number.isFinite(prob) ? prob : 0;
      sProbSum[seqIdx] += safeProb * w;
      sWeightSum[seqIdx] += w;
    }
  }

  const expandProbs = new Float64Array(numLines);
  for (let i = 0; i < numLines; i++) {
    expandProbs[i] =
      sWeightSum[i] > 0 ? sProbSum[i] / sWeightSum[i] : triggerProbs[i];
  }

  return { triggerProbs, expandProbs, counts };
}

/**
 * Anti-false-positive circuit breaker (V3 tuned):
 * Clears all skip segments if segment count > maxSegments (3),
 * OR if cumulative ad duration ratio exceeds:
 * - singleSegmentMaxAdRatio (70%) when segments.length === 1 (preserves normal 40-65s ads in 1.5-3m short videos)
 * - maxAdDurationRatio (45%) when segments.length >= 2 (blocks multi-segment false-positive storms)
 * with NaN / 0 / Infinity denominator protection.
 */
export function applyCircuitBreaker(
  segments,
  videoDurationSec,
  {
    maxSegments = DEFAULT_INFERENCE_OPTIONS.maxSegments,
    maxAdDurationRatio = DEFAULT_INFERENCE_OPTIONS.maxAdDurationRatio,
    singleSegmentMaxAdRatio = DEFAULT_INFERENCE_OPTIONS.singleSegmentMaxAdRatio,
    fallbackDurationSec = 0,
  } = {},
) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      segments: [],
      circuitBroken: false,
      reason: null,
      adDurationRatio: 0,
    };
  }

  if (
    Number.isFinite(maxSegments) &&
    maxSegments >= 0 &&
    segments.length > maxSegments
  ) {
    return {
      segments: [],
      circuitBroken: true,
      reason: `片段数超限 (${segments.length} > ${maxSegments})`,
      adDurationRatio: 0,
    };
  }

  const effectiveDuration =
    Number.isFinite(videoDurationSec) && videoDurationSec > 0
      ? videoDurationSec
      : Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0
        ? fallbackDurationSec
        : 0;

  const activeMaxRatio =
    segments.length === 1 &&
    Number.isFinite(singleSegmentMaxAdRatio) &&
    singleSegmentMaxAdRatio > 0
      ? singleSegmentMaxAdRatio
      : maxAdDurationRatio;

  if (
    effectiveDuration > 0 &&
    Number.isFinite(activeMaxRatio) &&
    activeMaxRatio > 0
  ) {
    let totalAdSec = 0;
    for (const seg of segments) {
      const s = Math.max(
        0,
        Math.min(effectiveDuration, Number(seg.start) || 0),
      );
      const e = Math.max(s, Math.min(effectiveDuration, Number(seg.end) || s));
      totalAdSec += e - s;
    }
    const ratio = totalAdSec / effectiveDuration;
    if (ratio > activeMaxRatio) {
      return {
        segments: [],
        circuitBroken: true,
        reason: `广告总时长占比超限 (${(ratio * 100).toFixed(1)}% > ${(activeMaxRatio * 100).toFixed(0)}%)`,
        adDurationRatio: Number(ratio.toFixed(4)),
      };
    }
    return {
      segments,
      circuitBroken: false,
      reason: null,
      adDurationRatio: Number(ratio.toFixed(4)),
    };
  }

  return {
    segments,
    circuitBroken: false,
    reason: null,
    adDurationRatio: 0,
  };
}

export function postprocessSegments(
  lines,
  probs,
  {
    triggerTh = DEFAULT_INFERENCE_OPTIONS.triggerTh,
    expandTh = DEFAULT_INFERENCE_OPTIONS.expandTh,
    expandProbs = null,
    maxGapSec = DEFAULT_INFERENCE_OPTIONS.maxGapSec,
    minDurationSec = DEFAULT_INFERENCE_OPTIONS.minDurationSec,
    minLines = DEFAULT_INFERENCE_OPTIONS.minLines,
    maxSegments = DEFAULT_INFERENCE_OPTIONS.maxSegments,
    maxAdDurationRatio = DEFAULT_INFERENCE_OPTIONS.maxAdDurationRatio,
    singleSegmentMaxAdRatio = DEFAULT_INFERENCE_OPTIONS.singleSegmentMaxAdRatio,
    videoDuration = undefined,
  } = {},
) {
  const n = lines.length;
  if (n === 0) {
    return {
      segments: [],
      inSegment: [],
      circuitBroken: false,
      circuitBreakReason: null,
    };
  }

  const effExpandProbs = expandProbs || probs;

  // 1. Trigger core lines (>= triggerTh) and expand left/right (>= expandTh)
  const active = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    if (probs[i] >= triggerTh) {
      active[i] = true;
      let left = i - 1;
      while (left >= 0 && effExpandProbs[left] >= expandTh) {
        active[left] = true;
        left -= 1;
      }
      let right = i + 1;
      while (right < n && effExpandProbs[right] >= expandTh) {
        active[right] = true;
        right += 1;
      }
    }
  }

  const candidates = [];
  let i = 0;
  while (i < n) {
    if (!active[i]) {
      i += 1;
      continue;
    }
    const startIdx = i;
    let segStart = lines[startIdx].from;
    let segEnd = lines[startIdx].to;
    while (
      i + 1 < n &&
      active[i + 1] &&
      lines[i + 1].from - segEnd <= maxGapSec
    ) {
      i += 1;
      if (lines[i].from < segStart) segStart = lines[i].from;
      if (lines[i].to > segEnd) segEnd = lines[i].to;
    }
    candidates.push({ startIdx, endIdx: i, segStart, segEnd });
    i += 1;
  }

  if (candidates.length === 0) {
    return {
      segments: [],
      inSegment: new Array(n).fill(false),
      circuitBroken: false,
      circuitBreakReason: null,
    };
  }

  // 2. Gap merge (<= maxGapSec), preserving max end across overlapping lines
  const merged = [{ ...candidates[0] }];
  for (let c = 1; c < candidates.length; c++) {
    const curr = candidates[c];
    const prev = merged[merged.length - 1];
    const gap = curr.segStart - prev.segEnd;
    if (gap <= maxGapSec) {
      prev.endIdx = curr.endIdx;
      prev.segStart = Math.min(prev.segStart, curr.segStart);
      prev.segEnd = Math.max(prev.segEnd, curr.segEnd);
    } else {
      merged.push({ ...curr });
    }
  }

  // 3. Noise filter (duration >= minDurationSec && lineCount >= minLines)
  const rawSegments = [];
  const inSegment = new Array(n).fill(false);

  for (const { startIdx: sIdx, endIdx: eIdx, segStart, segEnd } of merged) {
    const duration = Math.max(0, segEnd - segStart);
    const lineCount = eIdx - sIdx + 1;
    if (duration < minDurationSec || lineCount < minLines) {
      continue;
    }

    let sumProb = 0;
    let maxProb = -Infinity;
    for (let k = sIdx; k <= eIdx; k++) {
      inSegment[k] = true;
      const p = effExpandProbs[k];
      sumProb += p;
      if (p > maxProb) maxProb = p;
    }
    const meanProb = sumProb / lineCount;

    rawSegments.push({
      start: Number(segStart.toFixed(3)),
      end: Number(segEnd.toFixed(3)),
      duration: Number(duration.toFixed(3)),
      mean_prob: Number(meanProb.toFixed(4)),
      max_prob: Number(maxProb.toFixed(4)),
      line_range: [lines[sIdx].line_idx, lines[eIdx].line_idx],
    });
  }

  // 4. v1 Anti-false-positive circuit breaker (> 3 segments or > 35% ad duration ratio)
  let maxSubtitleEnd = 0;
  for (let k = 0; k < n; k++) {
    if (lines[k].to > maxSubtitleEnd) maxSubtitleEnd = lines[k].to;
  }
  const fallbackDurationSec = maxSubtitleEnd;
  const cb = applyCircuitBreaker(rawSegments, videoDuration, {
    maxSegments,
    maxAdDurationRatio,
    singleSegmentMaxAdRatio,
    fallbackDurationSec,
  });

  if (cb.circuitBroken) {
    inSegment.fill(false);
    return {
      segments: [],
      inSegment,
      circuitBroken: true,
      circuitBreakReason: cb.reason,
    };
  }

  return {
    segments: cb.segments,
    inSegment,
    circuitBroken: false,
    circuitBreakReason: null,
  };
}

export function formatMmSs(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const rem = total % 3600;
  const mins = Math.floor(rem / 60);
  const secs = rem % 60;
  const pad = (v) => String(v).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(mins)}:${pad(secs)}`
    : `${pad(mins)}:${pad(secs)}`;
}
