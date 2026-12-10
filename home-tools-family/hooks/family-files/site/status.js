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
