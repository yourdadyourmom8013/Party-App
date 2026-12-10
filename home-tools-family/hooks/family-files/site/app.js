/* Family app, Phase 2: Today, Chat, Groceries. Plain JavaScript, no outside code.
   Everything is drawn with textContent (text only, never parsed as HTML), so a message cannot inject code. */
(function () {
  'use strict';
  var S = { me: null, members: [], rev: 0, tab: 'today', msgs: [], lastSeq: 0, oldest: null, items: [], online: true };
  var LS = window.localStorage;
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- helpers
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function uid(prefix) {
    var a = new Uint8Array(12); crypto.getRandomValues(a);
    return prefix + Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  function save(k, v) { try { LS.setItem('fam_' + k, JSON.stringify(v)); } catch (e) { /* storage full: fine */ } }
  function load(k, d) { try { var v = LS.getItem('fam_' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function when(ts) {
    var d = new Date(ts * 1000), now = new Date();
    var t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === now.toDateString() ? t : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + t;
  }
  function banner(text, bad) {
    var b = $('banner');
    if (!text) { b.classList.add('hidden'); return; }
    b.textContent = text; b.className = 'banner' + (bad ? ' bad' : '');
  }
  function signedOut() {
    clearLocal();
    location.replace('/login.html');
  }
  function clearLocal() {
    ['today', 'msgs', 'items', 'outbox', 'me'].forEach(function (k) { LS.removeItem('fam_' + k); });
    if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('clear');
    if (window.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
  }
  var WORDS = {
    'database-unavailable': 'The app is having trouble. See the status page.',
    'update-waiting': 'The app is finishing an update. Try again in a few minutes.',
    'storage-almost-full': 'The Umbrel is almost out of space, so pictures are paused. Text still works.',
    'too-large': 'That picture is too big.', 'jpeg-only': 'That picture type isn\u2019t supported.',
    'name-already-used': 'Someone already has that name.', 'name-needed': 'Type a name first.',
    'cannot-turn-off-yourself': 'You can\u2019t turn yourself off.', 'last-admin': 'Keep at least one admin.'
  };
  function words(err) { return WORDS[err] || (String(err || '').indexOf('bad-picture') === 0 ? 'That picture couldn\u2019t be read. Try another.' : 'Something went wrong. Try again.'); }

  // fetch wrapper: resolves {ok, status, data}; rejects only when the network is down
  function api(method, path, body, raw) {
    var o = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (method !== 'GET') o.headers['X-Requested-With'] = 'family-app';
    if (raw) { o.headers['Content-Type'] = 'image/jpeg'; o.body = raw; }
    else if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(path, o).then(function (r) {
      if (r.status === 401) { signedOut(); throw new Error('signed-out'); }
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok) setOnline(true);
        if (r.status === 503 || r.status === 502 || r.status === 504) banner(words(d.error), true);
        return { ok: r.ok, status: r.status, data: d };
      });
    }, function (e) { setOnline(false); throw e; });
  }
  function setOnline(on) {
    if (S.online === on) return;
    S.online = on;
    if (!on) banner('No connection. You can still read and add things; they\u2019ll send when you\u2019re back.');
    else { banner(''); flush(); refresh(); }
  }

  // ---------------------------------------------------------------- outbox (works offline, retries with the same ids)
  function queue(kind, payload) { var ob = load('outbox', []); ob.push({ kind: kind, p: payload }); save('outbox', ob); flush(); }
  var flushing = false;
  function flush() {
    if (flushing) return;
    var ob = load('outbox', []);
    if (!ob.length) return;
    flushing = true;
    var job = ob[0];
    var path = { chat: '/api/chat', add: '/api/grocery', check: '/api/grocery/check' }[job.kind];
    api('POST', path, job.p).then(function (r) {
      flushing = false;
      if (r.status === 503 || r.status === 429) return;  // try later, keep it
      var ob2 = load('outbox', []); ob2.shift(); save('outbox', ob2);
      if (!r.ok) banner('One change couldn\u2019t be saved: ' + words(r.data.error), true);
      (job.kind === 'chat' ? loadChat() : loadGrocery()).catch(function () {});
      flush();
    }, function () { flushing = false; });
  }

  // ---------------------------------------------------------------- tabs
  function show(tab) {
    S.tab = tab;
    ['today', 'chat', 'grocery'].forEach(function (t) { $('v-' + t).classList.toggle('hidden', t !== tab); });
    Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === tab); });
    $('title').textContent = { today: 'Today', chat: 'Family chat', grocery: 'Groceries' }[tab];
    if (tab === 'chat') { drawChat(); scrollChat(); }
    if (tab === 'grocery') drawGrocery();
    if (tab === 'today') drawToday(load('today', null));
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) {
    b.addEventListener('click', function () { show(b.getAttribute('data-tab')); });
  });

  // ---------------------------------------------------------------- Today
  function drawToday(d) {
    var box = $('today'); box.textContent = '';
    if (!d) { box.appendChild(el('p', 'small', S.online ? 'Loading\u2026' : 'No connection yet.')); return; }
    box.appendChild(el('h2', null, d.greeting));
    box.appendChild(el('p', 'small', d.date_et));
    var g = el('div', 'card'); g.appendChild(el('h2', null, 'Groceries'));
    var openCount = S.items.length ? S.items.filter(function (i) { return !i.checked; }).length : d.grocery.open;
    g.appendChild(el('p', null, openCount === 0 ? 'The list is empty.' : openCount + (openCount === 1 ? ' thing' : ' things') + ' on the list'));
    if (d.grocery.preview.length) { var ul = el('ul'); d.grocery.preview.forEach(function (t) { ul.appendChild(el('li', null, t)); }); g.appendChild(ul); }
    var gb = el('button', 'link', 'Open the list'); gb.addEventListener('click', function () { show('grocery'); }); g.appendChild(gb);
    box.appendChild(g);
    var c = el('div', 'card'); c.appendChild(el('h2', null, 'Family chat'));
    if (!d.chat.length) c.appendChild(el('p', 'small', 'No messages yet. Say hi!'));
    d.chat.forEach(function (m) { c.appendChild(el('p', null, m.name + ': ' + (m.body || (m.image ? '(picture)' : '')))); });
    var cb = el('button', 'link', 'Open chat'); cb.addEventListener('click', function () { show('chat'); }); c.appendChild(cb);
    box.appendChild(c);
    var f = el('div', 'card'); f.appendChild(el('h2', null, 'Family'));
    f.appendChild(el('p', null, (d.members || []).map(function (m) { return m.name; }).join(', ')));
    box.appendChild(f);
    var s = el('div', 'card'); s.appendChild(el('h2', null, 'Coming soon'));
    s.appendChild(el('p', 'small', (d.coming_soon || []).join(', ') + '.'));
    box.appendChild(s);
  }
  function loadToday() {
    return api('GET', '/api/today').then(function (r) {
      if (!r.ok) return;
      S.me = r.data.me; S.members = r.data.members; save('me', S.me); save('today', r.data);
      if (S.tab === 'today') drawToday(r.data);
    });
  }

  // ---------------------------------------------------------------- Chat
  function bubble(m) {
    var mine = S.me && m.user_id === S.me.id;
    var w = el('div', 'msg' + (mine ? ' mine' : '') + (m.pending ? ' pending' : ''));
    w.appendChild(el('div', 'who', (mine ? 'You' : m.name) + ' \u00b7 ' + (m.pending ? 'sending\u2026' : when(m.created))));
    if (m.image) {
      var img = el('img'); img.alt = 'Picture from ' + m.name; img.loading = 'lazy';
      if (m.w && m.h) { img.width = m.w; img.height = m.h; }
      img.src = m.image; w.appendChild(img);
    }
    if (m.body) w.appendChild(el('div', 'b', m.body));
    return w;
  }
  function drawChat() {
    var list = $('msglist'); list.textContent = '';
    var pend = load('outbox', []).filter(function (j) { return j.kind === 'chat'; }).map(function (j) {
      return { id: j.p.id, user_id: S.me && S.me.id, body: j.p.body, pending: true };
    });
    var seen = {};
    S.msgs.forEach(function (m) { seen[m.id] = 1; list.appendChild(bubble(m)); });
    pend.forEach(function (m) { if (!seen[m.id]) list.appendChild(bubble(m)); });
    $('older-wrap').classList.toggle('hidden', !S.msgs.length || S.oldest == null || S.msgs[0].seq <= S.oldest);
  }
  function scrollChat() { var b = $('msgs'); b.scrollTop = b.scrollHeight; }
  function keepMsgs() { save('msgs', { list: S.msgs.slice(-150), oldest: S.oldest }); }
  function loadChat() {
    var path = S.lastSeq ? '/api/chat?after=' + S.lastSeq : '/api/chat';
    return api('GET', path).then(function (r) {
      if (!r.ok) return;
      var add = r.data.messages || [];
      var known = {}; S.msgs.forEach(function (m) { known[m.id] = 1; });
      add.forEach(function (m) { if (!known[m.id]) S.msgs.push(m); });
      S.oldest = r.data.oldest;
      if (S.msgs.length) S.lastSeq = S.msgs[S.msgs.length - 1].seq;
      keepMsgs();
      if (S.tab === 'chat') { var b = $('msgs'), atBottom = b.scrollHeight - b.scrollTop - b.clientHeight < 80; drawChat(); if (atBottom || add.length) scrollChat(); }
    });
  }
  $('older').addEventListener('click', function () {
    if (!S.msgs.length) return;
    api('GET', '/api/chat?before=' + S.msgs[0].seq).then(function (r) {
      if (!r.ok) return;
      var b = $('msgs'), h = b.scrollHeight;
      S.msgs = (r.data.messages || []).concat(S.msgs); S.oldest = r.data.oldest;
      drawChat(); b.scrollTop = b.scrollHeight - h;
    });
  });
  $('composer').addEventListener('submit', function (e) {
    e.preventDefault();
    var t = $('text'), body = t.value.trim();
    if (!body) return;
    t.value = '';
    queue('chat', { id: uid('m-'), body: body });
    drawChat(); scrollChat();
  });
  $('text').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('send').click(); }
  });

  // pictures: shrink on the phone to at most 1600 px JPEG, which also drops the location data
  $('photo').addEventListener('click', function () {
    if (!S.online) { banner('Pictures need a connection. Text messages still work offline.'); return; }
    $('file').click();
  });
  $('file').addEventListener('change', function () {
    var f = this.files && this.files[0]; this.value = '';
    if (!f) return;
    banner('Getting the picture ready\u2026');
    shrink(f, 1600, 0.82).then(function (blob) {
      if (blob.size > 1400000) return shrink(f, 1200, 0.7);
      return blob;
    }).then(function (blob) {
      banner('Sending the picture\u2026');
      return api('POST', '/api/images', null, blob);
    }).then(function (r) {
      if (!r.ok) { banner(words(r.data.error), true); return; }
      banner('');
      queue('chat', { id: uid('m-'), body: $('text').value.trim(), image_id: r.data.image_id });
      $('text').value = '';
    }).catch(function () { banner('That picture couldn\u2019t be sent. Try again.', true); });
  });
  function shrink(file, max, q) {
    return (window.createImageBitmap ? createImageBitmap(file, { imageOrientation: 'from-image' }) : Promise.reject())
      .catch(function () {
        return new Promise(function (ok, bad) {
          var img = new Image(), u = URL.createObjectURL(file);
          img.onload = function () { URL.revokeObjectURL(u); ok(img); };
          img.onerror = function () { URL.revokeObjectURL(u); bad(new Error('unreadable')); };
          img.src = u;
        });
      }).then(function (src) {
        var w = src.width, h = src.height, k = Math.min(1, max / Math.max(w, h));
        var cv = document.createElement('canvas'); cv.width = Math.round(w * k); cv.height = Math.round(h * k);
        cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
        return new Promise(function (ok, bad) { cv.toBlob(function (b) { b ? ok(b) : bad(new Error('encode')); }, 'image/jpeg', q); });
      });
  }

  // ---------------------------------------------------------------- Groceries
  function drawGrocery() {
    var open = $('glist'), done = $('gdone'); open.textContent = ''; done.textContent = '';
    var pendAdds = load('outbox', []).filter(function (j) { return j.kind === 'add'; }).map(function (j) { return j.p; });
    var pendChecks = {}; load('outbox', []).forEach(function (j) { if (j.kind === 'check') pendChecks[j.p.id] = j.p.checked; });
    var known = {}; S.items.forEach(function (i) { known[i.id] = 1; });
    var items = S.items.map(function (i) { return i.id in pendChecks ? Object.assign({}, i, { checked: pendChecks[i.id] }) : i; })
      .concat(pendAdds.filter(function (p) { return !known[p.id]; }).map(function (p) { return { id: p.id, text: p.text, checked: false, pending: true }; }));
    var o = items.filter(function (i) { return !i.checked; }), d = items.filter(function (i) { return i.checked; });
    if (!o.length) open.appendChild(el('p', 'small', 'Nothing on the list. Type above to add something.'));
    o.forEach(function (i) { open.appendChild(row(i)); });
    if (d.length) {
      done.appendChild(el('h3', 'small', 'In the cart'));
      d.forEach(function (i) { done.appendChild(row(i)); });
      var b = el('button', null, 'Clear checked items');
      b.addEventListener('click', function () {
        api('POST', '/api/grocery/clear-checked').then(function (r) { if (r.ok) loadGrocery(); else banner(words(r.data.error), true); }, function () { banner('Clearing needs a connection.'); });
      });
      done.appendChild(el('p')).appendChild(b);
      done.appendChild(el('p', 'small', 'Cleared items are kept in the app\u2019s history, not deleted.'));
    }
  }
  function row(i) {
    var r = el('label', 'item' + (i.checked ? ' done' : ''));
    var cb = el('input'); cb.type = 'checkbox'; cb.checked = !!i.checked;
    cb.addEventListener('change', function () { queue('check', { id: i.id, checked: cb.checked }); drawGrocery(); });
    r.appendChild(cb); r.appendChild(el('span', 't', i.text));
    if (i.added_by && !i.checked) r.appendChild(el('span', 'small', i.added_by));
    if (i.checked && i.checked_by) r.appendChild(el('span', 'small', i.checked_by));
    return r;
  }
  function loadGrocery() {
    return api('GET', '/api/grocery').then(function (r) {
      if (!r.ok) return;
      S.items = r.data.items || []; save('items', S.items);
      if (S.tab === 'grocery') drawGrocery();
    });
  }
  $('addform').addEventListener('submit', function (e) {
    e.preventDefault();
    var inp = $('additem');
    // "milk, eggs, bread" adds three things
    inp.value.split(/[,\n]/).map(function (s) { return s.trim(); }).filter(Boolean).forEach(function (t) { queue('add', { id: uid('g-'), text: t.slice(0, 120) }); });
    inp.value = ''; drawGrocery();
  });

  // ---------------------------------------------------------------- Me sheet (sign out, invite)
  function closeSheet() { $('sheet').classList.add('hidden'); }
  $('sheet').addEventListener('click', function (e) { if (e.target === $('sheet')) closeSheet(); });
  $('mebtn').addEventListener('click', function () {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, S.me ? S.me.name : 'Me'));
    p.appendChild(el('p', 'small', S.me && S.me.role === 'admin' ? 'You can invite family members.' : 'Family member'));
    var install = el('div', 'card'); install.appendChild(el('h2', null, 'Put Family on your Home Screen'));
    install.appendChild(el('p', 'small', 'In Safari: tap Share, then Add to Home Screen.'));
    p.appendChild(install);
    if (S.me && S.me.role === 'admin') p.appendChild(adminBox());
    var st = el('p'); var a = el('a', null, 'Status page'); a.href = '/status/'; st.appendChild(a); p.appendChild(st);
    var out = el('button', null, 'Sign out on this phone');
    out.addEventListener('click', function () {
      if (load('outbox', []).length && !confirm('Some changes haven\u2019t been sent yet. Sign out anyway?')) return;
      api('POST', '/api/auth/logout').then(function () { signedOut(); }, function () { signedOut(); });
    });
    p.appendChild(out);
    var close = el('button', 'link', 'Close'); close.addEventListener('click', closeSheet); p.appendChild(el('p')).appendChild(close);
    api('GET', '/api/version').then(function (r) { if (r.ok) p.appendChild(el('p', 'small', 'Version ' + r.data.version)); }, function () {});
    $('sheet').classList.remove('hidden');
  });
  function adminBox() {
    var box = el('div', 'card'); box.appendChild(el('h2', null, 'Invite someone'));
    box.appendChild(el('p', 'small', 'Makes a one-time code that works for 3 days. Give it to them in person. On their iPhone: Add to Home Screen first, open the icon, then type the code.'));
    var name = el('input'); name.type = 'text'; name.placeholder = 'Their name (for example Katie)'; name.maxLength = 40;
    var role = el('select'); [['member', 'Family member'], ['admin', 'Admin (can invite others)']].forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; role.appendChild(op); });
    var go = el('button', 'primary', 'Make a code'), out = el('div');
    go.addEventListener('click', function () {
      api('POST', '/api/family/code', { name: name.value.trim(), role: role.value }).then(function (r) {
        out.textContent = '';
        if (!r.ok) { out.appendChild(el('p', null, words(r.data.error))); return; }
        name.value = '';
        out.appendChild(el('p', null, 'Code for ' + r.data['for'] + ' (works once, until ' + r.data.expires_et + '):'));
        out.appendChild(el('div', 'code', r.data.code));
        if (r.data.link) {
          out.appendChild(el('p', 'small', 'Or send them this link:'));
          out.appendChild(el('div', 'code small', r.data.link));
        }
      }, function () { out.textContent = 'Inviting needs a connection.'; });
    });
    box.appendChild(name); box.appendChild(el('div', 'row')).appendChild(role); box.appendChild(go); box.appendChild(out);
    var mem = el('div'); box.appendChild(el('h2', null, 'Family members')); box.appendChild(mem);
    api('GET', '/api/family/members').then(function (r) {
      if (!r.ok) return;
      r.data.members.forEach(function (m) {
        var line = el('div', 'row');
        line.appendChild(el('span', null, m.name + (m.role === 'admin' ? ' (admin)' : '') + (m.disabled ? ' \u2014 turned off' : '') + ' \u00b7 ' + m.devices + ' device(s)'));
        if (S.me && m.id !== S.me.id) {
          var b = el('button', 'link', m.disabled ? 'Turn back on' : 'Turn off');
          b.addEventListener('click', function () {
            if (!m.disabled && !confirm('Turn off ' + m.name + '? They are signed out everywhere. Their messages stay.')) return;
            api('POST', '/api/family/' + (m.disabled ? 'enable' : 'disable'), { user_id: m.id }).then(function () { closeSheet(); $('mebtn').click(); });
          });
          line.appendChild(b);
        }
        mem.appendChild(line);
      });
    }, function () {});
    return box;
  }

  // ---------------------------------------------------------------- live updates (long poll) and refresh
  function refresh() { return Promise.all([loadToday(), loadChat(), loadGrocery()]).catch(function () {}); }
  var polling = false;
  function poll() {
    if (polling) return;
    polling = true;
    fetch('/api/wait?rev=' + S.rev, { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
      if (r.status === 401) { signedOut(); throw new Error('signed-out'); }
      if (!r.ok) throw new Error('not-ok');
      return r.json();
    }).then(function (d) {
      setOnline(true);
      polling = false;
      if (d.rev !== S.rev) { S.rev = d.rev; refresh(); }
      poll();
    }).catch(function (e) {
      polling = false;
      if (e && e.message === 'signed-out') return;
      setTimeout(poll, 5000);
    });
  }
  window.addEventListener('online', function () { setOnline(true); poll(); });
  window.addEventListener('offline', function () { setOnline(false); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { flush(); refresh(); poll(); } });
  setInterval(flush, 15000);

  // ---------------------------------------------------------------- start: show the saved copy first, then fresh data
  S.me = load('me', null);
  var cm = load('msgs', null); if (cm) { S.msgs = cm.list || []; S.oldest = cm.oldest; if (S.msgs.length) S.lastSeq = S.msgs[S.msgs.length - 1].seq; }
  S.items = load('items', []);
  show(({ '#chat': 'chat', '#grocery': 'grocery' })[location.hash] || 'today');
  refresh().then(function () { flush(); poll(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
})();
