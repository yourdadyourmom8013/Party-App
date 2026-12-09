/* Generated. Caches the app pages only — not YouTube, not relays, not messages. */
const CACHE = "eyes-shell-24a6ca841880";
const SHELL = ["./","./index.html","./manifest.webmanifest","./favicon.svg","./icons/icon-180.png","./icons/icon-192.png","./icons/icon-512.png","./assets/index-Dq7Gj-7f.css","./assets/index-R6RVVMbh.js"];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (path) => {
      try {
        const response = await fetch(new URL(path, self.location), { cache: 'reload' });
        if (response.ok) await cache.put(new URL(path, self.location), response);
      } catch {
        /* one missing file should not stop the app from opening online */
      }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js')) return;
  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const index = await caches.match(new URL('./index.html', self.registration.scope), { ignoreSearch: true });
      if (index) return index;
    }
    return fetch(request);
  })());
});
