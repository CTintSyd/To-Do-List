/* Offline support: keep the app's own files on the device and serve them from there first.
   Each launch also fetches fresh copies in the background, so updates arrive on the next open.
   Firebase traffic (other domains) is never touched here; Firestore keeps its own offline copy. */
const VERSION = "todo-v1";
const SHELL = ["./", "index.html", "app.js", "config.js", "manifest.webmanifest",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const key = req.mode === "navigate" ? "index.html" : req;
  e.respondWith(caches.open(VERSION).then(async cache => {
    const cached = await cache.match(key, { ignoreSearch: true });
    const fresh = fetch(req).then(res => { if (res.ok) cache.put(key, res.clone()); return res }).catch(() => null);
    if (cached) { e.waitUntil(fresh); return cached }
    return (await fresh) || new Response("Offline", { status: 503 });
  }));
});
