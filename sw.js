const SHELL = "ft-shell-v2";
const ASSETS = "ft-assets-v2";
const SHELL_FILES = [
  "./", "./index.html", "./style.css", "./app.js", "./tips.js",
  "./js/state.js", "./js/detector.js", "./js/coach.js", "./js/render.js",
  "./manifest.webmanifest", "./icon.svg", "./icon-192.png", "./icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL).then((cache) => cache.addAll(SHELL_FILES)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => ![SHELL, ASSETS].includes(k)).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== location.origin) return;

  const immutable = url.pathname.includes("/models/") || url.pathname.includes("/vendor/") || url.pathname.endsWith(".wasm") || url.pathname.endsWith(".task");
  if (immutable) {
    event.respondWith(
      caches.open(ASSETS).then(async (cache) => {
        const hit = await cache.match(request);
        if (hit) return hit;
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      })
    );
    return;
  }

  /* Shell: network first so a new app.js is picked up, cache fallback for offline. */
  event.respondWith(
    caches.open(SHELL).then(async (cache) => {
      try {
        const response = await fetch(request);
        if (response.ok) cache.put(request, response.clone());
        return response;
      } catch {
        const hit = await cache.match(request);
        if (hit) return hit;
        throw new Error("offline and not cached");
      }
    })
  );
});
