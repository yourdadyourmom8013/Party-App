(function () {
  function decide(card, decision) {
    var pin = card.querySelector('.pin').value, msg = card.querySelector('.msg');
    if (!pin) { msg.textContent = 'Type your approval PIN first.'; return; }
    msg.textContent = 'Sending…';
    fetch('/status/api/decide', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'family-app' },
      body: JSON.stringify({ request_id: card.getAttribute('data-request'), pin: pin, decision: decision })
    }).then(function (r) { return r.json(); }).then(function (d) {
      card.querySelector('.pin').value = '';
      msg.textContent = d.ok ? (decision === 'approve' ? 'Approved. It will run within a minute. Pull down to refresh.' : 'OK, not now.') : (d.error || 'Something went wrong.');
    }).catch(function () { msg.textContent = 'Could not reach the caretaker. Try again in a minute.'; });
  }
  Array.prototype.forEach.call(document.querySelectorAll('.card[data-request]'), function (card) {
    card.querySelector('.approve').addEventListener('click', function () { decide(card, 'approve'); });
    card.querySelector('.decline').addEventListener('click', function () { decide(card, 'decline'); });
  });
})();

// "What the caretaker did": the last 7 days in plain English. Shown only to a signed-in Family admin (or on the
// owner page, which already sits behind the Umbrel login). Everyone else on the tailnet just sees this note.
(function () {
  var box = document.getElementById('activity');
  if (!box) return;
  function note(t) { box.textContent = ''; var p = document.createElement('p'); p.className = 'small'; p.textContent = t; box.appendChild(p); }
  function draw(days) {
    box.textContent = '';
    days.forEach(function (d) {
      var h = document.createElement('h3'); h.textContent = d.label; box.appendChild(h);
      var ul = document.createElement('ul');
      if (!d.items.length) { var e = document.createElement('li'); e.className = 'small'; e.textContent = 'Nothing yet today.'; ul.appendChild(e); }
      d.items.forEach(function (i) {
        var li = document.createElement('li'); if (i.problem) li.className = 'prob';
        var t = document.createElement('span'); t.className = 'small'; t.textContent = i.time + ' \u2014 ';
        li.appendChild(t); li.appendChild(document.createTextNode(i.text)); ul.appendChild(li);
      });
      box.appendChild(ul);
    });
    var p = document.createElement('p'); p.className = 'small';
    p.textContent = 'Times are Eastern Time. The caretaker never reads chats, calendar items or lists; this list only has what it did.';
    box.appendChild(p);
  }
  function get(url) { return fetch(url, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-Requested-With': 'family-app' } }); }
  get('/admin/api/activity').then(function (r) { return r.ok ? r : Promise.reject('no-owner'); }).catch(function () { return get('/api/caretaker/activity'); })
    .then(function (r) {
      if (r.ok) return r.json().then(function (d) { draw(d.days || []); });
      if (r.status === 401) return note('To see what the caretaker did, open Family from its icon and sign in as an admin, then come back to this page.');
      if (r.status === 403) return note('This list is for admins only.');
      note('Family isn\u2019t answering right now, so this list can\u2019t load. The owner page (Umbrel dashboard \u203a Family \u203a Open) shows it too.');
    }).catch(function () { note('This list couldn\u2019t load. Try again in a minute.'); });
})();
