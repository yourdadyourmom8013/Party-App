/* Generated. Caches the app pages only — not YouTube, not Rumble, not relays, not messages.
   Also shows notifications. A push only says "message", "video" or "call" and who it is from;
   the name comes from this phone, and message text is never in a notification. */
const CACHE = "eyes-shell-2.8.2-971c12babf20";
const SHELL = ["./","./index.html","./manifest.webmanifest","./favicon.svg","./icons/icon-180.png","./icons/icon-192.png","./icons/icon-512.png","./assets/index-oTa-AgfE.css","./assets/index-BP2zb-Iw.js","./assets/vision_bundle-BNDHIB94.js"];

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

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  let url;
  try { url = new URL(request.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/sw.js') || url.pathname.endsWith('/version.json')) return;
  if (url.pathname.includes('/push/') || url.pathname.includes('/relay') || url.pathname.includes('/stream/')) return;
  // 2.0.0: Network-first for HTML navigations so phones always pick up updates immediately
  if (request.mode === 'navigate' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/')) {
    event.respondWith((async () => {
      try {
        const fresh = await fetch(request, { cache: 'no-cache' });
        if (fresh && fresh.ok) {
          const cache = await caches.open(CACHE);
          cache.put(new URL('./index.html', self.registration.scope), fresh.clone()).catch(() => {});
          return fresh;
        }
      } catch { /* offline fallback below */ }
      const index = await caches.match(new URL('./index.html', self.registration.scope), { ignoreSearch: true });
      return index || fetch(request);
    })());
    return;
  }
  event.respondWith((async () => {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    return fetch(request);
  })());
});

function friendName(pubkey) {
  return new Promise((resolve) => {
    if (!pubkey || typeof pubkey !== 'string') { resolve(''); return; }
    let open;
    try { open = indexedDB.open('eyes-sw', 1); } catch { resolve(''); return; }
    open.onupgradeneeded = () => open.result.createObjectStore('names');
    open.onerror = () => resolve('');
    open.onsuccess = () => {
      const db = open.result;
      try {
        const get = db.transaction('names', 'readonly').objectStore('names').get(pubkey);
        get.onsuccess = () => { db.close(); resolve(typeof get.result === 'string' ? get.result : ''); };
        get.onerror = () => { db.close(); resolve(''); };
      } catch { db.close(); resolve(''); }
    };
  });
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let note = {};
    try { note = event.data ? event.data.json() : {}; } catch { note = {}; }
    const name = (await friendName(note.f)) || 'Your friend';
    const type = note.t === 'video' || note.t === 'call' || note.t === 'test' || note.t === 'helper' ? note.t : 'message';
    const body = type === 'helper' ? String(note.body || 'Boy Band helper update').slice(0, 180)
      : type === 'test' ? 'Test: notifications are working on this phone'
      : type === 'video' ? name + ' started a video'
      : type === 'call' ? name + ' wants to video chat'
      : 'New message from ' + name;
    // While Eyes is open on screen, the Umbrel normally does not send a push at all.
    // If one still arrives (for example just as Eyes was opened), do not show it,
    // unless it is the test the person asked for with "Send me a test notification".
    let windows = [];
    try { windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch { windows = []; }
    for (const client of windows) { try { client.postMessage({ type: 'push-arrived', t: type }); } catch { /* ignore */ } }
    const inUse = windows.some((client) => client.visibilityState === 'visible' || client.focused === true);
    if (inUse && type !== 'test' && type !== 'helper') return;
    try { if (self.navigator.setAppBadge) await self.navigator.setAppBadge(1); } catch { /* not supported */ }
    await self.registration.showNotification('Jam Band Boy Band', {
      body,
      // A new tag each time, so a second message always alerts instead of quietly replacing the first.
      tag: 'eyes-' + type + '-' + String(note.at || Date.now()),
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      data: { type },
    });
  })());
});

// 2.8.2: remember that a notification was tapped, so the app opens the chat at the newest
// message even if it could not receive the message while it was asleep.
async function rememberNotificationOpen() {
  try {
    const cache = await caches.open('eyes-open-chat');
    await cache.put(new URL('./__notification-open', self.registration.scope), new Response(String(Date.now())));
  } catch { /* ignore */ }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const type = (event.notification.data && event.notification.data.type) || 'message';
  event.waitUntil((async () => {
    await rememberNotificationOpen();
    let windows = [];
    try { windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch { windows = []; }
    // Prefer a window that is already showing, then any open window of this app.
    const client = windows.find((c) => c.visibilityState === 'visible') || windows.find((c) => 'focus' in c);
    if (client) {
      try { client.postMessage({ type: 'notification-open', t: type }); } catch { /* ignore */ }
      // Focus the existing app window. Never open a second copy: on iPhone a new window can be
      // Safari instead of the Home Screen app, which has its own separate saved chat.
      try { if ('focus' in client) await client.focus(); } catch { /* ignore */ }
      return;
    }
    const target = new URL(type === 'call' ? './' : './?open=chat', self.registration.scope);
    try { return await self.clients.openWindow(target.href); } catch { return undefined; }
  })());
});
