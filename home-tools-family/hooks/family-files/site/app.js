/* Family app 0.3.0: Today, Chat, Calendar, Reminders, Groceries, phone notifications. Plain JavaScript, no outside code.
   Everything is drawn with textContent (text only, never parsed as HTML), so a message cannot inject code. */
(function () {
  'use strict';
  var S = { me: null, members: [], rev: 0, tab: 'today', msgs: [], lastSeq: 0, oldest: null, items: [], online: true,
    events: [], month: null, selDay: null, rems: [], showDone: false, done: [] };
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
    ['today', 'msgs', 'items', 'outbox', 'me', 'events', 'rems'].forEach(function (k) { LS.removeItem('fam_' + k); });
    if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('clear');
    if (window.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
  }
  var WORDS = {
    'database-unavailable': 'The app is having trouble. See the status page.',
    'update-waiting': 'The app is finishing an update. Try again in a few minutes.',
    'storage-almost-full': 'The Umbrel is almost out of space, so pictures are paused. Text still works.',
    'too-large': 'That picture is too big.', 'jpeg-only': 'That picture type isn\u2019t supported.',
    'name-already-used': 'Someone already has that name.', 'name-needed': 'Type a name first.',
    'cannot-turn-off-yourself': 'You can\u2019t turn yourself off.', 'last-admin': 'Keep at least one admin.',
    'empty-title': 'Type a name for it first.', 'end-before-start': 'The end time is before the start time.',
    'bad-day': 'Pick a date.', 'bad-due-day': 'Pick a date.', 'event-was-deleted': 'Someone deleted that event.',
    'no-such-reminder': 'That reminder was deleted.', 'notifications-not-on': 'Notifications aren\u2019t on for this phone yet.',
    'notifications-not-ready': 'Notifications are starting up on the Umbrel. Try again in a minute.',
    'push-service-not-allowed': 'This browser\u2019s notification service isn\u2019t supported.'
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
    var path = { chat: '/api/chat', add: '/api/grocery', check: '/api/grocery/check', event: '/api/events', event_del: '/api/events/delete',
      rem: '/api/reminders', rem_done: '/api/reminders/done', rem_del: '/api/reminders/delete' }[job.kind];
    api('POST', path, job.p).then(function (r) {
      flushing = false;
      if (r.status === 503 || r.status === 429) return;  // try later, keep it
      var ob2 = load('outbox', []); ob2.shift(); save('outbox', ob2);
      if (!r.ok) banner('One change couldn\u2019t be saved: ' + words(r.data.error), true);
      ({ chat: loadChat, add: loadGrocery, check: loadGrocery, event: loadEvents, event_del: loadEvents })[job.kind] ? ({ chat: loadChat, add: loadGrocery, check: loadGrocery, event: loadEvents, event_del: loadEvents })[job.kind]().catch(function () {}) : loadRems().catch(function () {});
      flush();
    }, function () { flushing = false; });
  }

  // ---------------------------------------------------------------- tabs
  function show(tab) {
    S.tab = tab;
    ['today', 'chat', 'calendar', 'reminders', 'grocery'].forEach(function (t) { $('v-' + t).classList.toggle('hidden', t !== tab); });
    Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === tab); });
    $('title').textContent = { today: 'Today', chat: 'Family chat', calendar: 'Calendar', reminders: 'Reminders', grocery: 'Groceries' }[tab];
    if (tab === 'calendar') drawCalendar();
    if (tab === 'reminders') drawRems();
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
    var rc = el('div', 'card'); rc.appendChild(el('h2', null, 'Reminders due'));
    var due = d.reminders_due || [];
    if (!due.length) rc.appendChild(el('p', 'small', 'Nothing due today.'));
    due.forEach(function (r) { rc.appendChild(remRow(r, true)); });
    var rb = el('button', 'link', 'All reminders'); rb.addEventListener('click', function () { show('reminders'); }); rc.appendChild(rb);
    box.appendChild(rc);
    var ec = el('div', 'card'); ec.appendChild(el('h2', null, 'Coming up'));
    var evs = d.events || [];
    if (!evs.length) ec.appendChild(el('p', 'small', 'Nothing on the calendar this week.'));
    evs.forEach(function (e) { ec.appendChild(el('p', null, dayName(e.day, d.today) + ' \u00b7 ' + timeText(e) + ' \u00b7 ' + e.title + (e.for_name ? ' (' + e.for_name + ')' : ''))); });
    var eb = el('button', 'link', 'Open the calendar'); eb.addEventListener('click', function () { show('calendar'); }); ec.appendChild(eb);
    box.appendChild(ec);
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
    p.appendChild(notifyBox());
    if (S.me && S.me.role === 'admin') p.appendChild(adminBox());
    var st = el('p'); var a = el('a', null, 'Status page'); a.href = '/status/'; st.appendChild(a); p.appendChild(st);
    var out = el('button', null, 'Sign out on this phone');
    out.addEventListener('click', function () {
      if (load('outbox', []).length && !confirm('Some changes haven\u2019t been sent yet. Sign out anyway?')) return;
      pushSub().then(function (sub) { if (sub) return sub.unsubscribe(); }).catch(function () {}).then(function () {
        api('POST', '/api/auth/logout').then(function () { signedOut(); }, function () { signedOut(); });
      });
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


  // ---------------------------------------------------------------- dates (the Umbrel decides "today" in Eastern Time)
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  function pd(day) { var a = day.split('-'); return new Date(+a[0], +a[1] - 1, +a[2]); }
  function ds(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function todayStr() { var t = load('today', null); return (t && t.today) || ds(new Date()); }
  function t12(hhmm) { var h = +hhmm.slice(0, 2), m = hhmm.slice(3); return (h % 12 || 12) + ':' + m + ' ' + (h < 12 ? 'AM' : 'PM'); }
  function timeText(e) { return e.start_time ? t12(e.start_time) + (e.end_time ? '\u2013' + t12(e.end_time) : '') : 'All day'; }
  function dayName(day, today) {
    var d = pd(day), t = pd(today || todayStr()), diff = Math.round((d - t) / 86400000);
    if (diff === 0) return 'Today'; if (diff === 1) return 'Tomorrow'; if (diff === -1) return 'Yesterday';
    return DOW[d.getDay()] + ' ' + MON[d.getMonth()].slice(0, 3) + ' ' + d.getDate();
  }
  function memberSelect(value, noneText) {
    var s = el('select'); var o = el('option', null, noneText); o.value = ''; s.appendChild(o);
    (S.members || []).forEach(function (m) { var x = el('option', null, m.name); x.value = m.id; s.appendChild(x); });
    s.value = value || ''; return s;
  }
  function field(form, label, input) { form.appendChild(el('label', 'f', label)); form.appendChild(input); return input; }
  function inp(type, value, max) { var i = el('input'); i.type = type; if (value) i.value = value; if (max) i.maxLength = max; return i; }

  // ---------------------------------------------------------------- Calendar
  function pendingEvents() {
    var dels = {}, edits = {};
    load('outbox', []).forEach(function (j) { if (j.kind === 'event_del') dels[j.p.id] = 1; if (j.kind === 'event') edits[j.p.id] = j.p; });
    var known = {};
    var list = S.events.filter(function (e) { return !dels[e.id]; }).map(function (e) {
      known[e.id] = 1;
      var p = edits[e.id]; return p ? Object.assign({}, e, p, { all_day: !!p.all_day, start_time: p.all_day ? null : p.start_time }) : e;
    });
    Object.keys(edits).forEach(function (id) {
      if (!known[id] && !dels[id]) { var p = edits[id]; list.push(Object.assign({ pending: true, for_name: '' }, p, { start_time: p.all_day ? null : p.start_time })); }
    });
    return list.sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : (a.start_time || '') < (b.start_time || '') ? -1 : 1; });
  }
  function drawCalendar() {
    if (!S.month) { var t = pd(todayStr()); S.month = new Date(t.getFullYear(), t.getMonth(), 1); S.selDay = null; }
    var m = S.month, grid = $('mgrid'), today = todayStr(); grid.textContent = '';
    $('mname').textContent = MON[m.getMonth()] + ' ' + m.getFullYear();
    DOW.forEach(function (d) { grid.appendChild(el('div', 'dow', d.charAt(0))); });
    var evs = pendingEvents(), has = {}; evs.forEach(function (e) { has[e.day] = 1; });
    var start = new Date(m.getFullYear(), m.getMonth(), 1 - m.getDay());
    for (var i = 0; i < 42; i++) {
      var d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = ds(d);
      if (i >= 35 && d.getMonth() !== m.getMonth()) break;
      var b = el('button', 'day' + (d.getMonth() !== m.getMonth() ? ' other' : '') + (key === today ? ' today' : '') + (key === S.selDay ? ' sel' : '') + (has[key] ? ' has' : ''), String(d.getDate()));
      b.setAttribute('aria-label', key + (has[key] ? ', has events' : ''));
      (function (k) { b.addEventListener('click', function () { S.selDay = S.selDay === k ? null : k; drawCalendar(); }); })(key);
      grid.appendChild(b);
    }
    var list = $('elist'); list.textContent = '';
    var first = ds(m), last = ds(new Date(m.getFullYear(), m.getMonth() + 1, 0));
    var show = evs.filter(function (e) { return S.selDay ? e.day === S.selDay : e.day >= first && e.day <= last; });
    if (S.selDay) {
      list.appendChild(el('p', 'daylabel', dayName(S.selDay, today)));
      var add = el('button', 'link', '+ Add on this day'); add.addEventListener('click', function () { eventForm(null, S.selDay); }); list.appendChild(add);
    }
    if (!show.length) list.appendChild(el('p', 'small', S.selDay ? 'Nothing this day.' : 'Nothing on the calendar this month.'));
    var lastDay = null;
    show.forEach(function (e) {
      if (!S.selDay && e.day !== lastDay) { list.appendChild(el('p', 'daylabel', dayName(e.day, today))); lastDay = e.day; }
      var r = el('div', 'ev'); r.appendChild(el('span', 'when', timeText(e)));
      var w = el('span', 'what', e.title + (e.for_name ? ' \u00b7 for ' + e.for_name : '') + (e.pending ? ' (sending\u2026)' : ''));
      if (e.note) { w.appendChild(el('br')); w.appendChild(el('span', 'small', e.note)); }
      r.appendChild(w);
      r.addEventListener('click', function () { eventForm(e); });
      list.appendChild(r);
    });
  }
  function loadEvents() {
    var t = pd(todayStr()), base = S.month || new Date(t.getFullYear(), t.getMonth(), 1);
    var from = ds(new Date(base.getFullYear(), base.getMonth() - 1, 1)), to = ds(new Date(base.getFullYear(), base.getMonth() + 3, 0));
    return api('GET', '/api/events?from=' + from + '&to=' + to).then(function (r) {
      if (!r.ok) return;
      S.events = r.data.events || []; save('events', S.events);
      if (S.tab === 'calendar') drawCalendar();
    });
  }
  $('mprev').addEventListener('click', function () { S.month = new Date(S.month.getFullYear(), S.month.getMonth() - 1, 1); S.selDay = null; drawCalendar(); loadEvents().catch(function () {}); });
  $('mnext').addEventListener('click', function () { S.month = new Date(S.month.getFullYear(), S.month.getMonth() + 1, 1); S.selDay = null; drawCalendar(); loadEvents().catch(function () {}); });
  $('addevent').addEventListener('click', function () { eventForm(null, S.selDay || todayStr()); });
  function eventForm(e, day) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, e ? 'Edit event' : 'New event'));
    var f = el('div', 'form'); p.appendChild(f);
    var title = field(f, 'What', inp('text', e && e.title, 120));
    var date = field(f, 'Date', inp('date', e ? e.day : day));
    var allLab = el('label', 'check'); var all = inp('checkbox'); all.checked = e ? !e.start_time : false;
    allLab.appendChild(all); allLab.appendChild(el('span', null, 'All day')); f.appendChild(allLab);
    var times = el('div'); f.appendChild(times);
    var st = field(times, 'Starts', inp('time', e && e.start_time)); var en = field(times, 'Ends (optional)', inp('time', e && e.end_time));
    function sync() { times.classList.toggle('hidden', all.checked); } all.addEventListener('change', sync); sync();
    var who = field(f, 'Who it\u2019s for', memberSelect(e && e.for_user, 'Everyone'));
    var note = field(f, 'Note (optional)', el('textarea')); note.maxLength = 1000; note.rows = 2; if (e && e.note) note.value = e.note;
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var ok = el('button', 'primary', 'Save'); row.appendChild(ok);
    ok.addEventListener('click', function () {
      if (!title.value.trim()) { msg.textContent = words('empty-title'); return; }
      if (!date.value) { msg.textContent = words('bad-day'); return; }
      if (!all.checked && !st.value) { msg.textContent = 'Pick a start time, or tick All day.'; return; }
      if (!all.checked && en.value && en.value <= st.value) { msg.textContent = words('end-before-start'); return; }
      queue('event', { id: e ? e.id : uid('e-'), title: title.value.trim(), day: date.value, all_day: all.checked,
        start_time: all.checked ? null : st.value, end_time: all.checked ? null : (en.value || null), for_user: who.value || null, note: note.value.trim() });
      var d = pd(date.value); S.month = new Date(d.getFullYear(), d.getMonth(), 1);
      closeSheet(); drawCalendar();
    });
    if (e && !e.pending) {
      var del = el('button', null, 'Delete');
      del.addEventListener('click', function () {
        if (!confirm('Delete \u201c' + e.title + '\u201d from the family calendar?')) return;
        queue('event_del', { id: e.id }); closeSheet(); drawCalendar();
      });
      row.appendChild(del);
    }
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- Reminders
  function pendingRems() {
    var dels = {}, edits = {}, done = {};
    load('outbox', []).forEach(function (j) {
      if (j.kind === 'rem_del') dels[j.p.id] = 1; if (j.kind === 'rem') edits[j.p.id] = j.p; if (j.kind === 'rem_done') done[j.p.id] = j.p.done;
    });
    var known = {};
    var list = S.rems.filter(function (r) { return !dels[r.id]; }).map(function (r) {
      known[r.id] = 1; var x = edits[r.id] ? Object.assign({}, r, edits[r.id]) : r;
      return r.id in done ? Object.assign({}, x, { done: done[r.id] }) : x;
    });
    Object.keys(edits).forEach(function (id) { if (!known[id] && !dels[id]) list.push(Object.assign({ pending: true }, edits[id])); });
    return list.filter(function (r) { return !r.done; }).sort(function (a, b) {
      var ka = a.due_day + (a.due_time || '08:00'), kb = b.due_day + (b.due_time || '08:00'); return ka < kb ? -1 : 1;
    });
  }
  function remRow(r, compact) {
    var w = el('label', 'item' + (r.done ? ' done' : '') + (r.overdue ? ' overdue' : ''));
    var cb = inp('checkbox'); cb.checked = !!r.done;
    cb.addEventListener('change', function () { queue('rem_done', { id: r.id, done: cb.checked }); drawRems(); if (S.tab === 'today') loadToday().catch(function () {}); });
    w.appendChild(cb);
    var t = el('span', 't', r.title);
    var bits = [dayName(r.due_day) + (r.due_time ? ', ' + t12(r.due_time) : '')];
    if (r.scope === 'personal') bits.push('just me'); else if (r.assignee_name) bits.push('for ' + r.assignee_name);
    if (r.done && r.done_name) bits.push('done by ' + r.done_name);
    t.appendChild(el('br')); t.appendChild(el('span', 'small due', bits.join(' \u00b7 ') + (r.pending ? ' (sending\u2026)' : '')));
    w.appendChild(t);
    if (!compact && !r.pending) {
      var ed = el('button', 'link', 'Edit'); ed.addEventListener('click', function (ev) { ev.preventDefault(); remForm(r); }); w.appendChild(ed);
    }
    return w;
  }
  function drawRems() {
    var box = $('rlist'); box.textContent = '';
    $('showdone').textContent = S.showDone ? 'Hide done' : 'Show done';
    var list = pendingRems();
    if (!list.length) box.appendChild(el('p', 'small', 'No reminders. Tap \u201cAdd a reminder\u201d to make one.'));
    list.forEach(function (r) { box.appendChild(remRow(r)); });
    if (S.showDone) {
      box.appendChild(el('h3', 'small', 'Done'));
      if (!S.done.length) box.appendChild(el('p', 'small', 'Nothing done yet.'));
      S.done.forEach(function (r) { box.appendChild(remRow(r)); });
    }
  }
  function loadRems() {
    var a = api('GET', '/api/reminders').then(function (r) { if (r.ok) { S.rems = r.data.reminders || []; save('rems', S.rems); } });
    var b = S.showDone ? api('GET', '/api/reminders?show=done').then(function (r) { if (r.ok) S.done = r.data.reminders || []; }) : Promise.resolve();
    return Promise.all([a, b]).then(function () { if (S.tab === 'reminders') drawRems(); });
  }
  $('showdone').addEventListener('click', function () { S.showDone = !S.showDone; drawRems(); loadRems().catch(function () {}); });
  $('addrem').addEventListener('click', function () { remForm(null); });
  function remForm(r) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, r ? 'Edit reminder' : 'New reminder'));
    var f = el('div', 'form'); p.appendChild(f);
    var title = field(f, 'Remind about', inp('text', r && r.title, 120));
    var date = field(f, 'Day', inp('date', r ? r.due_day : todayStr()));
    var time = field(f, 'Time (optional; without one it\u2019s due at 8:00 AM)', inp('time', r && r.due_time));
    var scope = field(f, 'Who can see it', el('select'));
    [['family', 'The whole family'], ['personal', 'Just me']].forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; scope.appendChild(x); });
    scope.value = r ? r.scope : 'family';
    var whoWrap = el('div'); f.appendChild(whoWrap);
    var who = field(whoWrap, 'Who should do it (optional)', memberSelect(r && r.assignee, 'Anyone'));
    function sync() { whoWrap.classList.toggle('hidden', scope.value === 'personal'); } scope.addEventListener('change', sync); sync();
    var note = field(f, 'Note (optional)', el('textarea')); note.maxLength = 1000; note.rows = 2; if (r && r.note) note.value = r.note;
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var ok = el('button', 'primary', 'Save'); row.appendChild(ok);
    ok.addEventListener('click', function () {
      if (!title.value.trim()) { msg.textContent = words('empty-title'); return; }
      if (!date.value) { msg.textContent = words('bad-day'); return; }
      queue('rem', { id: r ? r.id : uid('r-'), title: title.value.trim(), due_day: date.value, due_time: time.value || null,
        scope: scope.value, assignee: scope.value === 'family' ? (who.value || null) : null, note: note.value.trim() });
      closeSheet(); drawRems();
    });
    if (r) {
      var del = el('button', null, 'Delete');
      del.addEventListener('click', function () { if (!confirm('Delete this reminder?')) return; queue('rem_del', { id: r.id }); closeSheet(); drawRems(); });
      row.appendChild(del);
    }
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- phone notifications
  // No notifications while you are using the app: the Umbrel skips this phone while the app is on screen
  // (heartbeat above), and the service worker double-checks. Nothing to set.
  function standalone() { return window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches; }
  function isIOS() { return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function pushSupported() { return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  function pushSub() {
    if (!pushSupported()) return Promise.resolve(null);
    return navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); });
  }
  function keyBytes(b64) {
    var s = (b64 + '===='.slice((b64.length + 3) % 4 + 1)).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(s), out = new Uint8Array(raw.length); for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i); return out;
  }
  function notifyBox() {
    var box = el('div', 'card'); box.appendChild(el('h2', null, 'Phone notifications'));
    var status = el('p'); box.appendChild(status);
    var btns = el('div', 'row'); box.appendChild(btns);
    var msg = el('p', 'small'); box.appendChild(msg);
    var prefsBox = el('div'); box.appendChild(prefsBox);
    box.appendChild(el('p', 'small', 'Notifications don\u2019t pop up while you\u2019re using Family. They come when the app is closed or in the background.'));
    function setStatus(on, extra) {
      status.textContent = ''; status.appendChild(el('span', null, 'On this phone: '));
      status.appendChild(el('span', 'onoff' + (on ? ' on' : ''), on ? 'ON' : 'OFF'));
      if (extra) status.appendChild(el('span', 'small', ' \u00b7 ' + extra));
    }
    function button(text, cls, fn) { var b = el('button', cls, text); b.addEventListener('click', fn); btns.appendChild(b); return b; }
    function drawPrefs(pr) {
      prefsBox.textContent = '';
      [['chat', 'New chat messages'], ['calendar', 'New calendar events'], ['reminders', 'Reminders when they\u2019re due'],
       ['preview', 'Show the message text (otherwise just who sent it)']].forEach(function (o) {
        var l = el('label', 'check'), c = inp('checkbox'); c.checked = !!pr[o[0]];
        c.addEventListener('change', function () { var b = {}; b[o[0]] = c.checked; api('POST', '/api/push/prefs', b).catch(function () { msg.textContent = 'That needs a connection.'; }); });
        l.appendChild(c); l.appendChild(el('span', null, o[1])); prefsBox.appendChild(l);
      });
    }
    function render() {
      btns.textContent = ''; msg.textContent = ''; prefsBox.textContent = '';
      if (!pushSupported() || (isIOS() && !standalone())) {
        setStatus(false);
        msg.textContent = isIOS() ? 'On iPhone, notifications only work from the Family icon on your Home Screen. Open Family from that icon, then come back here.'
          : 'This browser can\u2019t show notifications.';
        return;
      }
      if (Notification.permission === 'denied') {
        setStatus(false);
        msg.textContent = 'Notifications are blocked for Family. On iPhone: Settings \u203a Notifications \u203a Family \u203a Allow Notifications. Then come back here.';
        return;
      }
      pushSub().then(function (sub) {
        if (!sub) return { on: false };
        return api('POST', '/api/push/state', { endpoint: sub.endpoint }).then(function (r) { return r.ok ? r.data : { on: false }; });
      }).then(function (st) {
        setStatus(st.on, st.on && st.helper === 'down' ? 'the Umbrel\u2019s sender is restarting' : '');
        if (st.on) {
          button('Send me a test notification', 'primary', function () {
            msg.textContent = 'Sending\u2026';
            api('POST', '/api/push/test').then(function (r) {
              msg.textContent = r.ok ? 'Sent! It should appear in a few seconds (even with the app open).' : words(r.data.error);
            }, function () { msg.textContent = 'That needs a connection.'; });
          });
          button('Turn off', null, function () {
            pushSub().then(function (sub) {
              if (!sub) return render();
              return api('POST', '/api/push/unsubscribe', { endpoint: sub.endpoint }).then(function () { return sub.unsubscribe(); }).then(render);
            }).catch(function () { msg.textContent = 'That needs a connection.'; });
          });
          drawPrefs(st.prefs || {});
        } else {
          button('Turn on notifications', 'primary', turnOn);
        }
      }).catch(function () { setStatus(false, 'can\u2019t check right now'); button('Turn on notifications', 'primary', turnOn); });
    }
    function turnOn() {
      msg.textContent = 'Asking\u2026';
      Notification.requestPermission().then(function (perm) {
        if (perm !== 'granted') { render(); return; }
        return api('GET', '/api/push/key').then(function (r) {
          if (!r.ok) throw new Error(r.data.error || 'not-ready');
          return navigator.serviceWorker.ready.then(function (reg) {
            return reg.pushManager.getSubscription().then(function (old) {
              return old || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(r.data.publicKey) });
            });
          });
        }).then(function (sub) {
          return api('POST', '/api/push/subscribe', { subscription: sub.toJSON() });
        }).then(function (r) {
          if (!r.ok) throw new Error(r.data.error);
          render();
        });
      }).catch(function (e) { msg.textContent = words(e && e.message) ; });
    }
    render();
    return box;
  }

  // ---------------------------------------------------------------- live updates (long poll) and refresh
  function refresh() { return Promise.all([loadToday(), loadChat(), loadGrocery(), loadEvents(), loadRems()]).catch(function () {}); }
  var polling = false;
  function poll() {
    if (polling || document.hidden) return;  // no live connection in the background (the server reads it as "app in use")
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
  // "In use" heartbeat: while the app is on screen it tells the Umbrel every 15 s, so no notifications are sent to
  // this phone while you're using it (automatic, no setting). Going to the background says so right away.
  function presence(visible) {
    try {
      fetch('/api/presence', { method: 'POST', credentials: 'same-origin', cache: 'no-store', keepalive: true,
        headers: { 'X-Requested-With': 'family-app', 'Content-Type': 'application/json' }, body: JSON.stringify({ visible: visible }) }).catch(function () {});
    } catch (e) { /* ignore */ }
  }
  setInterval(function () { if (!document.hidden) presence(true); }, 15000);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { presence(true); flush(); refresh(); poll(); } else presence(false);
  });
  window.addEventListener('pagehide', function () { presence(false); });
  setInterval(flush, 15000);

  // ---------------------------------------------------------------- start: show the saved copy first, then fresh data
  S.me = load('me', null);
  var cm = load('msgs', null); if (cm) { S.msgs = cm.list || []; S.oldest = cm.oldest; if (S.msgs.length) S.lastSeq = S.msgs[S.msgs.length - 1].seq; }
  S.items = load('items', []);
  S.events = load('events', []);
  S.rems = load('rems', []);
  show(({ '#chat': 'chat', '#grocery': 'grocery', '#calendar': 'calendar', '#reminders': 'reminders' })[location.hash] || 'today');
  if (!document.hidden) presence(true);
  refresh().then(function () { flush(); poll(); if (location.hash === '#settings') $('mebtn').click(); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
})();
