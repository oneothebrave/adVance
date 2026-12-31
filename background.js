importScripts("vendor/md5-lite.min.js");

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

// Intentionally prioritize `ai-zh` full-audio ASR transcript for complete oral-ad coverage,
// falling back to uploader/community Chinese CC tracks when `ai-zh` is unavailable or empty.
const SUBTITLE_LAN_PRIORITY = ["ai-zh", "zh-CN", "zh-Hans", "zh-Hant", "zh-TW", "zh-HK"];
const WBI_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_RESULT_CACHE_SIZE = 50;
const DEFAULT_FETCH_TIMEOUT_MS = 10000;

let wbiCache = { mixinKey: null, expiresAt: 0 };
let creatingOffscreenPromise = null;
let closingOffscreenPromise = null;
let inFlightOffscreenRequests = 0;
let nextInferRequestId = 1;

const resultCache = new Map();
const activeTabInferMap = new Map(); // tabId -> { requestId, abortController }

function normalizeBvid(rawBvid) {
  if (!rawBvid || typeof rawBvid !== "string") return null;
  const trimmed = rawBvid.trim();
  if (!/^BV[0-9A-Za-z]{10}$/i.test(trimmed)) return null;
  return `BV${trimmed.slice(2)}`;
}

function isAllowedSubtitleHost(hostname) {
  return (
    hostname === "api.bilibili.com" ||
    hostname === "hdslb.com" ||
    hostname.endsWith(".hdslb.com")
  );
}

function rememberCache(key, value) {
  if (resultCache.has(key)) {
    resultCache.delete(key);
  } else if (resultCache.size >= MAX_RESULT_CACHE_SIZE) {
    const oldestKey = resultCache.keys().next().value;
    resultCache.delete(oldestKey);
  }
  resultCache.set(key, value);
}

