/* Look / theme picker module (Family 0.11.0). Self-contained: no app code needed, plain JavaScript, no outside code.
   Reusable in other apps (for example Boy Band): include themes.css + themes.js, then call FamThemes.mount(container).

   How it works
   - The chosen look is kept on this device only, in localStorage under KEY ('fam_theme'). Nothing is sent to the server.
   - It is applied as <html data-theme="...">. themes.css defines the colours for each value with CSS variables.
   - Choices: auto, classic, dark, christmas, newyear, valentine, patrick, easter, july4, halloween, thanksgiving.
   - "classic" is the current look (and still follows the phone's own light/dark setting, as before).
   - "holiday" was the 0.10.0 name for Christmas. It is kept as an alias: a phone that saved "holiday" gets Christmas.
   - "auto" (Automatic): Classic most of the year, and the matching holiday look during its window (see WINDOWS below),
     using the phone's own local date. It is checked again every 10 minutes and whenever the app comes back to the screen.
   - The <meta name="theme-color"> tag is updated to match the look.
   - This file runs in <head>, so the saved look is applied before the page is drawn (no flash of the wrong colours).
   - If another tab or window on the same device changes the look, this page follows (storage event).

   Automatic windows (phone's local date, inclusive):
   - New Year's:       December 30 - January 2
   - Valentine's Day:  February 8 - February 14
   - St. Patrick's Day: March 14 - March 17
   - Easter:           the Friday before Easter Sunday - Easter Monday (Easter Sunday computed with the Gregorian computus)
   - Fourth of July:   July 1 - July 5
   - Halloween:        October 25 - October 31
   - Thanksgiving:     the Monday before Thanksgiving - the Sunday after (Thanksgiving = 4th Thursday of November, US)
   - Christmas:        December 1 - December 29
   - otherwise Classic. The windows never overlap. */
