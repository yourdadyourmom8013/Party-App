(function () {
  var H = { 'Content-Type': 'application/json', 'X-Requested-With': 'family-app' };
  function refresh() {
    fetch('/admin/api/pin-status', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      document.getElementById('pinstate').textContent = d.pin_set ? 'A PIN is set. Saving a new one replaces it.' : 'No PIN yet. Set one below.';
    });
    fetch('/admin/api/requests', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      var box = document.getElementById('requests');
      if (!d.pending || !d.pending.length) return;
      box.textContent = '';
      d.pending.forEach(function (q) {
        var s = document.createElement('section'); s.className = 'card';
        ['title', 'what', 'affects', 'risk', 'backup', 'undo', 'check'].forEach(function (k) {
          var p = document.createElement(k === 'title' ? 'h3' : 'p'); p.textContent = (k === 'title' ? '' : k.toUpperCase() + ': ') + q.card[k]; s.appendChild(p);
        });
        var a = document.createElement('button'); a.className = 'approve'; a.textContent = 'Approve';
        var n = document.createElement('button'); n.className = 'decline'; n.textContent = 'Not now';
        var m = document.createElement('p');
        function go(dec) {
          fetch('/admin/api/decide', { method: 'POST', headers: H, body: JSON.stringify({ request_id: q.id, decision: dec }) })
            .then(function (r) { return r.json(); }).then(function (d) { m.textContent = d.ok ? 'Done: ' + d.status : (d.error || 'Error'); });
        }
        a.onclick = function () { go('approve'); }; n.onclick = function () { go('decline'); };
        s.appendChild(a); s.appendChild(n); s.appendChild(m); box.appendChild(s);
      });
    });
  }
  document.getElementById('setpin').addEventListener('click', function () {
    var a = document.getElementById('pin1').value, b = document.getElementById('pin2').value, m = document.getElementById('pinmsg');
    if (a !== b) { m.textContent = 'The two PINs don\u2019t match.'; return; }
    fetch('/admin/api/set-pin', { method: 'POST', headers: H, body: JSON.stringify({ pin: a }) })
      .then(function (r) { return r.json(); }).then(function (d) {
        document.getElementById('pin1').value = ''; document.getElementById('pin2').value = '';
        m.textContent = d.ok ? 'Saved.' : (d.error || 'Error'); refresh();
      });
  });
  refresh();
})();
(function () {
  var H = { 'Content-Type': 'application/json', 'X-Requested-With': 'family-app' };
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  var WORDS = { 'name-needed': 'Type a name first.', 'name-already-used': 'Someone already has that name. To give them a new code, use the button next to their name.',
    'database-unavailable': 'The app is having trouble. See the status page.', 'update-waiting': 'The app is finishing an update. Try again in a few minutes.',
    'person-is-turned-off': 'Turn this person back on first.' };
  function post(path, body) {
    return fetch(path, { method: 'POST', headers: H, body: JSON.stringify(body) }).then(function (r) { return r.json(); });
  }
  function showCode(d) {
    var out = document.getElementById('codeout'); out.textContent = '';
    if (!d.ok) { out.appendChild(el('p', null, WORDS[d.error] || ('Error: ' + d.error))); return; }
    out.appendChild(el('p', null, 'One-time code for ' + d['for'] + '. It works once, until ' + d.expires_et + '. It is shown only now.'));
    out.appendChild(el('p', 'code', d.code));
    if (d.link) { out.appendChild(el('p', 'small', 'Or this link, which fills the code in for them:')); out.appendChild(el('p', 'code small', d.link)); }
    out.appendChild(el('p', 'small', 'On their iPhone: Tailscale on. In Safari open the Family address, tap Share > Add to Home Screen, open Family from the new icon, type this code, tap Sign in.'));
  }
  function members() {
    fetch('/admin/api/family/members', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      var box = document.getElementById('members'); box.textContent = '';
      if (!d.members) { box.appendChild(el('p', null, WORDS[d.error] || 'Could not load the family list.')); return; }
      if (!d.members.length) box.appendChild(el('p', null, 'Nobody yet. Start by making a code for yourself (tick Admin).'));
      d.members.forEach(function (m) {
        var s = el('section', 'card');
        s.appendChild(el('h3', null, m.name + (m.role === 'admin' ? ' (admin)' : '') + (m.disabled ? ' \u2014 turned off' : '')));
        s.appendChild(el('p', 'small', m.devices + ' signed-in device(s). Last used ' + m.last_seen_et + '.'));
        var msg = el('p');
        function act(label, path, cls, ask) {
          var b = el('button', cls, label);
          b.addEventListener('click', function () {
            if (ask && !confirm(ask)) return;
            post(path, { user_id: m.id }).then(function (r) {
              if (path.indexOf('/code') > 0) { showCode(r); document.getElementById('codeout').scrollIntoView(); }
              else { msg.textContent = r.ok ? 'Done.' : (WORDS[r.error] || r.error); }
              members();
            });
          });
          s.appendChild(b);
        }
        if (!m.disabled) {
          act('New code for a new phone', '/admin/api/family/code', 'approve');
          act('Sign out everywhere', '/admin/api/family/signout', 'decline', 'Sign ' + m.name + ' out on all their devices? They will need a new code.');
          act('Turn off', '/admin/api/family/disable', 'decline', 'Turn off ' + m.name + '? They are signed out and can\u2019t sign in. Their messages are kept.');
        } else {
          act('Turn back on', '/admin/api/family/enable', 'approve');
        }
        s.appendChild(msg); box.appendChild(s);
      });
      var oc = document.getElementById('openCodes');
      oc.textContent = d.open_codes && d.open_codes.length ? 'Unused codes waiting: ' + d.open_codes.map(function (c) { return c['for'] + ' (until ' + c.expires_et + ')'; }).join('; ') : '';
    }).catch(function () { document.getElementById('members').textContent = 'Could not reach the app.'; });
  }
  document.getElementById('makecode').addEventListener('click', function () {
    var n = document.getElementById('newname'), a = document.getElementById('newadmin');
    post('/admin/api/family/code', { name: n.value.trim(), role: a.checked ? 'admin' : 'member' }).then(function (d) {
      showCode(d); if (d.ok) { n.value = ''; a.checked = false; } members();
    });
  });
  members();
})();