function extractWbiKey(url) {
  if (typeof url !== "string" || !url.trim()) return "";
  let pathname = url;
  try {
    pathname = new URL(url, "https://www.bilibili.com").pathname;
  } catch (_) {
    pathname = url.split(/[?#]/)[0];
  }
  const slash = pathname.lastIndexOf("/");
  const dot = pathname.lastIndexOf(".");
  if (slash === -1 || dot === -1 || dot <= slash) return "";
  return pathname.slice(slash + 1, dot);
}

function createAbortControllerSafe() {
  return typeof AbortController === "function" ? new AbortController() : null;
}

async function fetchWithSignal(
  url,
  fetchOptions = {},
  { signal = null, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {},
) {
  const controller = createAbortControllerSafe();
  if (!controller) {
    return fetch(url, fetchOptions);
  }

  let timedOut = false;
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FETCH_TIMEOUT_MS;

  const onParentAbort = () => {
    controller.abort(signal?.reason);
  };

  if (signal) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`网络请求超时 (${effectiveTimeoutMs}ms)`));
  }, effectiveTimeoutMs);

  try {
    return await fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(`网络请求超时 (${effectiveTimeoutMs}ms): ${url}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) {
      signal.removeEventListener("abort", onParentAbort);
    }
  }
}

function getMixinKey(imgKey, subKey) {
  const rawKey = imgKey + subKey;
  return MIXIN_KEY_ENC_TAB.slice(0, 32)
    .map((idx) => rawKey[idx])
    .join("");
}

function normalizeParams(params) {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== "")
    .sort()
    .map((k) => {
      const encodedKey = encodeURIComponent(k);
      const encodedVal = encodeURIComponent(String(params[k]).replace(/[!'()*]/g, ""));
      return `${encodedKey}=${encodedVal}`;
    })
    .join("&");
}

function signWbiQuery(params, mixinKey) {
  const wts = Math.floor(Date.now() / 1000);
  const canonicalQuery = normalizeParams({ ...params, wts });
  const wRid = md5(canonicalQuery + mixinKey);
  return `${canonicalQuery}&w_rid=${wRid}`;
}

async function getMixinKeyCached(forceRefresh = false, netOpts = {}) {
  if (!forceRefresh && wbiCache.mixinKey && Date.now() < wbiCache.expiresAt) {
    return wbiCache.mixinKey;
  }

  const res = await fetchWithSignal(
    "https://api.bilibili.com/x/web-interface/nav",
    {
      credentials: "include",
    },
    netOpts,
  );
  if (!res.ok) {
    throw new Error(`nav 接口 HTTP ${res.status}`);
  }
  const result = await res.json();
  const wbiImg = result?.data?.wbi_img;
  if (!wbiImg?.img_url || !wbiImg?.sub_url) {
    throw new Error("无法从 nav 接口提取 WBI 密钥");
  }

  const imgKey = extractWbiKey(wbiImg.img_url);
  const subKey = extractWbiKey(wbiImg.sub_url);
  if (imgKey.length !== 32 || subKey.length !== 32) {
    throw new Error("WBI 密钥长度异常");
  }

  const mixinKey = getMixinKey(imgKey, subKey);
  wbiCache = {
    mixinKey,
    expiresAt: Date.now() + WBI_CACHE_TTL_MS,
  };
  return mixinKey;
}

function rankChineseSubtitles(subtitles) {
  if (!Array.isArray(subtitles)) return [];
  const valid = subtitles.filter(
    (item) => item && typeof item.subtitle_url === "string" && item.subtitle_url.trim(),
  );
  if (valid.length === 0) return [];

  const rank = (track) => {
    const lan = String(track.lan ?? "");
    const idx = SUBTITLE_LAN_PRIORITY.indexOf(lan);
    if (idx !== -1) return [0, idx];
    if (lan.startsWith("zh") || lan.startsWith("ai-zh")) return [1, 0];
    return [2, 0];
  };

  const chinese = valid.filter((t) => rank(t)[0] < 2);
  chinese.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra[0] - rb[0] || ra[1] - rb[1];
  });
  return chinese;
}

function pickChineseSubtitle(subtitles) {
  const ranked = rankChineseSubtitles(subtitles);
  return ranked.length > 0 ? ranked[0] : null;
}

async function fetchVideoInfo({ bvid, aid, page = 1 }, netOpts = {}) {
  const canonicalBvid = normalizeBvid(bvid);
  const query = canonicalBvid
    ? `bvid=${encodeURIComponent(canonicalBvid)}`
    : `aid=${encodeURIComponent(aid)}`;
  const res = await fetchWithSignal(
    `https://api.bilibili.com/x/web-interface/view?${query}`,
    {
      credentials: "include",
    },
    netOpts,
  );
  if (!res.ok) {
    throw new Error(`/view HTTP ${res.status}`);
  }
  const result = await res.json();
  if (result.code !== 0 || !result.data) {
    throw new Error(result.message || `获取视频信息失败 (code=${result.code})`);
  }

  const data = result.data;
  const returnedBvid = normalizeBvid(data.bvid) || data.bvid;
  if (canonicalBvid && returnedBvid !== canonicalBvid) {
    throw new Error(`/view 返回 BVID 不匹配 (${data.bvid} !== ${canonicalBvid})`);
  }

  const pageNum = Math.max(1, Number(page) || 1);
  const matchedPage = Array.isArray(data.pages)
    ? data.pages.find((p) => Number(p.page) === pageNum)
    : null;
  const cid = matchedPage?.cid ?? data.cid;
  if (!cid) {
    throw new Error("未找到有效 cid");
  }

  const partDuration = Number(matchedPage?.duration ?? data.duration) || 0;

  return {
    bvid: returnedBvid,
    aid: data.aid,
    cid,
    title: data.title || "",
    duration: partDuration,
  };
}

