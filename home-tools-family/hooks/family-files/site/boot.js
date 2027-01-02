/* Family boot guard (0.15.0). Loaded before the app. Plain JavaScript, no outside code.
   1) If something goes wrong (a script error, or the app never starts) it shows a bar with a Reload button, so the
      screen is never just blank.
   2) If the page on the phone is from a different version than the app code (an old copy kept by the phone), it
      throws the old saved copies away and loads the page again, by itself, once.
   Reload = forget the saved copies of the app's own files (never your family data) and load fresh. */
(function () {
  'use strict';
  var WANT = '0.18.1';
  var meta = document.querySelector('meta[name=family-version]');
  var pageVersion = meta ? meta.getAttribute('content') : null;
  var LS = window.localStorage;

  function wipeAndReload() {
    var jobs = [];
    try { if (window.caches) jobs.push(caches.keys().then(function (ks) { return Promise.all(ks.map(function (k) { return caches.delete(k); })); })); } catch (e) { /* ignore */ }
    try { if (navigator.serviceWorker) jobs.push(navigator.serviceWorker.getRegistrations().then(function (rs) { return Promise.all(rs.map(function (r) { return r.unregister(); })); })); } catch (e) { /* ignore */ }
    var done = false, go = function () { if (!done) { done = true; location.reload(); } };
    Promise.all(jobs).then(go, go);
    setTimeout(go, 2500);
  }
  window.famWipeAndReload = wipeAndReload;

  // one automatic refresh at most every 5 minutes (so a real problem can never loop)
  function autoRefreshOnce() {
    var last = 0;
    try { last = +LS.getItem('fam_autoreload') || 0; } catch (e) { /* ignore */ }
    if (Date.now() - last < 300000) return false;
    try { LS.setItem('fam_autoreload', String(Date.now())); } catch (e) { return false; }
    wipeAndReload();
    return true;
  }
  window.famAutoRefreshOnce = autoRefreshOnce;

  function fatal(text) {
    var bar = document.getElementById('fatal'), t = document.getElementById('fatal-text');
    if (!bar) return;
    if (t) t.textContent = text;
    bar.classList.remove('hidden');
  }
  window.famFatal = fatal;
  var rb = document.getElementById('fatal-reload');
  if (rb) rb.addEventListener('click', function () { if (navigator.onLine === false) location.reload(); else wipeAndReload(); });

  window.addEventListener('error', function (e) {
    // 0.15.0: a chat picture or GIF that fails to load is retried quietly by the chat; it is not a broken app.
    if (e && e.target && e.target !== window && e.target.tagName === 'IMG' && e.target.getAttribute && e.target.getAttribute('data-chatimg') === '1') return;
    if (e && e.target && e.target !== window) fatal('Part of Family didn\u2019t load.');
    else fatal('Something went wrong.');
  }, true);
  window.addEventListener('unhandledrejection', function () { /* network hiccups are handled where they happen */ });

  if (pageVersion !== WANT) {
    // an old saved page (it has no version stamp, or a different one)
    if (!autoRefreshOnce()) fatal('Family was updated. Tap Reload to finish.');
    return;
  }
  // the app code sets window.__famReady when it has started. If it never does, say so.
  setTimeout(function () {
    if (!window.__famReady) {
      if (!autoRefreshOnce()) fatal('Family didn\u2019t start properly. Tap Reload.');
    }
  }, 5000);
})();
