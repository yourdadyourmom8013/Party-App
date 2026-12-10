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
