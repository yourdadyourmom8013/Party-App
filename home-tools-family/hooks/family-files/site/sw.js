/* Family app service worker: keeps the app's own files on the phone so it opens without a connection.
   It never stores family data (chat, groceries, pictures); the page keeps a small copy itself and clears it
   on sign-out. API calls always go to the network. */
var CACHE = 'family-shell-0.2.0';
var SHELL = ['/', '/app.js', '/app.css', '/login.html', '/login.js', '/trouble.html', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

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
});

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(api|status|admin)(\/|\.|$)/.test(url.pathname) || url.pathname === '/sw.js') return;  // always live
  if (req.mode === 'navigate') {
    var key = (url.pathname === '/' || url.pathname === '/index.html') ? '/' : url.pathname;
    e.respondWith(fetch(req).then(function (r) {
      if (r.ok && r.type === 'basic' && !r.redirected && SHELL.indexOf(key) >= 0) {
        var copy = r.clone(); caches.open(CACHE).then(function (c) { c.put(key, copy); });
      }
      if (r.status >= 500) return caches.match(key).then(function (m) { return m || r; });
      return r;  // includes the redirect to the sign-in page
    }, function () {
      return caches.match(key).then(function (m) { return m || caches.match('/trouble.html'); });
    }));
    return;
  }
  if (SHELL.indexOf(url.pathname) >= 0) {
    // use the saved copy right away, refresh it in the background
    e.respondWith(caches.open(CACHE).then(function (c) {
      return c.match(url.pathname).then(function (m) {
        var net = fetch(req).then(function (r) {
          if (r.ok && r.type === 'basic' && !r.redirected) c.put(url.pathname, r.clone());
          return r;
        });
        if (m) { net.catch(function () {}); return m; }
        return net;
      });
    }));
  }
});
