/* Live TV Helper settings (only reachable through the Umbrel's login-protected door).
   Saved provider details are never sent to this page: it only learns which ones are saved. */
"use strict";
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function api(path, opts) {
    opts = opts || {};
    var o = { method: opts.method || "GET", headers: { "X-LTV": "1" }, credentials: "same-origin", cache: "no-store" };
    if (opts.body) { o.headers["Content-Type"] = "application/json"; o.body = JSON.stringify(opts.body); }
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (!r.ok) throw new Error((d && d.error) || "The Umbrel didn't answer. Try again in a minute.");
        return d;
      });
    }, function () { throw new Error("Can't reach your Umbrel. Try again in a minute."); });
  }
  function say(id, text, bad) { var el = $(id); el.textContent = text || ""; el.classList.toggle("err", !!bad); }
  function mode() { return document.querySelector("input[name=mode]:checked").value; }
  function showMode() {
    var m = mode();
    $("m3u-fields").classList.toggle("hidden", m !== "m3u");
    $("xt-fields").classList.toggle("hidden", m !== "xtream");
  }
  function showSaved(p) {
    var t;
    if (!p || !p.configured) t = "Nothing saved yet.";
    else if (p.mode === "xtream") t = "Saved: Xtream login. Server " + p.server + ", user name " + (p.username_saved ? "saved (hidden)" : "missing") + ", password " + (p.password_saved ? "saved (hidden)" : "missing") + ".";
    else t = "Saved: playlist link " + p.m3u + (p.xmltv ? ", TV guide link " + p.xmltv : ", no TV guide link") + ".";
    $("saved").textContent = t;
    ["m3u_url", "xmltv_url", "server", "username", "password"].forEach(function (id) { $(id).placeholder = ""; });
    if (p && p.configured) {
      if (p.mode === "xtream") {
        document.querySelector("input[value=xtream]").checked = true;
        $("server").placeholder = "Saved (hidden). Leave empty to keep.";
        $("username").placeholder = "Saved (hidden). Leave empty to keep.";
        $("password").placeholder = "Saved (hidden). Leave empty to keep.";
      } else {
        document.querySelector("input[value=m3u]").checked = true;
        $("m3u_url").placeholder = "Saved (hidden). Leave empty to keep.";
        if (p.xmltv) $("xmltv_url").placeholder = "Saved (hidden). Leave empty to keep.";
      }
    }
    showMode();
  }
  function load() {
    api("/api/owner/settings").then(function (d) {
      showSaved(d.provider);
      $("hours").value = String(d.refresh_hours);
      $("pinstate").textContent = d.pin_set ? "A phone PIN is set." : "No phone PIN (phones open the app straight away).";
      $("aistate").textContent = d.ai.text;
    }).catch(function (e) { say("perr", e.message, true); $("perr").classList.remove("hidden"); });
  }
  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("input[name=mode]").forEach(function (r) { r.addEventListener("change", showMode); });
    $("pform").addEventListener("submit", function (e) {
      e.preventDefault();
      var m = mode(), p = { mode: m };
      if (m === "m3u") { p.m3u_url = $("m3u_url").value.trim(); p.xmltv_url = $("xmltv_url").value.trim(); p.clear_xmltv = $("clear_xmltv").checked; }
      else { p.server = $("server").value.trim(); p.username = $("username").value.trim(); p.password = $("password").value; }
      $("psave").disabled = true; $("perr").classList.add("hidden");
      api("/api/owner/settings", { method: "PUT", body: { provider: p } }).then(function (d) {
        ["m3u_url", "xmltv_url", "server", "username", "password"].forEach(function (id) { $(id).value = ""; });
        $("clear_xmltv").checked = false;
        showSaved(d.provider);
        say("pmsg", "Saved. The guide refreshes in a few seconds; check the Status tab in a few minutes.");
      }).catch(function (err) { $("perr").textContent = err.message; $("perr").classList.remove("hidden"); })
        .then(function () { $("psave").disabled = false; });
    });
    $("ptest").addEventListener("click", function () {
      say("pmsg", "Testing\u2026"); $("ptest").disabled = true;
      api("/api/owner/test", { method: "POST", body: {} }).then(function (d) { say("pmsg", d.text, !d.ok); })
        .catch(function (e) { say("pmsg", e.message, true); }).then(function () { $("ptest").disabled = false; });
    });
    $("prefresh").addEventListener("click", function () {
      api("/api/refresh", { method: "POST", body: {} }).then(function (d) { say("pmsg", d.text); }).catch(function (e) { say("pmsg", e.message, true); });
    });
    $("hours").addEventListener("change", function () {
      api("/api/owner/settings", { method: "PUT", body: { refresh_hours: parseInt($("hours").value, 10) } })
        .then(function (d) { say("hmsg", "Saved: every " + d.refresh_hours + " hours."); }).catch(function (e) { say("hmsg", e.message, true); });
    });
    $("pinset").addEventListener("click", function () {
      var pin = $("newpin").value.trim();
      if (!/^\d{4,8}$/.test(pin)) { say("pinmsg", "A PIN is 4 to 8 digits.", true); return; }
      api("/api/owner/pin", { method: "POST", body: { pin: pin } }).then(function () {
        $("newpin").value = ""; say("pinmsg", "PIN set. Each phone asks for it once."); load();
      }).catch(function (e) { say("pinmsg", e.message, true); });
    });
    $("pinoff").addEventListener("click", function () {
      api("/api/owner/pin", { method: "POST", body: { pin: null } }).then(function () { say("pinmsg", "PIN turned off."); load(); })
        .catch(function (e) { say("pinmsg", e.message, true); });
    });
    $("forget").addEventListener("click", function () {
      if (!window.confirm("Remove the saved provider details from the Umbrel? Your favorites stay.")) return;
      api("/api/owner/forget", { method: "POST", body: { confirm: "forget" } }).then(function (d) { showSaved(d.provider); say("fmsg", "Removed."); })
        .catch(function (e) { say("fmsg", e.message, true); });
    });
    load();
  });
})();
