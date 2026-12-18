/* Live TV Helper 0.1.0. Everything from the provider (channel names, show titles, descriptions) is untrusted:
   it is only ever put on the page as text (textContent), never as HTML. No video is played here. */
"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var TZO = new Date().getTimezoneOffset();
  var S = { tab: "guide", filter: "now", q: "", offset: 0, owner: false, configured: true, seq: 0, askSeq: 0 };
  var FILTERS = [["now", "On now"], ["next", "Up next"], ["sports", "Sports"], ["news", "News"], ["movies", "Movies"], ["kids", "Kids"], ["favorites", "Favorites"], ["all", "All channels"]];
  var EXAMPLES = ["Which channel has the football game tonight?", "What movies are on right now?", "Is the news on?", "Cartoons for kids", "Christmas movies tomorrow"];
  var TITLES = { guide: "Guide", ask: "Ask", favs: "Favorites", status: "Status" };

  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v === undefined || v === null || v === false) return;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = String(v);
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : String(v));
    });
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, kid) {
    if (kid === null || kid === undefined || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(el, k); }); return; }
    el.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
  }
  function put(el) { var kids = Array.prototype.slice.call(arguments, 1); el.replaceChildren(); add(el, kids); }

  function api(path, opts) {
    opts = opts || {};
    var o = { method: opts.method || "GET", headers: { "X-LTV": "1" }, credentials: "same-origin", cache: "no-store" };
    if (opts.body) { o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(opts.body); }
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (r.status === 401 && d && d.pin_required) { showPin(); throw new Error("pin"); }
        if (!r.ok) { var e = new Error((d && d.error) || "The Umbrel didn't answer. Check that Tailscale is on, then try again."); e.status = r.status; throw e; }
        return d;
      });
    }, function () { throw new Error("Can't reach your Umbrel. Check that Tailscale is on, then try again."); });
  }

  function fmtTime(ts) { return new Date(ts * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); }
  function dayWord(ts) {
    var d = new Date(ts * 1000), n = new Date();
    var a = new Date(d.getFullYear(), d.getMonth(), d.getDate()), b = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    var diff = Math.round((a - b) / 86400000);
    if (diff === 0) return d.getHours() >= 17 ? "Tonight" : "Today";
    if (diff === 1) return "Tomorrow";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }
  function whenText(p) {
    var now = Date.now() / 1000;
    if (p.start <= now && now < p.stop) return "On now \u00b7 until " + fmtTime(p.stop);
    return dayWord(p.start) + " " + fmtTime(p.start);
  }
  function ago(ts) {
    if (!ts) return "never";
    var s = Date.now() / 1000 - ts;
    if (s < 90) return "just now";
    if (s < 3600) return Math.round(s / 60) + " minutes ago";
    if (s < 172800) return Math.round(s / 3600) + " hours ago";
    return Math.round(s / 86400) + " days ago";
  }
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
    clearTimeout(toast.tm); toast.tm = setTimeout(function () { t.classList.add("hidden"); }, 2200);
  }
  function banner(msg, bad) {
    var b = $("banner");
    if (!msg) { b.classList.add("hidden"); return; }
    b.textContent = msg; b.className = "banner" + (bad ? " bad" : "");
  }
  function copyText(text) {
    function fallback() {
      var ta = h("textarea", { class: "offscreen", readonly: true }); ta.value = text;
      document.body.appendChild(ta); ta.select();
      var ok = false; try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
      ta.remove(); toast(ok ? "Copied: " + text : "Couldn't copy. " + text);
    }
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(function () { toast("Copied: " + text); }, fallback);
    else fallback();
  }
  function chLabel(ch) { return ch.name + (ch.chno ? " (" + ch.chno + ")" : ""); }

  function starBtn(ch) {
    var b = h("button", { type: "button", class: "iconbtn star" + (ch.fav ? " on" : ""), "aria-pressed": ch.fav ? "true" : "false",
      "aria-label": (ch.fav ? "Remove " : "Add ") + ch.name + (ch.fav ? " from" : " to") + " favorites", text: ch.fav ? "\u2605" : "\u2606" });
    b.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var on = !ch.fav; b.disabled = true;
      api("/api/favorites", { method: "POST", body: { key: ch.key, on: on } }).then(function () {
        ch.fav = on;
        document.querySelectorAll(".star[data-key='" + ch.key + "']").forEach(function (x) { x.classList.toggle("on", on); x.textContent = on ? "\u2605" : "\u2606"; x.setAttribute("aria-pressed", on ? "true" : "false"); });
        toast(on ? "Added to Favorites" : "Removed from Favorites");
        if (S.tab === "favs") loadFavs();
      }).catch(function (e) { if (e.message !== "pin") toast(e.message); }).then(function () { b.disabled = false; });
    });
    b.dataset.key = ch.key;
    return b;
  }
  function copyBtn(ch) {
    return h("button", { type: "button", class: "copybtn", "aria-label": "Copy " + chLabel(ch), text: "Copy",
      onclick: function (ev) { ev.stopPropagation(); copyText(chLabel(ch)); } });
  }
  function progress(p) {
    var now = Date.now() / 1000, pct = Math.max(0, Math.min(100, (now - p.start) * 100 / Math.max(60, p.stop - p.start)));
    var s = h("span"); s.style.width = pct.toFixed(1) + "%";
    return h("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct)), "aria-label": "How far into the show" }, s);
  }
  function channelCard(ch) {
    var sched = h("div", { class: "sched hidden" });
    var card = h("div", { class: "card ch", tabindex: "0", role: "button", "aria-expanded": "false", "aria-label": ch.name + ", show today's schedule" },
      h("div", { class: "chhead" },
        h("span", { class: "chname", text: ch.name }),
        ch.chno ? h("span", { class: "num", text: "Ch " + ch.chno }) : null,
        copyBtn(ch), starBtn(ch)),
      (ch.group || ch.cat) ? h("div", { class: "meta", text: [ch.group, ch.cat && (ch.group || "").toLowerCase().indexOf(ch.cat.toLowerCase()) < 0 ? ch.cat : ""].filter(Boolean).join(" \u00b7 ") }) : null,
      ch.now ? h("div", { class: "now" },
        h("div", { class: "ptitle", text: ch.now.title + (ch.now.sub ? " \u2014 " + ch.now.sub : "") }),
        h("div", { class: "ptime", text: fmtTime(ch.now.start) + " \u2013 " + fmtTime(ch.now.stop) }),
        progress(ch.now)) : h("div", { class: "now small", text: ch.next ? "Nothing listed right now" : "No guide listings for this channel" }),
      ch.next ? h("div", { class: "next", text: "Next: " + (dayWord(ch.next.start) === "Today" || dayWord(ch.next.start) === "Tonight" ? "" : dayWord(ch.next.start) + " ") + fmtTime(ch.next.start) + " \u00b7 " + ch.next.title }) : null,
      sched);
    function toggle() {
      var open = sched.classList.toggle("hidden") === false;
      card.setAttribute("aria-expanded", open ? "true" : "false");
      if (!open || sched.dataset.loaded) return;
      put(sched, h("p", { class: "small", text: "Loading the schedule\u2026" }));
      api("/api/channel?key=" + encodeURIComponent(ch.key)).then(function (d) {
        sched.dataset.loaded = "1";
        if (!d.schedule.length) { put(sched, h("p", { class: "small", text: "No guide listings for this channel." })); return; }
        put(sched, d.schedule.map(function (p) {
          return h("div", {}, h("span", { class: "t", text: (dayWord(p.start) === "Tomorrow" ? "Tmrw " : "") + fmtTime(p.start) }), h("span", { text: p.title + (p.sub ? " \u2014 " + p.sub : "") }));
        }));
      }).catch(function (e) { if (e.message !== "pin") put(sched, h("p", { class: "err", text: e.message })); });
    }
    card.addEventListener("click", toggle);
    card.addEventListener("keydown", function (e) { if ((e.key === "Enter" || e.key === " ") && e.target === card) { e.preventDefault(); toggle(); } });
    return card;
  }
  function programCard(p) {
    var ch = p.channel;
    return h("div", { class: "card pr" },
      h("div", { class: "ptitle" }, p.title + (p.sub ? " \u2014 " + p.sub : ""), p.cat ? h("span", { class: "tag", text: p.cat }) : null),
      h("div", { class: "ptime" }, p.on_now ? h("span", { class: "live", text: "\u25cf " }) : null, whenText(p)),
      p.on_now ? progress(p) : null,
      h("div", { class: "chhead" },
        h("span", { class: "chname meta", text: ch.name }),
        ch.chno ? h("span", { class: "num", text: "Ch " + ch.chno }) : null,
        copyBtn(ch), starBtn(ch)),
      p.desc ? h("p", { class: "desc", text: p.desc }) : null);
  }
  function emptyMsg(text) { return h("p", { class: "empty", text: text }); }
  function setupCard() {
    return h("div", { class: "card" }, h("h2", { text: "Let\u2019s add your TV provider" }),
      S.owner ? h("p", {}, "Open ", h("a", { href: "/settings.html", text: "Settings" }), " and add your playlist link or Xtream login. The guide fills in a minute later.")
        : h("p", { text: "On your laptop or phone, open Live TV Helper from the Umbrel dashboard (the Open button), then tap Settings and add your provider. The guide fills in a minute later." }));
  }
  function notReady() {
    return S.configured ? emptyMsg("The guide is being downloaded. This can take a few minutes the first time.") : setupCard();
  }

  // ---------------- Guide tab ----------------
  function renderChips() {
    put($("chips"), FILTERS.map(function (f) {
      return h("button", { type: "button", role: "tab", "aria-selected": S.filter === f[0] ? "true" : "false", class: S.filter === f[0] ? "on" : "", text: f[1],
        onclick: function () { S.filter = f[0]; S.offset = 0; renderChips(); loadGuide(); } });
    }));
  }
  function loadGuide(append) {
    var seq = ++S.seq, out = $("guide-out");
    if (!append) { S.offset = 0; }
    if (S.q) {
      $("more").classList.add("hidden");
      api("/api/search?q=" + encodeURIComponent(S.q) + "&filter=" + S.filter + "&tzo=" + TZO).then(function (d) {
        if (seq !== S.seq) return;
        if (!d.ready) { put(out, notReady()); return; }
        var parts = [];
        if (d.corrected) parts.push(h("p", { class: "note", text: "No exact matches, so here are results for \u201c" + d.corrected + "\u201d." }));
        if (d.channels.length) { parts.push(h("div", { class: "sect", text: "Channels" })); parts.push(d.channels.map(channelCard)); }
        if (d.programs.length) { parts.push(h("div", { class: "sect", text: "Shows" })); parts.push(d.programs.map(programCard)); }
        if (!d.channels.length && !d.programs.length) parts.push(emptyMsg("Nothing matched \u201c" + S.q + "\u201d" + (S.filter !== "all" ? " with this filter. Try All channels." : ". Try fewer or different words.")));
        put(out, parts);
      }).catch(function (e) { if (seq === S.seq && e.message !== "pin") put(out, h("p", { class: "err", text: e.message })); });
      return;
    }
    if (!append) put(out, h("p", { class: "small", text: "Loading\u2026" }));
    api("/api/guide?filter=" + S.filter + "&offset=" + S.offset).then(function (d) {
      if (seq !== S.seq) return;
      if (!d.ready) { put(out, notReady()); $("more").classList.add("hidden"); return; }
      var cards = d.channels.map(channelCard);
      if (append) add(out, cards);
      else if (!cards.length) put(out, emptyMsg(S.filter === "favorites" ? "No favorites yet. Tap the \u2606 on a channel to keep it here." : "No channels match this filter right now."));
      else put(out, cards);
      S.offset += d.channels.length;
      $("more").classList.toggle("hidden", !d.more);
    }).catch(function (e) { if (seq === S.seq && e.message !== "pin") put(out, h("p", { class: "err", text: e.message })); });
  }

  // ---------------- Ask tab ----------------
  function renderAsk(d, label, isAi) {
    var note = $("ask-note");
    var u = d.understood || {};
    var bits = [];
    if (u.keywords && u.keywords.length) bits.push(u.keywords.join(" "));
    if (u.category && u.category !== "Any") bits.push(u.category);
    if (u.when && u.when !== "any") bits.push({ now: "on now", next: "starting soon", tonight: "tonight", today: "today", tomorrow: "tomorrow" }[u.when]);
    note.textContent = label + (bits.length ? " Looking for: " + bits.join(" \u00b7 ") + "." : "") + (d.relaxed ? " Nothing matched exactly, so these are the closest matches." : "");
    note.className = "note" + (isAi ? " ai" : "");
    var out = $("ask-out"), parts = [];
    if (!d.ready) { put(out, notReady()); return; }
    if (d.programs.length) { parts.push(h("div", { class: "sect", text: "Shows" })); parts.push(d.programs.slice(0, 30).map(programCard)); }
    if (d.channels.length) { parts.push(h("div", { class: "sect", text: "Channels" })); parts.push(d.channels.slice(0, 15).map(channelCard)); }
    if (!parts.length) parts.push(emptyMsg("I couldn\u2019t find that in the guide. Try different words, or check the Guide tab."));
    put(out, parts);
  }
  function ask(qtext) {
    var q = (qtext || $("askq").value).trim();
    if (!q) { $("askq").focus(); return; }
    $("askq").value = q;
    var seq = ++S.askSeq, aiDone = false;
    $("askbtn").disabled = true;
    put($("ask-out"), h("p", { class: "small", text: "Looking\u2026" }));
    api("/api/quick-ask", { method: "POST", body: { question: q, tzo: TZO } }).then(function (d) {
      if (seq === S.askSeq && !aiDone) renderAsk(d, "Quick results while the AI helper thinks\u2026", false);
    }).catch(function () {});
    api("/api/ask", { method: "POST", body: { question: q, tzo: TZO } }).then(function (d) {
      aiDone = true;
      if (seq !== S.askSeq) return;
      renderAsk(d, d.source === "ai" ? "Answered with your Umbrel\u2019s AI helper." : (d.note || "Standard search."), d.source === "ai");
    }).catch(function (e) {
      aiDone = true;
      if (seq === S.askSeq && e.message !== "pin") { var n = $("ask-note"); n.textContent = e.message; n.className = "note"; }
    }).then(function () { if (seq === S.askSeq) $("askbtn").disabled = false; });
  }

  // ---------------- Favorites tab ----------------
  function loadFavs() {
    var out = $("favs-out");
    api("/api/favorites").then(function (d) {
      if (!d.ready) { put(out, notReady()); return; }
      if (!d.channels.length) { put(out, emptyMsg("No favorites yet. Tap the \u2606 on any channel to keep your own short list here, like your IPTV Smarters Favorites.")); return; }
      put(out, h("p", { class: "small", text: d.channels.length + " favorite" + (d.channels.length === 1 ? "" : "s") + ". Tap Copy to paste a name into IPTV Smarters search." }), d.channels.map(channelCard));
    }).catch(function (e) { if (e.message !== "pin") put(out, h("p", { class: "err", text: e.message })); });
  }

  // ---------------- Status tab ----------------
  var WORDS = { good: "All good", warn: "Keep an eye on this", bad: "Needs attention", setup: "Almost ready", info: "" };
  function loadStatus() {
    var out = $("status-out");
    api("/api/status").then(function (d) {
      var hl = d.health, parts = [];
      setDot(hl ? hl.overall : (d.provider.configured ? "" : "setup"));
      if (!d.provider.configured) parts.push(setupCard());
      if (hl) {
        parts.push(h("div", { class: "headline" }, h("span", { class: "dot " + hl.overall }), hl.headline));
        parts.push(h("div", { class: "card" }, hl.checks.map(function (c) {
          var extra = [];
          if (c.id === "guide" && c.guide_until) extra.push("Listings run until " + dayWord(c.guide_until) + " " + fmtTime(c.guide_until) + ".");
          if (c.id === "guide" && c.built) extra.push("Last refreshed " + ago(c.built) + ".");
          if (c.id === "provider" && c.account) {
            var a = c.account;
            if (a.expires) extra.push("Subscription ends " + new Date(a.expires * 1000).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" }) + ".");
            if (a.max_connections) extra.push((a.active_connections || 0) + " of " + a.max_connections + " connections in use.");
          }
          return h("div", { class: "hc" }, h("span", { class: "dot " + (c.state === "info" ? "" : c.state) }),
            h("div", {}, h("b", { text: c.label }), h("span", { text: c.text }), extra.length ? h("div", { class: "small", text: extra.join(" ") }) : null));
        })));
        parts.push(h("p", { class: "small", text: "Checked " + ago(hl.ts) + ". The app checks about once an hour." }));
      } else {
        parts.push(h("p", { class: "small", text: "The first check runs a couple of minutes after the app starts." }));
      }
      var rf = d.refresh;
      var rbtn = h("button", { type: "button", class: "primary wide", text: rf.running ? "Refreshing\u2026" : "Refresh guide now", disabled: rf.running || !d.provider.configured });
      rbtn.addEventListener("click", function () {
        rbtn.disabled = true;
        api("/api/refresh", { method: "POST", body: {} }).then(function (r) { toast(r.text); setTimeout(loadStatus, 4000); })
          .catch(function (e) { if (e.message !== "pin") toast(e.message); rbtn.disabled = false; });
      });
      parts.push(h("div", { class: "card" }, h("h2", { text: "Guide refresh" }),
        h("p", { class: "small", text: (rf.running ? "Running now: " + (rf.step || "working") + "." : "Refreshes every " + rf.every_hours + " hours.") + (rf.last_result ? " Last try " + ago(rf.last_result.ts) + ": " + rf.last_result.text : "") }),
        rbtn));
      if (d.history.length) {
        parts.push(h("div", { class: "sect", text: "Recent checks (newest first)" }));
        parts.push(h("div", { class: "hist" }, d.history.map(function (x) { return h("span", { class: "dot " + x.overall, title: new Date(x.ts * 1000).toLocaleString() + ": " + (WORDS[x.overall] || x.overall) }); })));
      }
      if (d.events.length) {
        parts.push(h("div", { class: "sect", text: "What the caretaker noticed" }));
        parts.push(h("div", { class: "card" }, d.events.map(function (e) { return h("div", { class: "ev" }, h("span", { class: "ptime", text: new Date(e.ts * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) }), e.text); })));
      }
      parts.push(h("p", { class: "small", text: "This app never plays video. Keep watching in IPTV Smarters." }));
      if (d.owner) parts.push(h("p", {}, h("a", { href: "/settings.html", text: "Settings" })));
      parts.push(h("p", { class: "small center", text: "Live TV Helper " + d.version }));
      put(out, parts);
    }).catch(function (e) { if (e.message !== "pin") put(out, h("p", { class: "err", text: e.message })); });
  }
  function setDot(state) { $("dot").className = "dot " + (state || ""); }

  // ---------------- PIN ----------------
  function showPin() { $("pin").classList.remove("hidden"); setTimeout(function () { $("pin-input").focus(); }, 50); }
  function unlock() {
    var pin = $("pin-input").value.trim(), err = $("pin-err");
    if (!/^\d{4,8}$/.test(pin)) { err.textContent = "A PIN is 4 to 8 digits."; err.classList.remove("hidden"); return; }
    $("pin-go").disabled = true;
    api("/api/pin/unlock", { method: "POST", body: { pin: pin } }).then(function () {
      $("pin").classList.add("hidden"); $("pin-input").value = ""; err.classList.add("hidden"); start();
    }).catch(function (e) { err.textContent = e.message; err.classList.remove("hidden"); }).then(function () { $("pin-go").disabled = false; });
  }

  // ---------------- tabs and start ----------------
  function show(tab) {
    S.tab = tab;
    ["guide", "ask", "favs", "status"].forEach(function (t) {
      $("v-" + t).classList.toggle("hidden", t !== tab);
    });
    document.querySelectorAll("#tabs button").forEach(function (b) { b.classList.toggle("on", b.dataset.tab === tab); b.setAttribute("aria-current", b.dataset.tab === tab ? "page" : "false"); });
    $("title").textContent = TITLES[tab];
    if (tab === "guide") loadGuide();
    if (tab === "favs") loadFavs();
    if (tab === "status") loadStatus();
    if (tab === "ask" && !$("ask-out").childNodes.length) $("askq").focus();
  }
  function start() {
    api("/api/session").then(function (s) {
      S.owner = s.owner; S.configured = s.configured;
      if (s.pin_required && !s.signed_in) { showPin(); return; }
      show(S.tab);
      api("/api/status").then(function (d) {
        setDot(d.health ? d.health.overall : (d.provider.configured ? "" : "setup"));
        if (d.health && d.health.overall === "bad") banner(d.health.headline + " See Status.", true); else banner("");
      }).catch(function () {});
    }).catch(function (e) { banner(e.message, true); });
  }
  document.addEventListener("DOMContentLoaded", function () {
    renderChips();
    put($("examples"), EXAMPLES.map(function (x) { return h("button", { type: "button", text: x, onclick: function () { ask(x); } }); }));
    var tm;
    $("q").addEventListener("input", function () { clearTimeout(tm); tm = setTimeout(function () { S.q = $("q").value.trim().slice(0, 100); loadGuide(); }, 250); });
    $("q").addEventListener("keydown", function (e) { if (e.key === "Enter") { clearTimeout(tm); S.q = $("q").value.trim(); loadGuide(); $("q").blur(); } });
    $("more").addEventListener("click", function () { loadGuide(true); });
    $("askbtn").addEventListener("click", function () { ask(); });
    $("askq").addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } });
    $("tabs").addEventListener("click", function (e) { var b = e.target.closest("button"); if (b) show(b.dataset.tab); });
    $("statusdot").addEventListener("click", function () { show("status"); });
    $("pin-go").addEventListener("click", unlock);
    $("pin-input").addEventListener("keydown", function (e) { if (e.key === "Enter") unlock(); });
    document.addEventListener("visibilitychange", function () { if (!document.hidden && S.tab === "guide" && !S.q) loadGuide(); });
    start();
  });
})();
