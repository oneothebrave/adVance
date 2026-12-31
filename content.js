(() => {
  const LOG_PREFIX = "[adVance]";
  const URL_POLL_INTERVAL_MS = 800;
  const MARKER_RETRY_INTERVAL_MS = 250;
  const MAX_FAST_MARKER_RETRIES = 24;
  const SKIP_END_MARGIN_SEC = 0.35;
  const TAIL_SAFE_BUFFER_SEC = 0.8;
  const MANUAL_SEEK_THRESHOLD_SEC = 1.5;
  const SKIP_COOLDOWN_MS = 2500;
  const TOAST_DURATION_MS = 6000;
  const MAX_ALLOWED_SEGMENTS = 3;
  const MAX_AD_DURATION_RATIO = 0.35;

  let currentVideoKey = "";
  let activeSessionId = 0;
  let rawCandidateSegments = [];
  let apiVideoDuration = 0;
  let maxSubtitleEndSec = 0;
  let backendCircuitBroken = false;
  let loggedCircuitBreak = false;
  let activeSegments = [];
  let boundVideoEl = null;
  let lastObservedTime = 0;
  let lastObservedWallMs = 0;
  let lastSkipTimestampMs = 0;
  let hasPendingUserSeek = false;
  let userSeekOriginTime = null;
  let pendingProgrammaticSeekTarget = null;
  let pendingProgrammaticSeekAtMs = 0;
  let staleVideoSrcFromPrevRoute = null;
  let sawFreshLoadStartSinceRouteChange = false;
  let pendingInitialCheckAfterSpaSwap = false;

  // Per-video state sets (keyed by segment index)
  let dismissedSegments = new Set(); // User clicked "撤销" or manually seeked inside
  let skippedSegments = new Set(); // Already auto-skipped (prevents tail-clamp infinite loop)
  let activeToastTimer = null;
  let markerRetryTimer = null;
  let markerRetryCount = 0;

  function normalizeBvid(rawBvid) {
    if (!rawBvid || typeof rawBvid !== "string") return null;
    const trimmed = rawBvid.trim();
    if (!/^BV[0-9A-Za-z]{10}$/i.test(trimmed)) return null;
    return `BV${trimmed.slice(2)}`;
  }

  function formatMmSs(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const rem = total % 3600;
    const mins = Math.floor(rem / 60);
    const secs = rem % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return hours > 0 ? `${pad(hours)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function getLocalizedMessage(key, substitutions, fallback) {
    try {
      if (
        typeof chrome !== "undefined" &&
        chrome.i18n &&
        typeof chrome.i18n.getMessage === "function"
      ) {
        const msg = chrome.i18n.getMessage(key, substitutions);
        if (msg) return msg;
      }
    } catch (_) {
      // Fallback to default text when chrome.i18n is unavailable
    }
    return fallback;
  }

  function parseVideoIdentityFromLocation() {
    let url;
    try {
      url = new URL(location.href);
    } catch (_) {
      return null;
    }
    const page = Math.max(1, Number(url.searchParams.get("p")) || 1);

    // 1. Standard /video/BVxxxx or /video/avxxxx
    const pathMatch = url.pathname.match(/\/video\/(BV[0-9A-Za-z]{10}|av\d+)/i);
    if (pathMatch) {
      const rawId = pathMatch[1];
      const canonicalBvid = normalizeBvid(rawId);
      if (canonicalBvid) {
        return { bvid: canonicalBvid, aid: null, page, key: `${canonicalBvid}:p${page}` };
      }
      const aid = rawId.slice(2);
      return { bvid: null, aid, page, key: `av${aid}:p${page}` };
    }

    // 2. Watchlater / playlist URLs (/list/...?bvid=BVxxxx)
    const queryBvid = normalizeBvid(url.searchParams.get("bvid"));
    if (queryBvid) {
      return { bvid: queryBvid, aid: null, page, key: `${queryBvid}:p${page}` };
    }
    const queryAid = url.searchParams.get("aid") || url.searchParams.get("oid");
    if (queryAid && /^\d+$/.test(queryAid)) {
      return { bvid: null, aid: queryAid, page, key: `av${queryAid}:p${page}` };
    }

    return null;
  }

  function getVideoMediaSrc(video) {
    return video ? String(video.currentSrc || video.src || "") : "";
  }

  function isAwaitingSpaMediaSwap() {
    if (!staleVideoSrcFromPrevRoute || !boundVideoEl) return false;
    const liveSrc = getVideoMediaSrc(boundVideoEl);
    const readyEnough =
      typeof boundVideoEl.readyState !== "number" || boundVideoEl.readyState >= 1;
    if (
      readyEnough &&
      ((liveSrc !== "" && liveSrc !== staleVideoSrcFromPrevRoute) ||
        sawFreshLoadStartSinceRouteChange)
    ) {
      staleVideoSrcFromPrevRoute = null;
      return false;
    }
    return true;
  }

  function isMatchingProgrammaticSeek(mediaTime) {
    return (
      pendingProgrammaticSeekTarget !== null &&
      Date.now() - pendingProgrammaticSeekAtMs < 1500 &&
      Math.abs(mediaTime - pendingProgrammaticSeekTarget) < 1.5
    );
  }

  function performProgrammaticSeek(targetTime) {
    if (!boundVideoEl) return;
    const nowWall = Date.now();
    pendingProgrammaticSeekTarget = targetTime;
    pendingProgrammaticSeekAtMs = nowWall;
    hasPendingUserSeek = false;
    userSeekOriginTime = null;
    boundVideoEl.currentTime = targetTime;
    lastObservedTime = targetTime;
    lastObservedWallMs = nowWall;
  }

  function isCurrentRouteStillMatching() {
    const liveIdentity = parseVideoIdentityFromLocation();
    const liveKey = liveIdentity ? liveIdentity.key : "";
    if (liveKey !== currentVideoKey) {
      runAnalysisForCurrentPage();
      return false;
    }
    return true;
  }

  function ensureStylesInjected() {
    if (document.getElementById("advance-styles")) return;
    const style = document.createElement("style");
    style.id = "advance-styles";
    style.textContent = `
      .advance-marker-layer {
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 5;
      }
      .advance-marker {
        position: absolute;
        top: 0;
        bottom: 0;
        background: rgba(250, 173, 20, 0.85);
        border-radius: 1px;
      }
      .advance-toast {
        position: absolute;
        right: 20px;
        bottom: 72px;
        z-index: 99999;
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 14px;
        border-radius: 8px;
        background: rgba(24, 25, 28, 0.9);
        color: #fff;
        font-size: 13px;
        line-height: 1.4;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
        backdrop-filter: blur(6px);
        transition: opacity 0.2s ease;
      }
      .advance-toast-btn {
        cursor: pointer;
        border: 1px solid rgba(255, 255, 255, 0.3);
        background: rgba(255, 255, 255, 0.12);
        color: #ffd666;
        border-radius: 5px;
        padding: 2px 8px;
        font-size: 12px;
      }
      .advance-toast-btn:hover {
        background: rgba(255, 255, 255, 0.22);
      }
    `;
    document.head.appendChild(style);
  }

  function clearMarkerRetry() {
    if (markerRetryTimer) {
      clearTimeout(markerRetryTimer);
      markerRetryTimer = null;
    }
    markerRetryCount = 0;
  }

  function clearProgressMarkers() {
    document
      .querySelectorAll(".advance-marker-layer")
      .forEach((el) => el.remove());
  }

  function findProgressBarContainer() {
    return (
      document.querySelector(".bpx-player-progress-schedule-wrap") ||
      document.querySelector(".bpx-player-progress-wrap")
    );
  }

  function getMarkerSignature(duration) {
    return `${currentVideoKey}|${duration.toFixed(2)}|${activeSegments.length}`;
  }

  function renderProgressMarkers() {
    if (!isCurrentRouteStillMatching()) return;
    clearProgressMarkers();
    if (!boundVideoEl || !activeSegments.length || isAwaitingSpaMediaSwap()) return;
    const duration = boundVideoEl.duration;
    if (!Number.isFinite(duration) || duration <= 0) return;

    const barContainer = findProgressBarContainer();
    if (!barContainer) return;

    ensureStylesInjected();
    const computedPos = getComputedStyle(barContainer).position;
    if (computedPos === "static") {
      barContainer.style.position = "relative";
    }

    const layer = document.createElement("div");
    layer.className = "advance-marker-layer";
    layer.dataset.signature = getMarkerSignature(duration);

    for (const seg of activeSegments) {
      const clampedStart = Math.max(0, Math.min(duration, seg.start));
      const clampedEnd = Math.max(clampedStart, Math.min(duration, seg.end));
      const leftPct = Math.max(0, Math.min(100, (clampedStart / duration) * 100));
      const widthPct = Math.max(
        0.35,
        Math.min(100 - leftPct, ((clampedEnd - clampedStart) / duration) * 100),
      );
      const marker = document.createElement("div");
      marker.className = "advance-marker";
      marker.style.left = `${leftPct.toFixed(3)}%`;
      marker.style.width = `${widthPct.toFixed(3)}%`;
      const startText = formatMmSs(seg.start);
      const endText = formatMmSs(seg.end);
      marker.title = getLocalizedMessage(
        "markerTooltip",
        [startText, endText],
        `疑似恰饭片段 ${startText} - ${endText}`,
      );
      layer.appendChild(marker);
    }

    barContainer.appendChild(layer);
  }

  function scheduleMarkerRetry() {
    if (markerRetryTimer || markerRetryCount >= MAX_FAST_MARKER_RETRIES) return;
    markerRetryTimer = setTimeout(() => {
      markerRetryTimer = null;
      markerRetryCount += 1;
      ensureProgressMarkersSynced();
    }, MARKER_RETRY_INTERVAL_MS);
  }

  function ensureProgressMarkersSynced() {
    if (!activeSegments.length) {
      clearMarkerRetry();
      clearProgressMarkers();
      return;
    }

    ensureVideoBound();
    const duration = boundVideoEl ? boundVideoEl.duration : NaN;
    const barContainer = findProgressBarContainer();
    if (
      !boundVideoEl ||
      isAwaitingSpaMediaSwap() ||
      !Number.isFinite(duration) ||
      duration <= 0 ||
      !barContainer
    ) {
      scheduleMarkerRetry();
      return;
    }

    const existing = barContainer.querySelector(".advance-marker-layer");
    const expectedSig = getMarkerSignature(duration);
    if (!existing || existing.dataset.signature !== expectedSig) {
      renderProgressMarkers();
    }
    clearMarkerRetry();
  }

  function resolveEffectiveDuration() {
    if (
      boundVideoEl &&
      !isAwaitingSpaMediaSwap() &&
      Number.isFinite(boundVideoEl.duration) &&
      boundVideoEl.duration > 0
    ) {
      return boundVideoEl.duration;
    }
    if (Number.isFinite(apiVideoDuration) && apiVideoDuration > 0) {
      return apiVideoDuration;
    }
    if (Number.isFinite(maxSubtitleEndSec) && maxSubtitleEndSec > 0) {
      return maxSubtitleEndSec;
    }
    return 0;
  }

  function reconcileActiveSegments() {
    if (backendCircuitBroken || !rawCandidateSegments.length) {
      activeSegments = [];
      clearProgressMarkers();
      return;
    }

    if (rawCandidateSegments.length > MAX_ALLOWED_SEGMENTS) {
      activeSegments = [];
      clearProgressMarkers();
      if (!loggedCircuitBreak) {
        loggedCircuitBreak = true;
        console.log(
          `${LOG_PREFIX} 触发防误杀熔断：检出片段数 (${rawCandidateSegments.length}) > ${MAX_ALLOWED_SEGMENTS}，已清空自动跳过区间`,
        );
      }
      return;
    }

    const effectiveDuration = resolveEffectiveDuration();
    if (effectiveDuration > 0) {
      let totalAdSec = 0;
      for (const seg of rawCandidateSegments) {
        const s = Math.max(0, Math.min(effectiveDuration, Number(seg.start) || 0));
        const e = Math.max(s, Math.min(effectiveDuration, Number(seg.end) || s));
        totalAdSec += e - s;
      }
      const ratio = totalAdSec / effectiveDuration;
      if (ratio > MAX_AD_DURATION_RATIO) {
        activeSegments = [];
        clearProgressMarkers();
        if (!loggedCircuitBreak) {
          loggedCircuitBreak = true;
          console.log(
            `${LOG_PREFIX} 触发防误杀熔断：广告总时长占比 ${(ratio * 100).toFixed(1)}% > ${(MAX_AD_DURATION_RATIO * 100).toFixed(0)}%，已清空自动跳过区间`,
          );
        }
        return;
      }
    }

    activeSegments = rawCandidateSegments;
  }

  function removeToast() {
    if (activeToastTimer) {
      clearTimeout(activeToastTimer);
      activeToastTimer = null;
    }
    document.querySelectorAll(".advance-toast").forEach((el) => el.remove());
  }

  function showSkipToast(seg, segIdx, targetEnd) {
    removeToast();
    ensureStylesInjected();

    const container =
      document.querySelector(".bpx-player-video-area") ||
      document.querySelector("#bilibili-player") ||
      document.body;

    const toast = document.createElement("div");
    toast.className = "advance-toast";
    if (container === document.body) {
      toast.style.position = "fixed";
    }

    const startText = formatMmSs(seg.start);
    const endText = formatMmSs(targetEnd);
    const label = document.createElement("span");
    label.textContent = getLocalizedMessage(
      "toastSkipped",
      [startText, endText],
      `已自动跳过疑似赞助 (${startText} - ${endText})`,
    );

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "advance-toast-btn";
    undoBtn.textContent = getLocalizedMessage("toastUndo", undefined, "撤销跳过");
    undoBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      dismissedSegments.add(segIdx);
      skippedSegments.delete(segIdx);
      if (boundVideoEl) {
        performProgrammaticSeek(seg.start);
      }
      removeToast();
      console.log(`${LOG_PREFIX} 已撤销跳过片段 #${segIdx + 1}`);
    });

    toast.appendChild(label);
    toast.appendChild(undoBtn);
    container.appendChild(toast);

    activeToastTimer = setTimeout(() => {
      toast.remove();
      activeToastTimer = null;
    }, TOAST_DURATION_MS);
  }

  function resolveSkipTargetEnd(seg, mediaDuration) {
    if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) {
      return seg.end;
    }
    if (seg.end >= mediaDuration - TAIL_SAFE_BUFFER_SEC) {
      return Math.max(seg.start, mediaDuration - TAIL_SAFE_BUFFER_SEC);
    }
    return Math.min(seg.end, mediaDuration);
  }

  function checkAndSkipSegments({ isInitialCheck = false } = {}) {
    if (!isCurrentRouteStillMatching()) return;
    if (!boundVideoEl) return;
    if (isAwaitingSpaMediaSwap()) return;

    const now = Number(boundVideoEl.currentTime) || 0;
    const wallNow = Date.now();
    if (!activeSegments.length) {
      if (!boundVideoEl.seeking) {
        hasPendingUserSeek = false;
        userSeekOriginTime = null;
        lastObservedTime = now;
        lastObservedWallMs = wallNow;
      }
      return;
    }

    // Do not overwrite baseline or consume pending seek state while MSE is mid-seek
    if (boundVideoEl.seeking) {
      return;
    }

    const wasPendingUserSeek = hasPendingUserSeek;
    const seekOrigin =
      wasPendingUserSeek && userSeekOriginTime !== null ? userSeekOriginTime : lastObservedTime;
    hasPendingUserSeek = false;
    userSeekOriginTime = null;

    const mediaDuration = boundVideoEl.duration;
    const pastCooldown = wallNow - lastSkipTimestampMs >= SKIP_COOLDOWN_MS;

    // Re-enable auto-skip if playback rewound before segment start, or rewound/replayed to 00:00 for opening ads
    for (const idx of [...skippedSegments]) {
      const seg = activeSegments[idx];
      if (!seg) {
        skippedSegments.delete(idx);
        continue;
      }
      const targetEnd = resolveSkipTargetEnd(seg, mediaDuration);
      const rewoundBeforeSegment = now < seg.start - 0.5;
      const rewoundToOpeningStart =
        seg.start <= 0.5 &&
        pastCooldown &&
        now <= 0.5 &&
        now < targetEnd - 2.0 &&
        (lastObservedTime > Math.min(targetEnd - 1.0, seg.start + 2.0) || wasPendingUserSeek);
      if (rewoundBeforeSegment || rewoundToOpeningStart) {
        skippedSegments.delete(idx);
      }
    }

    const delta = now - lastObservedTime;
    const seekDelta = now - seekOrigin;
    const wallElapsedSec =
      lastObservedWallMs > 0 ? Math.max(0, (wallNow - lastObservedWallMs) / 1000) : 0;
    const playbackRate = Math.max(1, Number(boundVideoEl.playbackRate) || 1);
    const maxLinearForwardDelta = Math.max(
      MANUAL_SEEK_THRESHOLD_SEC,
      wallElapsedSec * playbackRate + MANUAL_SEEK_THRESHOLD_SEC,
    );
    const isUnannouncedJump = delta < -0.75 || delta > maxLinearForwardDelta;

    // Detect if user manually seeked directly into the interior of a segment
    const isManualJump =
      !isInitialCheck &&
      wallNow - lastSkipTimestampMs > 800 &&
      (wasPendingUserSeek
        ? Math.abs(seekDelta) > MANUAL_SEEK_THRESHOLD_SEC
        : isUnannouncedJump);

    for (let idx = 0; idx < activeSegments.length; idx++) {
      const seg = activeSegments[idx];
      const targetEnd = resolveSkipTargetEnd(seg, mediaDuration);
      if (targetEnd <= seg.start + SKIP_END_MARGIN_SEC) {
        continue;
      }

      const inside = now >= seg.start && now < targetEnd - SKIP_END_MARGIN_SEC;
      if (!inside) {
        continue;
      }

      if (isManualJump && now > seg.start + 1.0) {
        // Respect deliberate manual seek into the segment
        dismissedSegments.add(idx);
        break;
      }

      if (dismissedSegments.has(idx) || skippedSegments.has(idx)) {
        break;
      }

      if (wallNow - lastSkipTimestampMs < SKIP_COOLDOWN_MS) {
        break;
      }

      skippedSegments.add(idx);
      lastSkipTimestampMs = wallNow;
      performProgrammaticSeek(targetEnd);
      console.log(
        `${LOG_PREFIX} 自动跳过片段 #${idx + 1}: ${formatMmSs(seg.start)} -> ${formatMmSs(targetEnd)} (mean_prob=${seg.mean_prob})`,
      );
      showSkipToast(seg, idx, targetEnd);
      return;
    }

    lastObservedTime = now;
    lastObservedWallMs = wallNow;
  }

  function onVideoSeeking() {
    if (!isCurrentRouteStillMatching()) return;
    if (!boundVideoEl || isAwaitingSpaMediaSwap()) return;
    const now = Number(boundVideoEl.currentTime) || 0;
    if (isMatchingProgrammaticSeek(now)) {
      return;
    }
    if (!hasPendingUserSeek) {
      userSeekOriginTime = lastObservedTime;
      hasPendingUserSeek = true;
    }
  }

  function onVideoSeeked() {
    if (!isCurrentRouteStillMatching()) return;
    if (!boundVideoEl || isAwaitingSpaMediaSwap()) return;
    const now = Number(boundVideoEl.currentTime) || 0;
    if (isMatchingProgrammaticSeek(now)) {
      pendingProgrammaticSeekTarget = null;
      hasPendingUserSeek = false;
      userSeekOriginTime = null;
      lastObservedTime = now;
      lastObservedWallMs = Date.now();
      return;
    }
    checkAndSkipSegments({ isInitialCheck: false });
  }

  function onVideoPlay() {
    if (!boundVideoEl || boundVideoEl.seeking || isAwaitingSpaMediaSwap()) return;
    lastObservedTime = Number(boundVideoEl.currentTime) || 0;
    lastObservedWallMs = Date.now();
  }

  function onVideoLoadStart() {
    if (!isCurrentRouteStillMatching()) return;
    sawFreshLoadStartSinceRouteChange = true;
  }

  function tryFlushPendingSpaInitialCheck() {
    if (!pendingInitialCheckAfterSpaSwap) return false;
    if (isAwaitingSpaMediaSwap()) return false;
    pendingInitialCheckAfterSpaSwap = false;
    if (boundVideoEl) {
      lastObservedTime = Number(boundVideoEl.currentTime) || 0;
      lastObservedWallMs = Date.now();
    }
    reconcileActiveSegments();
    if (activeSegments.length > 0) {
      ensureProgressMarkersSynced();
      checkAndSkipSegments({ isInitialCheck: true });
    }
    return true;
  }

  function onVideoTimeUpdate() {
    if (isAwaitingSpaMediaSwap()) return;
    if (tryFlushPendingSpaInitialCheck()) return;
    checkAndSkipSegments({ isInitialCheck: false });
  }

  function onVideoDurationOrMetadataChange() {
    if (!isCurrentRouteStillMatching()) return;
    if (isAwaitingSpaMediaSwap()) return;
    if (tryFlushPendingSpaInitialCheck()) return;
    reconcileActiveSegments();
    ensureProgressMarkersSynced();
  }

  function findPlayerVideoElement() {
    return (
      document.querySelector(".bpx-player-video-area video") ||
      document.querySelector("#bilibili-player video") ||
      document.querySelector("video")
    );
  }

  function ensureVideoBound() {
    const video = findPlayerVideoElement();
    if (!video) return;
    if (video === boundVideoEl) return;

    if (boundVideoEl) {
      boundVideoEl.removeEventListener("timeupdate", onVideoTimeUpdate);
      boundVideoEl.removeEventListener("seeking", onVideoSeeking);
      boundVideoEl.removeEventListener("seeked", onVideoSeeked);
      boundVideoEl.removeEventListener("play", onVideoPlay);
      boundVideoEl.removeEventListener("loadstart", onVideoLoadStart);
      boundVideoEl.removeEventListener("loadedmetadata", onVideoDurationOrMetadataChange);
      boundVideoEl.removeEventListener("durationchange", onVideoDurationOrMetadataChange);
    }

    boundVideoEl = video;
    staleVideoSrcFromPrevRoute = null;
    hasPendingUserSeek = false;
    userSeekOriginTime = null;
    lastObservedTime = Number(video.currentTime) || 0;
    lastObservedWallMs = Date.now();
    boundVideoEl.addEventListener("timeupdate", onVideoTimeUpdate);
    boundVideoEl.addEventListener("seeking", onVideoSeeking);
    boundVideoEl.addEventListener("seeked", onVideoSeeked);
    boundVideoEl.addEventListener("play", onVideoPlay);
    boundVideoEl.addEventListener("loadstart", onVideoLoadStart);
    boundVideoEl.addEventListener("loadedmetadata", onVideoDurationOrMetadataChange);
    boundVideoEl.addEventListener("durationchange", onVideoDurationOrMetadataChange);
    ensureProgressMarkersSynced();
  }

  async function runAnalysisForCurrentPage() {
    const identity = parseVideoIdentityFromLocation();
    const nextKey = identity ? identity.key : "";
    if (nextKey === currentVideoKey) {
      ensureVideoBound();
      return;
    }

    const prevVideoKey = currentVideoKey;
    const prevMediaSrc = getVideoMediaSrc(boundVideoEl);

    currentVideoKey = nextKey;
    const sessionId = ++activeSessionId;
    rawCandidateSegments = [];
    apiVideoDuration = 0;
    maxSubtitleEndSec = 0;
    backendCircuitBroken = false;
    loggedCircuitBreak = false;
    activeSegments = [];
    dismissedSegments = new Set();
    skippedSegments = new Set();
    lastSkipTimestampMs = 0;
    hasPendingUserSeek = false;
    userSeekOriginTime = null;
    pendingProgrammaticSeekTarget = null;
    pendingProgrammaticSeekAtMs = 0;
    sawFreshLoadStartSinceRouteChange = false;
    pendingInitialCheckAfterSpaSwap = false;
    staleVideoSrcFromPrevRoute =
      prevVideoKey && nextKey && prevVideoKey !== nextKey && prevMediaSrc
        ? prevMediaSrc
        : null;
    clearMarkerRetry();
    clearProgressMarkers();
    removeToast();

    ensureVideoBound();
    lastObservedTime = boundVideoEl ? Number(boundVideoEl.currentTime) || 0 : 0;
    lastObservedWallMs = Date.now();

    if (!identity) return;

    console.log(`${LOG_PREFIX} 开始分析视频 ${identity.key}...`);

    let resp;
    try {
      resp = await chrome.runtime.sendMessage({
        type: "ANALYZE_VIDEO",
        bvid: identity.bvid,
        aid: identity.aid,
        page: identity.page,
      });
    } catch (err) {
      console.error(`${LOG_PREFIX} 通信异常:`, err);
      return;
    }

    // Drop stale or cancelled response if user navigated to another video
    if (sessionId !== activeSessionId || resp?.cancelled) return;

    if (!resp || !resp.ok) {
      console.warn(`${LOG_PREFIX} 分析失败:`, resp?.error || "未知错误");
      return;
    }

    if (resp.status !== "ready") {
      console.log(`${LOG_PREFIX} 当前视频无可用中文字幕 (${resp.status})`);
      return;
    }

    rawCandidateSegments = Array.isArray(resp.segments) ? resp.segments : [];
    apiVideoDuration = Number(resp.duration) || 0;
    maxSubtitleEndSec = Number(resp.maxSubtitleEnd) || 0;
    backendCircuitBroken = Boolean(resp.circuitBroken);

    const timingInfo = resp.timing
      ? `${resp.lineCount} 行 / ${resp.timing.num_windows} 窗 / 推理 ${resp.timing.inference_ms}ms${resp.cached ? " (缓存)" : ""}`
      : "";

    if (backendCircuitBroken) {
      console.log(
        `${LOG_PREFIX} 触发防误杀熔断 (${resp.circuitBreakReason || "超限"})，已清空跳过区间 (${timingInfo})`,
      );
      return;
    }

    ensureVideoBound();
    reconcileActiveSegments();

    if (activeSegments.length === 0) {
      if (!loggedCircuitBreak) {
        console.log(`${LOG_PREFIX} 未检出恰饭片段 (${timingInfo})`);
      }
    } else {
      console.log(
        `${LOG_PREFIX} 检出 ${activeSegments.length} 段疑似恰饭 (${timingInfo}):`,
        activeSegments.map((s) => `${formatMmSs(s.start)}-${formatMmSs(s.end)}`),
      );
      if (isAwaitingSpaMediaSwap()) {
        pendingInitialCheckAfterSpaSwap = true;
        scheduleMarkerRetry();
      } else {
        ensureProgressMarkersSynced();
        // Sync baseline time before initial check so cold-start / auto-resume playback isn't misjudged as manual seek
        if (boundVideoEl) {
          lastObservedTime = Number(boundVideoEl.currentTime) || 0;
          lastObservedWallMs = Date.now();
        }
        checkAndSkipSegments({ isInitialCheck: true });
      }
    }
  }

  function onPeriodicTick() {
    runAnalysisForCurrentPage();
    if (!tryFlushPendingSpaInitialCheck() && activeSegments.length > 0) {
      ensureProgressMarkersSynced();
    }
  }

  // Initial launch + SPA route & dynamic <video> / progress-bar swap monitoring
  runAnalysisForCurrentPage();
  window.addEventListener("popstate", runAnalysisForCurrentPage);
  window.addEventListener("hashchange", runAnalysisForCurrentPage);
  if (globalThis.navigation && typeof globalThis.navigation.addEventListener === "function") {
    globalThis.navigation.addEventListener("navigatesuccess", runAnalysisForCurrentPage);
  }
  setInterval(onPeriodicTick, URL_POLL_INTERVAL_MS);
})();
