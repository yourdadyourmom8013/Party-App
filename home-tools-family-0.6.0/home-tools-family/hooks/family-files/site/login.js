(function () {
  var form = document.getElementById('form'), input = document.getElementById('code'), msg = document.getElementById('msg');
  var WORDS = {
    'code-not-valid': 'That code didn\u2019t work. Check it and try again, or ask Justin for a new one.',
    'code-used': 'That code was already used. Ask Justin for a new one.',
    'code-expired': 'That code has expired. Ask Justin for a new one.',
    'too-many-tries': 'Too many wrong codes were tried. Wait 15 minutes, then try again.',
    'database-unavailable': 'The app is having trouble right now. See the status page.',
    'update-waiting': 'The app is finishing an update. Try again in a few minutes.'
  };
  function fromLink() {
    var m = /[#&]join=([A-Za-z0-9-]{10,16})/.exec(location.hash || '');
    if (m) {
      input.value = m[1].toUpperCase();
      history.replaceState(null, '', '/login.html');  // keep the code out of history
      msg.textContent = 'Your code is filled in. Tap Sign in.';
    }
  }
  fromLink();
  window.addEventListener('hashchange', fromLink);
  fetch('/api/auth/state', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d.signed_in) return;
      document.getElementById('signedin').classList.remove('hidden');
      if (!input.value) location.replace('/');  // already signed in (e.g. the icon was added on this page): go to the app
    }).catch(function () {});
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var code = input.value.trim();
    if (!code) { msg.textContent = 'Type your code first.'; return; }
    var btn = document.getElementById('go'); btn.disabled = true; msg.textContent = 'Checking\u2026';
    fetch('/api/auth/redeem', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'family-app' },
      body: JSON.stringify({ code: code }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        btn.disabled = false;
        if (x.ok) { input.value = ''; msg.textContent = 'Welcome, ' + x.d.name + '!'; location.replace('/'); return; }
        msg.textContent = WORDS[x.d.error] || 'Something went wrong. Try again in a minute.';
      })
      .catch(function () { btn.disabled = false; msg.textContent = 'Can\u2019t reach the app. Is Tailscale on?'; });
  });
})();
