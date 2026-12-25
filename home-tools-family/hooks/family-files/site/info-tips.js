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
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      open(id, b);
    });
    return b;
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
      var rows = document.querySelectorAll('.composerhelps'); for (var r = 0; r < rows.length; r++) rows[r].parentNode.removeChild(rows[r]);
      var olds = document.querySelectorAll('.infotip');
      for (var i = 0; i < olds.length; i++) olds[i].parentNode.removeChild(olds[i]);
      close();
      mountToggle();
      syncToggle();
      return;
    }
    var nodes = document.querySelectorAll('button, h2, label, p, span');
    for (var n = 0; n < nodes.length; n++) {
      var el = nodes[n];
      if (el.classList && el.classList.contains('infotip')) continue;
      var tx = textOf(el);
      if (el.id === 'expbtn') placeAfter(el, 'disappearing');
      else if (el.id === 'gifbtn') placeComposerTip(el, 'gif');
      else if (el.id === 'photo') placeComposerTip(el, 'camera');
      else if (el.id === 'addtodo') placeAfter(el, 'todos');
      else if (el.id === 'giftnote') placeAfter(el, 'gift');
      else if (el.id === 'housenote') placeAfter(el, 'house');
      else if (el.id === 'noteaddchk') placeAfter(el, 'checklist');
      else if (tx.indexOf('+ Private chat') === 0) placeAfter(el, 'private-chat');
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
