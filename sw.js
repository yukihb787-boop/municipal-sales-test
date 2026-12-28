/* Offline cache for use on the move (trains, poor signal).
   App shell: cache-first. Data JSON: network-first, cache fallback,
   so a patrol update shows immediately when online and the last good
   copy still opens offline. Bump VERSION when the shell changes. */
const VERSION = "v3-3";
const SHELL = [
  "./",
  "./index.html",
  "./assets/app.css",
  "./assets/app.js",
  "./manifest.webmanifest",
  "./assets/icon.svg",
];
const DATA = [
  "./data/manifest.json",
  "./data/plans.json",
  "./data/budgets.json",
  "./data/bids.json",
  "./data/proposals.json",
  "./data/council/index.json",
];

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
  const isData = url.pathname.includes("/data/");
  if (isData) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(event.request, copy));
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  } else {
    event.respondWith(
      caches.match(event.request).then(
        (hit) => hit || fetch(event.request).then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(event.request, copy));
          return res;
        }))
    );
  }
});