(function () {
  'use strict';
  var KEY = 'fam_theme';
  var ALIAS = { holiday: 'christmas' };
  var THEMES = [
    { id: 'auto', name: 'Automatic', hint: 'Holidays by date', swatch: ['#ffffff', '#1f7a35', '#b3261e', '#d4a017'] },
    { id: 'classic', name: 'Classic', hint: 'The usual look', swatch: ['#ffffff', '#1f7a35', '#eef1ee'], meta: '#1f7a35' },
    { id: 'dark', name: 'Dark', hint: 'Dark background', swatch: ['#121212', '#6fcf8a', '#262a27'], meta: '#121212' },
    { id: 'christmas', name: 'Christmas', hint: 'Red, green and gold', swatch: ['#fffdf7', '#b3261e', '#1d6b33', '#d4a017'], meta: '#b3261e' },
    { id: 'newyear', name: 'New Year\u2019s', hint: 'Gold, silver and black', swatch: ['#0e0e10', '#e6c35c', '#c8ccd4', '#1c1c20'], meta: '#0e0e10' },
    { id: 'valentine', name: 'Valentine\u2019s Day', hint: 'Pinks and reds', swatch: ['#fff6f8', '#c2185b', '#e75480', '#f8d7e0'], meta: '#c2185b' },
    { id: 'patrick', name: 'St. Patrick\u2019s Day', hint: 'Greens and gold', swatch: ['#f5fbf3', '#1e6b34', '#d4a017', '#dcefd8'], meta: '#1e6b34' },
    { id: 'easter', name: 'Easter', hint: 'Soft pastels', swatch: ['#fdfbff', '#7b5ea7', '#f6c6d8', '#c9ecd2', '#fbe9b0'], meta: '#7b5ea7' },
    { id: 'july4', name: 'Fourth of July', hint: 'Red, white and blue', swatch: ['#f8f9fd', '#1f3f8f', '#b22234', '#ffffff'], meta: '#1f3f8f' },
    { id: 'halloween', name: 'Halloween', hint: 'Orange, purple and black', swatch: ['#141116', '#f28c28', '#8e5bd6', '#221d27'], meta: '#141116' },
    { id: 'thanksgiving', name: 'Thanksgiving', hint: 'Autumn colours', swatch: ['#fffaf3', '#8a4b1f', '#c8651b', '#d4a017'], meta: '#8a4b1f' }
  ];
  var root = document.documentElement;

  function known(id) { id = ALIAS[id] || id; for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i]; return null; }
  function byId(id) { for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i]; return THEMES[1]; }
  function saved() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function choice() { var c = root.getAttribute('data-theme-choice'); return known(c) ? known(c).id : 'classic'; }
  function current() { var t = root.getAttribute('data-theme'); return known(t) && t !== 'auto' ? t : 'classic'; }
  function systemDark() { try { return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) { return false; } }

  // ---- holiday dates (local time) ----
  function easterSunday(y) {   // Anonymous Gregorian algorithm
    var a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
    var f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    var i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
    var month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(y, month - 1, day);
  }
  function thanksgivingDay(y) {   // 4th Thursday of November
    var first = new Date(y, 10, 1), offset = (4 - first.getDay() + 7) % 7;
    return new Date(y, 10, 1 + offset + 21);
  }
  function dayNum(d) { return Math.round(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400000); }
  function addDays(d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
  function between(today, start, end) { var t = dayNum(today); return t >= dayNum(start) && t <= dayNum(end); }

  function autoTheme(now) {
    var d = now || new Date(), y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
    if ((m === 12 && day >= 30) || (m === 1 && day <= 2)) return 'newyear';
    if (m === 2 && day >= 8 && day <= 14) return 'valentine';
    if (m === 3 && day >= 14 && day <= 17) return 'patrick';
    var e = easterSunday(y);
    if (between(d, addDays(e, -2), addDays(e, 1))) return 'easter';
    if (m === 7 && day >= 1 && day <= 5) return 'july4';
    if (m === 10 && day >= 25 && day <= 31) return 'halloween';
    var th = thanksgivingDay(y);
    if (between(d, addDays(th, -3), addDays(th, 3))) return 'thanksgiving';
    if (m === 12 && day >= 1 && day <= 29) return 'christmas';
    return 'classic';
  }

  function apply(id, remember) {
    var c = known(id) || byId('classic');
    var t = c.id === 'auto' ? byId(autoTheme()) : c;
    root.setAttribute('data-theme-choice', c.id);
    root.setAttribute('data-theme', t.id);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t.meta || '#1f7a35');
    if (remember) { try { localStorage.setItem(KEY, c.id); } catch (e) { /* storage blocked: the look still applies until reload */ } }
    var boxes = document.querySelectorAll('.themepick');
    for (var i = 0; i < boxes.length; i++) mark(boxes[i]);
    return t.id;
  }
  function mark(box) {
    var cur = choice(), bs = box.querySelectorAll('button[data-theme-choice]');
    for (var i = 0; i < bs.length; i++) {
      var on = bs[i].getAttribute('data-theme-choice') === cur;
      bs[i].setAttribute('aria-pressed', on ? 'true' : 'false');
      bs[i].classList.toggle('on', on);
      var tick = bs[i].querySelector('.themetick');
      if (tick) tick.textContent = on ? '\u2713' : '';
    }
    var note = box.querySelector('.themeautonote');
    if (note) note.textContent = cur === 'auto' ? 'Automatic is on: now showing ' + byId(current()).name + '.' : '';
  }

  // apply the saved look right away
  apply(saved() || 'classic', false);
  if (window.matchMedia) {
    try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { apply(choice(), false); }); } catch (e) { /* older browsers */ }
  }
  window.addEventListener('storage', function (e) { if (e.key === KEY) apply(e.newValue || 'classic', false); });
  function refreshAuto() { if (choice() === 'auto') apply('auto', false); }
  setInterval(refreshAuto, 600000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshAuto(); });
  window.addEventListener('pageshow', refreshAuto);

  // Build the picker: a scrollable grid of big labelled swatches.
  function mount(container) {
    var box = document.createElement('div'); box.className = 'card themepick';
    var h = document.createElement('h2'); h.textContent = 'Look'; box.appendChild(h);
    var p = document.createElement('p'); p.className = 'small'; p.textContent = 'Pick how Family looks on this phone. Each phone keeps its own choice.'; box.appendChild(p);
    var note = document.createElement('p'); note.className = 'small themeautonote'; box.appendChild(note);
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

  window.FamThemes = { KEY: KEY, list: THEMES, apply: function (id) { return apply(id, true); }, current: current, choice: choice, mount: mount,
    autoTheme: autoTheme, easterSunday: easterSunday, thanksgivingDay: thanksgivingDay };
})();
