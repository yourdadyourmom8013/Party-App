(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var who = null;
  var mode = "setup";
  var st = null;
  var keepPrivate = false;
  var busy = false;
  var extra = []; // transient bubbles: {kind, text, undo}
  var drafts = { setup: "", log: "" };

  function store(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  function api(path, body, timeoutMs) {
    var opts = body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {};
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    if (ctrl) opts.signal = ctrl.signal;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 60000) : null;
    return fetch(path, opts).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var err = new Error(j.error || "Something went wrong. Please try again."); err.status = r.status; throw err; }
        return j;
      });
    }, function (e) {
      if (timer) clearTimeout(timer);
      // fetch only rejects when the phone couldn't reach the server (or the request timed out).
      var err = new Error("offline");
      err.offline = true;
      throw err;
    });
  }

  // ------------------------------------------------ 0.2.0 phone helper
  var HKEY = "fm.helper.v1";
  var phone = (function () { try { var v = JSON.parse(load(HKEY) || "null"); if (v && Array.isArray(v.incidents)) return v; } catch (e) {} return { incidents: [], unreachable: false }; })();
  function savePhone() { store(HKEY, JSON.stringify(phone)); }
  function phoneNote(kind, text, level) {
    var last = phone.incidents[phone.incidents.length - 1];
    if (last && last.kind === kind && Date.now() - last.at < 60000) { last.count = (last.count || 1) + 1; last.at = Date.now(); savePhone(); return; }
    phone.incidents.push({ at: Date.now(), kind: kind, text: text, level: level || "fixed" });
    if (phone.incidents.length > 30) phone.incidents.splice(0, phone.incidents.length - 30);
    savePhone();
  }
  var serverHelper = null; // last /api/helper answer, or {error:true}
  var conn = "unknown"; // ok | offline | server
  var retryTimer = null;
  var flushing = false;

  function queueLoad() { try { var q = JSON.parse(load("fm.queue") || "[]"); return Array.isArray(q) ? q : []; } catch (e) { return []; } }
  function queueSave(q) { store("fm.queue", JSON.stringify(q)); }
  function newId() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }

  function setConn(next) {
    // A reply that was already on its way before the phone went offline must not count as "back".
    if (next === "ok" && typeof navigator !== "undefined" && navigator.onLine === false) next = "offline";
    if (next === "offline" && conn !== "offline") {
      if (!phone.unreachable) { phone.unreachable = true; phoneNote("umbrel-unreachable", "This phone can't reach your Umbrel. Is Tailscale on?", "info"); }
    }
    if (next === "ok" && phone.unreachable) {
      phone.unreachable = false;
      phoneNote("umbrel-reachable", "This phone can reach your Umbrel again.", "info");
    }
    if (next === "server" && conn !== "server") phoneNote("server-problem", "Your Umbrel answered, but Family Money had a problem. I'll keep trying.", "fixed");
    if (next === "ok" && conn === "server") phoneNote("server-back", "Family Money on your Umbrel is answering again.", "fixed");
    conn = next;
    savePhone();
    paintBanner();
    if (next !== "ok") scheduleRetry(); 
  }

  function paintBanner() {
    var b = $("connBanner");
    if (!b) return;
    var q = queueLoad();
    if (conn === "offline" || (q.length && phone.unreachable)) {
      b.hidden = false;
      b.textContent = "This phone can't reach your Umbrel. Is Tailscale on?" + (q.length ? " Your answer is saved on this phone and will be sent when it's back." : "");
    } else if (q.length) {
      b.hidden = false;
      b.textContent = "Sending your saved answer…";
    } else {
      b.hidden = true;
    }
  }

  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      checkConnection().then(function (ok) {
        if (ok) return flushQueue().then(function () { if (who && !busy) return refresh(true); });
        scheduleRetry();
      });
    }, 5000);
  }

  function checkConnection() {
    return api("api/ping", null, 8000).then(function () { setConn("ok"); return true; }, function (e) {
      setConn(e.offline ? "offline" : "server");
      return false;
    });
  }

  function flushQueue() {
    if (flushing) return Promise.resolve();
    var q = queueLoad();
    if (!q.length) { paintBanner(); return Promise.resolve(); }
    flushing = true;
    var item = q[0];
    return api(item.path, item.body, 60000).then(function (res) {
      var q2 = queueLoad().filter(function (x) { return x.id !== item.id; });
      queueSave(q2);
      phoneNote("resent", "An answer that was waiting on this phone was sent to your Umbrel.", "fixed");
      if (who && res.state && item.body.who === who) {
        st = res.state;
        extra = [];
        if (res.saved) extra.push({ kind: "saved", text: "✓ " + res.saved });
        render();
      }
      flushing = false;
      return flushQueue();
    }, function (e) {
      flushing = false;
      if (e.offline) { setConn("offline"); scheduleRetry(); return; }
      // The server answered but refused (for example the question was already answered). Drop it and explain.
      var q3 = queueLoad().filter(function (x) { return x.id !== item.id; });
      queueSave(q3);
      phoneNote("resend-refused", "An answer that was waiting on this phone couldn't be saved: " + (e.message || ""), "fixed");
      if (who) { extra.push({ kind: "error", text: "Your waiting answer couldn't be saved: " + (e.message || "") }); }
      setConn(e.status >= 500 && e.status !== 503 ? "server" : "ok");
      return flushQueue();
    });
  }

  function queueItem(path, body, shown) {
    var q = queueLoad();
    q.push({ id: body.id, path: path, body: body, shown: shown });
    queueSave(q);
    phoneNote("queued", "This phone couldn't reach your Umbrel, so your answer is saved on this phone until it's back.", "info");
    paintBanner();
    scheduleRetry();
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  function bubble(side, text, cls, hint, forWho) {
    var row = el("div", "row " + side);
    var b = el("div", "bubble" + (cls ? " " + cls : ""));
    if (forWho) b.appendChild(el("span", "forwho", forWho));
    b.appendChild(document.createTextNode(text));
    if (hint) b.appendChild(el("span", "hint", hint));
    row.appendChild(b);
    return row;
  }

  function undoButton() {
    var wrap = el("div", "choices");
    var b = el("button", "choice undo", "↩ Undo");
    b.type = "button";
    b.setAttribute("data-action", "undo");
    b.addEventListener("click", doUndo);
    wrap.appendChild(b);
    return wrap;
  }

  function render() {
    if (!st) return;
    var m = $("messages");
    m.innerHTML = "";
    $("titleWho").textContent = "Hi, " + who + "!";
    var p = st.progress;
    $("progressText").textContent = p.done + " of " + p.total + " done";
    $("barFill").style.width = (p.total ? Math.round(100 * p.done / p.total) : 0) + "%";
    $("tabSetup").classList.toggle("active", mode === "setup");
    $("tabLog").classList.toggle("active", mode === "log");

    var undoShown = false;
    if (mode === "setup") {
      var q = st.question;
      var sec = q ? q.section : (p.myLeft === 0 ? "✅ Your questions are done" : "");
      if (q) {
        var s = p.sections.filter(function (x) { return x.name === q.section; })[0];
        if (s) sec = q.section + "  ·  " + s.done + " of " + s.total + " in this part";
      }
      $("sectionText").textContent = sec;
      $("progressBox").hidden = false;

      m.appendChild(bubble("helper", "Hi " + who + "! I'll ask one question at a time. Tap a button or type your answer. You can say \"same\", \"skip\", or tap 🔒 Keep private."));
      st.history.forEach(function (h) {
        m.appendChild(bubble("helper", h.question, null, null, h.section));
        m.appendChild(bubble("me", h.answer + (h.private ? " 🔒" : "")));
        m.appendChild(bubble("helper", "✓ " + h.saved, "saved"));
      });

      if (q) {
        m.appendChild(bubble("helper", q.text, null, q.hint ? "💡 " + q.hint : null, q.forWho ? "👤 Just for " + q.forWho : q.section));
        var ch = el("div", "choices");
        ch.id = "choices";
        q.buttons.forEach(function (bt) {
          var b = el("button", "choice" + (bt.style === "primary" ? " primary" : ""), bt.label);
          b.type = "button";
          b.setAttribute("data-answer", bt.answer);
          b.addEventListener("click", function () { sendAnswer(bt.answer, bt.label); });
          ch.appendChild(b);
        });
        m.appendChild(ch);
      } else if (p.otherLeft > 0) {
        m.appendChild(bubble("helper", "🎉 You're all caught up! " + p.other + " still has " + p.otherLeft + (p.otherLeft === 1 ? " question" : " questions") + " just for " + p.other + ". You can log spending anytime."));
      } else {
        m.appendChild(bubble("helper", "🎉 All setup questions are done! You can log spending anytime with the Log spending tab."));
      }
    } else {
      $("progressBox").hidden = true;
      m.appendChild(bubble("helper", "Log spending here, " + who + ". Type an amount and what it was for.", null,
        "Examples:  45 groceries   ·   $12.50 coffee private   ·   got paid 1650.26"));
      if (st.logs.length) {
        m.appendChild(bubble("center", "Your recent entries", "note"));
        st.logs.forEach(function (l) {
          var t = (l.direction === "income" ? "Got paid " : "") + l.amount + " · " + l.category + (l.note ? " at " + l.note : "") + (l.private ? " 🔒 private" : "");
          m.appendChild(bubble("me", t, "log-item"));
        });
      }
      if (st.rollups && st.rollups.length) {
        st.rollups.forEach(function (r) { m.appendChild(bubble("helper", r)); });
      }
    }

    extra.forEach(function (x) {
      if (x.kind === "me") m.appendChild(bubble("me", x.text));
      else if (x.kind === "error") m.appendChild(bubble("helper", x.text, "error"));
      else if (x.kind === "saved" && mode === "log") m.appendChild(bubble("helper", x.text, "saved"));
      else if (x.kind === "helper") m.appendChild(bubble("helper", x.text));
    });
    queueLoad().forEach(function (qi) {
      if (qi.body.who !== who) return;
      if ((qi.path === "api/log") !== (mode === "log")) return;
      m.appendChild(bubble("me", qi.shown || "", "queued"));
      m.appendChild(bubble("helper", "⏳ Waiting to send. I'll send it when your Umbrel is reachable again."));
    });
    // Offer Undo for this person's own last change, in the tab where that change was made.
    if (st.undo && ((mode === "setup" && st.undo.label === "answer") || (mode === "log" && st.undo.label === "log"))) {
      m.appendChild(undoButton());
    }
    $("privateRow").hidden = mode === "setup" && st.question && !st.question.privateAllowed;
    $("input").placeholder = mode === "log" ? "e.g. 45 groceries" : "Type your answer";
    m.scrollTop = m.scrollHeight;
  }

  function setBusy(b) {
    busy = b;
    $("sendBtn").disabled = b;
    Array.prototype.forEach.call(document.querySelectorAll(".choice"), function (c) { c.disabled = b; });
  }

  function refresh(silent) {
    return api("api/state?who=" + encodeURIComponent(who)).then(function (s) { st = s; setConn("ok"); render(); })
      .catch(function (e) {
        if (e.offline) { setConn("offline"); if (st) render(); return; }
        if (e.status >= 500 && e.status !== 503) setConn("server");
        if (!silent) extra.push({ kind: "error", text: e.message || "Can't reach the Umbrel right now." });
        if (st) render();
      });
  }

  function afterChange(res, mineText) {
    st = res.state;
    if (mineText && res.ok === false) extra.push({ kind: "me", text: mineText });
    if (res.ok === false) {
      extra.push({ kind: "error", text: res.message });
    } else if (res.saved) {
      extra.push({ kind: "saved", text: "✓ " + res.saved, undo: true });
    }
    keepPrivate = false;
    updatePrivate();
    render();
  }

  function sendAnswer(answer, label) {
    if (busy || !st || !st.question) return;
    var step = st.question.step;
    var shown = label || answer;
    if (keepPrivate) shown += " 🔒";
    setBusy(true);
    extra = [];
    var body = { who: who, step: step, answer: answer, private: keepPrivate, id: newId() };
    api("api/answer", body).then(function (res) {
      drafts.setup = ""; $("input").value = "";
      setConn("ok");
      afterChange(res, shown);
    }).catch(function (e) {
      if (e.offline) {
        drafts.setup = ""; $("input").value = "";
        setConn("offline");
        queueItem("api/answer", body, shown);
        render();
        return;
      }
      extra.push({ kind: "error", text: e.message });
      return refresh();
    }).then(function () { setBusy(false); });
  }

  function sendLog(text) {
    if (busy) return;
    var t = text;
    if (keepPrivate && !/\bprivate\b/i.test(t)) t += " private";
    setBusy(true);
    extra = [];
    var body = { who: who, text: t, id: newId() };
    api("api/log", body).then(function (res) {
      if (res.ok !== false) { drafts.log = ""; $("input").value = ""; }
      setConn("ok");
      afterChange(res, text + (keepPrivate && !/\bprivate\b/i.test(text) ? " 🔒" : ""));
    }).catch(function (e) {
      if (e.offline) {
        drafts.log = ""; $("input").value = "";
        setConn("offline");
        queueItem("api/log", body, text);
        keepPrivate = false; updatePrivate();
        render();
        return;
      }
      extra.push({ kind: "error", text: e.message });
      render();
    }).then(function () { setBusy(false); });
  }

  function doUndo() {
    if (busy) return;
    setBusy(true);
    api("api/undo", { who: who }).then(function (res) {
      st = res.state;
      extra = [{ kind: "helper", text: "↩ " + res.message }];
      render();
    }).catch(function (e) {
      extra.push({ kind: "error", text: e.message });
      return refresh();
    }).then(function () { setBusy(false); });
  }

  function updatePrivate() {
    $("privateToggle").setAttribute("aria-pressed", keepPrivate ? "true" : "false");
    $("privateToggle").textContent = keepPrivate ? "🔒 Private: ON" : "🔒 Keep private";
    $("privateHelp").textContent = keepPrivate ? "Only you will see this one" : "Off";
  }

  function setMode(nm) {
    drafts[mode] = $("input").value;
    mode = nm;
    $("input").value = drafts[mode] || "";
    extra = [];
    store("fm.mode." + who, mode);
    render();
  }

  function hideAll() {
    $("pick").hidden = true; $("home").hidden = true; $("chat").hidden = true; $("settings").hidden = true;
  }
  var settingsFrom = "chat";
  function showPick() {
    hideAll();
    $("pick").hidden = false;
  }
  function showHome() {
    hideAll();
    $("homeHi").textContent = "Hi, " + who + "!";
    var d = $("dashBtn");
    d.setAttribute("href", "dashboard/" + who.toLowerCase());
    d.className = "big dash " + who.toLowerCase();
    $("home").hidden = false;
  }

  function startAs(w, openChat) {
    who = w;
    store("fm.who", w);
    hideAll();
    if (!openChat) { showHome(); return; }
    $("chat").hidden = false;
    extra = [];
    keepPrivate = false;
    updatePrivate();
    refresh().then(function () {
      var saved = load("fm.mode." + who);
      if (saved === "log" || (st && !st.question && saved !== "setup")) mode = "log"; else mode = "setup";
      render();
    });
  }

  $("pick").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-who]");
    if (b) startAs(b.getAttribute("data-who"));
  });
  $("switchWho").addEventListener("click", function () { store("fm.who", null); who = null; st = null; showPick(); });
  $("homeNotYou").addEventListener("click", function () { store("fm.who", null); who = null; st = null; showPick(); });
  $("backHome").addEventListener("click", function () { if (who) showHome(); else showPick(); });
  function openChatAs(nm) {
    startAs(who, true);
    refresh().then(function () { setMode(nm); });
  }
  $("homeSetup").addEventListener("click", function () { openChatAs("setup"); });
  $("homeLog").addEventListener("click", function () { openChatAs("log"); });
  $("tabSetup").addEventListener("click", function () { setMode("setup"); });
  $("tabLog").addEventListener("click", function () { setMode("log"); });
  $("privateToggle").addEventListener("click", function () { keepPrivate = !keepPrivate; updatePrivate(); });
  $("form").addEventListener("submit", function (e) {
    e.preventDefault();
    var t = $("input").value.trim();
    if (!t) return;
    if (mode === "log") { sendLog(t); return; }
    var low = t.toLowerCase();
    if (low === "same" || low === "same as before") sendAnswer("same", "Same as before");
    else if (low === "skip" || low === "skip for now") sendAnswer("skip", "Skip for now");
    else sendAnswer(t);
  });
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) { checkConnection().then(function (ok) { if (ok) flushQueue(); }); if (who && !busy) refresh(true); }
  });
  window.addEventListener("online", function () { checkConnection().then(function (ok) { if (ok) return flushQueue().then(function () { if (who) refresh(true); }); }); });

  // ------------------------------------------------ Settings › Helper
  var STATUS_TEXT = { good: "All good", fixed: "Fixed something", "needs-you": "Needs you" };
  var helperNote = "";
  function when(at) {
    try { var d = new Date(at > 1e11 ? at : at * 1000); return d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return ""; }
  }
  function phoneStatus() {
    var day = Date.now() - 86400000;
    if (phone.incidents.some(function (i) { return i.level === "needs-you" && i.at >= day; })) return "needs-you";
    if (phone.incidents.some(function (i) { return i.level === "fixed" && i.at >= day; })) return "fixed";
    return "good";
  }
  function combinedStatus() {
    var a = phoneStatus();
    var b = serverHelper && !serverHelper.error ? serverHelper.status : "good";
    if (a === "needs-you" || b === "needs-you") return "needs-you";
    if (a === "fixed" || b === "fixed") return "fixed";
    return "good";
  }
  function allIncidents() {
    var a = phone.incidents.map(function (i) { return { at: i.at, text: i.text, count: i.count, where: "This phone" }; });
    var b = (serverHelper && !serverHelper.error && Array.isArray(serverHelper.incidents) ? serverHelper.incidents : [])
      .map(function (i) { return { at: i.at * 1000, text: i.text, count: i.count, where: "Umbrel" }; });
    return a.concat(b).sort(function (x, y) { return y.at - x.at; }).slice(0, 14);
  }
  function checkLines() {
    if (!serverHelper || serverHelper.error) return [];
    var c = serverHelper.checks || {};
    var yn = function (v, good, bad) { return v === "ok" ? good : bad; };
    return [
      c.folder === "ok" ? "✅ Finance folder found" : "⚠️ Finance folder not found",
      c.writable === "ok" ? "✅ Finance folder can be saved to" : (c.writable === "read-only" ? "⚠️ Finance folder is read-only" : "• Saving not checked"),
      c.wizard === "unknown" ? "• Setup script (wizard.py) not checked" : yn(c.wizard, "✅ Setup script (wizard.py) runs", "⚠️ Setup script (wizard.py) didn't run"),
      c.payoff === "unknown" ? "• Totals script (payoff.py) not checked" : yn(c.payoff, "✅ Totals script (payoff.py) runs", "⚠️ Totals script (payoff.py) didn't run"),
      "✅ This phone can reach your Umbrel"
    ];
  }
  function helperReport() {
    var lines = [];
    lines.push("Family Money helper report, version " + ((serverHelper && serverHelper.version) || "0.3.0"));
    lines.push("Made: " + new Date().toLocaleString());
    var cs = combinedStatus();
    lines.push("Helper status: " + (serverHelper && serverHelper.error && cs !== "needs-you" ? "Can't check your Umbrel right now" : STATUS_TEXT[cs]));
    lines.push("Phone helper: " + STATUS_TEXT[phoneStatus()]);
    lines.push("Umbrel helper: " + (serverHelper && !serverHelper.error ? STATUS_TEXT[serverHelper.status] || serverHelper.status : "could not be reached from this phone"));
    lines.push("Connection: " + (conn === "offline" ? "This phone can't reach your Umbrel" : conn === "server" ? "Umbrel answered with a problem" : "Connected"));
    var q = queueLoad();
    lines.push("Answers waiting on this phone: " + q.length);
    checkLines().forEach(function (l) { lines.push(l.replace(/^\S+\s/, "")); });
    var items = allIncidents();
    lines.push("Recent: " + (items.length ? items.length : "nothing went wrong recently"));
    items.forEach(function (i) { lines.push("- " + when(i.at) + " [" + i.where + "] " + i.text + (i.count > 1 ? " (x" + i.count + ")" : "")); });
    return lines.join("\n");
  }
  function paintHelper() {
    var status = combinedStatus();
    var hs = $("helperStatus");
    // Can't reach the Umbrel is not "Needs you", but it isn't "All good" either.
    if (serverHelper && serverHelper.error && status !== "needs-you") {
      hs.textContent = "Can't check your Umbrel right now";
      hs.className = "helper-status status-offline";
    } else {
      hs.textContent = STATUS_TEXT[status];
      hs.className = "helper-status status-" + status;
    }
    $("helperUnreachable").hidden = !(serverHelper && serverHelper.error);
    var ul = $("helperChecks");
    ul.innerHTML = "";
    checkLines().forEach(function (l) { ul.appendChild(el("li", null, l)); });
    var q = queueLoad();
    if (q.length) ul.appendChild(el("li", null, "⏳ " + q.length + (q.length === 1 ? " answer" : " answers") + " waiting on this phone to be sent"));
    var li = $("helperIncidents");
    li.innerHTML = "";
    var items = allIncidents();
    if (!items.length) li.appendChild(el("li", null, "Nothing has gone wrong recently."));
    items.forEach(function (i) { li.appendChild(el("li", null, when(i.at) + " — " + i.text + (i.count > 1 ? " (×" + i.count + ")" : ""))); });
    $("helperNote").textContent = helperNote;
    $("aboutVersion").textContent = "Family Money version " + ((serverHelper && serverHelper.version) || "0.3.0");
  }
  function loadHelper() {
    return api("api/helper", null, 15000).then(function (h) { serverHelper = h; setConn("ok"); }, function (e) {
      serverHelper = { error: true };
      setConn(e.offline ? "offline" : "server");
    }).then(paintHelper);
  }
  function openSettings() {
    settingsFrom = $("home").hidden ? "chat" : "home";
    hideAll();
    $("settings").hidden = false;
    helperNote = "";
    $("helperReportText").hidden = true;
    paintHelper();
    loadHelper();
  }
  function closeSettings() {
    $("settings").hidden = true;
    if (who && settingsFrom === "home") { showHome(); }
    else if (who) { $("chat").hidden = false; if (!busy) refresh(true); } else { $("pick").hidden = false; }
  }
  $("openSettings").addEventListener("click", openSettings);
  $("closeSettings").addEventListener("click", closeSettings);
  $("helperCopy").addEventListener("click", function () {
    var text = helperReport();
    var fallback = function () {
      var ta = $("helperReportText");
      ta.hidden = false; ta.value = text;
      helperNote = "Copying didn't work here. Press and hold the text below to copy it.";
      paintHelper();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { helperNote = "Copied. Paste it to Grok."; paintHelper(); }, fallback);
    } else fallback();
  });
  // background check every 20 s while open
  setInterval(function () {
    if (document.hidden) return;
    checkConnection().then(function (ok) {
      if (ok && queueLoad().length) return flushQueue();
    }).then(function () { if (!$("settings").hidden) loadHelper(); });
  }, 20000);
  checkConnection().then(function (ok) { if (ok) flushQueue(); });

  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
  }

  var remembered = load("fm.who");
  if (remembered === "Justin" || remembered === "Katie") startAs(remembered, false); else showPick();
  // Coming back from the dashboard with the Back button (including iPhone's back-forward cache).
  window.addEventListener("pageshow", function (e) {
    if (e.persisted && who && !$("home").hidden) showHome();
  });
})();
