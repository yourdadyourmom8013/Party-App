/* Look / theme picker module (Family 0.10.0). Self-contained: no app code needed, plain JavaScript, no outside code.
   Reusable in other apps (for example Boy Band): include themes.css + themes.js, then call FamThemes.mount(container).

   How it works
   - The chosen look is kept on this device only, in localStorage under KEY ('fam_theme'). Nothing is sent to the server.
   - It is applied as <html data-theme="classic|dark|holiday">. themes.css defines the colours for each value with CSS variables.
   - "classic" is the current look (and still follows the phone's own light/dark setting, as before).
   - The <meta name="theme-color"> tag is updated to match the look.
   - This file runs in <head>, so the saved look is applied before the page is drawn (no flash of the wrong colours).
   - If another tab or window on the same device changes the look, this page follows (storage event). */
(function () {
  'use strict';
  var KEY = 'fam_theme';
  var THEMES = [
    { id: 'classic', name: 'Classic', hint: 'The usual look', swatch: ['#ffffff', '#1f7a35', '#eef1ee'], meta: '#1f7a35', metaDark: '#1f7a35' },
    { id: 'dark', name: 'Dark', hint: 'Dark background', swatch: ['#121212', '#6fcf8a', '#262a27'], meta: '#121212' },
    { id: 'holiday', name: 'Holiday', hint: 'Red, green and gold', swatch: ['#fffdf7', '#b3261e', '#1f7a35', '#d4a017'], meta: '#b3261e' }
  ];
  var root = document.documentElement;

  function known(id) { for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i]; return null; }
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function current() { var t = root.getAttribute('data-theme'); return known(t) ? t : 'classic'; }
  function systemDark() { try { return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return false; } }

  function apply(id, remember) {
    var t = known(id) || THEMES[0];
    root.setAttribute('data-theme', t.id);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', (t.metaDark && systemDark()) ? t.metaDark : t.meta);
    if (remember) { try { localStorage.setItem(KEY, t.id); } catch (e) { /* storage blocked: the look still applies until reload */ } }
    var boxes = document.querySelectorAll('.themepick');
    for (var i = 0; i < boxes.length; i++) mark(boxes[i]);
    return t.id;
  }
  function mark(box) {
    var cur = current(), bs = box.querySelectorAll('button[data-theme-choice]');
    for (var i = 0; i < bs.length; i++) {
      var on = bs[i].getAttribute('data-theme-choice') === cur;
      bs[i].setAttribute('aria-pressed', on ? 'true' : 'false');
      bs[i].classList.toggle('on', on);
      var tick = bs[i].querySelector('.themetick');
      if (tick) tick.textContent = on ? '\u2713' : '';
    }
  }

  // apply the saved look right away
  apply(saved() || 'classic', false);
  if (window.matchMedia) {
    try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { apply(current(), false); }); } catch (e) { /* older browsers */ }
  }
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(e.newValue || 'classic', false); });

  // Build the picker: big tappable swatches. container gets a "Look" heading and one button per look.
  function mount(container) {
    var box = document.createElement('div'); box.className = 'card themepick';
    var h = document.createElement('h2'); h.textContent = 'Look'; box.appendChild(h);
    var p = document.createElement('p'); p.className = 'small'; p.textContent = 'Pick how Family looks on this phone. Each phone keeps its own choice.'; box.appendChild(p);
    var row = document.createElement('div'); row.className = 'themeswatches'; row.setAttribute('role', 'group'); row.setAttribute('aria-label', 'Look');
    THEMES.forEach(function (t) {
      var b = document.createElement('button'); b.type = 'button'; b.className = 'themeswatch'; b.setAttribute('data-theme-choice', t.id);
      var chips = document.createElement('span'); chips.className = 'themechips'; chips.setAttribute('aria-hidden', 'true');
      chips.style.background = t.swatch[0];
      for (var i = 1; i < t.swatch.length; i++) { var c = document.createElement('span'); c.style.background = t.swatch[i]; chips.appendChild(c); }
      var nm = document.createElement('span'); nm.className = 'themename'; nm.textContent = t.name;
      var hint = document.createElement('span'); hint.className = 'themehint'; hint.textContent = t.hint;
      var tick = document.createElement('span'); tick.className = 'themetick'; tick.setAttribute('aria-hidden', 'true');
      b.appendChild(chips); b.appendChild(nm); b.appendChild(hint); b.appendChild(tick);
      b.addEventListener('click', function () { apply(t.id, true); });
      row.appendChild(b);
    });
    box.appendChild(row);
    container.appendChild(box);
    mark(box);
    return box;
  }

  window.FamThemes = { KEY: KEY, list: THEMES, apply: function (id) { return apply(id, true); }, current: current, mount: mount };
})();