async function fetchPlayerSubtitleTrack(
  { bvid, aid, cid },
  forceRefreshWbi = false,
  netOpts = {},
) {
  const canonicalBvid = normalizeBvid(bvid);
  const mixinKey = await getMixinKeyCached(forceRefreshWbi, netOpts);
  const signedQuery = signWbiQuery({ bvid: canonicalBvid || bvid, aid, cid }, mixinKey);
  const url = `https://api.bilibili.com/x/player/wbi/v2?${signedQuery}`;

  const res = await fetchWithSignal(url, { credentials: "include" }, netOpts);
  if (!res.ok) {
    throw new Error(`/player/wbi/v2 HTTP ${res.status}`);
  }
  const result = await res.json();
  if (result.code !== 0 || !result.data) {
    if (!forceRefreshWbi && (result.code === -403 || result.code === -352)) {
      return fetchPlayerSubtitleTrack({ bvid: canonicalBvid || bvid, aid, cid }, true, netOpts);
    }
    throw new Error(result.message || `获取播放器字幕信息失败 (code=${result.code})`);
  }

  const pdata = result.data;
  const returnedBvid = normalizeBvid(pdata.bvid) || pdata.bvid;
  // Identity verification: guard against unsigned/stale-WBI wrong-video fallback
  const identityOk =
    String(pdata.cid) === String(cid) &&
    (!canonicalBvid || !returnedBvid || returnedBvid === canonicalBvid) &&
    (!aid || !pdata.aid || String(pdata.aid) === String(aid));

  if (!identityOk) {
    if (!forceRefreshWbi) {
      return fetchPlayerSubtitleTrack({ bvid: canonicalBvid || bvid, aid, cid }, true, netOpts);
    }
    throw new Error("播放器接口返回的视频 BVID/CID 与当前视频不一致，已中止防误跳");
  }

  const subtitles = pdata.subtitle?.subtitles ?? [];
  const needLogin = Boolean(pdata.need_login_subtitle);
  return { subtitles, needLogin };
}

async function fetchSubtitleBodyJson(rawSubtitleUrl, netOpts = {}) {
  const normalizedUrl = rawSubtitleUrl.startsWith("//")
    ? `https:${rawSubtitleUrl}`
    : rawSubtitleUrl;
  const url = new URL(normalizedUrl, "https://www.bilibili.com");
  if (!isAllowedSubtitleHost(url.hostname)) {
    throw new Error(`不允许的字幕域名: ${url.hostname}`);
  }
  if (url.protocol === "http:") {
    url.protocol = "https:";
  }
  if (url.protocol !== "https:") {
    throw new Error(`不允许的字幕协议: ${url.protocol}`);
  }

  // Never send Bilibili cookies to *.hdslb.com CDN hosts
  const res = await fetchWithSignal(
    url.toString(),
    {
      credentials: url.hostname === "api.bilibili.com" ? "include" : "omit",
    },
    netOpts,
  );
  if (!res.ok) {
    throw new Error(`下载字幕失败 (HTTP ${res.status})`);
  }
  const payload = await res.json();
  if (!Array.isArray(payload?.body)) {
    throw new Error("字幕 JSON 缺少 body 数组");
  }
  return payload.body;
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  if (typeof chrome.runtime.getContexts === "function") {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    return existing.length > 0;
  }
  if (typeof chrome.offscreen?.hasDocument === "function") {
    return Boolean(await chrome.offscreen.hasDocument());
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (closingOffscreenPromise) {
    await closingOffscreenPromise;
  }
  if (await hasOffscreenDocument()) return;

  if (!creatingOffscreenPromise) {
    const createOpts = {
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Run local ONNX Runtime WebAssembly inference on Bilibili subtitles",
    };
    creatingOffscreenPromise = (async () => {
      try {
        await chrome.offscreen.createDocument(createOpts);
      } catch (_) {
        // Recover once from stale offscreen document state after sleep/wake or hot reload
        if (typeof chrome.offscreen?.closeDocument === "function") {
          try {
            await chrome.offscreen.closeDocument();
          } catch (_) {
            // Ignore close error if no live offscreen document exists
          }
        }
        if (await hasOffscreenDocument()) {
          return;
        }
        await chrome.offscreen.createDocument(createOpts);
      }
    })().finally(() => {
      creatingOffscreenPromise = null;
    });
  }
  await creatingOffscreenPromise;
}

async function closeOffscreenDocumentIfIdle() {
  if (inFlightOffscreenRequests > 0 || creatingOffscreenPromise) {
    return false;
  }
  if (closingOffscreenPromise) {
    await closingOffscreenPromise;
    return true;
  }
  if (!(await hasOffscreenDocument())) {
    return false;
  }
  // Re-check after async `hasOffscreenDocument()` to prevent TOCTOU close during incoming request
  if (inFlightOffscreenRequests > 0 || creatingOffscreenPromise) {
    return false;
  }
  if (typeof chrome.offscreen?.closeDocument !== "function") {
    return false;
  }

  closingOffscreenPromise = chrome.offscreen
    .closeDocument()
    .catch(() => {})
    .finally(() => {
      closingOffscreenPromise = null;
    });
  await closingOffscreenPromise;
  return true;
}

async function cancelOffscreenRequest(requestId) {
  if (!requestId) return;
  try {
    if (await hasOffscreenDocument()) {
      await chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_CANCEL",
        requestId,
      });
    }
  } catch (_) {
    // Ignore cancel transport failures if Offscreen is not ready or closed
  }
}

