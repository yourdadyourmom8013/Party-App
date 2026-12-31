/* Small info buttons (Family 0.13.0). Self-contained module, paired with help-text.js.
   Reusable in other apps: include help-text.js, info-tips.js and the .infotip / .infodlg styles.
   - On by default. The choice is kept on this device only, in localStorage under fam_help ("on" or "off").
   - Buttons are inserted next to known controls. When help is off, the buttons are removed, so the layout has no gaps.
   - One dialog at a time. Close with the x, a tap outside, or Escape. */
(function () {
  'use strict';
  var KEY = 'fam_help';
  var openId = null;
  var lastFocus = null;
  var dlg = null;

  function saved() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }
  function enabled() { return saved() !== 'off'; }
  function setEnabled(on) {
    try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch (e) {}
    apply();
  }
  function texts() { return window.FamHelpText || {}; }

  function button(id) {
    var t = texts()[id];
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'infotip';
    b.setAttribute('data-help-for', id);
    b.setAttribute('aria-label', 'About ' + (t ? t.title : id));
    b.setAttribute('aria-haspopup', 'dialog');
    var mark = document.createElement('span');
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = '\u24d8';
    b.appendChild(mark);
    b.appendChild(holidayIcons());
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      open(id, b);
    });
    return b;
  }



  // ---------------------------------------------------------------- 0.14.0: holiday help icons
  // Each holiday look gets its own small icon that still carries a tiny "i", so it reads as help.
  // Inline SVG only (no pictures, no outside sites). CSS shows the icon for the look on <html data-theme>.
  // Classic and Dark keep the plain circled i.
  var SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(name, attrs) {
    var e = document.createElementNS(SVGNS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function tinyI(x, y, fill, size) {
    var t = svgEl('text', { x: x, y: y, 'text-anchor': 'middle', 'font-size': size || 8, 'font-weight': '800',
      'font-family': 'Georgia, "Times New Roman", serif', fill: fill });
    t.textContent = 'i';
    return t;
  }
  function nyYear() {
    // The year the New Year's look celebrates: in December it is next year, otherwise this year.
    var d = new Date(), y = d.getFullYear();
    return String(d.getMonth() === 11 ? y + 1 : y).slice(-2);
  }
  var ICONS = {
    christmas: function (s) {   // Christmas tree with a gold star and a tiny i on the tree
      s.appendChild(svgEl('polygon', { points: '16,2 11,9 21,9', fill: '#1f7a3a' }));
      s.appendChild(svgEl('polygon', { points: '16,7 8.5,16 23.5,16', fill: '#1d6b33' }));
      s.appendChild(svgEl('polygon', { points: '16,13 5.5,24 26.5,24', fill: '#175a2a' }));
      s.appendChild(svgEl('rect', { x: 13.6, y: 24, width: 4.8, height: 6, rx: 0.8, fill: '#7a4a1e' }));
      s.appendChild(svgEl('polygon', { points: '16,0.4 16.9,2.2 18.9,2.4 17.4,3.7 17.8,5.6 16,4.6 14.2,5.6 14.6,3.7 13.1,2.4 15.1,2.2', fill: '#e0b020' }));
      [[13, 12, '#e23b3b'], [19, 14, '#f2c94c'], [11, 20, '#f2c94c'], [21, 20.5, '#e23b3b']].forEach(function (o) {
        s.appendChild(svgEl('circle', { cx: o[0], cy: o[1], r: 1.3, fill: o[2] }));
      });
      s.appendChild(svgEl('circle', { cx: 16, cy: 18.6, r: 4.4, fill: '#fffdf7', stroke: '#b3261e', 'stroke-width': 1.2 }));
      s.appendChild(tinyI(16, 21.2, '#b3261e', 7.5));
    },
    newyear: function (s) {    // gold badge with the new year's two digits, tiny i above
      s.appendChild(svgEl('circle', { cx: 16, cy: 17, r: 12.5, fill: '#1c1a12', stroke: '#e6c35c', 'stroke-width': 2 }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 17, r: 10, fill: 'none', stroke: '#c8ccd4', 'stroke-width': 0.7 }));
      var t = svgEl('text', { x: 16, y: 23.2, 'text-anchor': 'middle', 'font-size': 12.5, 'font-weight': '800',
        'font-family': 'system-ui, -apple-system, sans-serif', fill: '#e6c35c' });
      t.setAttribute('class', 'nydigits');
      t.textContent = nyYear();
      s.appendChild(t);
      s.appendChild(tinyI(16, 10.6, '#c8ccd4', 7));
      s.appendChild(svgEl('path', { d: 'M27 2 l1 2.4 2.4 1 -2.4 1 -1 2.4 -1-2.4 -2.4-1 2.4-1z', fill: '#e6c35c' }));
    },
    valentine: function (s) {  // heart with a tiny i
      s.appendChild(svgEl('path', { d: 'M16 28 C6 21 2.5 15.5 2.5 10.8 2.5 6.6 5.6 4 9 4c2.8 0 5.4 1.6 7 4 1.6-2.4 4.2-4 7-4 3.4 0 6.5 2.6 6.5 6.8 0 4.7-3.5 10.2-13.5 17.2z',
        fill: '#d6336c', stroke: '#8f0d3c', 'stroke-width': 1.2 }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 13.5, r: 5.2, fill: '#fff6f8' }));
      s.appendChild(tinyI(16, 16.3, '#b0124a', 8.5));
    },
    patrick: function (s) {    // shamrock with a tiny i
      [[16, 9.5], [9.8, 17], [22.2, 17]].forEach(function (c) {
        s.appendChild(svgEl('circle', { cx: c[0], cy: c[1], r: 6.2, fill: '#2e9a4a', stroke: '#1e6b34', 'stroke-width': 1 }));
      });
      s.appendChild(svgEl('path', { d: 'M15 18 C15 24 13.5 27.5 11.5 30.5 L14 30.5 C15.5 27.5 16.8 24 17 18z', fill: '#1e6b34' }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 15.5, r: 5, fill: '#f5fbf3', stroke: '#1e6b34', 'stroke-width': 1 }));
      s.appendChild(tinyI(16, 18.2, '#1e6b34', 8.5));
    },
    easter: function (s) {     // pastel bunny with a tiny i on its tummy
      s.appendChild(svgEl('ellipse', { cx: 11.5, cy: 8, rx: 3, ry: 7.2, fill: '#f6f0fb', stroke: '#7b5ea7', 'stroke-width': 1.1, transform: 'rotate(-10 11.5 8)' }));
      s.appendChild(svgEl('ellipse', { cx: 20.5, cy: 8, rx: 3, ry: 7.2, fill: '#f6f0fb', stroke: '#7b5ea7', 'stroke-width': 1.1, transform: 'rotate(10 20.5 8)' }));
      s.appendChild(svgEl('ellipse', { cx: 11.5, cy: 8.5, rx: 1.4, ry: 4.8, fill: '#f6c6d8', transform: 'rotate(-10 11.5 8.5)' }));
      s.appendChild(svgEl('ellipse', { cx: 20.5, cy: 8.5, rx: 1.4, ry: 4.8, fill: '#f6c6d8', transform: 'rotate(10 20.5 8.5)' }));
      s.appendChild(svgEl('ellipse', { cx: 16, cy: 21.5, rx: 10.5, ry: 9, fill: '#efe6fa', stroke: '#7b5ea7', 'stroke-width': 1.1 }));
      s.appendChild(svgEl('circle', { cx: 12.3, cy: 18.6, r: 1.1, fill: '#4a3a63' }));
      s.appendChild(svgEl('circle', { cx: 19.7, cy: 18.6, r: 1.1, fill: '#4a3a63' }));
      s.appendChild(svgEl('ellipse', { cx: 16, cy: 21.2, rx: 1.3, ry: 0.9, fill: '#e58aa8' }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 25.6, r: 3.6, fill: '#c9ecd2', stroke: '#6a4f96', 'stroke-width': 0.8 }));
      s.appendChild(tinyI(16, 27.6, '#4a3570', 6.4));
    },
    july4: function (s) {      // star with a tiny i
      s.appendChild(svgEl('polygon', { points: '16,1.5 19.6,11.2 30,11.4 21.8,17.7 24.7,27.7 16,21.8 7.3,27.7 10.2,17.7 2,11.4 12.4,11.2',
        fill: '#1f3f8f', stroke: '#b22234', 'stroke-width': 1.4, 'stroke-linejoin': 'round' }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 14.8, r: 4.6, fill: '#ffffff' }));
      s.appendChild(tinyI(16, 17.5, '#b22234', 8));
    },
    halloween: function (s) {  // jack-o'-lantern with a tiny i
      s.appendChild(svgEl('rect', { x: 14.6, y: 1.5, width: 2.8, height: 5, rx: 1, fill: '#5a7d2a' }));
      s.appendChild(svgEl('ellipse', { cx: 16, cy: 18.5, rx: 13.5, ry: 11, fill: '#f28c28', stroke: '#b35c0c', 'stroke-width': 1.2 }));
      s.appendChild(svgEl('ellipse', { cx: 16, cy: 18.5, rx: 7.5, ry: 11, fill: 'none', stroke: '#b35c0c', 'stroke-width': 0.9 }));
      s.appendChild(svgEl('polygon', { points: '8.5,14 12,14 10.2,11', fill: '#2a1a08' }));
      s.appendChild(svgEl('polygon', { points: '20,14 23.5,14 21.8,11', fill: '#2a1a08' }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 20.5, r: 5, fill: '#fff4e0' }));
      s.appendChild(tinyI(16, 23.2, '#7a3e0a', 8.5));
    },
    thanksgiving: function (s) { // autumn leaf with a tiny i
      s.appendChild(svgEl('path', { d: 'M16 2 C25 6 29 13 27 21 C25 27 19 29.5 16 29.5 C13 29.5 7 27 5 21 C3 13 7 6 16 2z',
        fill: '#d4762a', stroke: '#8a4b1f', 'stroke-width': 1.2 }));
      s.appendChild(svgEl('path', { d: 'M16 29.5 L16 31.5', stroke: '#8a4b1f', 'stroke-width': 1.6 }));
      s.appendChild(svgEl('path', { d: 'M16 6 L16 28 M16 12 L10.5 9 M16 12 L21.5 9 M16 18 L9.5 15.5 M16 18 L22.5 15.5', stroke: '#8a4b1f', 'stroke-width': 0.8, fill: 'none' }));
      s.appendChild(svgEl('circle', { cx: 16, cy: 17, r: 5, fill: '#fffaf3', stroke: '#8a4b1f', 'stroke-width': 1 }));
      s.appendChild(tinyI(16, 19.7, '#8a4b1f', 8.5));
    }
  };
  function holidayIcons() {
    var wrap = document.createElement('span');
    wrap.className = 'infoicons';
    wrap.setAttribute('aria-hidden', 'true');
    Object.keys(ICONS).forEach(function (id) {
      var s = svgEl('svg', { viewBox: '0 0 32 32', width: '28', height: '28', focusable: 'false', 'aria-hidden': 'true' });
      s.setAttribute('class', 'infoicon infoicon-' + id);
      ICONS[id](s);
      wrap.appendChild(s);
    });
    return wrap;
  }
  function refreshYear() {
    var ts = document.querySelectorAll('.nydigits'), y = nyYear();
    for (var i = 0; i < ts.length; i++) if (ts[i].textContent !== y) ts[i].textContent = y;
  }

  function placeComposerTip(el, id) {
    var form = el.closest('form');
    if (!form || !form.parentNode) return;
    var row = form.parentNode.querySelector(':scope > .composerhelps');
    if (!row) {
      row = document.createElement('div');
      row.className = 'composerhelps';
      form.parentNode.insertBefore(row, form);
    }
    if (!row.querySelector('.infotip[data-help-for="' + id + '"]')) {
      var b = button(id);
      var lab = document.createElement('span');
      lab.className = 'composerhelplabel';
      lab.textContent = id === 'gif' ? 'GIF' : 'Picture';
      var wrap = document.createElement('span');
      wrap.className = 'composerhelp';
      wrap.appendChild(lab);
      wrap.appendChild(b);
      row.appendChild(wrap);
    }
  }

  function placeAfter(el, id) {
    if (!el || !texts()[id]) return;
    var next = el.nextElementSibling;
    if (next && next.classList && next.classList.contains('infotip') && next.getAttribute('data-help-for') === id) return;
    if (el.parentNode && el.parentNode.querySelector(':scope > .infotip[data-help-for="' + id + '"]') && el.nextElementSibling && el.nextElementSibling.getAttribute('data-help-for') === id) return;
    el.insertAdjacentElement('afterend', button(id));
  }

  function textOf(el) { return (el && el.textContent || '').replace(/\s+/g, ' ').trim(); }

  function scan() {
    if (!enabled()) {
      var rows = document.querySelectorAll('.composerhelps, .gedithelp, .unreadhelp'); for (var r = 0; r < rows.length; r++) rows[r].parentNode.removeChild(rows[r]);
      var olds = document.querySelectorAll('.infotip');
      for (var i = 0; i < olds.length; i++) olds[i].parentNode.removeChild(olds[i]);
      close();
      mountToggle();
      syncToggle();
      return;
    }
    var nodes = document.querySelectorAll('button, h2, label, p, span, #additem, #rooms');   /* 0.18.0: #rooms */   /* 0.17.0: #additem for the grocery edit help */
    for (var n = 0; n < nodes.length; n++) {
      var el = nodes[n];
      if (el.classList && el.classList.contains('infotip')) continue;
      var tx = textOf(el);
      if (el.id === 'expbtn') placeAfter(el, 'disappearing');
      else if (el.id === 'editmsg') placeAfter(el, 'editmsg');
      else if (el.id === 'gedittitle') placeAfter(el, 'editgroc');
      else if (el.id === 'gpricestitle') placeAfter(el, 'storeprices');   /* 0.18.0 */
      else if (el.id === 'additem' && el.parentNode) placeGroceryTip(el);
      else if (tx === 'Send read receipts' && el.tagName === 'SPAN') placeAfter(el.parentNode, 'seen');
      else if (el.id === 'gifbtn') placeComposerTip(el, 'gif');
      else if (el.id === 'photo') placeComposerTip(el, 'camera');
      else if (el.id === 'addtodo') placeAfter(el, 'todos');
      else if (el.id === 'giftnote') placeAfter(el, 'gift');
      else if (el.id === 'housenote') placeAfter(el, 'house');
      else if (el.id === 'noteaddchk') placeAfter(el, 'checklist');
      else if (tx.indexOf('+ Private chat') === 0) placeAfter(el, 'private-chat');
      if (el.id === 'rooms') placeUnreadTip(el);
      else if (tx === '+ Folder') placeAfter(el, 'folders');
      else if (tx.indexOf('+ Add photo') === 0) placeAfter(el, 'paste');
      else if (el.tagName === 'LABEL' && tx === 'Repeat') placeAfter(el, 'repeat');
      else if (el.tagName === 'LABEL' && tx === 'Alert') placeAfter(el, 'alerts');
      else if (el.tagName === 'LABEL' && (tx === 'Who can see this?' || tx === 'Who can see it')) placeAfter(el, 'visibility');
      else if (tx === 'Pin to top' && el.tagName === 'SPAN') placeAfter(el.parentNode, 'pin');
      else if (el.tagName === 'H2' && tx === 'Staples') placeAfter(el, 'staples');
      else if (el.tagName === 'P' && tx.indexOf('Household must-haves') === 0) placeAfter(el, 'backup');
      else if (el.tagName === 'H2' && tx === 'Look') placeAfter(el, 'look');
      else if (el.tagName === 'H2' && tx === 'Phone notifications') placeAfter(el, 'notifications');
      else if (el.tagName === 'H2' && (tx === 'To-dos due' || tx === 'Coming up' || tx === 'Groceries' || tx === 'Family chat')) placeAfter(el, 'today');
    }
    mountToggle();
    syncToggle();
    refreshYear();
  }

  // 0.17.0: one help button for editing groceries, right under the "Add ..." box on the Groceries tab
  function placeGroceryTip(add) {
    var form = add.parentNode;
    if (!texts().editgroc || !form.parentNode) return;
    var nx = form.nextElementSibling;
    if (nx && nx.classList && nx.classList.contains('gedithelp')) return;
    var line = document.createElement('p');
    line.className = 'small gedithelp';
    var s1 = document.createElement('span');
    s1.style.whiteSpace = 'nowrap';
    s1.appendChild(document.createTextNode('Tap Edit next to an item to change it. '));
    s1.appendChild(button('editgroc'));
    line.appendChild(s1);
    if (texts().storeprices) {   /* 0.18.0 */
      var s2 = document.createElement('span');
      s2.style.whiteSpace = 'nowrap';
      s2.appendChild(document.createTextNode('  Store prices: '));
      s2.appendChild(button('storeprices'));
      line.appendChild(s2);
    }
    form.insertAdjacentElement('afterend', line);
  }

  // 0.18.0: help for the unread count, a small line under the chat buttons
  function placeUnreadTip(rooms) {
    if (!texts().unreadchat || !rooms.parentNode) return;
    var nx = rooms.nextElementSibling;
    if (nx && nx.classList && nx.classList.contains('unreadhelp')) return;
    var line = document.createElement('p');
    line.className = 'small unreadhelp expline';
    line.appendChild(document.createTextNode('Unread messages '));
    line.appendChild(button('unreadchat'));
    rooms.insertAdjacentElement('afterend', line);
  }

  function ensureDialog() {
    if (dlg) return dlg;
    dlg = document.createElement('div');
    dlg.className = 'infodlg hidden';
    dlg.id = 'infodlg';
    dlg.innerHTML = '';
    var back = document.createElement('div');
    back.className = 'infoback';
    var panel = document.createElement('div');
    panel.className = 'infopanel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'infotitle');
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'infoclose';
    x.setAttribute('aria-label', 'Close');
    x.textContent = '\u00d7';
    x.addEventListener('click', function () { close(); });
    var title = document.createElement('h2');
    title.id = 'infotitle';
    var body = document.createElement('div');
    body.id = 'infobody';
    panel.appendChild(x);
    panel.appendChild(title);
    panel.appendChild(body);
    dlg.appendChild(back);
    dlg.appendChild(panel);
    back.addEventListener('click', function () { close(); });
    document.body.appendChild(dlg);
    return dlg;
  }

  function addSection(body, heading, content) {
    var h = document.createElement('h3');
    h.textContent = heading;
    body.appendChild(h);
    if (Array.isArray(content)) {
      var ol = document.createElement('ol');
      content.forEach(function (step) {
        var li = document.createElement('li');
        li.textContent = step;
        ol.appendChild(li);
      });
      body.appendChild(ol);
    } else {
      var p = document.createElement('p');
      p.textContent = content;
      body.appendChild(p);
    }
  }

  function open(id, from) {
    var t = texts()[id];
    if (!t || !enabled()) return;
    if (openId === id && dlg && !dlg.classList.contains('hidden')) return;
    close(true);
    ensureDialog();
    openId = id;
    lastFocus = from || document.activeElement;
    dlg.querySelector('#infotitle').textContent = t.title;
    var body = dlg.querySelector('#infobody');
    body.textContent = '';
    addSection(body, 'What it does', t.what);
    addSection(body, 'How to use it', t.how || []);
    if (t.know) addSection(body, 'Good to know', t.know);
    dlg.classList.remove('hidden');
    dlg.querySelector('.infoclose').focus();
  }

  function close(keepFocus) {
    if (!dlg || dlg.classList.contains('hidden')) { openId = null; return; }
    dlg.classList.add('hidden');
    openId = null;
    if (!keepFocus && lastFocus && lastFocus.focus) {
      try { lastFocus.focus(); } catch (e) {}
    }
    lastFocus = null;
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dlg && !dlg.classList.contains('hidden')) {
      e.preventDefault();
      close();
    }
  });

  function mountToggle() {
    var panel = document.getElementById('panel');
    if (!panel || document.getElementById('sheet').classList.contains('hidden')) return;
    if (panel.querySelector('.helptoggle')) return;
    var look = panel.querySelector('.themepick');
    var box = document.createElement('div');
    box.className = 'card helptoggle';
    var h = document.createElement('h2');
    h.textContent = 'Help buttons';
    box.appendChild(h);
    var lab = document.createElement('label');
    lab.className = 'check';
    var c = document.createElement('input');
    c.type = 'checkbox';
    c.id = 'help-toggle';
    c.checked = enabled();
    c.addEventListener('change', function () { setEnabled(c.checked); });
    var span = document.createElement('span');
    span.textContent = 'Show \u24d8 help buttons';
    lab.appendChild(c);
    lab.appendChild(span);
    box.appendChild(lab);
    var hint = document.createElement('p');
    hint.className = 'small';
    hint.textContent = 'Small \u24d8 buttons explain what a feature does and how to use it. This choice is only for this phone.';
    box.appendChild(hint);
    if (look && look.parentNode === panel) look.insertAdjacentElement('afterend', box);
    else panel.appendChild(box);
  }

  function syncToggle() {
    var c = document.getElementById('help-toggle');
    if (c) c.checked = enabled();
  }

  function apply() {
    document.documentElement.classList.toggle('help-off', !enabled());
    scan();
  }

  var queued = false;
  function soon() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; scan(); }, 0);
  }

  function start() {
    apply();
    var obs = new MutationObserver(function () { soon(); });
    obs.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  window.FamInfoTips = { enabled: enabled, setEnabled: setEnabled, open: open, close: close, scan: scan, KEY: KEY };
})();
