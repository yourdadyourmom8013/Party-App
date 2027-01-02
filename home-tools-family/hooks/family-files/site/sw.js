/* Family app service worker (0.15.0): keeps the app's own files on the phone so it opens without a connection.
   It never stores family data (chat, groceries, calendar, pictures); the page keeps a small copy itself and clears
   it on sign-out. API calls always go to the network.
   Updates: the app's own files (pages and scripts) are fetched from the Umbrel FIRST every time; the saved copy is
   only the fallback when the Umbrel can't be reached. A new version of this file replaces the old one at once
   (skipWaiting + claim), and the old saved copies are deleted. */
var VERSION = '0.18.1';
var CACHE = 'family-shell-' + VERSION;
var SHELL = ['/', '/boot.js', '/app-0.18.1.js', '/app-0.18.1.css', '/app-0.18.0.js', '/app-0.18.0.css', '/app-0.17.0.js', '/app-0.17.0.css', '/app-0.16.0.js', '/app-0.16.0.css', '/app-0.15.0.js', '/app-0.15.0.css', '/app-0.14.0.js', '/app-0.14.0.css', '/app-0.13.0.js', '/app-0.13.0.css', '/themes.js', '/themes.css', '/help-text.js', '/info-tips.js', '/app-0.10.0.js', '/app-0.10.0.css', '/app-0.9.0.js', '/app-0.9.0.css', '/app-0.8.0.js', '/app-0.8.0.css', '/app-0.7.0.js', '/app-0.7.0.css', '/app-0.6.0.js', '/app-0.6.0.css', '/app-0.5.0.js', '/app-0.5.0.css', '/app-0.4.0.js', '/app-0.4.0.css', '/app-0.3.2.js', '/app-0.3.2.css', '/app.js', '/app.css', '/login.html', '/login.js', '/trouble.html',
  '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];
var NETWORK_WAIT_MS = 5000;  // on a weak connection, give up on the Umbrel after 5 s and use the saved copy

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    return Promise.all(SHELL.map(function (u) {
      return fetch(u, { credentials: 'same-origin', cache: 'no-store', redirect: 'manual' }).then(function (r) {
        if (r.ok && r.type === 'basic') return c.put(u, r);
      }).catch(function () {});
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (ks) {
    return Promise.all(ks.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('message', function (e) {
  if (e.data === 'clear') caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
  if (e.data === 'skip') self.skipWaiting();
});

function networkFirst(req, key) {
  return new Promise(function (resolve) {
    var settled = false;
    var timer = setTimeout(function () {
      caches.match(key).then(function (m) { if (m && !settled) { settled = true; resolve(m); } });
    }, NETWORK_WAIT_MS);
    fetch(req).then(function (r) {
      clearTimeout(timer);
      if (r.ok && r.type === 'basic' && !r.redirected) {
        var copy = r.clone(); caches.open(CACHE).then(function (c) { c.put(key, copy); });
      }
      if (r.status >= 500) {
        return caches.match(key).then(function (m) { if (!settled) { settled = true; resolve(m || r); } });
      }
      if (!settled) { settled = true; resolve(r); }  // includes the redirect to the sign-in page
    }, function () {
      clearTimeout(timer);
      caches.match(key).then(function (m) {
        if (settled) return;
        settled = true;
        if (m) return resolve(m);
        if (req.mode === 'navigate') return caches.match('/trouble.html').then(function (t) { resolve(t || Response.error()); });
        resolve(Response.error());
      });
    });
  });
}

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(api|status|admin)(\/|\.|$)/.test(url.pathname) || url.pathname === '/sw.js') return;  // always live
  if (req.mode === 'navigate') {
    var key = (url.pathname === '/' || url.pathname === '/index.html') ? '/' : url.pathname;
    e.respondWith(networkFirst(req, key));
    return;
  }
  if (SHELL.indexOf(url.pathname) >= 0) e.respondWith(networkFirst(req, url.pathname));
});

// ---------------------------------------------------------------- phone notifications
// The Umbrel already skips phones where Family is open and on screen. Backup check here: if a Family window is
// visible and focused when a push arrives, don't pop anything up (the open app refreshes by itself).
// The test notification always shows.
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    var inUse = list.some(function (c) { return c.visibilityState === 'visible' && c.focused; });
    if (inUse && d.t !== 'test') return;
    return self.registration.showNotification(String(d.title || 'Family').slice(0, 80), {
      body: String(d.body || '').slice(0, 200), tag: String(d.tag || 'family'), icon: '/icon-192.png', badge: '/icon-192.png',
      data: { url: typeof d.url === 'string' && d.url.charAt(0) === '/' ? d.url : '/' }
    });
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if ('focus' in list[i]) { if ('navigate' in list[i]) list[i].navigate(url).catch(function () {}); return list[i].focus(); }
    }
    return self.clients.openWindow(url);
  }));
});
