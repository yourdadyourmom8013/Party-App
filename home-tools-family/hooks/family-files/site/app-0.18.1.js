/* Family app 0.8.0 (0.7.0 plus up to 3 alerts per calendar event, and messages written while the phone couldn't reach the Umbrel,
   which wait on the phone and appear later at the time they were written): 0.6.0 plus several dates, date ranges and more repeat choices for events and reminders): Today, Chat (family + private chats, reactions, GIFs, read receipts, paste), Calendar, Reminders, Groceries, several dates, date ranges and more repeat choices for events and reminders): Today, Chat (family + private chats, reactions, GIFs, read receipts, paste), Calendar, Reminders, Groceries,
   phone notifications. Plain JavaScript, no outside code, and it never contacts anything but the Umbrel (no GIF search, no CDNs).
   Everything is drawn with textContent (text only, never parsed as HTML), so a message cannot inject code. */
(function () {
  'use strict';
  var VERSION = '0.18.1';  // must match index.html, boot.js, sw.js and the Umbrel's /api/version (a test checks)
  var S = { me: null, members: [], rev: 0, tab: 'today', msgs: [], lastSeq: 0, oldest: null, items: [], online: true,
    events: [], month: null, selDay: null, todos: [], showDone: false, doneTodos: [], notes: [], folders: [], noteFolder: 'all', noteQuery: '', rooms: [], room: null, rmsgs: {}, exp: {}, gs: {}, rx: {}, gifs: [], chatPrefs: { receipts: true }, attach: null, tray: [], trayRoom: null, traySending: false };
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
    ['today', 'msgs', 'items', 'outbox', 'me', 'events', 'todos', 'notes', 'folders', 'rooms', 'rmsgs', 'seen', 'room', 'exp', 'gs', 'rx', 'cprefs'].forEach(function (k) { LS.removeItem('fam_' + k); });
    if (navigator.serviceWorker && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage('clear');
    if (window.caches) caches.keys().then(function (ks) { ks.forEach(function (k) { caches.delete(k); }); });
  }
  var WORDS = {
    'database-unavailable': 'The app is having trouble. See the status page.',
    'update-waiting': 'The app is finishing an update. Try again in a few minutes.',
    'storage-almost-full': 'The Umbrel is almost out of space, so pictures are paused. Text still works.',
    'too-large': 'That picture is too big.', 'jpeg-only': 'That picture type isn\u2019t supported.',
    'already-on-list': 'That is already on the grocery list.',
    'bad-price': 'Type the price in dollars and cents, like 1.50.', 'store-needed': 'Type the store name for each price.',
    'store-twice': 'Each store can only be listed once.', 'bad-prices': 'Those prices could not be saved. Try again.', 'no-such-item': 'That item is no longer on the list.',
    'name-already-used': 'Someone already has that name.', 'name-needed': 'Type a name first.',
    'cannot-turn-off-yourself': 'You can\u2019t turn yourself off.', 'last-admin': 'Keep at least one admin.',
    'empty-title': 'Type a name for it first.', 'end-before-start': 'The end time is before the start time.',
    'bad-day': 'Pick a date.', 'bad-due-day': 'Pick a date.', 'event-was-deleted': 'Someone deleted that event.',
    'no-such-reminder': 'That to-do was deleted.', 'no-such-todo': 'That to-do was deleted.', 'no-such-note': 'That note was deleted.', 'empty-note': 'Write something or add a checklist item or photo first.', 'no-such-folder': 'That folder was deleted.', 'empty-name': 'Type a folder name first.', 'notifications-not-on': 'Notifications aren\u2019t on for this phone yet.',
    'notifications-not-ready': 'Notifications are starting up on the Umbrel. Try again in a minute.',
    'push-service-not-allowed': 'This browser\u2019s notification service isn\u2019t supported.',
    'no-such-event': 'That event was deleted, or it isn\u2019t shared with you.', 'end-day-before-start': 'The last day is before the first day.',
    'too-many-days': 'An event can last at most 2 months.', 'bad-end-day': 'Pick the last day.', 'pick-someone': 'Pick at least one person.',
    'no-such-chat': 'That chat isn\u2019t available.', 'only-your-own': 'You can only delete your own messages.', 'bad-expire': 'Pick one of the choices.',
    'admins-only': 'Only admins can change that.', 'message-gone': 'That message was deleted.', 'bad-reaction': 'Pick one of the reactions.',
    'cant-react-to-note': 'You can\u2019t react to a note.', 'not-a-gif': 'That isn\u2019t a GIF.', 'gif-gone': 'That GIF was removed from the family collection.',
    'only-your-own-gif': 'Only the person who added it (or an admin) can remove it.', 'gif-only': 'Only GIFs can go in the family collection.',
    'picture-missing': 'That picture is no longer on the Umbrel.', 'bad-caretaker-choice': 'Pick one of the choices.', 'picture-not-found': 'That picture couldn\u2019t be found. Try adding it again.',
    'dates-overlap': 'Two of the picked dates overlap.', 'bad-dates': 'Pick between 1 and 60 dates.', 'repeat-needs-one-date': 'Repeat works with one day (or one range).',
    'repeat-change-needs-future': 'A new repeat applies to this one and the later ones.', 'one-date-when-editing-series': 'When changing one date of a group, pick just one day.',
    'repeat-not-for-several-dates': 'Dates picked by hand can\u2019t also repeat.', 'bad-repeat': 'Pick one of the repeat choices.', 'bad-repeat-interval': 'Use a number from 1 to 99.',
    'bad-repeat-days': 'Pick at least one weekday.', 'bad-repeat-end': 'The end date must be on or after the first day.', 'bad-repeat-count': 'Use a number from 1 to 500.', 'bad-scope': 'Pick one of the choices.'
  };
  function words(err) { return WORDS[err] || (/^bad-picture:(too-many-frames|too-big-animation|bad-size)$/.test(String(err)) ? 'That GIF is too long or too big. Try a shorter or smaller one.' : '') || (String(err || '').indexOf('bad-picture') === 0 ? 'That picture couldn\u2019t be read. Try another.' : 'Something went wrong. Try again.'); }

  // fetch wrapper: resolves {ok, status, data}; rejects only when the network is down
  function api(method, path, body, raw) {
    var o = { method: method, credentials: 'same-origin', cache: 'no-store', headers: {} };
    if (method !== 'GET') o.headers['X-Requested-With'] = 'family-app';
    if (raw) { o.headers['Content-Type'] = raw.type === 'image/gif' ? 'image/gif' : 'image/jpeg'; o.body = raw; }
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
    if (S.tab === 'chat') safely('chat', drawChat);   // 0.8.0: waiting messages say "waiting to send" while there's no connection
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
    var path = { chat: '/api/chat', rchat: '/api/rooms/msgs', add: '/api/grocery', check: '/api/grocery/check', event: '/api/events', event_del: '/api/events/delete',
      todo: '/api/todos', todo_done: '/api/todos/done', todo_del: '/api/todos/delete' }[job.kind];
    api('POST', path, job.p).then(function (r) {
      flushing = false;
      if (r.status === 503 || r.status === 429) return;  // try later, keep it
      var ob2 = load('outbox', []); ob2.shift(); save('outbox', ob2);
      if (!r.ok) banner('One change couldn\u2019t be saved: ' + words(r.data.error), true);
      var after = { chat: loadChat, rchat: function () { return loadRoom(job.p.room); }, add: loadGrocery, check: loadGrocery, event: loadEvents, event_del: loadEvents }[job.kind] || loadTodos;
      after().catch(function () {});
      flush();
    }, function () { flushing = false; });
  }

  // ---------------------------------------------------------------- never a blank page
  // If drawing a screen fails for any reason, say so on that screen, with Reload and (for Calendar/Reminders) Add.
  var BOXES = { today: 'today', chat: 'msglist', grocery: 'glist', calendar: 'elist', notes: 'nlist' };
  function safely(tab, fn) {
    try { fn(); } catch (err) { problem(tab, err); }
  }
  function problem(tab, err) {
    var box = $(BOXES[tab]); if (!box) return;
    box.textContent = '';
    box.appendChild(el('p', null, 'Sorry, this screen couldn\u2019t be shown.'));
    var row = el('div', 'row');
    var rl = el('button', 'primary', 'Reload'); rl.addEventListener('click', function () { if (navigator.onLine === false) location.reload(); else window.famWipeAndReload ? window.famWipeAndReload() : location.reload(); }); row.appendChild(rl);
    if (tab === 'calendar') { var ae = el('button', null, 'Add an event'); ae.addEventListener('click', function () { safely('calendar', function () { eventForm(null, todayStr()); }); }); row.appendChild(ae); }
    if (tab === 'notes') { var an = el('button', null, 'Add a note'); an.addEventListener('click', function () { safely('notes', function () { noteFormSheet(null); }); }); row.appendChild(an); }
    box.appendChild(row);
    try { console.error('Family screen error (' + tab + '): ' + (err && err.message)); } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------- tabs
  function show(tab) {
    S.tab = tab;
    ['today', 'chat', 'calendar', 'notes', 'grocery'].forEach(function (t) { $('v-' + t).classList.toggle('hidden', t !== tab); });
    Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === tab); });
    $('title').textContent = { today: 'Today', chat: 'Family chat', calendar: 'Calendar', notes: 'Notes', grocery: 'Groceries' }[tab];
    if (tab === 'calendar') safely(tab, drawCalendar);
    if (tab === 'notes') safely(tab, drawNotes);
    safely(tab, function () {
      if (tab === 'chat') { drawChat(); scrollChat(); }
    drawUnreadBadge();   // 0.18.0
      if (tab === 'grocery') { drawGrocery(); loadStaples(); }
      if (tab === 'today') drawToday(load('today', null));
    });
    if (location.hash !== '#' + tab) history.replaceState(null, '', '#' + tab);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) {
    b.addEventListener('click', function () { show(b.getAttribute('data-tab')); });
  });

  // ---------------------------------------------------------------- Today
  function card(title, linkText, onLink) {
    var c = el('div', 'card'), h = el('div', 'cardhead');
    h.appendChild(el('h2', null, title));
    if (linkText) { var b = el('button', 'link', linkText); b.addEventListener('click', onLink); h.appendChild(b); }
    c.appendChild(h); return c;
  }
  function drawToday(d) {
    var box = $('today'); box.textContent = '';
    if (!d) { box.appendChild(el('p', 'small', S.online ? 'Loading\u2026' : 'No connection yet.')); return; }
    var hd = el('div', 'greet'); hd.appendChild(el('h2', null, d.greeting)); hd.appendChild(el('span', 'small', d.date_et)); box.appendChild(hd);
    var due = d.todos_due || d.reminders_due || [], evs = d.events || [];
    if (due.length) {
      var rc = card('To-dos due', 'Calendar', function () { show('calendar'); });
      due.forEach(function (r) { rc.appendChild(todoRow(r, true)); });
      box.appendChild(rc);
    }
    if (evs.length) {
      var ec = card('Coming up', 'Calendar', function () { show('calendar'); });
      evs.slice(0, 5).forEach(function (e) {
        var er = el('div', 'todayevrow');
        er.appendChild(el('p', 'line', whenText(e, d.today) + ' \u00b7 ' + e.title + (e.for_name ? ' (' + e.for_name + ')' : '') + privText(e)));
        itemSeenUI(er, 'event', e, e.title);
        trackItemSeen(er, 'event', e);
        ec.appendChild(er);
      });
      box.appendChild(ec);
    }
    if (!due.length && !evs.length) box.appendChild(el('p', 'quiet', 'Nothing due and nothing on the calendar this week.'));
    var openCount = S.items.length ? S.items.filter(function (i) { return !i.checked; }).length : (d.grocery ? d.grocery.open : 0);
    var g = card('Groceries', 'Open', function () { show('grocery'); });
    var prev = (d.grocery && d.grocery.preview) || [];
    g.appendChild(el('p', 'line', openCount === 0 ? 'The list is empty.' : openCount + (openCount === 1 ? ' thing' : ' things') + ' on the list' + (prev.length ? ': ' + prev.slice(0, 3).join(', ') + (openCount > 3 ? '\u2026' : '') : '')));
    box.appendChild(g);
    var msgs = (d.chat || []).slice(-2);
    var c = card('Family chat', 'Open', function () { show('chat'); });
    if (!msgs.length) c.appendChild(el('p', 'line', 'No messages yet. Say hi!'));
    msgs.forEach(function (m) { c.appendChild(el('p', 'line', m.name + ': ' + (m.body || (m.image ? (m.gif ? '(GIF)' : '(picture)') : '')))); });
    box.appendChild(c);
    var names = (d.members || []).map(function (m) { return m.name; }).join(', ');
    if (names) box.appendChild(el('p', 'quiet', 'Family: ' + names));
  }
  function loadToday() {
    return api('GET', '/api/today').then(function (r) {
      if (!r.ok) return;
      S.me = r.data.me; S.members = r.data.members; save('me', S.me); save('today', r.data);
      if (r.data.chat_prefs) { S.chatPrefs = r.data.chat_prefs; save('cprefs', S.chatPrefs); }
      if (S.tab === 'today') safely('today', function () { drawToday(r.data); });
    });
  }

  // ---------------------------------------------------------------- Chat
  var EXPS = { off: 0, '1d': 86400, '1w': 604800, '1m': 2592000 };
  var EXPTXT = { off: 'Off', '1d': '1 day', '1w': '1 week', '1m': '1 month' };
  function chatKey() { return S.room || 'family'; }
  function expOf(key) { return S.exp[key] || 'off'; }
  // a message is dropped from this phone once its chat's timer has run out (the Umbrel erases it for real too)
  function alive(m, key) { var t = EXPS[expOf(key || chatKey())]; return !t || !m.created || m.created > Date.now() / 1000 - t; }
  // 0.5.0: reactions (ids only; stored on the Umbrel), read receipts (only on your own messages)
  var REACTS = [['like', '\ud83d\udc4d'], ['love', '\u2764\ufe0f'], ['laugh', '\ud83d\ude02'], ['wow', '\ud83d\ude2e'], ['sad', '\ud83d\ude22'], ['pray', '\ud83d\ude4f']];
  var REMOJI = {}; REACTS.forEach(function (x) { REMOJI[x[0]] = x[1]; });
  function rxOf(key) { return S.rx[key] || (S.rx[key] = { reacts: {}, receipts: {} }); }
  function nameOf(uid) {
    if (S.me && uid === S.me.id) return 'You';
    var all = (S.members || []).concat(S.room && roomById(S.room) ? roomById(S.room).members : []);
    for (var i = 0; i < all.length; i++) if (all[i].id === uid) return all[i].name;
    return 'Someone';
  }
  function etTime(ts) {
    try { return new Date(ts * 1000).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' ET'; }
    catch (e) { return when(ts); }
  }
  function chatOthers(authorId) {   // everyone else in the chat besides the message author (for "Seen by everyone")
    var skip = authorId || (S.me && S.me.id);
    var r = S.room && roomById(S.room);
    var list = r ? r.members : (S.members || []);
    return list.filter(function (x) { return !skip || x.id !== skip; });
  }
  // 0.16.0: chat pictures and GIFs.
  // - Loaded right away (loading="eager"), so GIFs above the visible part of the chat are ready when you scroll up (iPhone).
  // - The same element is kept and reused when the chat redraws (new message, reactions, seen-by, the 60 s refresh),
  //   so a GIF that is still loading keeps loading and a loaded one never blinks.
  // - A GIF that has not arrived yet shows "Loading GIF…" on a soft background instead of a blank box.
  // - If a load fails, it tries again quietly (after 2 s, then 5 s). A failed GIF never shows the
  //   "Part of Family didn't load." bar. If it still can't load, the box says "GIF didn't load. Tap to try again."
  // 0.16.0: unified media box for BOTH pictures and GIFs. Reserves exact aspect-ratio dimensions before load
  // (capped at maxW/maxH so tall iPhone screenshots never clip or leave empty gaps), shimmers until decoded,
  // keeps scroll anchored to bottom when media finishes loading, retries quietly on failure, and opens full-size on tap.
  var chatImgs = {};        // key (chat | message id | picture address) -> { node, img, box, wait, ... }
  var CHAT_IMG_RETRY_MS = [2000, 5000];
  var chatPinnedBottom = true;
  function chatImgKey(m) { return chatKey() + '|' + m.id + '|' + m.image; }
  function mediaBoxDims(w, h, isGif) {
    var maxW = isGif ? 240 : 270, maxH = isGif ? 280 : 320, minW = 120, minH = 76;
    if (!w || !h || w <= 0 || h <= 0) return { w: isGif ? 200 : 240, h: isGif ? 150 : 180, ratio: '4 / 3' };
    var ar = w / h;
    var dw = Math.min(maxW, w), dh = dw / ar;
    if (dh > maxH) { dh = maxH; dw = dh * ar; }
    if (dw < minW) { dw = minW; dh = Math.min(maxH, dw / ar); }
    if (dh < minH) { dh = minH; }
    return { w: Math.round(dw), h: Math.round(dh), ratio: w + ' / ' + h };
  }
  function openPhotoSheet(m) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, (m.gif ? 'GIF' : 'Picture') + ' from ' + m.name));
    var big = el('img', 'fullphoto'); big.src = m.image; big.alt = (m.gif ? 'GIF from ' : 'Picture from ') + m.name;
    p.appendChild(big);
    if (m.body) p.appendChild(el('p', 'small', m.body));
    var row = el('div', 'row');
    var c = el('button', 'primary', 'Close'); c.type = 'button'; c.addEventListener('click', closeSheet); row.appendChild(c);
    p.appendChild(row);
    $('sheet').classList.remove('hidden');
  }
  function chatImgRetry(rec, manual) {
    var img = rec.img, n = rec.tries || 0;
    if (!manual && n >= CHAT_IMG_RETRY_MS.length) {
      if (rec.box) {
        rec.box.classList.add('failed');
        rec.wait.textContent = (rec.isGif ? 'GIF' : 'Picture') + ' didn\u2019t load. Tap to try again.';
        rec.box.setAttribute('role', 'button'); rec.box.tabIndex = 0;
      }
      return;
    }
    var wait = manual ? 0 : CHAT_IMG_RETRY_MS[n];
    rec.tries = manual ? 0 : n + 1;
    clearTimeout(rec.timer);
    rec.timer = setTimeout(function () {
      rec.timer = null;
      if (img.complete && img.naturalWidth > 0) return;
      img.src = rec.src + '?retry=' + Date.now();
    }, wait);
  }
  function chatImage(m) {
    var key = chatImgKey(m), rec = chatImgs[key];
    if (rec) {
      if (rec.box && rec.img.complete && rec.img.naturalWidth > 0) rec.box.classList.add('loaded');
      return rec.node;
    }
    var isGif = !!m.gif;
    var dims = mediaBoxDims(m.w, m.h, isGif);
    var box = el('div', 'mediabox' + (isGif ? ' gifbox' : ' canzoom'));
    box.style.width = dims.w + 'px';
    box.style.aspectRatio = dims.ratio;
    var img = el('img', isGif ? 'gif' : null);
    img.alt = (isGif ? 'GIF from ' : 'Picture from ') + m.name;
    img.loading = 'eager'; img.decoding = 'async';
    img.setAttribute('data-chatimg', '1');
    if (m.w && m.h) { img.width = m.w; img.height = m.h; }
    var wait = el('span', 'gifwait', isGif ? 'Loading GIF\u2026' : 'Loading picture\u2026');
    wait.setAttribute('aria-hidden', 'true');
    box.appendChild(img); box.appendChild(wait);
    rec = chatImgs[key] = { img: img, src: m.image, tries: 0, timer: null, box: box, wait: wait, node: box, isGif: isGif, msg: m };
    function finishLoad() {
      if (img.naturalWidth > 0 && img.naturalHeight > 0 && (!m.w || !m.h)) {
        var d2 = mediaBoxDims(img.naturalWidth, img.naturalHeight, isGif);
        box.style.width = d2.w + 'px';
        box.style.aspectRatio = d2.ratio;
      }
      box.classList.add('loaded'); box.classList.remove('failed');
      box.removeAttribute('role'); box.removeAttribute('tabindex');
      if (S.tab === 'chat' && chatPinnedBottom) scrollChat();
    }
    img.addEventListener('load', function () {
      if (typeof img.decode === 'function') {
        img.decode().then(finishLoad, finishLoad);
      } else {
        finishLoad();
      }
    });
    img.addEventListener('error', function () { if (!(img.complete && img.naturalWidth > 0)) chatImgRetry(rec, false); });
    var onTap = function (e) {
      if (box.classList.contains('failed')) {
        e.stopPropagation();
        box.classList.remove('failed'); box.removeAttribute('role'); box.removeAttribute('tabindex');
        wait.textContent = isGif ? 'Loading GIF\u2026' : 'Loading picture\u2026';
        chatImgRetry(rec, true);
        return;
      }
      if (!isGif && box.classList.contains('loaded') && !held()) {
        e.stopPropagation();
        openPhotoSheet(rec.msg);
      }
    };
    box.addEventListener('click', onTap);
    box.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onTap(e); } });
    img.src = m.image;
    if (img.complete && img.naturalWidth > 0) finishLoad();
    return rec.node;
  }
  function bubble(m, isLastMine) {
    if (m.sys) { var n = el('div', 'msg sys'); n.appendChild(el('span', null, m.body)); return n; }
    var mine = S.me && m.user_id === S.me.id;
    var w = el('div', 'msg' + (mine ? ' mine' : '') + (m.pending ? ' pending' : ''));
    w.setAttribute('data-id', m.id || '');
    var who = el('div', 'who', (mine ? 'You' : m.name) + ' \u00b7 ' + (m.pending ? when(m.written || Date.now() / 1000) + ' \u00b7 ' : when(wt(m))));
    if (m.pending) who.appendChild(el('span', 'wait', S.online ? 'sending\u2026' : 'waiting to send'));
    if (m.edited_at) { who.appendChild(el('span', 'edited', 'edited')); w.setAttribute('data-edited', '1'); }
    if (!m.pending) {   // 0.5.0/0.16.0: every message has options (react, copy, save GIF); edit & delete on your own
      var more = el('button', 'more', '\u22ef'); more.type = 'button'; more.setAttribute('aria-label', 'Message options');
      more.addEventListener('click', function () { msgSheet(m); }); who.appendChild(more);
    }
    w.appendChild(who);
    if (m.image) {
      w.appendChild(chatImage(m));   // 0.16.0: eager, reused across redraws, GIF placeholder and quiet retry
      if (m.gif) w.appendChild(el('span', 'giftag', 'GIF'));
    }
    if (m.body) w.appendChild(el('div', 'b', m.body));
    if (!m.pending && m.received && m.written && m.received - m.written >= 120)   // 0.8.0: it waited on the sender's phone
      w.appendChild(el('div', 'late', 'Arrived later: ' + when(m.received)));
    var rx = (rxOf(chatKey()).reacts || {})[m.id];
    if (rx && !m.pending) {
      var pills = el('div', 'reacts');
      REACTS.forEach(function (x) {
        var who2 = rx[x[0]]; if (!who2 || !who2.length) return;
        var pb = el('button', 'pill' + (S.me && who2.indexOf(S.me.id) >= 0 ? ' on' : ''), x[1] + ' ' + who2.length); pb.type = 'button';
        pb.setAttribute('data-react', x[0]); pb.setAttribute('aria-label', x[1] + ' from ' + who2.map(nameOf).join(', '));
        pb.addEventListener('click', function (e) { e.stopPropagation(); reactWho(m, x[0]); });
        pills.appendChild(pb);
      });
      w.appendChild(pills);
    }
    if (!m.pending) {
      var seen = ((rxOf(chatKey()).receipts || {})[m.id] || []);
      if (seen.length) {
        var others = chatOthers(m.user_id), ids = seen.map(function (x) { return x[0]; });
        var all = others.length > 1 && others.every(function (o) { return ids.indexOf(o.id) >= 0; });
        var sl = el('button', 'seen link', all ? 'Seen by everyone' : 'Seen by ' + ids.map(nameOf).join(', ')); sl.type = 'button';
        if (isLastMine) sl.id = 'seenline';
        sl.addEventListener('click', function (e) { e.stopPropagation(); seenSheet(m); });
        w.appendChild(sl);
      }
    }
    if (!m.pending) {   // press and hold (or right-click) a message: react, copy, (your own) delete
      var timer = null;
      w.addEventListener('touchstart', function (e) {
        if (e.target && e.target.closest && e.target.closest('button, a, input, textarea')) return;   // buttons and fields keep their own touch
        timer = setTimeout(function () { timer = null; msgSheet(m); }, 550);
      }, { passive: true });
      ['touchend', 'touchmove', 'touchcancel'].forEach(function (t) { w.addEventListener(t, function () { if (timer) { clearTimeout(timer); timer = null; } }, { passive: true }); });
      w.addEventListener('contextmenu', function (e) { e.preventDefault(); msgSheet(m); });
    }
    return w;
  }
  function msgSheet(m) {
    var p = $('panel'); p.textContent = '';
    var mine = S.me && m.user_id === S.me.id, key = chatKey(), room = S.room;
    p.appendChild(el('p', 'quote', m.body ? (m.body.length > 80 ? m.body.slice(0, 80) + '\u2026' : m.body) : (m.gif ? '(GIF)' : '(picture)')));
    var mineR = ((rxOf(key).reacts || {})[m.id]) || {};
    var rrow = el('div', 'reactrow');
    REACTS.forEach(function (x) {
      var on = !!(S.me && mineR[x[0]] && mineR[x[0]].indexOf(S.me.id) >= 0);
      var b = el('button', 'emoji' + (on ? ' on' : ''), x[1]); b.type = 'button'; b.id = 'react-' + x[0];
      b.setAttribute('aria-label', (on ? 'Remove ' : 'React ') + x[1]);
      b.addEventListener('click', function () { react(m, x[0], !on, key, room, msg); });
      rrow.appendChild(b);
    });
    p.appendChild(rrow);
    var msg = el('p', 'small');
    var tools = el('div', 'row');
    if (mine && !m.sys) {
      var eb = el('button', 'primary', 'Edit'); eb.id = 'editmsg'; eb.type = 'button';
      eb.addEventListener('click', function () { editMsgSheet(m, key, room); });
      tools.appendChild(eb);
    }
    if (m.body) {
      var cp = el('button', null, 'Copy'); cp.id = 'copymsg'; cp.type = 'button';
      cp.addEventListener('click', function () { copyText(m.body).then(function () { closeSheet(); banner('Copied.'); setTimeout(function () { if ($('banner').textContent === 'Copied.') banner(''); }, 1500); }, function () { msg.textContent = 'Couldn\u2019t copy. Try again.'; }); });
      tools.appendChild(cp);
    }
    var mseen = ((rxOf(key).receipts || {})[m.id] || []);
    if (mseen.length) {
      var sb = el('button', null, 'Seen by (' + mseen.length + ')'); sb.id = 'msgseenbtn'; sb.type = 'button';
      sb.addEventListener('click', function () { seenSheet(m); });
      tools.appendChild(sb);
    }
    if (m.gif) {
      var sg = el('button', null, 'Save to family GIFs'); sg.id = 'savegif'; sg.type = 'button';
      sg.addEventListener('click', function () { saveGifForm(m, key, room); });
      tools.appendChild(sg);
    }
    if (tools.childNodes.length) p.appendChild(tools);
    p.appendChild(msg);
    var row = el('div', 'row');
    if (!mine) {
      var c0 = el('button', 'link', 'Close'); c0.addEventListener('click', closeSheet); row.appendChild(c0); p.appendChild(row);
      $('sheet').classList.remove('hidden');
      return;
    }
    p.appendChild(el('h2', null, 'Delete this message?'));
    p.appendChild(el('p', 'small', 'It is removed for everyone: from every phone and from the Umbrel, with its picture, its reactions and who saw it. This can\u2019t be undone.'));
    p.appendChild(row);
    var del = el('button', 'danger', 'Delete for everyone'); del.id = 'delmsg'; row.appendChild(del);
    del.addEventListener('click', function () {
      var key = chatKey();
      api('POST', '/api/chat/delete', S.room ? { id: m.id, room: S.room } : { id: m.id }).then(function (r) {
        if (!r.ok) { msg.textContent = words(r.data.error); return; }
        applyGone(key, [m.id]); closeSheet(); drawChat();
      }, function () { msg.textContent = 'Deleting needs a connection.'; });
    });
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  function editMsgSheet(m, key, room) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Edit message'));
    var ta = el('textarea'); ta.id = 'editbody'; ta.rows = 4; ta.maxLength = 2000; ta.value = m.body || '';
    p.appendChild(ta);
    var err = el('p', 'small'); p.appendChild(err);
    var row = el('div', 'row'); p.appendChild(row);
    var sv = el('button', 'primary', 'Save'); sv.id = 'saveedit'; sv.type = 'button'; row.appendChild(sv);
    var cl = el('button', 'link', 'Cancel'); cl.type = 'button'; cl.addEventListener('click', closeSheet); row.appendChild(cl);
    sv.addEventListener('click', function () {
      var next = ta.value.trim();
      if (!next && !m.image) { err.textContent = 'Type a message first.'; return; }
      sv.disabled = true; err.textContent = '';
      var payload = room ? { id: m.id, room: room, body: next } : { id: m.id, body: next };
      api('POST', '/api/chat/edit', payload).then(function (r) {
        sv.disabled = false;
        if (!r.ok) { err.textContent = words(r.data.error); return; }
        applyEdits(key, (function () { var o = {}; o[m.id] = [r.data.body, r.data.edited_at]; return o; })());
        closeSheet(); drawChat();
      }, function () { sv.disabled = false; err.textContent = 'Editing needs a connection.'; });
    });
    $('sheet').classList.remove('hidden');
    setTimeout(function () { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
  }
  function applyEdits(key, edits) {
    if (!edits) return;
    var list = key === 'family' ? S.msgs : ((S.rmsgs[key] || {}).list || []);
    var changed = false;
    list.forEach(function (m) {
      var ed = edits[m.id];
      if (ed && (m.body !== ed[0] || m.edited_at !== ed[1])) {
        m.body = ed[0]; m.edited_at = ed[1]; changed = true;
      }
    });
    if (changed) { if (key === 'family') keepMsgs(); else saveRmsgs(); }
  }
  // forget deleted/expired messages on this phone: lists, saved copies, shown notifications, cached pictures
  function applyGone(key, ids) {
    if (!ids || !ids.length) return;
    var gone = {}; ids.forEach(function (i) { gone[i] = 1; });
    function keep(list) {
      return list.filter(function (m) {
        if (!gone[m.id]) return true;
        if (m.image) fetch(m.image, { cache: 'reload', credentials: 'same-origin' }).catch(function () {});  // best effort: drop the phone's cached picture
        return false;
      });
    }
    var rx = S.rx[key]; if (rx) { ids.forEach(function (i) { delete rx.reacts[i]; delete rx.receipts[i]; }); save('rx', S.rx); }
    if (key === 'family') { S.msgs = keep(S.msgs); keepMsgs(); }
    else if (S.rmsgs[key]) { S.rmsgs[key].list = keep(S.rmsgs[key].list); saveRmsgs(); }
    if (navigator.serviceWorker && navigator.serviceWorker.ready) {
      navigator.serviceWorker.ready.then(function (reg) { return reg.getNotifications({ tag: key === 'family' ? 'chat' : 'room-' + key }); })
        .then(function (ns) { ns.forEach(function (n) { n.close(); }); }).catch(function () {});
      navigator.serviceWorker.ready.then(function (reg) { return reg.getNotifications({ tag: 'react-' + (key === 'family' ? 'chat' : 'room-' + key) }); })
        .then(function (ns) { ns.forEach(function (n) { n.close(); }); }).catch(function () {});
    }
  }
  function saveRmsgs() { var keep = {}; Object.keys(S.rmsgs).forEach(function (k) { if (roomById(k)) keep[k] = S.rmsgs[k]; }); save('rmsgs', keep); }
  function setGS(key, n) { if (n == null) delete S.gs[key]; else S.gs[key] = n; save('gs', S.gs); }
  function setExp(key, v) { if (v && S.exp[key] !== v) { S.exp[key] = v; save('exp', S.exp); } }
  // 0.8.0: when a message was written (older messages: when it arrived), and the order messages are shown in:
  // by written time, then by the order they reached the Umbrel. A message that waited on a phone slots back in
  // where it was written.
  function wt(m) { return (m.written != null ? m.written : m.created) || 0; }
  function byWritten(a, b) { return (wt(a) - wt(b)) || ((a.seq || 0) - (b.seq || 0)); }
  function maxSeq(list) { var n = 0; list.forEach(function (m) { if (m.seq > n) n = m.seq; }); return n; }
  function minSeq(list) { var n = null; list.forEach(function (m) { if (m.seq && (n == null || m.seq < n)) n = m.seq; }); return n; }
  function dayLabel(ts) {
    var d = new Date(ts * 1000), now = new Date(), y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === now.toDateString()) return 'Today';
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    var o = { weekday: 'short', month: 'short', day: 'numeric' }; if (d.getFullYear() !== now.getFullYear()) o.year = 'numeric';
    return d.toLocaleDateString([], o);
  }
  // the chat on screen: the family chat (S.room null) or one private chat
  function curList() { return (S.room ? ((S.rmsgs[S.room] || {}).list || []) : S.msgs).filter(function (m) { return alive(m); }).sort(byWritten); }
  function curOldest() { return S.room ? (S.rmsgs[S.room] || {}).oldest : S.oldest; }
  function drawChat() {
    drawRooms();
    var list = $('msglist'); list.textContent = '';
    var pend = load('outbox', []).filter(function (j) { return S.room ? (j.kind === 'rchat' && j.p.room === S.room) : j.kind === 'chat'; }).map(function (j) {
      return { id: j.p.id, user_id: S.me && S.me.id, body: j.p.body, pending: true, written: j.p.written, created: j.p.written };
    });
    var seen = {}, cur = curList(), lastMine = null;
    for (var i = cur.length - 1; i >= 0; i--) { if (!cur[i].sys && S.me && cur[i].user_id === S.me.id) { lastMine = cur[i].id; break; } }
    if (!cur.length && !pend.length) list.appendChild(el('p', 'small', S.room ? 'No messages yet. Only the people in this chat will see what you write.' : 'No messages yet. Say hi!'));
    // 0.8.0: messages still waiting on this phone are shown where they were written, and a day label is put
    // wherever the day changes.
    var all = cur.slice();
    pend.forEach(function (m) { if (!cur.some(function (x) { return x.id === m.id; })) all.push(m); });
    all.sort(byWritten);
    var lastDay = null;
    all.forEach(function (m) {
      seen[m.id] = 1;
      var t = wt(m), dk = t ? new Date(t * 1000).toDateString() : null;
      if (dk && dk !== lastDay) { list.appendChild(el('div', 'chatday', dayLabel(t))); lastDay = dk; }
      list.appendChild(bubble(m, m.id === lastMine));
    });
    var oldest = curOldest(), lo = minSeq(cur);
    $('older-wrap').classList.toggle('hidden', !cur.length || oldest == null || lo == null || lo <= oldest);
    if (S.room && cur.length && S.tab === 'chat') { var sn = load('seen', {}); sn[S.room] = Math.max(sn[S.room] || 0, maxSeq(cur)); save('seen', sn); }
    setTimeout(markSeen, 0);
    setTimeout(markRead, 0);   // 0.18.0
  }
  function roomById(id) { for (var i = 0; i < S.rooms.length; i++) if (S.rooms[i].id === id) return S.rooms[i]; return null; }
  function drawRooms() {
    var bar = $('rooms'), note = $('roomnote'); bar.textContent = '';
    var sn = load('seen', {});
    function chip(text, on, fn, cls) { var b = el('button', (cls || '') + (on ? ' on' : ''), text); b.addEventListener('click', fn); bar.appendChild(b); return b; }
    function pillCount(b, n) {   // 0.18.0: unread count on each chat pill
      if (!n) return;
      var s = el('span', 'pillcount', badgeText(n)); s.setAttribute('aria-hidden', 'true'); b.appendChild(s);
    }
    pillCount(chip('Family', !S.room, function () { switchRoom(null); }), unreadOf('family'));
    S.rooms.forEach(function (r) {
      var n = unreadOf(r.id);
      var unread = !n && r.last_seq > (sn[r.id] || 0) && r.last && S.room !== r.id && !(S.me && r.last.name === S.me.name);
      pillCount(chip(r.name + (unread ? ' \u2022' : ''), S.room === r.id, function () { switchRoom(r.id); }), n);
    });
    chip('+ Private chat', false, newRoomSheet, 'new');
    var r = S.room && roomById(S.room);
    note.classList.toggle('hidden', !r);
    if (r) note.textContent = 'Private chat: only you and ' + r.name + ' can see it.';
    var xb = $('expbtn'); xb.textContent = '\u23f1 Disappearing messages: ' + EXPTXT[expOf(chatKey())];
  }
  function switchRoom(id) {
    if (S.tray && S.tray.length && !S.traySending && S.trayRoom !== id) clearTray();   // 0.14.0: don't carry a tray into another chat
    S.room = id; save('room', id);
    safely('chat', function () { drawChat(); scrollChat(); });
    if (id) loadRoom(id).catch(function () {});
  }
  function loadRooms() {
    return api('GET', '/api/rooms').then(function (r) {
      if (!r.ok) return;
      S.rooms = r.data.rooms || []; save('rooms', S.rooms);
      S.rooms.forEach(function (x) { setExp(x.id, x.expire); });
      if (S.room && !roomById(S.room)) { S.room = null; save('room', null); }
      if (S.tab === 'chat') safely('chat', drawRooms);
      if (S.room) return loadRoom(S.room);
    });
  }
  function loadRoom(id, rounds) {
    rounds = rounds || 0;
    if (S.gs[id] == null && S.rmsgs[id] && S.rmsgs[id].list.length) delete S.rmsgs[id];
    var st = S.rmsgs[id] || { list: [], oldest: null };
    var last = Math.max(st.top || 0, maxSeq(st.list));
    var q = ['room=' + encodeURIComponent(id)];
    if (last) q.push('after=' + last);
    if (S.gs[id] != null) q.push('gs=' + S.gs[id]);
    q.push('rfrom=' + (st.list.length ? st.list[0].seq : 0));
    return api('GET', '/api/rooms/msgs?' + q.join('&')).then(function (r) {
      if (!r.ok) return;
      if (r.data.reset) { delete S.rmsgs[id]; setGS(id, null); return loadRoom(id); }
      applyGone(id, r.data.gone);
      if (r.data.gs != null) setGS(id, r.data.gs);
      setExp(id, r.data.expire);
      takeRx(id, r.data);
      st = S.rmsgs[id] || st;
      var known = {}; st.list.forEach(function (m) { known[m.id] = 1; });
      var add = (r.data.messages || []).filter(function (m) { return !known[m.id]; });
      st.top = Math.max(st.top || 0, last, maxSeq(r.data.messages || []));
      st.list = st.list.concat(add).filter(function (m) { return alive(m, id); }).sort(byWritten).slice(-300); st.oldest = r.data.oldest; S.rmsgs[id] = st;
      saveRmsgs();
      if ((r.data.messages || []).length >= 200 && rounds < 25) return loadRoom(id, rounds + 1);   // more waiting: keep going
      if (S.tab === 'chat' && S.room === id) safely('chat', function () { var b = $('msgs'), atBottom = b.scrollHeight - b.scrollTop - b.clientHeight < 80; drawChat(); if (atBottom || add.length) scrollChat(); });
    });
  }
  $('expbtn').addEventListener('click', function () { expSheet(); });
  function expSheet() {
    var key = chatKey(), cur = expOf(key);
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Disappearing messages'));
    p.appendChild(el('p', 'small', (S.room ? 'In this private chat' : 'In the family chat') + ', messages can erase themselves after a while: for everyone, with their pictures. Anyone in this chat can change this, and a note is posted when they do.'));
    var sel = el('select'); sel.id = 'expsel';
    [['off', 'Off (messages stay)'], ['1d', 'After 1 day'], ['1w', 'After 1 week'], ['1m', 'After 1 month']].forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; sel.appendChild(x); });
    sel.value = cur; p.appendChild(sel);
    var warn = el('p', 'small'); p.appendChild(warn);
    function sync() { warn.textContent = sel.value !== 'off' && sel.value !== cur ? 'Everything in this chat older than ' + EXPTXT[sel.value] + ' is erased right away, for everyone.' : ''; }
    sel.addEventListener('change', sync); sync();
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var ok = el('button', 'primary', 'Save'); ok.id = 'expsave'; row.appendChild(ok);
    ok.addEventListener('click', function () {
      if (sel.value === cur) { closeSheet(); return; }
      if (sel.value !== 'off' && !confirm('Everything in this chat older than ' + EXPTXT[sel.value] + ' will be erased now, for everyone. This can\u2019t be undone. Continue?')) return;
      api('POST', '/api/chat/expire', { chat: key, expire: sel.value }).then(function (r) {
        if (!r.ok) { msg.textContent = words(r.data.error); return; }
        setExp(key, r.data.expire); closeSheet(); drawChat();
        (S.room ? loadRoom(S.room) : loadChat()).catch(function () {});
      }, function () { msg.textContent = 'That needs a connection.'; });
    });
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  setInterval(function () { if (S.tab === 'chat' && !document.hidden && $('sheet').classList.contains('hidden')) safely('chat', drawChat); }, 60000);
  function newRoomSheet() {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'New private chat'));
    p.appendChild(el('p', 'small', 'Pick who is in it. Only those people (and you) can see it \u2014 nobody else, admins included.'));
    var others = (S.members || []).filter(function (m) { return !S.me || m.id !== S.me.id; }), boxes = [];
    if (!others.length) p.appendChild(el('p', null, 'There\u2019s nobody else in the family yet.'));
    others.forEach(function (m) { var l = el('label', 'check'), c = inp('checkbox'); c.value = m.id; boxes.push(c); l.appendChild(c); l.appendChild(el('span', null, m.name)); p.appendChild(l); });
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var go = el('button', 'primary', 'Start chat'); row.appendChild(go);
    go.addEventListener('click', function () {
      var ids = boxes.filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
      if (!ids.length) { msg.textContent = words('pick-someone'); return; }
      api('POST', '/api/rooms', { members: ids }).then(function (r) {
        if (!r.ok) { msg.textContent = words(r.data.error); return; }
        if (!roomById(r.data.room.id)) S.rooms.unshift(r.data.room);
        save('rooms', S.rooms); closeSheet(); show('chat'); switchRoom(r.data.room.id);
      }, function () { msg.textContent = 'Starting a private chat needs a connection.'; });
    });
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  function scrollChat() { var b = $('msgs'); b.scrollTop = b.scrollHeight; chatPinnedBottom = true; }
  (function () {
    var b = $('msgs');
    if (b) b.addEventListener('scroll', function () {
      chatPinnedBottom = (b.scrollHeight - b.scrollTop - b.clientHeight) < 80;
    }, { passive: true });
  })();
  function keepMsgs() { save('msgs', { list: S.msgs.filter(function (m) { return alive(m, 'family'); }).slice(-300), oldest: S.oldest, top: S.lastSeq }); }
  function loadChat(rounds) {
    rounds = rounds || 0;
    if (S.gs.family == null && S.msgs.length) { S.msgs = []; S.lastSeq = 0; S.oldest = null; }   // a saved copy with no record of deletions: start it fresh
    var q = [];
    var top = Math.max(S.lastSeq || 0, maxSeq(S.msgs));
    if (top) q.push('after=' + top);
    if (S.gs.family != null) q.push('gs=' + S.gs.family);
    q.push('rfrom=' + (S.msgs.length ? S.msgs[0].seq : 0));
    return api('GET', '/api/chat' + (q.length ? '?' + q.join('&') : '')).then(function (r) {
      if (!r.ok) return;
      if (r.data.reset) { S.msgs = []; S.lastSeq = 0; S.oldest = null; setGS('family', null); return loadChat(); }
      applyGone('family', r.data.gone);
      takeRx('family', r.data);
      if (r.data.gs != null) setGS('family', r.data.gs);
      setExp('family', r.data.expire);
      var add = r.data.messages || [];
      var known = {}; S.msgs.forEach(function (m) { known[m.id] = 1; });
      add.forEach(function (m) { if (!known[m.id]) S.msgs.push(m); });
      S.oldest = r.data.oldest;
      S.msgs = S.msgs.filter(function (m) { return alive(m, 'family'); }).sort(byWritten);
      S.lastSeq = Math.max(top, maxSeq(add));
      keepMsgs();
      if (add.length >= 200 && rounds < 25) return loadChat(rounds + 1);   // more waiting: keep going
      if (S.tab === 'chat') safely('chat', function () { var b = $('msgs'), atBottom = b.scrollHeight - b.scrollTop - b.clientHeight < 80; drawChat(); if (atBottom || add.length) scrollChat(); });
    });
  }
  $('older').addEventListener('click', function () {
    var cur = curList(), room = S.room;
    if (!cur.length) return;
    var lo = minSeq(cur) || cur[0].seq;
    api('GET', room ? '/api/rooms/msgs?room=' + encodeURIComponent(room) + '&before=' + lo : '/api/chat?before=' + lo).then(function (r) {
      if (!r.ok || room !== S.room) return;
      var b = $('msgs'), h = b.scrollHeight;
      if (room) { S.rmsgs[room].list = (r.data.messages || []).concat(S.rmsgs[room].list).sort(byWritten); S.rmsgs[room].oldest = r.data.oldest; }
      else { S.msgs = (r.data.messages || []).concat(S.msgs).sort(byWritten); S.oldest = r.data.oldest; }
      drawChat(); b.scrollTop = b.scrollHeight - h;
      (room ? loadRoom(room) : loadChat()).catch(function () {});   // picks up the reactions of the earlier messages too
    });
  });
  function sendChat(p) { if (!p.written) p.written = Math.round(Date.now() / 100) / 10; if (S.room) { p.room = S.room; queue('rchat', p); } else queue('chat', p); }
  $('composer').addEventListener('submit', function (e) {
    e.preventDefault();
    var t = $('text'), body = t.value.trim();
    if (S.tray.length) { sendTray(); return; }   // 0.14.0: pictures and GIFs waiting in the preview tray
    if (!body) return;
    t.value = '';
    sendChat({ id: uid('m-'), body: body });
    drawChat(); scrollChat();
  });

  // ---------------------------------------------------------------- 0.11.0: the chat message box grows with the text
  // Before, the box stayed one line tall, so when a message wrapped, the first line scrolled out of sight.
  // Now it grows to fit every line, up to about 5 lines, then scrolls inside. It shrinks back when the box is emptied (Send).
  var growQueued = false;
  function growComposer() {
    var t = $('text'); if (!t) return;
    var cs = window.getComputedStyle(t);
    var lh = parseFloat(cs.lineHeight); if (!lh || isNaN(lh)) lh = (parseFloat(cs.fontSize) || 16) * 1.35;
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    var max = Math.round(lh * 5 + pad), min = Math.round(lh + pad);
    t.style.height = 'auto';
    var need = t.scrollHeight + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    if (!t.value) need = min;
    var h = Math.max(min, Math.min(need, max));
    t.style.height = h + 'px';
    t.style.overflowY = need > max ? 'auto' : 'hidden';
    if (need > max) t.scrollTop = t.scrollHeight;   // keep the line being typed in view
  }
  function growSoon() { if (growQueued) return; growQueued = true; setTimeout(function () { growQueued = false; growComposer(); }, 0); }
  $('text').addEventListener('input', growComposer);
  $('text').addEventListener('change', growComposer);
  $('text').addEventListener('paste', growSoon);
  $('text').addEventListener('cut', growSoon);
  window.addEventListener('resize', growSoon);
  window.addEventListener('orientationchange', growSoon);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', growSoon);
  // anything that empties or fills the box from code (Send, switching chats, restoring a draft) also resizes it
  try {
    var textProto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (textProto && textProto.set && textProto.get) {
      Object.defineProperty($('text'), 'value', {
        configurable: true,
        get: function () { return textProto.get.call(this); },
        set: function (v) { textProto.set.call(this, v); growSoon(); }
      });
    }
  } catch (e) { /* fall back to the input events */ }
  growComposer();

  $('text').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('send').click(); }
  });

  // pictures: shrink on the phone to at most 1600 px JPEG, which also drops the location data
  $('photo').addEventListener('click', function () {
    if (!S.online) { banner('Pictures need a connection. Text messages still work offline.'); return; }
    $('file').click();
  });
  $('file').addEventListener('change', function () {
    // 0.14.0: one or several pictures (or GIFs) go into the preview tray first. Nothing is sent until Send.
    var fs = Array.prototype.slice.call(this.files || []); this.value = '';
    if (!fs.length) return;
    addToTray(fs.map(function (f) { return { file: f }; }));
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

  // ---------------------------------------------------------------- 0.5.0: reactions
  function takeRx(key, d) {
    if (!d || d.rfrom == null) return;
    S.rx[key] = { reacts: d.reacts || {}, receipts: d.receipts || {} };
    save('rx', S.rx);
    if (d.edits) applyEdits(key, d.edits);
  }
  function react(m, emoji, on, key, room, msgBox) {
    var rx = rxOf(key), cur = rx.reacts[m.id] || (rx.reacts[m.id] = {}), lst = cur[emoji] || (cur[emoji] = []);
    var me = S.me && S.me.id, before = lst.slice();
    if (on && lst.indexOf(me) < 0) lst.push(me);
    if (!on) cur[emoji] = lst.filter(function (x) { return x !== me; });
    closeSheet(); drawChat();
    api('POST', '/api/chat/react', room ? { id: m.id, room: room, emoji: emoji, on: on } : { id: m.id, emoji: emoji, on: on }).then(function (r) {
      if (!r.ok) { cur[emoji] = before; banner(words(r.data.error), true); drawChat(); return; }
      (room ? loadRoom(room) : loadChat()).catch(function () {});
    }, function () { cur[emoji] = before; drawChat(); banner('Reacting needs a connection.', true); });
  }
  function reactWho(m, emoji) {
    var key = chatKey(), room = S.room, rx = ((rxOf(key).reacts || {})[m.id]) || {};
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Reactions'));
    REACTS.forEach(function (x) {
      var who = rx[x[0]]; if (!who || !who.length) return;
      var line = el('p', 'whoreact' + (x[0] === emoji ? ' on' : ''), x[1] + '  ' + who.map(nameOf).join(', ')); p.appendChild(line);
    });
    var row = el('div', 'row'); p.appendChild(row);
    if (S.me && rx[emoji] && rx[emoji].indexOf(S.me.id) >= 0) {
      var rm = el('button', null, 'Remove my ' + REMOJI[emoji]); rm.id = 'unreact';
      rm.addEventListener('click', function () { react(m, emoji, false, key, room); });
      row.appendChild(rm);
    } else if (S.me) {
      var add = el('button', null, 'Add ' + REMOJI[emoji]); add.id = 'alsoreact';
      add.addEventListener('click', function () { react(m, emoji, true, key, room); });
      row.appendChild(add);
    }
    var c = el('button', 'link', 'Close'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  // ---------------------------------------------------------------- 0.6.0: reactions on events, reminders and grocery items
  // Same six emoji, same press-and-hold menu, same pills and "who reacted" as chat. The Umbrel only sends reactions on
  // items this person can see, and refuses a reaction on anything else.
  var IRX_WORD = { event: 'event', todo: 'to-do', note: 'note', grocery: 'grocery item' };
  var holdUntil = 0;
  function held() { return Date.now() < holdUntil; }   // the click that follows a press-and-hold is ignored
  function findItem(kind, id) {
    var td = load('today', null) || {};
    var lists = kind === 'event' ? [S.events] : kind === 'todo' ? [S.todos, S.doneTodos, td.todos_due, td.reminders_due] : kind === 'note' ? [S.notes] : [S.items];
    for (var i = 0; i < lists.length; i++) for (var j = 0; j < (lists[i] || []).length; j++) if (lists[i][j].id === id) return lists[i][j];
    return null;
  }
  function redrawItems() {
    if (S.tab === 'grocery') safely('grocery', drawGrocery);
    if (S.tab === 'calendar') safely('calendar', drawCalendar);
    if (S.tab === 'notes') safely('notes', drawNotes);
    if (S.tab === 'today') safely('today', function () { drawToday(load('today', null)); });
  }
  function reloadItems(kind) {
    (kind === 'event' ? loadEvents() : kind === 'todo' ? loadTodos() : kind === 'note' ? loadNotes() : loadGrocery()).catch(function () {});
  }
  function itemPills(box, kind, it, title) {
    var rx = it.rx; if (!rx) return;
    var pills = el('div', 'reacts itemrx');
    REACTS.forEach(function (x) {
      var who = rx[x[0]]; if (!who || !who.length) return;
      var pb = el('button', 'pill' + (S.me && who.indexOf(S.me.id) >= 0 ? ' on' : ''), x[1] + ' ' + who.length); pb.type = 'button';
      pb.setAttribute('data-react', x[0]); pb.setAttribute('aria-label', x[1] + ' from ' + who.map(nameOf).join(', '));
      pb.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); itemWho(kind, it.id, x[0], title); });
      pills.appendChild(pb);
    });
    if (pills.childNodes.length) box.appendChild(pills);
  }
  // ---------------------------------------------------------------- 0.16.0: read receipts across all categories
  var itemSeenSent = {}, itemSeenQueue = [], itemSeenTimer = null, itemSeenObs = null;
  function itemCreatorId(kind, it) { return kind === 'grocery' ? it.added_by_id : it.created_by; }
  function itemAllowedOthers(kind, it) {
    var creator = itemCreatorId(kind, it);
    var members = S.members || [];
    if (kind !== 'grocery' && it.visible_to && it.visible_to.length) {
      return members.filter(function (u) { return u.id !== creator && it.visible_to.indexOf(u.id) >= 0; });
    }
    if (kind === 'todo' && it.scope === 'personal' && !it.visible_to) return [];
    return members.filter(function (u) { return u.id !== creator; });
  }
  function itemSeenSheet(kind, it, title) {
    var p = $('panel'); p.textContent = '';
    var seen = it.seen_by || [];
    p.appendChild(el('h2', null, 'Seen by'));
    p.appendChild(el('p', 'quote', title.length > 80 ? title.slice(0, 80) + '\u2026' : title));
    seen.forEach(function (x) { p.appendChild(el('p', 'seenrow', nameOf(x[0]) + ' \u00b7 ' + etTime(x[1]))); });
    var others = itemAllowedOthers(kind, it), got = {};
    seen.forEach(function (x) { got[x[0]] = 1; });
    var not = others.filter(function (o) { return !got[o.id]; });
    if (not.length) p.appendChild(el('p', 'small', 'Not yet: ' + not.map(function (o) { return o.name; }).join(', ') + '. (Someone who turned off read receipts never shows as seen.)'));
    var row = el('div', 'row');
    var c = el('button', 'link', 'Close'); c.type = 'button'; c.addEventListener('click', closeSheet); row.appendChild(c);
    p.appendChild(row);
    $('sheet').classList.remove('hidden');
  }
  function itemSeenUI(box, kind, it, title) {
    var seen = it.seen_by;
    if (!seen || !seen.length) return;
    var others = itemAllowedOthers(kind, it), ids = seen.map(function (x) { return x[0]; });
    var all = others.length > 1 && others.every(function (o) { return ids.indexOf(o.id) >= 0; });
    var btn = el('button', 'itemseen'); btn.type = 'button';
    btn.setAttribute('data-seen-badge', kind + ':' + it.id);
    ids.slice(0, 4).forEach(function (uid) {
      var nm = nameOf(uid);
      var av = el('span', 'seenav', nm.charAt(0).toUpperCase()); av.setAttribute('aria-hidden', 'true');
      btn.appendChild(av);
    });
    btn.appendChild(el('span', null, all ? 'Seen by everyone' : 'Seen by ' + ids.map(nameOf).join(', ')));
    btn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); itemSeenSheet(kind, it, title); });
    box.appendChild(btn);
  }
  function flushItemSeen() {
    itemSeenTimer = null;
    if (!itemSeenQueue.length || document.hidden || !S.me || S.chatPrefs.receipts === false) return;
    var batch = itemSeenQueue.splice(0, 50);
    api('POST', '/api/item/seen', { items: batch }).then(function (r) {
      if (r.ok && r.data && r.data.recorded) return;
      if (!(r.data && r.data.off)) {
        batch.forEach(function (x) { delete itemSeenSent[x.kind + '|' + x.id]; });
      }
    }, function () {
      batch.forEach(function (x) { delete itemSeenSent[x.kind + '|' + x.id]; });
    });
  }
  function queueItemSeen(kind, id) {
    if (!S.me || document.hidden || S.chatPrefs.receipts === false) return;
    var k = kind + '|' + id;
    if (itemSeenSent[k]) return;
    itemSeenSent[k] = true;
    itemSeenQueue.push({ kind: kind, id: id });
    if (!itemSeenTimer) itemSeenTimer = setTimeout(flushItemSeen, 350);
  }
  function getSeenObserver() {
    if (itemSeenObs || typeof IntersectionObserver === 'undefined') return itemSeenObs;
    itemSeenObs = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        if (!en.isIntersecting) return;
        var el2 = en.target, k = el2.getAttribute('data-seen-kind'), id = el2.getAttribute('data-seen-id');
        if (k && id) { queueItemSeen(k, id); itemSeenObs.unobserve(el2); }
      });
    }, { threshold: 0.15 });
    return itemSeenObs;
  }
  function trackItemSeen(rowEl, kind, it) {
    if (!S.me || !it || !it.id || it.pending) return;
    var creator = itemCreatorId(kind, it);
    if (creator === S.me.id) return;
    if ((it.seen_by || []).some(function (x) { return x[0] === S.me.id; })) return;
    if (itemSeenSent[kind + '|' + it.id]) return;
    rowEl.setAttribute('data-seen-kind', kind);
    rowEl.setAttribute('data-seen-id', it.id);
    var obs = getSeenObserver();
    if (obs) obs.observe(rowEl);
    else queueItemSeen(kind, it.id);
  }

  function itemReactUI(rowEl, kind, it, title) {   // grocery rows are <label>s: pills go at the end of the row
    itemPills(rowEl, kind, it, title);
    holdToReact(rowEl, kind, it, title);
  }
  function holdToReact(node, kind, it, title) {
    var timer = null, x0 = 0, y0 = 0;
    node.addEventListener('touchstart', function (e) {
      if (e.target && e.target.closest && e.target.closest('button, a, input:not([type=checkbox]), textarea, select')) return;
      var t = e.touches && e.touches[0]; x0 = t ? t.clientX : 0; y0 = t ? t.clientY : 0;
      timer = setTimeout(function () { timer = null; holdUntil = Date.now() + 800; itemSheet(kind, it.id, title); }, 550);
    }, { passive: true });
    node.addEventListener('touchmove', function (e) {
      var t = e.touches && e.touches[0];
      if (timer && t && (Math.abs(t.clientX - x0) > 10 || Math.abs(t.clientY - y0) > 10)) { clearTimeout(timer); timer = null; }
    }, { passive: true });
    ['touchend', 'touchcancel'].forEach(function (ev) {
      node.addEventListener(ev, function () {
        if (timer) { clearTimeout(timer); timer = null; }
        if (held()) setTimeout(function () { holdUntil = 0; }, 400);
      }, { passive: true });
    });
    node.addEventListener('click', function (e) {   // don't tick a box or open a form because of the press-and-hold
      if (held()) { e.preventDefault(); e.stopPropagation(); holdUntil = 0; }
    }, true);
    node.addEventListener('contextmenu', function (e) {
      if (e.target && e.target.closest && e.target.closest('input:not([type=checkbox]), textarea, select')) return;
      e.preventDefault(); holdUntil = Date.now() + 800; itemSheet(kind, it.id, title);
    });
  }
  function itemSheet(kind, id, title) {
    var it = findItem(kind, id) || { id: id }, rx = it.rx || {};
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('p', 'quote', title.length > 80 ? title.slice(0, 80) + '\u2026' : title));
    var rrow = el('div', 'reactrow'); rrow.id = 'itemreacts';
    REACTS.forEach(function (x) {
      var on = !!(S.me && rx[x[0]] && rx[x[0]].indexOf(S.me.id) >= 0);
      var b = el('button', 'emoji' + (on ? ' on' : ''), x[1]); b.type = 'button'; b.id = 'react-' + x[0];
      b.setAttribute('aria-label', (on ? 'Remove ' : 'React ') + x[1]);
      b.addEventListener('click', function () { itemReact(kind, id, x[0], !on); });
      rrow.appendChild(b);
    });
    p.appendChild(rrow);
    p.appendChild(el('p', 'small', 'Tap an emoji to react to this ' + IRX_WORD[kind] + '. Tap it again to take it back.'));
    if (kind === 'grocery' && findItem(kind, id)) {   // 0.17.0
      var ge = el('button', 'primary', 'Edit'); ge.id = 'geditfromsheet'; ge.type = 'button';
      ge.addEventListener('click', function () { groceryEditSheet(id); });
      p.appendChild(el('p')).appendChild(ge);
    }
    var c = el('button', 'link', 'Close'); c.addEventListener('click', closeSheet); p.appendChild(el('p')).appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  function itemReact(kind, id, emoji, on) {
    var it = findItem(kind, id);
    var me = S.me && S.me.id, before = null;
    if (it) {
      it.rx = it.rx || {};
      var lst = it.rx[emoji] || (it.rx[emoji] = []);
      before = lst.slice();
      if (on && lst.indexOf(me) < 0) lst.push(me);
      if (!on) it.rx[emoji] = lst.filter(function (x) { return x !== me; });
    }
    closeSheet(); redrawItems();
    function undo() { if (it && before) { it.rx[emoji] = before; redrawItems(); } }
    api('POST', '/api/react', { kind: kind, id: id, emoji: emoji, on: on }).then(function (r) {
      if (!r.ok) { undo(); banner(words(r.data.error), true); return; }
      reloadItems(kind);
      if (S.tab === 'today') loadToday().catch(function () {});
    }, function () { undo(); banner('Reacting needs a connection.', true); });
  }
  function itemWho(kind, id, emoji, title) {
    var it = findItem(kind, id) || {}, rx = it.rx || {};
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Reactions'));
    p.appendChild(el('p', 'quote small', title));
    REACTS.forEach(function (x) {
      var who = rx[x[0]]; if (!who || !who.length) return;
      p.appendChild(el('p', 'whoreact' + (x[0] === emoji ? ' on' : ''), x[1] + '  ' + who.map(nameOf).join(', ')));
    });
    var row2 = el('div', 'row'); p.appendChild(row2);
    if (S.me && rx[emoji] && rx[emoji].indexOf(S.me.id) >= 0) {
      var rm = el('button', null, 'Remove my ' + REMOJI[emoji]); rm.id = 'unreact';
      rm.addEventListener('click', function () { itemReact(kind, id, emoji, false); });
      row2.appendChild(rm);
    } else if (S.me) {
      var add = el('button', null, 'Add ' + REMOJI[emoji]); add.id = 'alsoreact';
      add.addEventListener('click', function () { itemReact(kind, id, emoji, true); });
      row2.appendChild(add);
    }
    var c = el('button', 'link', 'Close'); c.addEventListener('click', closeSheet); row2.appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  // ---------------------------------------------------------------- 0.5.0: read receipts
  function seenSheet(m) {
    var seen = ((rxOf(chatKey()).receipts || {})[m.id] || []);
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Seen by'));
    seen.forEach(function (x) { p.appendChild(el('p', 'seenrow', nameOf(x[0]) + ' \u00b7 ' + etTime(x[1]))); });
    var others = chatOthers(m.user_id), ids = seen.map(function (x) { return x[0]; });
    var not = others.filter(function (o) { return ids.indexOf(o.id) < 0; });
    if (not.length) p.appendChild(el('p', 'small', 'Not yet: ' + not.map(function (o) { return o.name; }).join(', ') + '. (Someone who turned off read receipts never shows as seen.)'));
    var c = el('button', 'link', 'Close'); c.addEventListener('click', closeSheet); p.appendChild(el('p')).appendChild(c);
    $('sheet').classList.remove('hidden');
  }
  // "Seen" counts only while this chat is open and on screen: Chat tab, this chat picked, app in front, nothing covering it
  var seenSent = {}, seenRetry = null;
  function markSeen() {
    if (S.tab !== 'chat' || document.hidden || !S.me || S.chatPrefs.receipts === false || !$('sheet').classList.contains('hidden')) return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    var key = chatKey(), room = S.room, cur = curList(), last = null;
    var top = 0;
    for (var i = cur.length - 1; i >= 0; i--) { if (!cur[i].sys && cur[i].seq && cur[i].user_id !== S.me.id && cur[i].seq > top) top = cur[i].seq; }
    if (!top || (seenSent[key] || 0) >= top) return;
    var seq = top; seenSent[key] = seq;
    api('POST', '/api/chat/seen', room ? { room: room, seq: seq } : { seq: seq }).then(function (r) {
      if (r.ok && r.data.recorded) return;
      if (seenSent[key] === seq) seenSent[key] = 0;
      if (!(r.data && r.data.off) && !seenRetry) seenRetry = setTimeout(function () { seenRetry = null; markSeen(); }, 3000);
    }, function () { if (seenSent[key] === seq) seenSent[key] = 0; });
  }
  // ---------------------------------------------------------------- 0.5.0: copy and paste
  function copyText(t) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(t).catch(function () { return copyOld(t); });
    }
    return copyOld(t);
  }
  function copyOld(t) {
    return new Promise(function (ok, bad) {
      var ta = el('textarea'); ta.value = t; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.top = '-1000px';
      document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, t.length);
      var done = false; try { done = document.execCommand('copy'); } catch (e) { done = false; }
      document.body.removeChild(ta);
      done ? ok() : bad(new Error('copy'));
    });
  }
  var GIF_MAX = 10000000, GIF_BIG = 'That GIF is too big (10 MB at most).';
  function isGifFile(f) { if (!f) return false; if (f.__gifBytes === true || f.__gifBytes === false) return f.__gifBytes; return f.type === 'image/gif' || /\.gif$/i.test(f.name || ''); }   // 0.18.1: the bytes decide when they were checked
  function asGif(f) { return f.type === 'image/gif' ? f : new Blob([f], { type: 'image/gif' }); }
  // 0.18.1: read the first 6 bytes. "GIF87a"/"GIF89a" means a real GIF even if the phone renamed it or left the type empty.
  // 0.18.1: after choosing a GIF on finger-up the sheet closes, so the click that follows would land on
  // whatever is underneath (for example the GIF button, which would open the sheet again). Ignore that one click.
  var swallowClicksUntil = 0;
  function swallowNextClick() { swallowClicksUntil = Date.now() + 500; }
  document.addEventListener('click', function (e) {
    if (Date.now() < swallowClicksUntil) { swallowClicksUntil = 0; e.stopPropagation(); e.preventDefault(); }
  }, true);
  function sniffGif(f) {
    if (!f || !f.slice) return Promise.resolve(isGifFile(f));
    var part = f.slice(0, 6);
    var buf = part.arrayBuffer ? part.arrayBuffer() : new Promise(function (ok, bad) { var fr = new FileReader(); fr.onload = function () { ok(fr.result); }; fr.onerror = bad; fr.readAsArrayBuffer(part); });
    return buf.then(function (b) {
      var u = new Uint8Array(b), h = '';
      for (var i = 0; i < u.length; i++) h += String.fromCharCode(u[i]);
      var g = h === 'GIF87a' || h === 'GIF89a';
      try { f.__gifBytes = g; } catch (e) { /* ignore */ }
      return g;
    }, function () { return isGifFile(f); });
  }
  var GIF_TURNED = 'That file isn\u2019t a GIF any more (the phone may have turned it into a still picture). Pick the GIF from Files, or press and hold a GIF in a chat and choose \u201cSave to family GIFs\u201d.';
  // Pasting text is left completely to the phone (the normal Paste menu). Only a pasted picture or GIF is caught here:
  // it is shown above the message box first, and goes when you tap Send (with any text you typed).
  $('text').addEventListener('paste', function (e) {
    var cd = e.clipboardData; if (!cd) return;
    var file = null;
    for (var i = 0; cd.items && i < cd.items.length; i++) {
      var it = cd.items[i];
      if (it.kind === 'file' && /^image\//.test(it.type)) { file = it.getAsFile(); break; }
    }
    if (!file && cd.files && cd.files.length && /^image\//.test(cd.files[0].type)) file = cd.files[0];
    if (!file) return;   // plain text: let it paste normally
    e.preventDefault();
    if (!S.online) { banner('Pictures need a connection. Text messages still work offline.'); return; }
    addToTray([{ file: file }]);
  });

  // ---------------------------------------------------------------- 0.14.0: preview tray before sending pictures and GIFs
  // Picked pictures (one or several), pasted pictures, GIFs from the phone and GIFs from the family collection wait in a
  // tray above the message box. Each can be removed, and the text in the message box becomes the caption of the first one.
  // Nothing is sent until Send is tapped. Sending uses the same uploads as before (/api/images and /api/gifs/send).
  var TRAY_MAX = 10;
  function traySync() { S.attach = S.tray.length ? S.tray : null; }
  function clearTray() {
    S.tray.forEach(function (it) { if (it.url && it.file) URL.revokeObjectURL(it.url); });
    S.tray = []; S.trayRoom = null; traySync(); drawTray();
  }
  function addToTray(items) {
    // 0.18.1: look at the file's bytes first, so a GIF the phone labelled as a photo still stays a GIF.
    var need = items.filter(function (it) { return it.file && it.file.__gifBytes === undefined && it.file.slice; });
    if (need.length) {
      Promise.all(need.map(function (it) { return sniffGif(it.file); })).then(function () { addToTray(items); });
      return;
    }
    addToTrayNow(items);
  }
  function addToTrayNow(items) {
    if (S.traySending) { banner('Still sending the last pictures\u2026'); return; }
    if (S.tray.length && S.trayRoom !== S.room) clearTray();   // a tray belongs to the chat it was started in
    var left = 0;
    items.forEach(function (it) {
      if (S.tray.length >= TRAY_MAX) { left++; return; }
      if (it.file) {
        if (!/^image\//.test(it.file.type || '') && !isGifFile(it.file)) { banner('Only pictures and GIFs can be sent here.', true); return; }
        if (isGifFile(it.file) && it.file.size > GIF_MAX) { banner(GIF_BIG, true); return; }
        S.tray.push({ key: uid('t-'), file: it.file, gif: isGifFile(it.file), url: URL.createObjectURL(it.file) });
      } else if (it.gif) {
        S.tray.push({ key: uid('t-'), gif: true, gifId: it.gif, url: it.url, label: it.label || '' });
      }
    });
    S.trayRoom = S.room; traySync(); drawTray();
    if (left) banner('You can send up to ' + TRAY_MAX + ' pictures at a time, so ' + left + ' ' + (left > 1 ? 'were' : 'was') + ' left out.', true);
  }
  function drawTray() {
    var tray = $('attach'); tray.textContent = '';
    tray.classList.toggle('hidden', !S.tray.length);
    if (!S.tray.length) return;
    var n = S.tray.length;
    var head = el('p', 'small trayhead', n + (n === 1 ? ' item' : ' items') + ' ready. Add a caption below if you like, then tap Send.');
    head.id = 'trayhead'; tray.appendChild(head);
    var row = el('div', 'trayitems'); row.id = 'trayitems'; tray.appendChild(row);
    S.tray.forEach(function (it, idx) {
      var cell = el('div', 'trayitem'); cell.setAttribute('data-tray', it.key);
      var im = el('img'); im.src = it.url; im.alt = (it.gif ? 'GIF' : 'Picture') + ' ' + (idx + 1) + ' ready to send';
      if (idx === 0) im.id = 'attachimg';
      cell.appendChild(im);
      var x = el('button', 'trayx'); x.type = 'button'; x.setAttribute('aria-label', 'Remove ' + (it.gif ? 'GIF' : 'picture') + ' ' + (idx + 1));
      if (idx === 0) x.id = 'attachx';
      var xs = el('span', null, '\u00d7'); xs.setAttribute('aria-hidden', 'true'); x.appendChild(xs);
      x.addEventListener('click', function () {
        if (S.traySending) return;
        var k = S.tray.indexOf(it);
        if (k >= 0) { if (it.url && it.file) URL.revokeObjectURL(it.url); S.tray.splice(k, 1); }
        if (!S.tray.length) S.trayRoom = null;
        traySync(); drawTray();
      });
      cell.appendChild(x);
      if (it.gif) cell.appendChild(el('span', 'small', 'GIF'));
      row.appendChild(cell);
    });
    if (n > 1) {
      var c = el('button', 'link trayclear', 'Remove all'); c.type = 'button'; c.id = 'trayclear';
      c.addEventListener('click', function () { if (!S.traySending) clearTray(); });
      tray.appendChild(c);
    }
  }
  function setAttachment(file) { if (!file) clearTray(); else addToTray([{ file: file }]); }   // kept for the older callers
  function uploadTrayItem(it) {
    if (it.gifId) return Promise.resolve({ gifId: it.gifId });
    if (it.gif) return Promise.resolve(asGif(it.file)).then(function (blob) { return api('POST', '/api/images', null, blob); }).then(function (r) {
      if (!r.ok) throw new Error(r.status === 413 ? GIF_BIG : words(r.data.error));
      return { image_id: r.data.image_id };
    });
    return shrink(it.file, 1600, 0.82).then(function (blob) { return blob.size > 1400000 ? shrink(it.file, 1200, 0.7) : blob; })
      .then(function (blob) { return api('POST', '/api/images', null, blob); }).then(function (r) {
        if (!r.ok) throw new Error(words(r.data.error));
        return { image_id: r.data.image_id };
      });
  }
  function sendTray() {
    if (S.traySending || !S.tray.length) return;
    if (!S.online) { banner('Pictures need a connection. Text messages still work offline.'); return; }
    var room = S.trayRoom, caption = $('text').value.trim(), items = S.tray.slice(), total = items.length, sent = 0;
    S.traySending = true;
    function fail(msg) {
      S.traySending = false;
      banner((sent ? sent + ' of ' + total + ' sent. ' : '') + (msg || 'A picture couldn\u2019t be sent.') + ' The rest are still here; tap Send to try again.', true);
      drawTray();
    }
    function step() {
      if (!items.length) {
        S.traySending = false;
        clearTray(); $('text').value = ''; banner('');
        (room ? loadRoom(room) : loadChat()).then(function () { drawChat(); scrollChat(); }).catch(function () {});
        return;
      }
      var it = items[0];
      banner(total > 1 ? 'Sending ' + (sent + 1) + ' of ' + total + '\u2026' : (it.gif ? 'Sending the GIF\u2026' : 'Sending the picture\u2026'));
      uploadTrayItem(it).then(function (up) {
        var body = sent === 0 ? caption : '';
        if (up.gifId) {
          var p = { gif: up.gifId, id: uid('m-') };
          if (room) p.room = room;
          if (body) p.body = body;
          return api('POST', '/api/gifs/send', p).then(function (r) {
            if (!r.ok) throw new Error(r.data && r.data.error === 'gif-gone' ? 'That GIF is no longer in the family collection.' : words(r.data.error));
          });
        }
        var q = { id: uid('m-'), body: body, image_id: up.image_id };
        if (room) q.room = room;
        return api('POST', room ? '/api/rooms/msgs' : '/api/chat', q).then(function (r) {
          if (!r.ok) throw new Error(words(r.data.error));
        });
      }).then(function () {
        items.shift(); sent++;
        var k = S.tray.indexOf(it);
        if (k >= 0) { if (it.url && it.file) URL.revokeObjectURL(it.url); S.tray.splice(k, 1); }
        traySync();
        if (sent === 1) $('text').value = '';   // the caption went with the first one
        step();
      }, function (e) { fail(e && e.message && e.message !== 'Failed to fetch' ? e.message : 'A picture couldn\u2019t be sent (no connection?).'); });
    }
    step();
  }
  function sendAttachment() { sendTray(); }
  // ---------------------------------------------------------------- 0.5.0: the family GIF collection (kept only on the Umbrel)
  function loadGifs() {
    return api('GET', '/api/gifs').then(function (r) { if (r.ok) S.gifs = r.data.gifs || []; return S.gifs; });
  }
  $('gifbtn').addEventListener('click', function () { gifSheet(); });
  function gifSheet() {
    var key = chatKey(), room = S.room;
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Family GIFs'));
    p.appendChild(el('p', 'small', 'Kept only on your Umbrel, for the family. Tap one to put it in the preview tray' + (room ? ' for this private chat.' : ' for the family chat.') + ' It is sent when you tap Send.' + ' Nothing is searched on the internet.'));
    var q = inp('search'); q.id = 'gifq'; q.placeholder = 'Filter by label'; q.setAttribute('autocomplete', 'off'); p.appendChild(q);
    var grid = el('div', 'gifgrid'); grid.id = 'gifgrid'; p.appendChild(grid);
    var msg = el('p', 'small'); p.appendChild(msg);
    var addRow = el('div', 'row'); p.appendChild(addRow);
    var addb = el('button', null, '+ Add a GIF from this phone'); addb.id = 'gifaddbtn'; addb.type = 'button'; addRow.appendChild(addb);
    var pick = inp('file'); pick.accept = 'image/*,.gif'; pick.className = 'hidden'; pick.id = 'giffile'; addRow.appendChild(pick);   // 0.18.1
    var form = el('div', 'gifadd hidden'); p.appendChild(form);
    var c = el('button', 'link', 'Close'); c.addEventListener('click', closeSheet); p.appendChild(el('p')).appendChild(c);
    var drawnSig = null;
    function draw() {
      var f = q.value.trim().toLowerCase();
      var sig = f + '|' + JSON.stringify(S.gifs.map(function (g) { return [g.id, g.image, g.label, g.can_remove]; }));
      if (sig === drawnSig && grid.childNodes.length) return;   // 0.18.1: same GIFs, keep the same buttons
      drawnSig = sig;
      grid.textContent = '';
      var list = S.gifs.filter(function (g) { return !f || (g.label || '').toLowerCase().indexOf(f) >= 0; });
      if (!S.gifs.length) grid.appendChild(el('p', 'small', 'No family GIFs yet. Add one from your phone, or press and hold a GIF in the chat and pick \u201cSave to family GIFs\u201d.'));
      else if (!list.length) grid.appendChild(el('p', 'small', 'No GIF has that label.'));
      list.forEach(function (g) {
        var t = el('div', 'giftile');
        var b = el('button', 'gifpick'); b.type = 'button'; b.setAttribute('data-gif', g.id); b.setAttribute('aria-label', 'Choose ' + (g.label || 'this GIF'));
        var im = el('img'); im.src = g.image; im.alt = g.label || 'GIF'; im.loading = 'lazy'; b.appendChild(im); t.appendChild(b);
        t.appendChild(el('span', 'small', g.label || '\u00a0'));
        var chooseGif = function () {
          // 0.14.0: the GIF waits in the preview tray; it is sent when you tap Send.
          addToTray([{ gif: g.id, url: g.image, label: g.label || '' }]);
          closeSheet();
          banner('GIF ready. Add a caption if you like, then tap Send.');
        };
        // 0.18.1: act on pointerup (a real tap that didn't scroll). The click that may follow is ignored.
        var downAt = null, handledAt = 0;
        b.addEventListener('pointerdown', function (e) { downAt = { x: e.clientX, y: e.clientY }; });
        b.addEventListener('pointerup', function (e) {
          if (!downAt) return;
          var dx = Math.abs(e.clientX - downAt.x), dy = Math.abs(e.clientY - downAt.y); downAt = null;
          if (dx > 12 || dy > 12) return;   // a scroll, not a tap
          handledAt = Date.now();
          swallowNextClick();
          chooseGif();
        });
        b.addEventListener('pointercancel', function () { downAt = null; });
        b.addEventListener('click', function (e) {
          if (Date.now() - handledAt < 800) return;
          chooseGif();
        });
        if (g.can_remove) {
          var x = el('button', 'link gifx', 'Remove'); x.type = 'button'; x.setAttribute('data-remove', g.id);
          x.addEventListener('click', function () {
            if (!confirm('Remove this GIF from the family collection? It is erased from the Umbrel. GIFs already sent in chats stay.')) return;
            api('POST', '/api/gifs/remove', { id: g.id }).then(function (r) {
              if (!r.ok) { msg.textContent = words(r.data.error); return; }
              loadGifs().then(draw);
            }, function () { msg.textContent = 'That needs a connection.'; });
          });
          t.appendChild(x);
        }
        grid.appendChild(t);
      });
    }
    q.addEventListener('input', draw);
    addb.addEventListener('click', function () { if (!S.online) { msg.textContent = 'That needs a connection.'; return; } pick.click(); });
    pick.addEventListener('change', function () {
      var f = pick.files && pick.files[0]; pick.value = '';
      if (!f) return;
      if (f.size > GIF_MAX) { msg.textContent = GIF_BIG; return; }
      sniffGif(f).then(function (g) {
        if (!g) { msg.textContent = GIF_TURNED; return; }
        labelForm(form, f, null);
      });
    });
    draw();
    loadGifs().then(draw, function () { msg.textContent = S.gifs.length ? '' : 'The GIFs need a connection.'; });
    $('sheet').classList.remove('hidden');
    function labelForm(box, file) {
      box.textContent = ''; box.classList.remove('hidden');
      var u = URL.createObjectURL(file), im = el('img'); im.src = u; im.alt = 'GIF to add'; box.appendChild(im);
      var l = inp('text', '', 40); l.id = 'giflabel'; l.placeholder = 'Label (optional), e.g. happy dance'; box.appendChild(l);
      var go = el('button', 'primary', 'Add to family GIFs'); go.id = 'gifadd'; go.type = 'button'; box.appendChild(go);
      go.addEventListener('click', function () {
        msg.textContent = 'Adding\u2026';
        api('POST', '/api/gifs/upload?label=' + encodeURIComponent(l.value.trim()), null, asGif(file)).then(function (r) {
          if (!r.ok) { msg.textContent = r.status === 413 ? GIF_BIG : words(r.data.error); return; }
          URL.revokeObjectURL(u); box.classList.add('hidden'); box.textContent = ''; msg.textContent = 'Added.';
          loadGifs().then(draw);
        }, function () { msg.textContent = 'That needs a connection.'; });
      });
    }
  }
  function saveGifForm(m, key, room) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, 'Save to family GIFs'));
    p.appendChild(el('p', 'small', 'A copy is kept on the Umbrel in the family GIF collection. Everyone in the family can see and send it' + (room ? ' (even though it came from a private chat)' : '') + '.'));
    var l = inp('text', '', 40); l.id = 'savegiflabel'; l.placeholder = 'Label (optional), e.g. happy dance'; p.appendChild(l);
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var go = el('button', 'primary', 'Save'); go.id = 'savegifgo'; row.appendChild(go);
    go.addEventListener('click', function () {
      api('POST', '/api/gifs/save', room ? { id: m.id, room: room, label: l.value.trim() } : { id: m.id, label: l.value.trim() }).then(function (r) {
        if (!r.ok) { msg.textContent = words(r.data.error); return; }
        closeSheet(); banner('Saved to family GIFs.'); setTimeout(function () { if ($('banner').textContent === 'Saved to family GIFs.') banner(''); }, 2000);
      }, function () { msg.textContent = 'That needs a connection.'; });
    });
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }


  // ---------------------------------------------------------------- 0.18.0: store prices on grocery items
  var STARTER_STORES = ['Walmart', 'Food Lion', 'Aldi', 'Publix', 'Lidl', 'Costco'];
  function money(cents) { return '$' + (cents / 100).toFixed(2); }
  function parseMoney(v) {
    var t = String(v == null ? '' : v).replace(/\s+/g, '');
    if (t.charAt(0) === '$') t = t.slice(1);
    if (!/^(\d{1,4}(\.\d{1,2})?|\.\d{1,2})$/.test(t)) return null;
    var parts = t.split('.'), frac = ((parts[1] || '') + '00').slice(0, 2);
    return (+(parts[0] || 0)) * 100 + (+frac);
  }
  function sortedPrices(list) { return (list || []).slice().sort(function (a, b) { return (a.cents - b.cents) || a.store.toLowerCase().localeCompare(b.store.toLowerCase()); }); }
  function priceLine(list) {
    var ps = sortedPrices(list), low = ps[0].cents;
    var box = el('span', 'gpriceline');
    ps.forEach(function (x, n) {
      if (n) box.appendChild(el('span', 'gsep', ' \u00b7 '));
      var s = el('span', 'gprice' + (x.cents === low ? ' cheap' : ''), x.store + ' ' + money(x.cents));
      if (x.cents === low) s.setAttribute('title', 'Lowest price');
      box.appendChild(s);
    });
    return box;
  }
  function storeTotals(items) {
    var byStore = {}, best = 0, nBest = 0, noPrice = 0;
    items.forEach(function (i) {
      var ps = sortedPrices(i.prices);
      if (!ps.length) { noPrice++; return; }
      best += ps[0].cents; nBest++;
      var seen = {};
      ps.forEach(function (x) { var k = x.store.toLowerCase(); if (seen[k]) return; seen[k] = 1; var b = byStore[k] || (byStore[k] = { store: x.store, sum: 0, n: 0 }); b.sum += x.cents; b.n++; });
    });
    var stores = Object.keys(byStore).map(function (k) { return byStore[k]; }).sort(function (a, b) { return (b.n - a.n) || (a.sum - b.sum); });
    return { stores: stores, best: best, nBest: nBest, noPrice: noPrice };
  }
  function drawStoreTotals(open, items) {
    var t = storeTotals(items);
    if (!t.nBest) return;
    var box = el('div', 'gtotals'); box.id = 'gtotals';
    var top = el('p', 'gtotalbest'); top.appendChild(el('strong', null, 'Cheapest mix: ' + money(t.best)));
    top.appendChild(document.createTextNode(' for ' + t.nBest + (t.nBest === 1 ? ' item' : ' items') + ' with prices' + (t.noPrice ? ' (' + t.noPrice + ' without prices)' : '')));
    box.appendChild(top);
    var line = el('p', 'small gtotalstores');
    t.stores.forEach(function (b, n) {
      if (n) line.appendChild(document.createTextNode(' \u00b7 '));
      line.appendChild(el('span', null, b.store + ' ' + money(b.sum) + (b.n < t.nBest + t.noPrice ? ' (' + b.n + ')' : '')));
    });
    box.appendChild(line);
    open.insertBefore(box, open.firstChild);
  }
  function priceEditor(p, it) {
    var wrap = el('div', 'gprices'); wrap.id = 'gprices'; p.appendChild(wrap);
    var lab = el('p', 'gpriceslab', 'Store prices'); lab.id = 'gpricestitle'; wrap.appendChild(lab);
    var rows = el('div'); rows.id = 'gpricerows'; wrap.appendChild(rows);
    var picks = el('div', 'gpicks'); wrap.appendChild(picks);
    var addb = el('button', 'secondary', '+ Add a store price'); addb.type = 'button'; addb.id = 'gpriceadd'; wrap.appendChild(addb);
    var list = [];
    function knownStores() {
      var out = [], seen = {};
      (S.stores || []).concat(STARTER_STORES).forEach(function (s) { var k = s.toLowerCase(); if (!seen[k]) { seen[k] = 1; out.push(s); } });
      return out;
    }
    function drawPicks() {
      picks.textContent = '';
      var used = {};
      list.forEach(function (r) { used[r.store.value.trim().toLowerCase()] = 1; });
      var ks = knownStores().filter(function (s) { return !used[s.toLowerCase()]; }).slice(0, 8);
      if (!ks.length) return;
      picks.appendChild(el('span', 'small', 'Quick pick: '));
      ks.forEach(function (s) {
        var b = el('button', 'gpick', s); b.type = 'button';
        b.addEventListener('click', function () {
          var empty = list.filter(function (r) { return !r.store.value.trim() && !r.price.value.trim(); })[0];
          var r = empty || addRow('', '');
          r.store.value = s; drawPicks(); r.price.focus();
        });
        picks.appendChild(b);
      });
    }
    function addRow(store, price) {
      var r = el('div', 'gpricerow');
      var st = el('input'); st.type = 'text'; st.maxLength = 30; st.placeholder = 'Store'; st.value = store; st.className = 'gpstore';
      st.setAttribute('aria-label', 'Store'); st.setAttribute('autocomplete', 'off');
      var dl = $('gstorelist');
      if (!dl) { dl = el('datalist'); dl.id = 'gstorelist'; wrap.appendChild(dl); }
      dl.textContent = ''; knownStores().forEach(function (s) { var o = el('option'); o.value = s; dl.appendChild(o); });
      st.setAttribute('list', 'gstorelist');
      var pr = el('input'); pr.type = 'text'; pr.inputMode = 'decimal'; pr.placeholder = '$0.00'; pr.value = price; pr.className = 'gpprice';
      pr.setAttribute('aria-label', 'Price at this store'); pr.setAttribute('autocomplete', 'off');
      var rm = el('button', 'gprm', '\u2715'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove this store price');
      var rec = { el: r, store: st, price: pr };
      rm.addEventListener('click', function () { list = list.filter(function (x) { return x !== rec; }); r.parentNode.removeChild(r); drawPicks(); });
      st.addEventListener('input', drawPicks);
      var clearErr = function () { var e = $('gediterr'); if (e) e.textContent = ''; };
      st.addEventListener('input', clearErr); pr.addEventListener('input', clearErr); rm.addEventListener('click', clearErr);
      r.appendChild(st); r.appendChild(pr); r.appendChild(rm); rows.appendChild(r);
      list.push(rec);
      return rec;
    }
    sortedPrices(it.prices).forEach(function (x) { addRow(x.store, (x.cents / 100).toFixed(2)); });
    addb.addEventListener('click', function () { var r = addRow('', ''); drawPicks(); r.store.focus(); });
    drawPicks();
    var orig = sortedPrices(it.prices).map(function (x) { return x.store.toLowerCase() + '|' + x.cents; }).sort().join(';');
    return {
      read: function (err) {
        var out = [], keys = {};
        for (var n = 0; n < list.length; n++) {
          var st = list[n].store.value.replace(/\s+/g, ' ').trim().slice(0, 30), pv = list[n].price.value.trim();
          if (!st && !pv) continue;
          if (!st) { err.textContent = 'Type the store name for each price.'; list[n].store.focus(); return null; }
          if (keys[st.toLowerCase()]) { err.textContent = 'Each store can only be listed once.'; list[n].store.focus(); return null; }
          var c = parseMoney(pv);
          if (c == null) { err.textContent = pv ? 'Type the price at ' + st + ' in dollars and cents, like 1.50.' : 'Type the price at ' + st + '.'; list[n].price.focus(); return null; }
          keys[st.toLowerCase()] = 1;
          out.push({ store: st, price: (c / 100).toFixed(2), cents: c });
        }
        return out;
      },
      same: function (out) { return out.map(function (x) { return x.store.toLowerCase() + '|' + x.cents; }).sort().join(';') === orig; }
    };
  }

  // ---------------------------------------------------------------- 0.18.0: unread chat badge
  S.unread = load('unread', { chats: {}, total: 0 });
  function unreadOf(key) { return (S.unread && S.unread.chats && S.unread.chats[key]) || 0; }
  function badgeText(n) { return n > 9 ? '9+' : String(n); }
  function setUnread(d) {
    if (!d || !d.chats) return;
    S.unread = { chats: d.chats, total: d.total || 0 }; save('unread', S.unread);
    drawUnreadBadge();
    if (S.tab === 'chat') safely('chat', drawRooms);
  }
  function drawUnreadBadge() {
    var btn = document.querySelector('.tabs button[data-tab="chat"]'); if (!btn) return;
    var n = (S.unread && S.unread.total) || 0;
    var b = btn.querySelector('.tabbadge');
    if (!n) { if (b) btn.removeChild(b); btn.removeAttribute('aria-label'); btn.classList.remove('hasunread'); return; }
    if (!b) { b = el('span', 'tabbadge'); b.setAttribute('aria-hidden', 'true'); btn.appendChild(b); }
    b.textContent = badgeText(n);
    btn.classList.add('hasunread');
    btn.setAttribute('aria-label', 'Chat, ' + n + (n === 1 ? ' unread message' : ' unread messages'));
    try {
      if (navigator.setAppBadge) navigator.setAppBadge(n).catch(function () {});
    } catch (e) { /* not supported */ }
  }
  function clearAppBadgeIfNone() {
    try { if (!((S.unread && S.unread.total) || 0) && navigator.clearAppBadge) navigator.clearAppBadge().catch(function () {}); } catch (e) { /* ignore */ }
  }
  function loadUnread() {
    return api('GET', '/api/chat/unread').then(function (r) { if (r.ok) { setUnread(r.data); clearAppBadgeIfNone(); } }, function () {});
  }
  var readBusy = false;
  function chatOnScreen() {
    return S.tab === 'chat' && !document.hidden && S.me && $('sheet').classList.contains('hidden') && (!document.visibilityState || document.visibilityState === 'visible');
  }
  // The open chat counts as read while it is on screen, whether or not "Send read receipts" is on (this is private to you).
  function markRead() {
    if (!chatOnScreen()) return;
    var key = chatKey(), top = 0;
    curList().forEach(function (m) { if (m.seq && m.seq > top) top = m.seq; });
    if (!unreadOf(key) || readBusy || !top) return;   // only up to the newest message actually loaded on this phone
    readBusy = true;
    api('POST', '/api/chat/read', S.room ? { room: S.room, seq: top } : { seq: top }).then(function (r) {
      readBusy = false;
      if (r.ok) { setUnread(r.data); clearAppBadgeIfNone(); }
    }, function () { readBusy = false; });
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
    drawStoreTotals(open, o.filter(function (i) { return !i.pending; }));   // 0.18.0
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
    if (i.prices && i.prices.length) r.appendChild(priceLine(i.prices));   // 0.18.0
    if (i.added_by && !i.checked) r.appendChild(el('span', 'small', i.added_by));
    if (i.checked && i.checked_by) r.appendChild(el('span', 'small', i.checked_by));
    if (!i.pending) {
      var eb = el('button', 'gedit', 'Edit'); eb.type = 'button';   // 0.17.0: edit this grocery item
      eb.setAttribute('aria-label', 'Edit ' + i.text); eb.setAttribute('data-gid', i.id);
      eb.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); if (held()) return; groceryEditSheet(i.id); });
      r.appendChild(eb);
    }
    if (!i.pending) { itemReactUI(r, 'grocery', i, i.text); itemSeenUI(r, 'grocery', i, i.text); trackItemSeen(r, 'grocery', i); }
    return r;
  }
  // 0.17.0: edit a grocery item's name. Save sends it to the Umbrel; everyone else sees it on their next live refresh.
  function groceryEditSheet(id) {
    var it = (S.items || []).filter(function (x) { return x.id === id; })[0];
    if (!it) { banner('That item is no longer on the list.', true); return; }
    var p = $('panel'); p.textContent = '';
    var h = el('h2', null, 'Edit grocery item'); h.id = 'gedittitle'; p.appendChild(h);
    var ta = el('textarea'); ta.id = 'gedittext'; ta.rows = 2; ta.maxLength = 120; ta.value = it.text;
    ta.setAttribute('aria-label', 'Item name'); ta.setAttribute('autocomplete', 'off');
    ta.addEventListener('input', function () { err.textContent = ''; });
    p.appendChild(ta);
    var prices = priceEditor(p, it);   // 0.18.0: store prices
    var err = el('p', 'small'); err.id = 'gediterr'; p.appendChild(err);
    var row2 = el('div', 'row'); p.appendChild(row2);
    var sv = el('button', 'primary', 'Save'); sv.id = 'geditsave'; sv.type = 'button'; row2.appendChild(sv);
    var cl = el('button', 'link', 'Cancel'); cl.id = 'geditcancel'; cl.type = 'button'; cl.addEventListener('click', closeSheet); row2.appendChild(cl);
    sv.addEventListener('click', function () {
      var next = ta.value.replace(/\s+/g, ' ').trim().slice(0, 120);
      if (!next) { err.textContent = 'Type a name first.'; return; }
      var plist = prices.read(err);
      if (!plist) return;
      var nameSame = next === it.text, pricesSame = prices.same(plist);
      if (nameSame && pricesSame) { closeSheet(); return; }
      sv.disabled = true; err.textContent = '';
      var rename = nameSame ? Promise.resolve({ ok: true, data: { text: next } }) : api('POST', '/api/grocery/edit', { id: id, text: next });
      rename.then(function (r) {
        if (!r.ok) { sv.disabled = false; err.textContent = words(r.data.error); if (r.status === 404) loadGrocery(); return; }
        it.text = r.data.text || next; save('items', S.items);
        var savePrices = pricesSame ? Promise.resolve({ ok: true, data: {} }) : api('POST', '/api/grocery/prices', { id: id, prices: plist });
        return savePrices.then(function (r2) {
          sv.disabled = false;
          if (!r2.ok) { err.textContent = words(r2.data.error) || 'The prices could not be saved.'; if (r2.status === 404) loadGrocery(); drawGrocery(); return; }
          closeSheet(); drawGrocery();
          loadGrocery(); loadToday().catch(function () {});
        });
      }, function () { sv.disabled = false; err.textContent = 'Editing needs a connection.'; });
    });
    $('sheet').classList.remove('hidden');
    setTimeout(function () { ta.focus(); try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) { /* ignore */ } }, 30);
  }
  function loadGrocery() {
    return api('GET', '/api/grocery').then(function (r) {
      if (!r.ok) return;
      S.items = r.data.items || []; save('items', S.items);
      S.stores = r.data.stores || [];   // 0.18.0: store names used so far
      if (S.tab === 'grocery') { safely('grocery', drawGrocery); loadStaples(); }
    });
  }
  $('addform').addEventListener('submit', function (e) {
    e.preventDefault();
    var inp = $('additem');
    // "milk, eggs, bread" adds three things
    inp.value.split(/[,\n]/).map(function (s) { return s.trim(); }).filter(Boolean).forEach(function (t) { queue('add', { id: uid('g-'), text: t.slice(0, 120) }); });
    inp.value = ''; drawGrocery();
  });
  // 0.11.0: the grocery box wraps long items onto more lines instead of hiding them off to the side
  (function () {
    var g = $('additem'); if (!g || g.tagName !== 'TEXTAREA') return;
    function fit() { g.style.height = 'auto'; var cs = window.getComputedStyle(g); g.style.height = (g.scrollHeight + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0)) + 'px'; }
    g.addEventListener('input', function () { if (/\n/.test(g.value)) g.value = g.value.replace(/\s*\n\s*/g, ' '); fit(); });
    g.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); var f = $('addform'); if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event('submit', { cancelable: true })); } });
    try {
      var d = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
      Object.defineProperty(g, 'value', { configurable: true, get: function () { return d.get.call(this); }, set: function (v) { d.set.call(this, v); setTimeout(fit, 0); } });
    } catch (e) { /* ignore */ }
    fit();
  })();

  // ---------------------------------------------------------------- Me sheet (sign out, invite)
  function closeSheet() { $('sheet').classList.add('hidden'); setTimeout(markSeen, 0); setTimeout(markRead, 0); }
  $('sheet').addEventListener('click', function (e) { if (e.target === $('sheet')) closeSheet(); });
  $('mebtn').addEventListener('click', function () {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, S.me ? S.me.name : 'Me'));
    p.appendChild(el('p', 'small', S.me && S.me.role === 'admin' ? 'You can invite family members.' : 'Family member'));
    var install = el('div', 'card'); install.appendChild(el('h2', null, 'Put Family on your Home Screen'));
    install.appendChild(el('p', 'small', 'In Safari: tap Share, then Add to Home Screen.'));
    p.appendChild(install);
    if (window.FamThemes) window.FamThemes.mount(p);   // 0.10.0: Me > Look (Classic / Dark / Holiday), saved on this phone
    p.appendChild(chatBox());
    p.appendChild(notifyBox());
    p.appendChild(lockPrivacyBox());   // 0.14.0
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
    var ver = el('p', 'small', 'Family version ' + VERSION); p.appendChild(ver);
    api('GET', '/api/version').then(function (r) {
      if (r.ok && r.data.version && r.data.version !== VERSION) ver.textContent = 'Family version ' + VERSION + ' (the Umbrel has ' + r.data.version + '; reload to match)';
    }, function () {});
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
  // multi-day: "Fri Dec 18 \u2013 Sun Dec 20"; an event that already started says "until Sun Dec 20"
  function whenText(e, today) {
    today = today || todayStr();
    if (e.end_day && e.end_day > e.day) {
      if (e.day < today) return 'Until ' + dayName(e.end_day, today);
      return dayName(e.day, today) + ' \u2013 ' + dayName(e.end_day, today) + (e.start_time ? ', from ' + t12(e.start_time) : '');
    }
    return dayName(e.day, today) + ' \u00b7 ' + timeText(e);
  }
  function lastDay(e) { return e.end_day && e.end_day > e.day ? e.end_day : e.day; }
  function privText(e) { return e.private && e.visible_names ? ' \u00b7 only ' + e.visible_names.join(', ') : ''; }
  // "Who can see it": Everyone (the default) or particular people. You are always included.
  function visPicker(form, current, label, notesMode) {
    var wrap = el('div', 'vis');
    form.appendChild(el('label', 'f', label || 'Who can see it')); form.appendChild(wrap);
    var sel = el('select'); var opts = notesMode ? [['all', 'Everyone'], ['me', 'Just me'], ['some', 'Only people I pick']] : [['all', 'Everyone in the family'], ['some', 'Only people I pick']]; opts.forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; sel.appendChild(x); });
    var onlyMe = !!(notesMode && current && current.length === 1 && S.me && current[0] === S.me.id); sel.value = onlyMe ? 'me' : (current && current.length ? 'some' : 'all'); wrap.appendChild(sel);
    var people = el('div', 'people'); wrap.appendChild(people);
    var boxes = [];
    (S.members || []).forEach(function (m) {
      var mine = S.me && m.id === S.me.id;
      var l = el('label', 'check'), c = inp('checkbox'); c.value = m.id;
      c.checked = mine || !!(current && current.indexOf(m.id) >= 0); if (mine) c.disabled = true;
      boxes.push(c); l.appendChild(c); l.appendChild(el('span', null, mine ? m.name + ' (you)' : m.name)); people.appendChild(l);
    });
    var hint = el('p', 'small', 'Nobody else is told about it, and it won\u2019t show on their Today screen.'); people.appendChild(hint);
    function sync() { people.classList.toggle('hidden', sel.value !== 'some'); } sel.addEventListener('change', sync); sync();
    return { value: function () { if (sel.value === 'me') return S.me ? [S.me.id] : null; return sel.value === 'some' ? boxes.filter(function (c) { return c.checked; }).map(function (c) { return c.value; }) : null; } };
  }

  // 0.11.0: a one-line text field that wraps onto more lines when the text is long, so nothing is hidden off to the side.
  // It is still a text field underneath in behaviour: Return/Enter does not add a line break, and line breaks are removed.
  function wrapField(input, max) {
    var ta = el('textarea');
    ta.rows = 1; ta.className = (input.className ? input.className + ' ' : '') + 'wrapfield';
    if (input.id) ta.id = input.id;
    if (max) ta.maxLength = max;
    if (input.placeholder) ta.placeholder = input.placeholder;
    if (input.required) ta.required = true;
    ta.value = (input.value || '').replace(/\s*\n\s*/g, ' ');
    ta.setAttribute('enterkeyhint', input.getAttribute('enterkeyhint') || 'done');
    ta.setAttribute('autocomplete', 'off');
    function fit() {
      ta.style.height = 'auto';
      var cs = window.getComputedStyle(ta);
      ta.style.height = (ta.scrollHeight + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0)) + 'px';
    }
    ta.addEventListener('input', function () {
      if (/\n/.test(ta.value)) { var a = ta.selectionStart; ta.value = ta.value.replace(/\s*\n\s*/g, ' '); try { ta.setSelectionRange(a - 1, a - 1); } catch (e) {} }
      fit();
    });
    ta.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      if (ta.id === 'additem' && ta.form) { if (ta.form.requestSubmit) ta.form.requestSubmit(); else ta.form.dispatchEvent(new Event('submit', { cancelable: true })); return; }
      ta.blur();
    });
    ta.addEventListener('paste', function () { setTimeout(fit, 0); });
    setTimeout(fit, 0);
    ta.fitWrap = fit;
    return ta;
  }

  function field(form, label, input) { form.appendChild(el('label', 'f', label)); form.appendChild(input); return input; }
  function inp(type, value, max) { var i = el('input'); i.type = type; if (value) i.value = value; if (max) i.maxLength = max; return i; }
  function selectFrom(opts, val) { var s = el('select'); opts.forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; s.appendChild(x); }); if (val != null) s.value = val; return s; }


  // ---------------------------------------------------------------- 0.7.0: several days, ranges and repeats
  // The day picker: one day, several days (Dec 3, 9 and 17), a range (Dec 20 to 24), or any mix. Big buttons for phones.
  function shortDay(k) { var d = pd(k); return DOW[d.getDay()] + ', ' + MON[d.getMonth()].slice(0, 3) + ' ' + d.getDate(); }
  function spanText(s) {
    if (!s[1]) return shortDay(s[0]);
    var a = pd(s[0]), b = pd(s[1]);
    return MON[a.getMonth()].slice(0, 3) + ' ' + a.getDate() + ' \u2013 ' + (a.getMonth() === b.getMonth() ? '' : MON[b.getMonth()].slice(0, 3) + ' ') + b.getDate();
  }
  function daysBetween(a, b) { return Math.round((pd(b) - pd(a)) / 86400000); }
  function datePicker(form, spans, opts) {
    opts = opts || {};
    var cur = (spans || []).filter(function (s) { return s && s[0]; }).map(function (s) { return [s[0], s[1] && s[1] > s[0] ? s[1] : null]; });
    form.appendChild(el('label', 'f', opts.label || 'Day'));
    var wrap = el('div', 'dpick'); form.appendChild(wrap);
    var modes = el('div', 'seg'), mDays = el('button', 'on', opts.single ? 'One day' : 'Pick days'), mRange = el('button', null, 'A range of days');
    mDays.type = 'button'; mRange.type = 'button'; mDays.setAttribute('data-mode', 'days'); mRange.setAttribute('data-mode', 'range');
    modes.appendChild(mDays); modes.appendChild(mRange);
    if (!opts.noRange) wrap.appendChild(modes);
    var hint = el('p', 'small pkhint'); wrap.appendChild(hint);
    var bar = el('div', 'pkbar'), prev = el('button', 'pknav', '\u2039'), name = el('span', 'pkname'), next = el('button', 'pknav', '\u203a');
    prev.type = 'button'; next.type = 'button'; prev.setAttribute('aria-label', 'Previous month'); next.setAttribute('aria-label', 'Next month');
    bar.appendChild(prev); bar.appendChild(name); bar.appendChild(next); wrap.appendChild(bar);
    var grid = el('div', 'pkgrid'); wrap.appendChild(grid);
    var chips = el('div', 'chips'); wrap.appendChild(chips);
    var f0 = cur.length ? pd(cur[0][0]) : pd(todayStr());
    var month = new Date(f0.getFullYear(), f0.getMonth(), 1);
    var range = !!(cur.length === 1 && cur[0][1] && !opts.noRange), pend = null, onchange = opts.onChange || function () {};
    var soft = !!opts.soft;   // a new item: the day it starts with is only a suggestion; the first tap replaces it
    function covers(s, k) { return k >= s[0] && k <= (s[1] || s[0]); }
    function tap(k) {
      if (range) {
        if (!pend) { pend = k; draw(); return; }
        var a = pend < k ? pend : k, b = pend < k ? k : pend; pend = null;
        if (opts.single || soft) cur = [];
        soft = false;
        cur = cur.filter(function (s) { return (s[1] || s[0]) < a || s[0] > b; });   // a new range takes in the days it covers
        cur.push([a, b > a ? b : null]);
      } else if (opts.single || soft) {
        soft = false;
        cur = [[k, null]];
      } else {
        var hit = cur.filter(function (s) { return covers(s, k); });
        if (hit.length) cur = cur.filter(function (s) { return hit.indexOf(s) < 0; });
        else cur.push([k, null]);
      }
      cur.sort(function (x, y) { return x[0] < y[0] ? -1 : 1; });
      draw(); onchange();
    }
    function draw() {
      mDays.classList.toggle('on', !range); mRange.classList.toggle('on', range);
      hint.textContent = range ? (pend ? 'Now tap the last day.' : 'Tap the first day, then the last day.')
        : opts.single ? 'Tap a day.' : soft ? 'Tap a day. Then tap more days to add them.' : 'Tap each day you want (tap again to take it off).';
      name.textContent = MON[month.getMonth()] + ' ' + month.getFullYear();
      grid.textContent = '';
      DOW.forEach(function (d) { grid.appendChild(el('div', 'dow', d.charAt(0))); });
      var start = new Date(month.getFullYear(), month.getMonth(), 1 - month.getDay()), today = todayStr();
      for (var i = 0; i < 42; i++) {
        var d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), k = ds(d);
        if (i >= 35 && d.getMonth() !== month.getMonth()) break;
        var on = cur.filter(function (s) { return covers(s, k); })[0];
        var b = el('button', 'pk' + (d.getMonth() !== month.getMonth() ? ' other' : '') + (k === today ? ' today' : '') +
          (on ? (on[1] ? ' rng' + (k === on[0] ? ' rs' : '') + (k === on[1] ? ' re' : '') : ' on') : '') + (k === pend ? ' pend' : ''), String(d.getDate()));
        b.type = 'button'; b.setAttribute('data-day', k); b.setAttribute('aria-pressed', on ? 'true' : 'false'); b.setAttribute('aria-label', shortDay(k));
        (function (kk) { b.addEventListener('click', function () { tap(kk); }); })(k);
        grid.appendChild(b);
      }
      chips.textContent = '';
      cur.forEach(function (s) {
        var c = el('span', 'chip', spanText(s));
        if (!opts.single) {
          var x = el('button', 'chipx', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Take off ' + spanText(s));
          x.addEventListener('click', function () { soft = false; cur = cur.filter(function (y) { return y !== s; }); draw(); onchange(); });
          c.appendChild(x);
        }
        chips.appendChild(c);
      });
      if (!cur.length) chips.appendChild(el('span', 'small', 'No day picked yet.'));
      else if (cur.length > 1) chips.appendChild(el('span', 'small', cur.length + ' dates'));
    }
    mDays.addEventListener('click', function () { range = false; pend = null; draw(); });
    mRange.addEventListener('click', function () { range = true; pend = null; draw(); });
    prev.addEventListener('click', function () { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); draw(); });
    next.addEventListener('click', function () { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); draw(); });
    draw();
    return { spans: function () { return cur.map(function (s) { return s.slice(); }); }, first: function () { return cur.length ? cur[0][0] : null; } };
  }
  var RDOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], RDOWL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  var NTH = ['1st', '2nd', '3rd', '4th', '5th'];
  function monIdx(k) { return (pd(k).getDay() + 6) % 7; }
  function posOf(k) {
    var d = pd(k), last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return { wd: monIdx(k), n: Math.floor((d.getDate() - 1) / 7) + 1, last: d.getDate() + 7 > last };
  }
  function ord(n) { return n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'); }
  function joinWords(xs) { return xs.length <= 1 ? xs.join('') : xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1]; }
  function ruleText(rule, start) {   // the same words the Umbrel uses
    if (!rule || !start) return '';
    var iv = rule.interval || 1, s, d = pd(start);
    if (rule.freq === 'daily') s = iv === 1 ? 'Every day' : 'Every ' + iv + ' days';
    else if (rule.freq === 'weekdays') s = 'Every weekday (Mon\u2013Fri)';
    else if (rule.freq === 'weekly') {
      var bd = rule.byday && rule.byday.length ? rule.byday : [monIdx(start)];
      s = (iv === 1 ? 'Every ' : 'Every ' + iv + ' weeks on ') + (bd.length > 1 ? joinWords(bd.map(function (x) { return RDOW[x]; })) : RDOWL[bd[0]]);
    } else if (rule.freq === 'monthly') {
      var p = posOf(start), mode = rule.monthly || 'date';
      if (mode === 'pos' && p.n === 5) mode = 'last';
      s = (iv === 1 ? 'Every month ' : 'Every ' + iv + ' months ') + (mode === 'date' ? 'on the ' + ord(d.getDate()) : mode === 'last' ? 'on the last ' + RDOWL[p.wd] : 'on the ' + NTH[p.n - 1] + ' ' + RDOWL[p.wd]);
    } else if (rule.freq === 'yearly') s = (iv === 1 ? 'Every year on ' : 'Every ' + iv + ' years on ') + MON[d.getMonth()].slice(0, 3) + ' ' + d.getDate();
    else return '';
    if (rule.end === 'until' && rule.until) { var u = pd(rule.until); s += ', until ' + MON[u.getMonth()].slice(0, 3) + ' ' + u.getDate() + (u.getFullYear() !== d.getFullYear() ? ', ' + u.getFullYear() : ''); }
    else if (rule.end === 'count') s += ', ' + (+rule.count === 1 ? 'once' : rule.count + ' times');
    return s;
  }
  function normRule(r) {
    if (!r || !r.freq || r.freq === 'none') return null;
    var o = { freq: r.freq, interval: r.freq === 'weekdays' ? 1 : (+r.interval || 1), end: r.end || 'never' };
    if (r.freq === 'weekly') o.byday = (r.byday || []).slice().sort();
    if (r.freq === 'monthly') o.monthly = r.monthly || 'date';
    if (o.end === 'until') o.until = r.until; if (o.end === 'count') o.count = +r.count;
    return o;
  }
  function sameRule(a, b) { return JSON.stringify(normRule(a)) === JSON.stringify(normRule(b)); }
  function repeatPicker(form, rule, startFn) {
    rule = normRule(rule);
    form.appendChild(el('label', 'f', 'Repeat'));
    var wrap = el('div', 'rep'); form.appendChild(wrap);
    var freq = el('select'); freq.setAttribute('data-k', 'freq');
    [['none', 'Doesn\u2019t repeat'], ['daily', 'Every day'], ['weekdays', 'Every weekday (Mon\u2013Fri)'], ['weekly', 'Every week (pick the days)'], ['monthly', 'Every month'], ['yearly', 'Every year']]
      .forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; freq.appendChild(x); });
    freq.value = rule ? rule.freq : 'none'; wrap.appendChild(freq);
    var off = el('p', 'small hidden', 'Repeat works when one day (or one range) is picked. With several days picked, each day is its own date.'); wrap.appendChild(off);
    var more = el('div', 'repmore'); wrap.appendChild(more);
    var ivRow = el('div', 'reprow'), iv = inp('number'); iv.min = 1; iv.max = 99; iv.value = rule ? rule.interval : 1; iv.className = 'num'; iv.setAttribute('inputmode', 'numeric'); iv.setAttribute('data-k', 'interval');
    var unit = el('span');
    ivRow.appendChild(el('span', null, 'Every')); ivRow.appendChild(iv); ivRow.appendChild(unit); more.appendChild(ivRow);
    var wdays = el('div', 'wdays'), picked = rule && rule.byday ? rule.byday.slice() : null;
    var wbtn = RDOW.map(function (n, i) {
      var b = el('button', 'wd', n.charAt(0)); b.type = 'button'; b.setAttribute('aria-label', RDOWL[i]); b.setAttribute('data-wd', String(i));
      b.addEventListener('click', function () {
        var cur = days(); var at = cur.indexOf(i);
        if (at >= 0) { if (cur.length > 1) cur.splice(at, 1); } else cur.push(i);
        picked = cur.sort(); sync();
      });
      wdays.appendChild(b); return b;
    });
    more.appendChild(wdays);
    var mm = el('div', 'mmode'), mname = 'mm' + Math.floor(Math.random() * 1e9), mopts = {};
    ['date', 'pos', 'last'].forEach(function (k) {
      var l = el('label', 'check'), r = inp('radio'); r.name = mname; r.value = k; r.setAttribute('data-k', 'monthly-' + k);
      l.appendChild(r); var t = el('span'); l.appendChild(t); mm.appendChild(l); mopts[k] = { label: l, radio: r, text: t };
      r.addEventListener('change', sync);
    });
    (mopts[(rule && rule.monthly) || 'date'] || mopts.date).radio.checked = true;
    more.appendChild(mm);
    var endRow = el('div', 'reprow ends'), ends = el('select'); ends.setAttribute('data-k', 'end');
    [['never', 'Never ends'], ['until', 'Ends on a date'], ['count', 'Ends after a number of times']].forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; ends.appendChild(x); });
    ends.value = rule ? rule.end : 'never';
    var until = inp('date', rule && rule.until); until.setAttribute('data-k', 'until');
    var cnt = inp('number'); cnt.min = 1; cnt.max = 500; cnt.className = 'num'; cnt.value = rule && rule.count ? rule.count : 10; cnt.setAttribute('inputmode', 'numeric'); cnt.setAttribute('data-k', 'count');
    var cntLab = el('span', null, 'times');
    endRow.appendChild(ends); more.appendChild(endRow);
    var endMore = el('div', 'reprow'); endMore.appendChild(until); endMore.appendChild(cnt); endMore.appendChild(cntLab); more.appendChild(endMore);
    var sum = el('p', 'small repsum'); more.appendChild(sum);
    more.appendChild(el('p', 'small', 'The first day you picked always counts as the first time. Monthly on the 29th\u201331st uses the last day of shorter months.'));
    var multi = false;
    function days() { return picked ? picked.slice() : [monIdx(startFn() || todayStr())]; }
    function sync() {
      var f = freq.value, st = startFn() || todayStr(), p = posOf(st);
      off.classList.toggle('hidden', !(multi && f !== 'none'));
      more.classList.toggle('hidden', f === 'none' || multi);
      ivRow.classList.toggle('hidden', f === 'weekdays');
      unit.textContent = { daily: 'day(s)', weekly: 'week(s)', monthly: 'month(s)', yearly: 'year(s)' }[f] || '';
      wdays.classList.toggle('hidden', f !== 'weekly');
      var dd = days(); wbtn.forEach(function (b, i) { b.classList.toggle('on', dd.indexOf(i) >= 0); b.setAttribute('aria-pressed', dd.indexOf(i) >= 0 ? 'true' : 'false'); });
      mm.classList.toggle('hidden', f !== 'monthly');
      mopts.date.text.textContent = 'On day ' + pd(st).getDate();
      mopts.pos.text.textContent = 'On the ' + NTH[Math.min(p.n, 5) - 1] + ' ' + RDOWL[p.wd];
      mopts.last.text.textContent = 'On the last ' + RDOWL[p.wd];
      mopts.pos.label.classList.toggle('hidden', p.n === 5);
      mopts.last.label.classList.toggle('hidden', !p.last);
      if (mopts.last.radio.checked && !p.last) mopts.pos.radio.checked = true;
      if (mopts.pos.radio.checked && p.n === 5) mopts.last.radio.checked = true;
      until.classList.toggle('hidden', ends.value !== 'until');
      cnt.classList.toggle('hidden', ends.value !== 'count'); cntLab.classList.toggle('hidden', ends.value !== 'count');
      if (ends.value === 'until' && !until.value) until.value = st;
      var v = value(true); sum.textContent = v ? ruleText(v, st) : '';
    }
    function value(quiet) {
      var f = freq.value;
      if (f === 'none' || multi) return null;
      var o = { freq: f, interval: f === 'weekdays' ? 1 : Math.max(1, Math.min(99, parseInt(iv.value, 10) || 1)), end: ends.value };
      if (f === 'weekly') o.byday = days();
      if (f === 'monthly') o.monthly = mopts.last.radio.checked ? 'last' : mopts.pos.radio.checked ? 'pos' : 'date';
      if (o.end === 'until') { if (!until.value || until.value < (startFn() || '')) return quiet ? null : false; o.until = until.value; }
      if (o.end === 'count') { var n = parseInt(cnt.value, 10); if (!(n >= 1 && n <= 500)) return quiet ? null : false; o.count = n; }
      return o;
    }
    [freq, iv, ends, until, cnt].forEach(function (x) { x.addEventListener('change', sync); x.addEventListener('input', sync); });
    sync();
    return { value: function () { return value(false); }, setMulti: function (b) { multi = b; sync(); }, refresh: sync };
  }
  // "Only this one / This and later ones" (and for deleting, "All of them")
  function askScope(question, choices, cb) {
    var box = el('div', 'ask'), inner = el('div', 'askbox'); box.appendChild(inner);
    inner.appendChild(el('p', 'askq', question));
    choices.forEach(function (c) {
      var b = el('button', c[2] || null, c[1]); b.type = 'button'; b.setAttribute('data-scope', c[0]);
      b.addEventListener('click', function () { if (box.parentNode) box.parentNode.removeChild(box); cb(c[0]); });
      inner.appendChild(b);
    });
    var x = el('button', 'link', 'Cancel'); x.type = 'button'; x.addEventListener('click', function () { if (box.parentNode) box.parentNode.removeChild(box); });
    inner.appendChild(x);
    box.addEventListener('click', function (ev) { if (ev.target === box && box.parentNode) box.parentNode.removeChild(box); });
    document.body.appendChild(box);
  }
  function spanCheck(spans, maxDays) {
    if (!spans.length) return 'Pick at least one day.';
    if (spans.length > 60) return 'That\u2019s too many dates at once (60 at most).';
    for (var i = 0; i < spans.length; i++) if (spans[i][1] && daysBetween(spans[i][0], spans[i][1]) > maxDays) return words('too-many-days');
    return '';
  }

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
    if ($('showdone')) $('showdone').textContent = S.showDone ? 'Hide done' : 'Show done';
    DOW.forEach(function (d) { grid.appendChild(el('div', 'dow', d.charAt(0))); });
    var evs = pendingEvents(), tds = pendingTodos(), has = {}, span = {};
    evs.forEach(function (e) {
      var d0 = pd(e.day), last = lastDay(e);
      for (var k = 0; k < 70; k++) { var key = ds(new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + k)); if (key > last) break; has[key] = 1; if (last !== e.day) span[key] = 1; }
    });
    tds.forEach(function (td) {
      var d0 = pd(td.due_day), last = td.end_day && td.end_day > td.due_day ? td.end_day : td.due_day;
      for (var k = 0; k < 70; k++) { var key = ds(new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + k)); if (key > last) break; has[key] = 1; if (last !== td.due_day) span[key] = 1; }
    });
    var start = new Date(m.getFullYear(), m.getMonth(), 1 - m.getDay());
    for (var i = 0; i < 42; i++) {
      var d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i), key = ds(d);
      if (i >= 35 && d.getMonth() !== m.getMonth()) break;
      var b = el('button', 'day' + (d.getMonth() !== m.getMonth() ? ' other' : '') + (key === today ? ' today' : '') + (key === S.selDay ? ' sel' : '') + (has[key] ? ' has' : '') + (span[key] ? ' span' : ''), String(d.getDate()));
      b.setAttribute('aria-label', key + (has[key] ? ', has items' : ''));
      (function (k) { b.addEventListener('click', function () { S.selDay = S.selDay === k ? null : k; drawCalendar(); }); })(key);
      grid.appendChild(b);
    }
    var list = $('elist'); list.textContent = '';
    var first = ds(m), last = ds(new Date(m.getFullYear(), m.getMonth() + 1, 0));
    var showEvs = evs.filter(function (e) { return S.selDay ? (e.day <= S.selDay && lastDay(e) >= S.selDay) : (e.day <= last && lastDay(e) >= first); });
    var showTds = tds.filter(function (td) {
      var tdLast = td.end_day && td.end_day > td.due_day ? td.end_day : td.due_day;
      return S.selDay ? (td.due_day <= S.selDay && tdLast >= S.selDay) : (td.due_day <= last && tdLast >= first);
    });
    var overdueOutside = !S.selDay ? tds.filter(function (td) {
      var tdLast = td.end_day && td.end_day > td.due_day ? td.end_day : td.due_day;
      return td.overdue && tdLast < first;
    }) : [];
    if (S.selDay) {
      var hrow = el('div', 'row');
      hrow.appendChild(el('p', 'daylabel', dayName(S.selDay, today)));
      var addE = el('button', 'link', '+ Event'); addE.addEventListener('click', function () { eventForm(null, S.selDay); }); hrow.appendChild(addE);
      var addT = el('button', 'link', '+ To-do'); addT.addEventListener('click', function () { todoForm(null, S.selDay); }); hrow.appendChild(addT);
      list.appendChild(hrow);
    }
    if (overdueOutside.length) {
      list.appendChild(el('p', 'daylabel', 'Overdue to-dos'));
      overdueOutside.forEach(function (td) { list.appendChild(todoRow(td)); });
    }
    if (!showEvs.length && !showTds.length && !overdueOutside.length) {
      if (S.calFail && !S.events.length && !S.todos.length) {
        list.appendChild(el('p', null, 'Couldn’t load the calendar' + (S.online ? '.' : ' (no connection).')));
        var retry = el('button', null, 'Try again'); retry.addEventListener('click', function () { loadEvents().catch(function () {}); loadTodos().catch(function () {}); }); list.appendChild(retry);
      } else {
        list.appendChild(el('p', 'small', S.selDay ? 'Nothing this day.' : 'Nothing on the calendar yet.'));
      }
      var erow = el('div', 'row');
      var addb = el('button', 'primary', 'Add an event'); addb.addEventListener('click', function () { eventForm(null, S.selDay || todayStr()); }); erow.appendChild(addb);
      var addtb = el('button', null, 'Add a to-do'); addtb.addEventListener('click', function () { todoForm(null, S.selDay || todayStr()); }); erow.appendChild(addtb);
      list.appendChild(erow);
    }
    // Combine events and to-dos grouped by day label
    var combined = [];
    showEvs.forEach(function (e) {
      var label = e.day < first && !S.selDay ? first : e.day;
      combined.push({ kind: 'event', label: label, sort: label + '0' + (e.start_time || ''), item: e });
    });
    showTds.forEach(function (td) {
      var label = td.due_day < first && !S.selDay ? first : td.due_day;
      combined.push({ kind: 'todo', label: label, sort: label + '1' + (td.due_time || ''), item: td });
    });
    combined.sort(function (a, b) { return a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0; });
    var lastLabel = null;
    combined.forEach(function (entry) {
      if (!S.selDay && entry.label !== lastLabel) { list.appendChild(el('p', 'daylabel', dayName(entry.label, today))); lastLabel = entry.label; }
      if (entry.kind === 'todo') {
        list.appendChild(todoRow(entry.item));
        return;
      }
      var e = entry.item;
      var multi = e.end_day && e.end_day > e.day;
      var r = el('div', 'ev'); r.appendChild(el('span', 'when', multi ? (e.start_time && (S.selDay || e.day) === e.day ? t12(e.start_time) : 'All day') : timeText(e)));
      var w = el('span', 'what', e.title + (e.for_name ? ' · for ' + e.for_name : '') + (e.pending ? ' (sending…)' : ''));
      if (multi) { w.appendChild(el('br')); w.appendChild(el('span', 'small', dayName(e.day, today) + ' – ' + dayName(e.end_day, today))); }
      if (e.private && e.visible_names) { w.appendChild(el('br')); w.appendChild(el('span', 'priv', 'Only ' + e.visible_names.join(', '))); }
      if (e.series_id || e.repeat_text) { w.appendChild(el('br')); w.appendChild(el('span', 'small rep', '↻ ' + (e.group ? 'One of several dates' : (e.repeat_text || '')))); }
      if (e.note) { w.appendChild(el('br')); w.appendChild(el('span', 'small', e.note)); }
      itemPills(w, 'event', e, e.title);
      if (!e.pending) itemSeenUI(w, 'event', e, e.title);
      r.appendChild(w);
      r.addEventListener('click', function () { if (held()) return; eventForm(e); });
      if (!e.pending) { holdToReact(r, 'event', e, e.title); trackItemSeen(r, 'event', e); }
      list.appendChild(r);
    });
    if (S.showDone) {
      list.appendChild(el('h3', 'small', 'Done to-dos'));
      if (!S.doneTodos.length) list.appendChild(el('p', 'small', 'Nothing done yet.'));
      S.doneTodos.forEach(function (td) { list.appendChild(todoRow(td)); });
    }
  }
  function loadEvents() {
    var t = pd(todayStr()), base = S.month || new Date(t.getFullYear(), t.getMonth(), 1);
    var from = ds(new Date(base.getFullYear(), base.getMonth() - 1, 1)), to = ds(new Date(base.getFullYear(), base.getMonth() + 3, 0));
    return api('GET', '/api/events?from=' + from + '&to=' + to).then(function (r) {
      S.calFail = !r.ok;
      if (r.ok) { S.events = r.data.events || []; save('events', S.events); }
      if (S.tab === 'calendar') safely('calendar', drawCalendar);
    }, function (e) { S.calFail = true; if (S.tab === 'calendar') safely('calendar', drawCalendar); throw e; });
  }
  $('mprev').addEventListener('click', function () { S.month = new Date(S.month.getFullYear(), S.month.getMonth() - 1, 1); S.selDay = null; drawCalendar(); loadEvents().catch(function () {}); loadTodos().catch(function () {}); });
  $('mnext').addEventListener('click', function () { S.month = new Date(S.month.getFullYear(), S.month.getMonth() + 1, 1); S.selDay = null; drawCalendar(); loadEvents().catch(function () {}); loadTodos().catch(function () {}); });
  $('addevent').addEventListener('click', function () { eventForm(null, S.selDay || todayStr()); });
  $('addtodo').addEventListener('click', function () { todoForm(null, S.selDay || todayStr()); });
  function eventForm(e, day) {
    var p = $('panel'); p.textContent = '';
    var inSeries = !!(e && e.series_id), group = !!(e && e.group);
    p.appendChild(el('h2', null, e ? 'Edit event' : 'New event'));
    if (inSeries) p.appendChild(el('p', 'small serieslabel', '\u21bb ' + (group ? 'One of several dates' : (e.repeat_text || 'Repeats'))));
    var f = el('div', 'form'); p.appendChild(f);
    var title = field(f, 'What', wrapField(inp('text', e && e.title, 120), 120));
    var rep = null;
    var pick = datePicker(f, e ? [[e.day, e.end_day]] : [[day || todayStr(), null]], {
      label: inSeries ? 'Day (this date)' : 'Day', single: inSeries, soft: !e,
      onChange: function () { if (rep) rep.setMulti(pick.spans().length > 1); } });
    f.appendChild(el('p', 'small', inSeries ? 'Moving this date doesn\u2019t move the others unless you pick \u201cThis and later ones\u201d.'
      : 'Pick one day, several days, or a range (a range is one event that lasts over those days).'));
    var allLab = el('label', 'check'); var all = inp('checkbox'); all.checked = e ? !e.start_time : false;
    allLab.appendChild(all); allLab.appendChild(el('span', null, 'All day')); f.appendChild(allLab);
    var times = el('div'); f.appendChild(times);
    var st = field(times, 'Starts', inp('time', e && e.start_time)); var en = field(times, 'Ends (optional)', inp('time', e && e.end_time));
    if (!group) rep = repeatPicker(f, e ? e.rule : null, function () { return pick.first(); });
    // 0.8.0: up to 3 alerts per event (for example 1 day before, 1 hour before and 15 minutes before)
    var ALERT_OPTS = [['none', 'None'], ['at', 'At the time of the event'], ['15m', '15 minutes before'], ['1h', '1 hour before'], ['1d', '1 day before'], ['1w', '1 week before'], ['1mo', '1 month before']];
    var alertBox = el('div', 'alerts'); f.appendChild(alertBox);
    alertBox.appendChild(el('label', 'f', 'Alert'));
    var alertRows = el('div'); alertBox.appendChild(alertRows);
    var alertAdd = el('button', 'link alertadd', '+ Add another reminder'); alertAdd.type = 'button'; alertBox.appendChild(alertAdd);
    var alertVals = (e && e.alerts && e.alerts.length) ? e.alerts.slice(0, 3) : [(e && e.alert) || '1h'];
    function drawAlerts() {
      alertRows.textContent = '';
      alertVals.forEach(function (v, i) {
        var r0 = el('div', 'alertrow');
        var sel = el('select'); sel.setAttribute('aria-label', 'Alert ' + (i + 1));
        ALERT_OPTS.forEach(function (o) {
          if (o[0] === 'none' && alertVals.length > 1 && v !== 'none') return;   // with several alerts, remove one instead
          var x = el('option', null, o[1]); x.value = o[0]; sel.appendChild(x);
        });
        sel.value = v;
        sel.addEventListener('change', function () { alertVals[i] = sel.value; if (sel.value === 'none') alertVals = ['none']; drawAlerts(); });
        r0.appendChild(sel);
        if (alertVals.length > 1) {
          var x = el('button', 'alertx', '\u2715'); x.type = 'button'; x.setAttribute('aria-label', 'Remove alert ' + (i + 1));
          x.addEventListener('click', function () { alertVals.splice(i, 1); drawAlerts(); });
          r0.appendChild(x);
        }
        alertRows.appendChild(r0);
      });
      var none = alertVals.length === 1 && alertVals[0] === 'none';
      alertAdd.classList.toggle('hidden', alertVals.length >= 3 && !none);
    }
    alertAdd.addEventListener('click', function () {
      if (alertVals.length === 1 && alertVals[0] === 'none') alertVals = [];
      if (alertVals.length >= 3) return;
      var order = ['1mo', '1w', '1d', '1h', '15m', 'at'];
      var pick = order.filter(function (o) { return alertVals.indexOf(o) < 0; })[0] || '15m';
      alertVals.push(pick); drawAlerts();
    });
    drawAlerts();
    function chosenAlerts() { var out = []; alertVals.forEach(function (a) { if (a !== 'none' && out.indexOf(a) < 0) out.push(a); }); return out.length ? out : ['none']; }
    var alertHint = el('p', 'small', 'Up to 3 alerts, for example 1 day before, 1 hour before and 15 minutes before. All-day events alert at 8:00 AM on the day (or the day before). Only people who can see the event get it.'); f.appendChild(alertHint);
    function sync() { times.classList.toggle('hidden', all.checked); } all.addEventListener('change', sync); sync();
    var who = field(f, 'Who it\u2019s for', memberSelect(e && e.for_user, 'Everyone'));
    var vis = visPicker(f, e && e.visible_to);
    var note = field(f, 'Note (optional)', el('textarea')); note.maxLength = 1000; note.rows = 2; if (e && e.note) note.value = e.note;
    var msg = el('p', 'small'); p.appendChild(msg);
    var row = el('div', 'row'); p.appendChild(row);
    var ok = el('button', 'primary', 'Save'); row.appendChild(ok);
    ok.addEventListener('click', function () {
      var spans = pick.spans();
      if (!title.value.trim()) { msg.textContent = words('empty-title'); return; }
      var bad = spanCheck(spans, 62); if (bad) { msg.textContent = bad; return; }
      if (!all.checked && !st.value) { msg.textContent = 'Pick a start time, or tick All day.'; return; }
      if (!all.checked && en.value && en.value <= st.value && spans.some(function (s) { return !s[1]; })) { msg.textContent = words('end-before-start'); return; }
      var rule = rep ? rep.value() : undefined;
      if (rule === false) { msg.textContent = 'Check how the repeat ends (a date after the first day, or 1 to 500 times).'; return; }
      var v = vis.value();
      if (v && who.value && v.indexOf(who.value) < 0) v.push(who.value);  // the person it's for can always see it
      var names = v ? (S.members || []).filter(function (m) { return v.indexOf(m.id) >= 0 || (S.me && m.id === S.me.id); }).map(function (m) { return m.name; }) : null;
      var job = { id: e ? e.id : uid('e-'), title: title.value.trim(), day: spans[0][0], end_day: spans[0][1], all_day: all.checked,
        dates: spans.map(function (s) { return { day: s[0], end_day: s[1] }; }),
        start_time: all.checked ? null : st.value, end_time: all.checked ? null : (en.value || null), for_user: who.value || null, note: note.value.trim(),
        alert: chosenAlerts()[0], alerts: chosenAlerts(), visible_to: v, 'private': !!v, visible_names: names };
      if (rep) { job.rule = rule; job.repeat_text = ruleText(rule, spans[0][0]); }
      function send(scope) {
        job.scope = scope || 'one';
        queue('event', job);
        var d = pd(spans[0][0]); S.month = new Date(d.getFullYear(), d.getMonth(), 1);
        closeSheet(); drawCalendar();
      }
      if (!inSeries) return send('one');
      if (!group && !sameRule(rule, e.rule)) return askScope('The repeat changes from this date on.', [['future', 'Change this and later ones', 'primary']], send);
      askScope(group ? 'This is one of several dates. Change:' : 'This event repeats. Change:', [['one', 'Only this one'], ['future', 'This and later ones', 'primary']], send);
    });
    if (e && !e.pending) {
      var del = el('button', null, 'Delete');
      del.addEventListener('click', function () {
        if (inSeries) {
          askScope('Delete \u201c' + e.title + '\u201d:', [['one', 'Only this one'], ['future', 'This and later ones'], ['all', 'All of them', 'danger']], function (sc) {
            queue('event_del', { id: e.id, scope: sc }); closeSheet(); drawCalendar();
          });
          return;
        }
        if (!confirm('Delete \u201c' + e.title + '\u201d from the calendar?')) return;
        queue('event_del', { id: e.id }); closeSheet(); drawCalendar();
      });
      row.appendChild(del);
    }
    var c = el('button', 'link', 'Cancel'); c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- 0.9.0: Calendar to-dos (folded from Reminders)
  function pendingTodos() {
    var edits = {}, done = {}, dels = {};
    load('outbox', []).forEach(function (j) {
      if (j.kind === 'todo') edits[j.p.id] = j.p;
      if (j.kind === 'todo_done') done[j.p.id] = j.p.done;
      if (j.kind === 'todo_del') dels[j.p.id] = true;
    });
    var list = [], known = {};
    S.todos.forEach(function (r) {
      if (dels[r.id]) return;
      known[r.id] = true;
      var x = edits[r.id] ? Object.assign({}, r, edits[r.id], { pending: true }) : Object.assign({}, r);
      if (r.id in done) { x.done = done[r.id]; x.pending = true; }
      list.push(x);
    });
    Object.keys(edits).forEach(function (id) { if (!known[id] && !dels[id]) list.push(Object.assign({ pending: true, done: false }, edits[id])); });
    return list.filter(function (r) { return !r.done; }).sort(function (a, b) {
      var ka = a.due_day + (a.due_time || '08:00'), kb = b.due_day + (b.due_time || '08:00'); return ka < kb ? -1 : 1;
    });
  }
  function todoRow(r, compact) {
    var w = el('label', 'item cal-todo' + (r.done ? ' done' : '') + (r.overdue ? ' overdue' : ''));
    var cb = inp('checkbox'); cb.checked = !!r.done;
    cb.addEventListener('change', function () {
      queue('todo_done', { id: r.id, done: cb.checked });
      if (S.tab === 'calendar') safely('calendar', drawCalendar);
      if (S.tab === 'today') loadToday().catch(function () {});
    });
    w.appendChild(cb);
    var t = el('span', 't');
    t.appendChild(el('span', 'badge', 'To-do'));
    t.appendChild(document.createTextNode(r.title));
    var multi = r.end_day && r.end_day > r.due_day;
    var datePart = multi ? (dayName(r.due_day) + ' – ' + dayName(r.end_day)) : dayName(r.due_day);
    var bits = [datePart + (r.due_time ? ', ' + t12(r.due_time) : '')];
    if (r.assignee_name) bits.push('for ' + r.assignee_name);
    if (r.private && r.visible_names) bits.push(r.visible_names.length === 1 ? 'just me' : 'only ' + r.visible_names.join(', '));
    else if (r.scope === 'personal' && !r.visible_names) bits.push('just me');
    var rt = r.group ? 'one of several dates' : (r.repeat_text || (r.rule ? ruleText(r.rule, r.due_day) : (r.repeat && r.repeat !== 'none' ? 'repeats ' + r.repeat : '')));
    if (rt) bits.push('↻ ' + rt.charAt(0).toLowerCase() + rt.slice(1));
    if (r.nag && r.nag !== 'off') bits.push('reminds again ' + ({ '15m': 'every 15 min', '1h': 'every hour', '1d': 'every day' })[r.nag]);
    if (r.done && r.done_name) bits.push('done by ' + r.done_name);
    t.appendChild(el('br')); t.appendChild(el('span', 'small due', bits.join(' · ') + (r.pending ? ' (sending…)' : '')));
    if (r.note) { t.appendChild(el('br')); t.appendChild(el('span', 'small', r.note)); }
    itemPills(t, 'todo', r, r.title);
    if (!r.pending) itemSeenUI(t, 'todo', r, r.title);
    w.appendChild(t);
    if (!r.pending) { holdToReact(w, 'todo', r, r.title); trackItemSeen(w, 'todo', r); }
    if (!compact && !r.pending) {
      var ed = el('button', 'link', 'Edit'); ed.addEventListener('click', function (ev) { ev.preventDefault(); if (held()) return; todoForm(r); }); w.appendChild(ed);
    }
    return w;
  }
  function loadTodos() {
    var a = api('GET', '/api/todos?show=open').then(function (r) { S.todoFail = !r.ok; if (r.ok) { S.todos = r.data.todos || []; save('todos', S.todos); } },
      function (e) { S.todoFail = true; throw e; });
    var b = S.showDone ? api('GET', '/api/todos?show=done').then(function (r) { if (r.ok) S.doneTodos = r.data.todos || []; }) : Promise.resolve();
    return Promise.all([a, b]).then(function () { if (S.tab === 'calendar') safely('calendar', drawCalendar); },
      function (e) { if (S.tab === 'calendar') safely('calendar', drawCalendar); throw e; });
  }
  $('showdone').addEventListener('click', function () { S.showDone = !S.showDone; drawCalendar(); loadTodos().catch(function () {}); });
  function todoForm(r, defaultDay) {
    var p = $('panel'); p.textContent = '';
    var inSeries = !!(r && r.series_id), group = !!(r && r.group);
    p.appendChild(el('h2', null, r ? 'Edit to-do' : 'New to-do'));
    if (inSeries) p.appendChild(el('p', 'small serieslabel', '\u21bb ' + (group ? 'One of several dates' : (r.repeat_text || 'Repeats'))));
    var f = el('form'); p.appendChild(f);
    var title = field(f, 'To-do', wrapField(inp('text', r ? r.title : '', 120), 120)); title.required = true;
    var baseDay = r ? r.due_day : (defaultDay || todayStr());
    var initSpans = r ? [[r.due_day, r.end_day && r.end_day > r.due_day ? r.end_day : null]] : [[baseDay, null]];
    var repeat = null;
    var pick = datePicker(f, initSpans, {
      label: inSeries ? 'Day (this one)' : 'Dates', single: inSeries, noRange: false, soft: !r,
      onChange: function () { if (repeat) repeat.setMulti(pick.spans().length > 1); }
    });
    if (!inSeries) f.appendChild(el('p', 'small', 'Pick one day, a multi-day range, or several dates.'));
    var tm = field(f, 'Time (optional; without one it\u2019s due at 8:00 AM)', inp('time', r && r.due_time ? r.due_time : ''));
    if (!group) repeat = repeatPicker(f, r ? (r.rule || null) : null, function () { return pick.first(); });
    var nag = field(f, 'Remind again until done', selectFrom([['off', 'No, just once'], ['15m', 'Every 15 minutes'], ['1h', 'Every hour'], ['1d', 'Every day']], (r && r.nag) || 'off'));
    f.appendChild(el('p', 'small', '\u201cRemind again\u201d stays quiet overnight (10 PM to 7 AM). Ticking off a repeating to-do makes the next one.'));
    var who = field(f, 'Who should do it (optional)', memberSelect(r ? r.assignee : '', 'Anyone'));
    var cur = r ? (r.visible_to || (r.scope === 'personal' && S.me ? [S.me.id] : null)) : null;
    var vis = visPicker(f, cur, 'Who can see it');
    var note = field(f, 'Note (optional)', el('textarea')); note.rows = 2; note.maxLength = 1000; note.value = r ? r.note : '';
    var err = el('p', 'err hidden'); f.appendChild(err);
    var row = el('div', 'row'); f.appendChild(row);
    var sb = el('button', 'primary', 'Save'); sb.type = 'submit'; row.appendChild(sb);
    f.addEventListener('submit', function (ev) {
      ev.preventDefault(); err.classList.add('hidden');
      var spans = pick.spans();
      if (!title.value.trim()) { err.textContent = words('empty-title'); err.classList.remove('hidden'); return; }
      var bad = spanCheck(spans, 62);
      if (bad) { err.textContent = bad; err.classList.remove('hidden'); return; }
      var rule = repeat ? repeat.value() : undefined;
      if (rule === false) { err.textContent = 'Check how the repeat ends (a date after the first day, or 1 to 500 times).'; err.classList.remove('hidden'); return; }
      var v = vis.value();
      if (v && who.value && v.indexOf(who.value) < 0) v.push(who.value);
      var names = v ? (S.members || []).filter(function (m) { return v.indexOf(m.id) >= 0 || (S.me && m.id === S.me.id); }).map(function (m) { return m.name; }) : null;
      var job = { id: r ? r.id : uid('t-'), title: title.value.trim(), due_day: spans[0][0], end_day: spans[0][1],
        dates: spans.map(function (s) { return { day: s[0], end_day: s[1] }; }),
        due_time: tm.value || null, assignee: who.value || null,
        visible_to: v, 'private': !!v, visible_names: names, nag: nag.value, note: note.value.trim(), scope: v ? 'personal' : 'family' };
      if (repeat) { job.rule = rule; job.repeat_text = ruleText(rule, spans[0][0]); }
      function send(scope) { job.scope = scope || 'one'; queue('todo', job); var d = pd(spans[0][0]); S.month = new Date(d.getFullYear(), d.getMonth(), 1); closeSheet(); drawCalendar(); }
      if (!inSeries) return send('one');
      if (!group && !sameRule(rule, r.rule)) return askScope('The repeat changes from this date on.', [['future', 'Change this and later ones', 'primary']], send);
      askScope(group ? 'This is one of several dates. Change:' : 'This to-do repeats. Change:', [['one', 'Only this one'], ['future', 'This and later ones', 'primary']], send);
    });
    if (r) {
      var del = el('button', null, 'Delete'); del.type = 'button';
      del.addEventListener('click', function () {
        if (inSeries) {
          askScope('Delete \u201c' + r.title + '\u201d:', group ? [['one', 'Only this one'], ['future', 'This and later ones'], ['all', 'All of them', 'danger']]
            : [['one', 'Only this one (the next one still comes)'], ['future', 'This and all later ones', 'danger']], function (sc) {
            queue('todo_del', { id: r.id, scope: sc }); closeSheet(); drawCalendar();
          });
          return;
        }
        if (!confirm('Delete this to-do?')) return; queue('todo_del', { id: r.id }); closeSheet(); drawCalendar();
      });
      row.appendChild(del);
    }
    var c = el('button', 'link', 'Cancel'); c.type = 'button'; c.addEventListener('click', closeSheet); row.appendChild(c);
    $('sheet').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- 0.9.0: Notes (iPhone Notes-style)
  function folderName(fid) {
    if (!fid) return 'Notes';
    for (var i = 0; i < S.folders.length; i++) if (S.folders[i].id === fid) return S.folders[i].name;
    return 'Notes';
  }
  function noteTitle(n) {
    if (n.title && n.title.trim()) return n.title.trim();
    if (n.body && n.body.trim()) return n.body.trim().split('\n')[0].slice(0, 60);
    if (n.items && n.items.length) return n.items[0].text.slice(0, 60);
    return 'Untitled note';
  }
  function drawNotes() {
    var fbox = $('nfolders'); fbox.textContent = '';
    var unfiledCount = S.notes.filter(function (n) { return !n.folder_id; }).length;
    function fpill(id, label, cls) {
      var b = el('button', 'fpill' + (S.noteFolder === id ? ' on' : '') + (cls ? ' ' + cls : ''), label);
      b.type = 'button';
      b.addEventListener('click', function () { S.noteFolder = id; drawNotes(); });
      fbox.appendChild(b);
    }
    fpill('all', 'All (' + S.notes.length + ')');
    fpill('unfiled', 'Notes (' + unfiledCount + ')');
    S.folders.forEach(function (f) { fpill(f.id, f.name + ' (' + f.count + ')'); });
    var addF = el('button', 'fpill add', '+ Folder'); addF.type = 'button';
    addF.addEventListener('click', function () { folderSheet(null); });
    fbox.appendChild(addF);

    var box = $('nlist'); box.textContent = '';
    // If a custom folder is active, offer Rename / Delete folder bar
    var curF = S.folders.filter(function (f) { return f.id === S.noteFolder; })[0];
    if (curF) {
      var fbar = el('div', 'row');
      fbar.appendChild(el('span', 'small', 'Folder: ' + curF.name));
      var rf = el('button', 'link', 'Rename'); rf.addEventListener('click', function () { folderSheet(curF); }); fbar.appendChild(rf);
      var df = el('button', 'link', 'Delete folder');
      df.addEventListener('click', function () {
        if (!confirm('Delete folder “' + curF.name + '”? Its notes will stay in Notes.')) return;
        api('POST', '/api/notes/folders/delete', { id: curF.id }).then(function (r) {
          if (!r.ok) { banner(words(r.data.error), true); return; }
          S.noteFolder = 'all'; loadNotes().catch(function () {});
        });
      });
      fbar.appendChild(df);
      box.appendChild(fbar);
    }

    var q = (S.noteQuery || '').trim().toLowerCase();
    var list = S.notes.filter(function (n) {
      if (S.noteFolder === 'unfiled' && n.folder_id) return false;
      if (S.noteFolder !== 'all' && S.noteFolder !== 'unfiled' && n.folder_id !== S.noteFolder) return false;
      if (q) {
        var hit = (n.title || '').toLowerCase().indexOf(q) >= 0 || (n.body || '').toLowerCase().indexOf(q) >= 0;
        if (!hit && n.items) hit = n.items.some(function (it) { return (it.text || '').toLowerCase().indexOf(q) >= 0; });
        if (!hit) return false;
      }
      return true;
    });

    if (!list.length) {
      if (S.notesFail && !S.notes.length) {
        box.appendChild(el('p', null, 'Couldn’t load notes' + (S.online ? '.' : ' (no connection).')));
        var retry = el('button', null, 'Try again'); retry.addEventListener('click', function () { loadNotes().catch(function () {}); }); box.appendChild(retry);
      } else {
        box.appendChild(el('p', 'small', q ? 'No notes match “' + S.noteQuery + '”.' : 'No notes yet.'));
      }
      if (!q) {
        var ab = el('button', 'primary', 'New note'); ab.addEventListener('click', function () { noteFormSheet(null); }); box.appendChild(ab);
      }
      return;
    }

    list.forEach(function (n) {
      var cardEl = el('div', 'notecard');
      cardEl.setAttribute('data-note-id', n.id);
      var top = el('div', 'ntop');
      top.appendChild(el('p', 'ntitle', (n.pinned ? '📌 ' : '') + noteTitle(n)));
      top.appendChild(el('span', 'small', when(n.updated)));
      cardEl.appendChild(top);
      var snip = (n.body || '').trim();
      if (snip) cardEl.appendChild(el('p', 'nsnip', snip));
      var meta = el('div', 'nmeta');
      if (n.folder_id) meta.appendChild(el('span', null, '📁 ' + folderName(n.folder_id)));
      if (n.items && n.items.length) {
        var doneC = n.items.filter(function (x) { return x.checked; }).length;
        meta.appendChild(el('span', null, '☑ ' + doneC + '/' + n.items.length));
      }
      if (n.images && n.images.length) meta.appendChild(el('span', null, '📷 ' + n.images.length));
      if (n.private && n.visible_names) meta.appendChild(el('span', 'priv', n.visible_names.length === 1 ? '\uD83D\uDD12 Just me' : 'Only ' + n.visible_names.join(', ')));
      else meta.appendChild(el('span', null, 'Shared with everyone'));
      cardEl.appendChild(meta);
      itemPills(cardEl, 'note', n, noteTitle(n));
      itemSeenUI(cardEl, 'note', n, noteTitle(n));
      trackItemSeen(cardEl, 'note', n);
      cardEl.addEventListener('click', function () { if (held()) return; noteViewSheet(n); });
      holdToReact(cardEl, 'note', n, noteTitle(n));
      box.appendChild(cardEl);
    });
  }
  function loadNotes() {
    return api('GET', '/api/notes').then(function (r) {
      S.notesFail = !r.ok;
      if (r.ok) {
        S.notes = r.data.notes || [];
        S.folders = r.data.folders || [];
        save('notes', S.notes); save('folders', S.folders);
      }
      if (S.tab === 'notes') safely('notes', drawNotes);
    }, function (e) { S.notesFail = true; if (S.tab === 'notes') safely('notes', drawNotes); throw e; });
  }
  $('notesearch').addEventListener('input', function () { S.noteQuery = $('notesearch').value; drawNotes(); });
  $('addnote').addEventListener('click', function () { noteFormSheet(null); });
  var HOUSE_BODY = 'Appliances (brand, model, serial)\n\n\nFilters (air, fridge water)\n\n\nPaint colors (room, brand, color, finish)\n\n\nHVAC and water heater\n\n\nBreaker map\n\n\nCar (2015 Honda Pilot: bulbs, etc.)\n';
  if ($('giftnote')) $('giftnote').addEventListener('click', function () {
    noteFormSheet(null, { title: 'Gift ideas', body: 'Drop one-line clues all year: who, what they mentioned, date', shared: false });
  });
  if ($('housenote')) $('housenote').addEventListener('click', function () {
    var existing = (S.notes || []).filter(function (n) { return n.title === 'House info'; })[0];
    if (existing) { noteFormSheet(existing); return; }
    noteFormSheet(null, { title: 'House info', body: HOUSE_BODY, shared: true });
  });

  function folderSheet(folder) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, folder ? 'Rename folder' : 'New folder'));
    var f = el('form'); p.appendChild(f);
    var name = field(f, 'Folder name', inp('text', folder ? folder.name : '', 60)); name.required = true;
    var err = el('p', 'err hidden'); f.appendChild(err);
    var row = el('div', 'row'); f.appendChild(row);
    var sb = el('button', 'primary', 'Save'); sb.type = 'submit'; row.appendChild(sb);
    var cl = el('button', 'link', 'Cancel'); cl.type = 'button'; cl.addEventListener('click', closeSheet); row.appendChild(cl);
    f.addEventListener('submit', function (ev) {
      ev.preventDefault(); err.classList.add('hidden');
      if (!name.value.trim()) { err.textContent = 'Type a folder name first.'; err.classList.remove('hidden'); return; }
      api('POST', '/api/notes/folders', folder ? { id: folder.id, name: name.value.trim() } : { name: name.value.trim() }).then(function (r) {
        if (!r.ok) { err.textContent = words(r.data.error); err.classList.remove('hidden'); return; }
        closeSheet(); loadNotes().catch(function () {});
      }, function () { err.textContent = 'That needs a connection.'; err.classList.remove('hidden'); });
    });
    $('sheet').classList.remove('hidden');
    name.focus();
  }

  function noteViewSheet(n) {
    if (S.me && n && n.id && n.created_by !== S.me.id) queueItemSeen('note', n.id);
    var p = $('panel'); p.textContent = '';
    var head = el('div', 'row');
    head.appendChild(el('h2', null, (n.pinned ? '📌 ' : '') + noteTitle(n)));
    p.appendChild(head);
    var sub = [folderName(n.folder_id), n.private && n.visible_names ? (n.visible_names.length === 1 ? '\uD83D\uDD12 Just me' : 'Only ' + n.visible_names.join(', ')) : 'Shared with everyone', 'Updated ' + when(n.updated) + ' by ' + n.updated_by_name];
    p.appendChild(el('p', 'small', sub.join(' · ')));
    itemSeenUI(p, 'note', n, noteTitle(n));
    if (n.body) p.appendChild(el('div', 'note-body', n.body));
    if (n.items && n.items.length) {
      var cl = el('div', 'note-checklist');
      n.items.forEach(function (it) {
        var row = el('label', 'note-chk-row' + (it.checked ? ' done' : ''));
        var cb = inp('checkbox'); cb.checked = !!it.checked;
        cb.addEventListener('change', function () {
          it.checked = cb.checked;
          row.classList.toggle('done', it.checked);
          api('POST', '/api/notes/check', { note_id: n.id, item_id: it.id, checked: it.checked }).then(function () { loadNotes().catch(function () {}); });
        });
        row.appendChild(cb);
        row.appendChild(el('span', null, it.text));
        cl.appendChild(row);
      });
      p.appendChild(cl);
    }
    if (n.images && n.images.length) {
      var ph = el('div', 'note-photos');
      n.images.forEach(function (iid) {
        var box = el('div', 'note-photo');
        var im = el('img'); im.src = '/api/images/' + iid + '.jpg'; im.alt = 'Note photo';
        im.addEventListener('click', function () {
          var ov = el('div', 'sheet'); var pn = el('div', 'panel');
          var big = el('img'); big.src = im.src; big.style.width = '100%'; big.style.borderRadius = '.6rem'; pn.appendChild(big);
          var closeB = el('button', 'primary', 'Close'); closeB.style.marginTop = '.6rem'; closeB.addEventListener('click', function () { ov.remove(); }); pn.appendChild(closeB);
          ov.appendChild(pn); ov.addEventListener('click', function (ev) { if (ev.target === ov) ov.remove(); });
          document.body.appendChild(ov);
        });
        box.appendChild(im); ph.appendChild(box);
      });
      p.appendChild(ph);
    }
    // Quick emoji reactions on shared notes
    if (!n.private || (n.visible_names && n.visible_names.length > 1)) {
      var rbar = el('div', 'note-rxbar');
      REACTS.forEach(function (x) {
        var who = (n.rx && n.rx[x[0]]) || [];
        var mine = S.me && who.indexOf(S.me.id) >= 0;
        var rb = el('button', mine ? 'on' : '', x[1] + (who.length ? ' ' + who.length : ''));
        rb.type = 'button'; rb.setAttribute('data-note-react', x[0]);
        rb.addEventListener('click', function () {
          api('POST', '/api/react', { kind: 'note', id: n.id, emoji: x[0], on: !mine }).then(function (r) {
            if (!r.ok) { banner(words(r.data.error), true); return; }
            loadNotes().then(function () {
              var fresh = S.notes.filter(function (z) { return z.id === n.id; })[0];
              if (fresh) noteViewSheet(fresh);
            });
          });
        });
        rbar.appendChild(rb);
      });
      p.appendChild(rbar);
    }
    var acts = el('div', 'row');
    var ed = el('button', 'primary', 'Edit'); ed.addEventListener('click', function () { noteFormSheet(n); }); acts.appendChild(ed);
    var pinB = el('button', null, n.pinned ? 'Unpin' : 'Pin');
    pinB.addEventListener('click', function () {
      api('POST', '/api/notes/pin', { id: n.id, pinned: !n.pinned }).then(function () { closeSheet(); loadNotes().catch(function () {}); });
    });
    acts.appendChild(pinB);
    var del = el('button', null, 'Delete');
    del.addEventListener('click', function () {
      if (!confirm('Delete this note?')) return;
      api('POST', '/api/notes/delete', { id: n.id }).then(function () { closeSheet(); loadNotes().catch(function () {}); });
    });
    acts.appendChild(del);
    var cl = el('button', 'link', 'Close'); cl.addEventListener('click', closeSheet); acts.appendChild(cl);
    p.appendChild(acts);
    $('sheet').classList.remove('hidden');
  }

  function noteFormSheet(n, preset) {
    var p = $('panel'); p.textContent = '';
    p.appendChild(el('h2', null, n ? 'Edit note' : 'New note'));
    var f = el('form'); p.appendChild(f);
    var title = field(f, 'Title', wrapField(inp('text', n ? n.title : (preset && preset.title) || '', 160), 160)); title.placeholder = 'Title (optional)';
    // Folder select
    var fOpts = [['', 'Notes (unfiled)']].concat(S.folders.map(function (fl) { return [fl.id, fl.name]; }));
    var defaultFid = n ? (n.folder_id || '') : (S.noteFolder !== 'all' && S.noteFolder !== 'unfiled' ? S.noteFolder : '');
    var folderSel = field(f, 'Folder', selectFrom(fOpts, defaultFid));
    var pinL = el('label', 'check'), pinCb = inp('checkbox'); pinCb.checked = !!(n && n.pinned);
    pinL.appendChild(pinCb); pinL.appendChild(el('span', null, 'Pin to top')); f.appendChild(pinL);
    var body = field(f, 'Write', el('textarea')); body.rows = 5; body.maxLength = 20000; body.placeholder = 'Start writing…'; body.value = n ? n.body : ((preset && preset.body) || '');

    // Checklist editor
    f.appendChild(el('label', 'f', 'Checklist'));
    var chkState = (n && n.items ? n.items : []).map(function (it) { return { id: it.id, text: it.text, checked: !!it.checked }; });
    var chkList = el('div'); f.appendChild(chkList);
    // 0.10.0: the "+" button used to do nothing unless something was already typed in the "Add checklist item…" box.
    // Now each checklist line is its own row, and "+" adds a new empty line right away and puts the cursor in it.
    // Pressing Return/Enter on the keyboard in a line also adds the next line (an empty line is simply not saved).
    function focusChk(idx) {
      var inputs = chkList.querySelectorAll('input[type=text]');
      var t = inputs[idx];
      if (!t) return;
      try { t.focus({ preventScroll: false }); } catch (e) { t.focus(); }
      try { t.setSelectionRange(t.value.length, t.value.length); } catch (e) { /* fine */ }
      try { t.scrollIntoView({ block: 'nearest' }); } catch (e) { /* fine */ }
    }
    function drawChkEdit(focusIdx) {
      chkList.textContent = '';
      chkState.forEach(function (it, idx) {
        var r = el('div', 'note-chk-edit');
        var cb = inp('checkbox'); cb.checked = it.checked; cb.setAttribute('aria-label', 'Checked'); cb.addEventListener('change', function () { it.checked = cb.checked; });
        var tx = inp('text', it.text, 500); tx.placeholder = 'Checklist item'; tx.setAttribute('aria-label', 'Checklist item ' + (idx + 1));
        tx.setAttribute('enterkeyhint', 'next'); tx.autocomplete = 'off';
        tx.addEventListener('input', function () { it.text = tx.value; });
        tx.addEventListener('keydown', function (ev) {
          if (ev.key !== 'Enter') return;
          ev.preventDefault();
          var at = chkState.indexOf(it);
          if (!tx.value.trim() && at === chkState.length - 1) return;   // already an empty last line: stay here
          chkState.splice(at + 1, 0, { id: uid('ni-'), text: '', checked: false });
          drawChkEdit(at + 1);
        });
        var rm = el('button', null, '\u00d7'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove item');
        rm.addEventListener('click', function () { chkState.splice(chkState.indexOf(it), 1); drawChkEdit(); });
        r.appendChild(cb); r.appendChild(tx); r.appendChild(rm); chkList.appendChild(r);
      });
      if (focusIdx != null) focusChk(focusIdx);
    }
    drawChkEdit();
    var addChkRow = el('div', 'note-chk-edit note-chk-add');
    var addChkBtn = el('button', null, '+ Add checklist item'); addChkBtn.type = 'button'; addChkBtn.id = 'noteaddchk';
    addChkBtn.setAttribute('aria-label', 'Add checklist item');
    function pushChk() {
      // if the last line is still empty, just go there instead of stacking empty lines
      var last = chkState[chkState.length - 1];
      if (!(last && !(last.text && last.text.trim()))) chkState.push({ id: uid('ni-'), text: '', checked: false });
      drawChkEdit(chkState.length - 1);
    }
    addChkBtn.addEventListener('click', pushChk);
    addChkRow.appendChild(addChkBtn); f.appendChild(addChkRow);

    // Photos editor
    f.appendChild(el('label', 'f', 'Photos'));
    var imgState = (n && n.images ? n.images.slice() : []);
    var phBox = el('div', 'note-photos'); f.appendChild(phBox);
    function drawPhotosEdit() {
      phBox.textContent = '';
      imgState.forEach(function (iid, idx) {
        var box = el('div', 'note-photo');
        var im = el('img'); im.src = '/api/images/' + iid + '.jpg'; im.alt = 'Photo';
        var rm = el('button', 'rm', '×'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove photo');
        rm.addEventListener('click', function () { imgState.splice(idx, 1); drawPhotosEdit(); });
        box.appendChild(im); box.appendChild(rm); phBox.appendChild(box);
      });
    }
    drawPhotosEdit();
    var photoStatus = el('p', 'small'); f.appendChild(photoStatus);
    var phInp = inp('file'); phInp.accept = 'image/*'; phInp.classList.add('hidden'); f.appendChild(phInp);
    var phBtn = el('button', null, '+ Add photo'); phBtn.type = 'button';
    phBtn.addEventListener('click', function () { phInp.click(); });
    f.appendChild(phBtn);
    // Same shrinking and upload as before (at most 1600 px, JPEG), used by "+ Add photo" and by pasting (0.10.0).
    function uploadNotePhoto(file) {
      return shrink(file, 1600, 0.85).then(function (blob) {
        return fetch('/api/images', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg', 'X-Requested-With': 'family-app' }, body: blob });
      }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); }).then(function (res) {
        if (!res.ok || !res.d.image_id) { photoStatus.textContent = words(res.d && res.d.error); return false; }
        imgState.push(res.d.image_id); drawPhotosEdit(); return true;
      }).catch(function () { photoStatus.textContent = 'Couldn’t upload that photo.'; return false; });
    }
    phInp.addEventListener('change', function () {
      var file = phInp.files && phInp.files[0]; phInp.value = '';
      if (!file) return;
      photoStatus.textContent = 'Uploading photo…';
      uploadNotePhoto(file).then(function (okUp) { if (okUp) photoStatus.textContent = ''; });
    });

    // 0.10.0: paste one or several photos into the Write box (or the Title) of a note. They are added under Photos,
    // exactly like photos added with "+ Add photo", and only become part of the note (with its "Who can see it") on Save.
    // Plain text pastes normally. If the clipboard has both text and a picture, the text is pasted too.
    var NOTE_PHOTOS_MAX = 20;   // the Umbrel keeps at most 20 photos per note
    var pasteBusy = false;
    function pastedImages(cd) {
      var out = [], seen = [];
      function add(fl) {
        if (!fl || !/^image\//.test(fl.type || '')) return;
        var key = fl.size + ':' + fl.type + ':' + (fl.name || '');
        if (seen.indexOf(key) >= 0) return;
        seen.push(key); out.push(fl);
      }
      for (var i = 0; cd.items && i < cd.items.length; i++) {
        var it = cd.items[i];
        if (it.kind === 'file' && /^image\//.test(it.type || '')) add(it.getAsFile());
      }
      for (var j = 0; cd.files && j < cd.files.length; j++) add(cd.files[j]);
      return out;
    }
    function onNotePaste(e) {
      var cd = e.clipboardData; if (!cd) return;
      var files = pastedImages(cd);
      if (!files.length) return;   // plain text: let the phone paste it normally
      e.preventDefault();
      var target = e.target, text = '';
      try { text = cd.getData('text/plain') || ''; } catch (err) { text = ''; }
      if (text && target && typeof target.selectionStart === 'number') {
        var a = target.selectionStart, b = target.selectionEnd;
        target.value = target.value.slice(0, a) + text + target.value.slice(b);
        try { target.setSelectionRange(a + text.length, a + text.length); } catch (err) { /* fine */ }
      }
      if (pasteBusy) { photoStatus.textContent = 'Still adding the last pasted photo… Try again in a moment.'; return; }
      var room = NOTE_PHOTOS_MAX - imgState.length;
      var skipped = 0;
      if (files.length > room) { skipped = files.length - Math.max(room, 0); files = files.slice(0, Math.max(room, 0)); }
      if (!files.length) { photoStatus.textContent = 'A note can have 20 photos.'; return; }
      pasteBusy = true;
      photoStatus.textContent = files.length > 1 ? 'Adding ' + files.length + ' pasted photos…' : 'Adding pasted photo…';
      var added = 0, chain = Promise.resolve();
      files.forEach(function (fl) { chain = chain.then(function () { return uploadNotePhoto(fl); }).then(function (okUp) { if (okUp) added++; }); });
      chain.then(function () {
        pasteBusy = false;
        if (added === files.length) photoStatus.textContent = skipped ? 'A note can have 20 photos, so ' + skipped + ' pasted photo' + (skipped > 1 ? 's were' : ' was') + ' left out.' : '';
      });
    }
    body.addEventListener('paste', onNotePaste);
    title.addEventListener('paste', onNotePaste);

    // Privacy: new notes default to private (Just me); user can share with Everyone or chosen family members
    var defaultVis = n ? (n.visible_to || null) : (preset && preset.shared ? null : (S.me ? [S.me.id] : null));
    var vis = visPicker(f, defaultVis, 'Who can see this?', true);
    var err = el('p', 'err hidden'); f.appendChild(err);
    var row = el('div', 'row'); f.appendChild(row);
    var sb = el('button', 'primary', 'Save'); sb.type = 'submit'; row.appendChild(sb);
    var cl = el('button', 'link', 'Cancel'); cl.type = 'button'; cl.addEventListener('click', closeSheet); row.appendChild(cl);
    f.addEventListener('submit', function (ev) {
      ev.preventDefault(); err.classList.add('hidden');
      var itemsOut = chkState.filter(function (x) { return x.text && x.text.trim(); }).map(function (x) { return { id: x.id, text: x.text.trim(), checked: !!x.checked }; });
      if (!title.value.trim() && !body.value.trim() && !itemsOut.length && !imgState.length) {
        err.textContent = 'Write something or add a checklist item or photo first.'; err.classList.remove('hidden'); return;
      }
      var payload = {
        id: n ? n.id : uid('n-'),
        folder_id: folderSel.value || null,
        title: title.value.trim(),
        body: body.value,
        pinned: pinCb.checked,
        items: itemsOut,
        images: imgState,
        visible_to: vis.value()
      };
      api('POST', '/api/notes', payload).then(function (r) {
        if (!r.ok) { err.textContent = words(r.data.error); err.classList.remove('hidden'); return; }
        closeSheet(); loadNotes().catch(function () {});
      }, function () { err.textContent = 'That needs a connection.'; err.classList.remove('hidden'); });
    });
    $('sheet').classList.remove('hidden');
  }

  // ---------------------------------------------------------------- 0.5.0: chat choices that aren't notifications
  function chatBox() {
    var box = el('div', 'card'); box.appendChild(el('h2', null, 'Chat'));
    var l = el('label', 'check'), c = inp('checkbox'); c.id = 'pref-receipts'; c.checked = S.chatPrefs.receipts !== false;
    l.appendChild(c); l.appendChild(el('span', null, 'Send read receipts')); box.appendChild(l);
    var msg = el('p', 'small', 'When this is on, people see “Seen by” once you’ve viewed their messages, notes, calendar items, or groceries. You always see theirs.');
    box.appendChild(msg);
    c.addEventListener('change', function () {
      api('POST', '/api/me/prefs', { receipts: c.checked }).then(function (r) {
        if (!r.ok) { msg.textContent = words(r.data.error); c.checked = !c.checked; return; }
        S.chatPrefs = r.data.chat_prefs; save('cprefs', S.chatPrefs);
      }, function () { msg.textContent = 'That needs a connection.'; c.checked = !c.checked; });
    });
    return box;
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
  // 0.14.0: per-person lock-screen privacy. Saved on the Umbrel for this person (all their phones).
  function lockPrivacyBox() {
    var box = el('div', 'card lockprivacy');
    box.appendChild(el('h2', null, 'Lock screen privacy'));
    var lab = el('label', 'check');
    var c = inp('checkbox'); c.id = 'lockhide'; c.disabled = true;
    lab.appendChild(c); lab.appendChild(el('span', null, 'Hide message text on lock screen'));
    box.appendChild(lab);
    box.appendChild(el('p', 'small', 'When this is on, your notifications only say \u201cNew message in Family\u201d. They don\u2019t show who sent it or what it says. This is saved for you on the Umbrel and applies to all your phones.'));
    var msg = el('p', 'small'); msg.id = 'lockhidemsg'; box.appendChild(msg);
    api('GET', '/api/push/lockhide').then(function (r) {
      if (r.ok) { c.checked = !!r.data.lock_hide; c.disabled = false; }
      else msg.textContent = 'Couldn\u2019t load this setting.';
    }, function () { msg.textContent = 'This setting needs a connection.'; });
    c.addEventListener('change', function () {
      var want = c.checked;
      api('POST', '/api/push/lockhide', { lock_hide: want }).then(function (r) {
        if (!r.ok) { c.checked = !want; msg.textContent = words(r.data.error); return; }
        c.checked = !!r.data.lock_hide;
        msg.textContent = c.checked ? 'Saved. Your notifications won\u2019t show message text.' : 'Saved. Your notifications show their usual text.';
      }, function () { c.checked = !want; msg.textContent = 'That needs a connection.'; });
    });
    return box;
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
      function save1(body) { api('POST', '/api/push/prefs', body).then(function (r) { if (!r.ok) msg.textContent = words(r.data.error); }, function () { msg.textContent = 'That needs a connection.'; }); }
      function tick(key, text) {
        var l = el('label', 'check'), c = inp('checkbox'); c.checked = !!pr[key]; c.setAttribute('data-pref', key);
        c.addEventListener('change', function () { var b = {}; b[key] = c.checked; save1(b); });
        l.appendChild(c); l.appendChild(el('span', null, text)); prefsBox.appendChild(l);
      }
      prefsBox.appendChild(el('p', 'prefgroup', 'Chat'));
      tick('chat', 'New messages (family chat and your private chats)');
      tick('reactions', 'Reactions to my messages');
      tick('preview', 'Show the message text (otherwise just who sent it)');
      prefsBox.appendChild(el('p', 'prefgroup', 'Calendar'));
      tick('calendar', 'When someone adds an event');
      tick('cal_alerts', 'Alerts before events start');
      prefsBox.appendChild(el('p', 'prefgroup', 'Reminders'));
      tick('reminders', 'When a calendar to-do is due (and \u201cremind again\u201d)');
      prefsBox.appendChild(el('p', 'prefgroup', 'Groceries'));
      var g = el('select'); g.id = 'pref-grocery';
      [['each', 'Every item someone adds'], ['daily', 'One summary a day'], ['off', 'Off']].forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; g.appendChild(x); });
      g.value = pr.grocery || 'daily'; prefsBox.appendChild(g);
      var tw = el('div'); var tl = el('label', 'f', 'Summary time'); var t = inp('time', pr.grocery_time || '17:00'); t.id = 'pref-grocery-time';
      tw.appendChild(tl); tw.appendChild(t); prefsBox.appendChild(tw);
      if (S.me && S.me.role === 'admin') {
        prefsBox.appendChild(el('p', 'prefgroup', 'Caretaker alerts (admins)'));
        var ct = el('select'); ct.id = 'pref-caretaker';
        [['problems', 'Problems only'], ['all', 'Everything it does'], ['off', 'Off']].forEach(function (o) { var x = el('option', null, o[1]); x.value = o[0]; ct.appendChild(x); });
        ct.value = pr.caretaker || 'problems'; prefsBox.appendChild(ct);
        ct.addEventListener('change', function () { save1({ caretaker: ct.value }); });
        var lp = el('p', 'small', 'A restart, a safety copy that failed, low storage, or something it couldn\u2019t fix. See the full list on the '); var la = el('a', null, 'status page');
        la.href = '/status/'; la.target = '_blank'; la.rel = 'noopener'; lp.appendChild(la); lp.appendChild(document.createTextNode('.')); prefsBox.appendChild(lp);
      }
      prefsBox.appendChild(el('p', 'small', 'The summary only comes if someone else added something new. You\u2019re never told about things you added yourself.'));
      function syncG() { tw.classList.toggle('hidden', g.value !== 'daily'); } syncG();
      g.addEventListener('change', function () { syncG(); save1({ grocery: g.value }); });
      t.addEventListener('change', function () { if (t.value) save1({ grocery_time: t.value }); });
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
  function refresh() { return Promise.all([loadToday(), loadChat(), loadRooms(), loadGrocery(), loadEvents(), loadTodos(), loadNotes(), loadUnread()]).catch(function () {}); }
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
    if (!document.hidden) { presence(true); flush(); refresh(); poll(); setTimeout(markSeen, 1500); setTimeout(markRead, 1500); } else presence(false);
  });
  window.addEventListener('pagehide', function () { presence(false); });
  window.addEventListener('pageshow', function () { flush(); refresh(); });   // 0.8.0: back from the background (or from the back/forward cache)
  window.addEventListener('focus', function () { flush(); });
  setInterval(flush, 15000);

  // ---------------------------------------------------------------- start: show the saved copy first, then fresh data
  S.me = load('me', null);
  var cm = load('msgs', null); if (cm) { S.msgs = (cm.list || []).sort(byWritten); S.oldest = cm.oldest; S.lastSeq = Math.max(cm.top || 0, maxSeq(S.msgs)); }
  S.items = load('items', []);
  S.events = load('events', []);
  S.todos = load('todos', []); S.notes = load('notes', []); S.folders = load('folders', []);
  S.exp = load('exp', {}); S.gs = load('gs', {}); S.rx = load('rx', {}); S.chatPrefs = load('cprefs', { receipts: true });
  drawUnreadBadge();
  S.rooms = load('rooms', []); S.rmsgs = load('rmsgs', {}); S.room = load('room', null); if (S.room && !roomById(S.room)) S.room = null;
  show(({ '#chat': 'chat', '#grocery': 'grocery', '#calendar': 'calendar', '#notes': 'notes', '#reminders': 'calendar' })[location.hash] || 'today');
  if (!document.hidden) presence(true);
  refresh().then(function () { flush(); poll(); if (location.hash === '#settings') $('mebtn').click(); });
  window.__famReady = true;

  // ---- always end up on the newest version
  // (1) the service worker: look for a new one at start and every time the app comes back to the screen
  var hadController = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
  function composing() { return !$('sheet').classList.contains('hidden') || !!$('text').value || !!S.attach || (S.tray && S.tray.length > 0) || load('outbox', []).length > 0; }
  function newerReady(reason) {
    // a newer app is available: switch to it now, unless something is half-typed or waiting to send
    if (!composing() && window.famAutoRefreshOnce && window.famAutoRefreshOnce()) return;
    banner('Family has been updated. Reload to get the new version.', false);
    var b = $('banner'); var rl = el('button', 'link', 'Reload'); rl.addEventListener('click', function () { window.famWipeAndReload ? window.famWipeAndReload() : location.reload(); }); b.appendChild(document.createTextNode(' ')); b.appendChild(rl);
  }
  var swReg = null;
  function checkForUpdate() {
    if (swReg) swReg.update().catch(function () {});
    // (2) compare with the Umbrel's version (also catches a phone that kept the app open in the background)
    if (navigator.onLine === false) return;
    fetch('/api/version', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (d && d.version && d.version !== VERSION) newerReady('server');
    }).catch(function () {});
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(function (reg) { swReg = reg; reg.update().catch(function () {}); }).catch(function () {});
    navigator.serviceWorker.addEventListener('controllerchange', function () { if (hadController) newerReady('worker'); hadController = true; });
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) checkForUpdate(); });
  setTimeout(checkForUpdate, 3000);

  // ---------------------------------------------------------------- 0.11.0: keyboard and layout
  // Justin's iPhone: after leaving the app and coming back, the keyboard was still up, the compose bar was hidden behind it,
  // and the layout stayed squished until he tapped the keyboard's Done button.
  // (a) Tapping outside the box being typed in (message list, header, empty space) puts the keyboard away.
  // (b) The app is sized to the visible area (visualViewport). Whenever the keyboard closes, or the app comes back,
  //     the size is measured again and any leftover offset is cleared, so the layout always returns to full screen.
  // (c) While typing, the compose bar sits just above the keyboard.
  var kbApp = document.querySelector('.app');
  function isTypingField(e) {
    if (!e) return false;
    if (e.tagName === 'TEXTAREA') return true;
    if (e.tagName === 'INPUT') return ['text', 'search', 'email', 'password', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', ''].indexOf(e.type) >= 0;
    return !!e.isContentEditable;
  }
  function kbResetStyles() {
    var st = document.documentElement.style;
    st.removeProperty('--app-h'); st.removeProperty('--app-top');
    document.documentElement.classList.remove('kb-sized');
    if (kbApp) { kbApp.style.height = ''; kbApp.style.transform = ''; kbApp.style.top = ''; }
    document.body.style.height = ''; document.body.style.transform = '';
  }
  function kbSync() {
    var vv = window.visualViewport;
    if (!vv) { kbResetStyles(); return; }
    var typing = isTypingField(document.activeElement);
    var shrunk = (window.innerHeight - vv.height) > 80 || vv.offsetTop > 0;
    if (document.hidden) { kbResetStyles(); return; }
    if (typing && shrunk) {
      // keyboard open: fit the app into the visible part of the screen, right above the keyboard
      document.documentElement.style.setProperty('--app-h', Math.round(vv.height) + 'px');
      document.documentElement.style.setProperty('--app-top', Math.round(vv.offsetTop) + 'px');
      document.documentElement.classList.add('kb-sized');
    } else {
      kbResetStyles();
      if (!typing && (window.scrollY || window.scrollX)) window.scrollTo(0, 0);
    }
  }
  function kbSoon() { setTimeout(kbSync, 0); setTimeout(kbSync, 120); setTimeout(kbSync, 400); }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', kbSync);
    window.visualViewport.addEventListener('scroll', kbSync);
  }
  window.addEventListener('resize', kbSync);
  window.addEventListener('orientationchange', kbSoon);
  window.addEventListener('pageshow', kbSoon);
  window.addEventListener('pagehide', function () { var a = document.activeElement; if (isTypingField(a)) a.blur(); kbResetStyles(); });
  document.addEventListener('focusin', kbSoon);
  document.addEventListener('focusout', kbSoon);
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { var a = document.activeElement; if (isTypingField(a)) a.blur(); kbResetStyles(); }
    else kbSoon();
  });
  kbSync();

  // (a) tap outside the focused box puts the keyboard away; taps on buttons, links, bubbles and menus still do their job
  document.addEventListener('pointerdown', function (e) {
    var a = document.activeElement;
    if (!isTypingField(a)) return;
    var t = e.target;
    if (!t || t === a) return;
    if (t.closest && (t.closest('input, textarea, select, [contenteditable="true"], label') || t.closest('.composer') || t.closest('.add'))) return;
    if (t.closest && t.closest('#sheet, #attach, .infodlg')) return;   // 0.18.1: a tap in a sheet or the preview tray keeps the keyboard, so the sheet doesn't jump and drop the tap
    if (a.closest && t.closest && a.closest('form') && a.closest('form') === t.closest('form') && t.closest('button')) return;
    a.blur();
  }, true);

  // 0.12.0 staples
  S.staples = [];
  function drawStaples() {
    var box = $('staplelist'); if (!box) return;
    box.textContent = '';
    if (!S.staples.length) { box.appendChild(el('p', 'small', 'No staples yet. Add one below.')); return; }
    S.staples.forEach(function (s) {
      var row = el('div', 'staplerow');
      row.appendChild(el('span', 'staplename', s.text));
      var b = el('button', 'primary staplebtn', 'Opened the backup'); b.type = 'button';
      b.addEventListener('click', function () {
        api('POST', '/api/staples/restock', { id: s.id }).then(function (r) {
          if (!r.ok) { banner(words(r.data.error), true); return; }
          var msg = row.querySelector('.staplemsg');
          if (!msg) { msg = el('span', 'staplemsg'); row.appendChild(msg); }
          msg.textContent = '\u2713 Added to groceries'; banner('\u2713 Added to groceries'); setTimeout(function () { if ($('banner').textContent.indexOf('Added to groceries') >= 0) banner(''); }, 2500);
          loadGrocery();
        }, function () { banner('Adding needs a connection.', true); });
      });
      var x = el('button', 'staplex', '\u2715'); x.type = 'button'; x.setAttribute('aria-label', 'Remove ' + s.text);
      x.addEventListener('click', function () {
        api('POST', '/api/staples/delete', { id: s.id }).then(function (r) {
          if (r.ok) { S.staples = r.data.items || []; drawStaples(); }
        });
      });
      row.appendChild(b); row.appendChild(x);
      box.appendChild(row);
    });
  }
  function loadStaples() {
    return api('GET', '/api/staples').then(function (r) {
      if (!r.ok) return;
      S.staples = r.data.items || [];
      drawStaples();
    });
  }
  if ($('stapleform')) $('stapleform').addEventListener('submit', function (e) {
    e.preventDefault();
    var t = $('stapleitem').value.trim();
    if (!t) return;
    api('POST', '/api/staples', { text: t }).then(function (r) {
      if (!r.ok) { banner(words(r.data.error), true); return; }
      $('stapleitem').value = '';
      S.staples = r.data.items || []; drawStaples();
    }, function () { banner('Adding needs a connection.', true); });
  });
})();