async function sendToOffscreen(payload, maxRetries = 12, retryDelayMs = 50) {
  inFlightOffscreenRequests += 1;
  try {
    let lastError = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        await ensureOffscreenDocument();
        const resp = await chrome.runtime.sendMessage(payload);
        if (resp !== undefined) {
          return resp;
        }
      } catch (err) {
        lastError = err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    throw lastError || new Error("Offscreen 文档未响应（初始化超时）");
  } finally {
    inFlightOffscreenRequests = Math.max(0, inFlightOffscreenRequests - 1);
  }
}

async function analyzeVideo({ bvid, aid, page = 1, options = {}, tabId = null }) {
  const canonicalBvid = normalizeBvid(bvid);
  if (!canonicalBvid && !aid) {
    throw new Error("缺少有效的 bvid 或 aid");
  }

  const requestId = nextInferRequestId++;
  const reqAbortController = createAbortControllerSafe();
  const reqSignal = reqAbortController ? reqAbortController.signal : null;
  const fetchTimeoutMs = Number(options?.fetchTimeoutMs) || DEFAULT_FETCH_TIMEOUT_MS;
  const netOpts = { signal: reqSignal, timeoutMs: fetchTimeoutMs };

  if (tabId !== null) {
    const prevEntry = activeTabInferMap.get(tabId);
    activeTabInferMap.set(tabId, { requestId, abortController: reqAbortController });
    if (prevEntry) {
      if (prevEntry.abortController) {
        prevEntry.abortController.abort(new Error("请求已取消（页面已切换）"));
      }
      cancelOffscreenRequest(prevEntry.requestId);
    }
  }

  const isSuperseded = () =>
    tabId !== null && activeTabInferMap.get(tabId)?.requestId !== requestId;

  try {
    const info = await fetchVideoInfo({ bvid: canonicalBvid, aid, page }, netOpts);
    const cacheKey = `${info.bvid || info.aid}:${info.cid}`;
    if (resultCache.has(cacheKey)) {
      return { ...resultCache.get(cacheKey), cached: true };
    }

    if (isSuperseded()) {
      return { ok: false, cancelled: true, error: "请求已取消（页面已切换）" };
    }

    const { subtitles, needLogin } = await fetchPlayerSubtitleTrack(info, false, netOpts);
    if (subtitles.length === 0) {
      return {
        ok: true,
        status: needLogin ? "login_required" : "no_subtitle",
        bvid: info.bvid,
        cid: info.cid,
        title: info.title,
        duration: info.duration,
        lan: null,
        segments: [],
        lineCount: 0,
        timing: null,
      };
    }

    const candidateTracks = rankChineseSubtitles(subtitles);
    if (candidateTracks.length === 0) {
      return {
        ok: true,
        status: "no_chinese_subtitle",
        bvid: info.bvid,
        cid: info.cid,
        title: info.title,
        duration: info.duration,
        lan: null,
        segments: [],
        lineCount: 0,
        timing: null,
      };
    }

    let selectedTrack = null;
    let body = null;
    let lastSubtitleErr = null;
    for (const track of candidateTracks) {
      if (isSuperseded()) {
        return { ok: false, cancelled: true, error: "请求已取消（页面已切换）" };
      }
      try {
        const fetchedBody = await fetchSubtitleBodyJson(track.subtitle_url.trim(), netOpts);
        selectedTrack = track;
        body = fetchedBody;
        if (fetchedBody.length > 0) {
          break;
        }
      } catch (err) {
        if (isSuperseded() || reqSignal?.aborted) {
          return { ok: false, cancelled: true, error: "请求已取消（页面已切换）" };
        }
        lastSubtitleErr = err;
      }
    }

    if (!selectedTrack || !body) {
      throw lastSubtitleErr || new Error("下载中文字幕失败");
    }

    if (isSuperseded()) {
      return { ok: false, cancelled: true, error: "请求已取消（页面已切换）" };
    }

    // Short-circuit empty body without spawning Offscreen Document or loading ONNX
    if (body.length === 0) {
      const emptyPayload = {
        ok: true,
        status: "ready",
        bvid: info.bvid,
        cid: info.cid,
        title: info.title,
        duration: info.duration,
        maxSubtitleEnd: 0,
        circuitBroken: false,
        circuitBreakReason: null,
        lan: selectedTrack.lan,
        segments: [],
        lineCount: 0,
        timing: {
          tokenize_ms: 0,
          inference_ms: 0,
          total_ms: 0,
          num_windows: 0,
          avg_window_ms: 0,
        },
      };
      rememberCache(cacheKey, emptyPayload);
      return emptyPayload;
    }

    const inferResp = await sendToOffscreen({
      target: "offscreen",
      type: "OFFSCREEN_INFER",
      requestId,
      body,
      options: {
        ...options,
        videoDuration: options.videoDuration ?? info.duration,
        videoTitle: options.videoTitle ?? info.title,
      },
    });

    if (inferResp?.cancelled || isSuperseded()) {
      return { ok: false, cancelled: true, error: "推理已取消（页面已切换）" };
    }

    if (!inferResp || !inferResp.ok) {
      throw new Error(inferResp?.error || "Offscreen 模型推理失败");
    }

    const responsePayload = {
      ok: true,
      status: "ready",
      bvid: info.bvid,
      cid: info.cid,
      title: info.title,
      duration: info.duration,
      maxSubtitleEnd: inferResp.maxSubtitleEnd ?? 0,
      circuitBroken: Boolean(inferResp.circuitBroken),
      circuitBreakReason: inferResp.circuitBreakReason ?? null,
      lan: selectedTrack.lan,
      segments: inferResp.segments,
      lineCount: inferResp.lineCount,
      timing: inferResp.timing,
    };

    rememberCache(cacheKey, responsePayload);
    return responsePayload;
  } catch (err) {
    if (isSuperseded() || reqSignal?.aborted) {
      return { ok: false, cancelled: true, error: "请求已取消（页面已切换）" };
    }
    throw err;
  } finally {
    if (tabId !== null && activeTabInferMap.get(tabId)?.requestId === requestId) {
      activeTabInferMap.delete(tabId);
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Ignore messages addressed to the Offscreen Document
  if (!message || message.target === "offscreen") {
    return false;
  }

  if (message.type === "OFFSCREEN_IDLE_CLOSE") {
    (async () => {
      const closed = await closeOffscreenDocumentIfIdle();
      sendResponse({ ok: true, closed });
    })();
    return true;
  }

  if (message.type === "ANALYZE_VIDEO") {
    const tabId = sender?.tab?.id ?? null;
    (async () => {
      try {
        const result = await analyzeVideo({
          bvid: message.bvid,
          aid: message.aid,
          page: message.page,
          options: message.options,
          tabId,
        });
        sendResponse(result);
      } catch (error) {
        console.error("[adVance] ANALYZE_VIDEO 失败:", error);
        sendResponse({ ok: false, error: error?.message || String(error) });
      }
    })();
    return true;
  }

  return false;
});
