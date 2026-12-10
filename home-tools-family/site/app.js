(function () {
  var health = document.getElementById('health');
  function show(cls, text) { health.className = 'light ' + cls; health.textContent = text; }
  function load() {
    fetch('/api/readyz', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ready) { show('green', 'The app is running.'); } else { show('red', 'The app has a problem. See the status page.'); }
    }).catch(function () { show('red', 'Can\u2019t reach the app. Is Tailscale on? See the status page.'); });
    fetch('/api/board', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (d) {
      var ul = document.getElementById('notes'); ul.textContent = '';
      (d.notes || []).forEach(function (n) {
        var li = document.createElement('li');
        li.textContent = n.author + ': ' + n.body;
        ul.appendChild(li);
      });
    }).catch(function () {});
  }
  document.getElementById('note').addEventListener('submit', function (e) {
    e.preventDefault();
    var a = document.getElementById('author').value.trim(), b = document.getElementById('body').value.trim();
    if (!a || !b) return;
    var id = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random();
    fetch('/api/board', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, author: a, body: b }) }).then(function () {
      document.getElementById('body').value = ''; load();
    });
  });
  load();
})();
