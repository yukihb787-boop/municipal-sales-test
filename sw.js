/* Offline cache for use on the move (trains, poor signal, Lie-Fi).
   App shell: cache-first (res.ok only).
   Data JSON: network-first with 2.5s timeout -> cache fallback.
   Only caches responses with res.ok && JSON content-type;
   cache miss returns a 503 JSON Response (never undefined).
   Bump VERSION whenever the shell or SW logic changes. */
const VERSION = "v3-35";
const NETWORK_TIMEOUT_MS = 2500;

const SHELL = [
  "./index.html",
  "./assets/app.css",
  "./assets/app-meta.js",
  "./assets/app-shared.js",
  "./assets/app-data.js",
  "./assets/app-notes.js",
  "./assets/app-export.js",
  "./assets/app.js",
  "./manifest.webmanifest",
  "./assets/icon.svg",
];
const DATA = [
  "./data/manifest.json",
  "./data/plans.json",
  "./data/budgets.json",
  "./data/bids/index.json",
  "./data/proposals.json",
  "./data/council/index.json",
  "./state/proposal-review-summary.json",
];

function isCacheableJsonResponse(res) {
  if (!res || !res.ok) return false;
  const ct = String((res.headers && res.headers.get("content-type")) || "").toLowerCase();
  return ct.includes("application/json");
}

function createOfflineJsonResponse(reason) {
  return new Response(
    JSON.stringify({
      error: "offline_unavailable",
      reason: reason || "cache_miss",
      message: "オフラインまたは通信不安定のためキャッシュされていないデータを取得できませんでした"
    }),
    {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "Content-Type": "application/json; charset=utf-8" }
    }
  );
}

function fetchWithTimeout(request, timeoutMs) {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timerId = null;

  const fetchPromise = controller
    ? fetch(request, { signal: controller.signal })
    : fetch(request);

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      if (controller) {
        try {
          controller.abort();
        } catch (e) {
          // ignore abort errors
        }
      }
      reject(new Error("network_timeout"));
    }, timeoutMs);
  });

  return Promise.race([fetchPromise, timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

async function handleDataRequest(request) {
  try {
    const res = await fetchWithTimeout(request, NETWORK_TIMEOUT_MS);
    if (isCacheableJsonResponse(res)) {
      const copy = res.clone();
      caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
      return res;
    }
    // Non-ok or non-JSON (e.g. 502 or captive portal HTML): do not poison cache.
    const cached = await caches.match(request);
    if (cached) return cached;
    return createOfflineJsonResponse("invalid_response");
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    return createOfflineJsonResponse(err && err.message ? err.message : "network_error");
  }
}

async function handleShellRequest(request) {
  const hit = await caches.match(request);
  if (hit) return hit;
  let isDirNav = false;
  try {
    const reqUrl = new URL(request.url);
    isDirNav = request.mode === "navigate" || reqUrl.pathname.endsWith("/");
  } catch (e) {
    isDirNav = request.mode === "navigate";
  }
  if (isDirNav) {
    const indexHit = await caches.match("./index.html");
    if (indexHit) return indexHit;
  }
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(VERSION).then((cache) => cache.put(request, copy)).catch(() => {});
    }
    return res;
  } catch (err) {
    if (isDirNav) {
      const indexHit = await caches.match("./index.html");
      if (indexHit) return indexHit;
    }
    return new Response("Offline", {
      status: 503,
      statusText: "Service Unavailable",
      headers: { "Content-Type": "text/plain; charset=utf-8" }
    });
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll([...SHELL, ...DATA]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) {
    return;
  }
  const isData =
    url.pathname.includes("/data/") ||
    url.pathname.includes("/state/") ||
    url.pathname.endsWith("/config/product-keywords.json");
  if (isData) {
    event.respondWith(handleDataRequest(event.request));
  } else {
    event.respondWith(handleShellRequest(event.request));
  }
});
