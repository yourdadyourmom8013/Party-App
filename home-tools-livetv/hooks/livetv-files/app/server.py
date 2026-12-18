"""Live TV Helper: the local API (Python standard library only) plus its background scheduler.

Listens on 127.0.0.1 only, inside the web container's network (nginx is the only way in).
Two doors (set by nginx, which overwrites anything a browser sends):
  X-LTV-Door: owner  -> came through Umbrel's login-protected app door (Settings allowed)
  X-LTV-Door: ""     -> came through Tailscale (guide, search, favorites, status; no Settings)
"""
import http.cookies, json, os, re, sqlite3, sys, threading, time, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ai  # noqa: E402
import common as c  # noqa: E402
import fetcher  # noqa: E402
import guide  # noqa: E402
import health  # noqa: E402
import provider  # noqa: E402
import redact  # noqa: E402
import search  # noqa: E402
import store  # noqa: E402

BIND = os.environ.get("API_BIND", "127.0.0.1")
PORT = c.env_int("API_PORT", 8080)
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "1") == "1"
HEALTH_MIN = c.env_float("HEALTH_INTERVAL_MIN", 60)
TICK_S = c.env_float("SCHEDULER_TICK_S", 15)
RETRY_MIN = c.env_float("REFRESH_RETRY_MIN", 30)
FIRST_DELAY_S = c.env_float("FIRST_REFRESH_DELAY_S", 60)
SNAP_HOUR = c.env_int("SNAPSHOT_HOUR_ET", 3)
COOKIE = "ltv_session"
MAX_BODY = 16384
_pin_fail = {"n": 0, "until": 0.0}
_manual = {"last": 0.0}
SCHED = {"next_health": time.time() + 120, "refresh_result": None, "fail_count": 0}


def plain_error(code):
    return {
        "bad-request": "That request didn't look right.",
        "bad-mode": "Pick either 'Playlist link' or 'Xtream login'.",
        "bad-url": "That link doesn't look like a web address (it should start with http:// or https://).",
        "bad-text": "That box has characters the app can't use.",
        "missing-m3u": "Add the playlist link (M3U).",
        "missing-xtream": "Add the server address, user name and password.",
        "bad-pin": "A PIN is 4 to 8 digits.",
        "too-many": "That's a lot of favorites! The limit is 500.",
    }.get(code, "That didn't work. Please check and try again.")


class Handler(BaseHTTPRequestHandler):
    server_version = "LiveTV"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # no raw request lines (they could hold anything)
        pass

    # ---------- helpers ----------
    def owner(self):
        return self.headers.get("X-LTV-Door", "") == "owner"

    def send_json(self, code, obj, extra_headers=None):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def fail(self, code, msg, **extra):
        self.send_json(code, {"ok": False, "error": msg, **extra})

    def body(self):
        ctype = self.headers.get("Content-Type", "").split(";")[0].strip().lower()
        if ctype != "application/json":
            raise ValueError("bad-request")
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0 or n > MAX_BODY:
            raise ValueError("bad-request")
        raw = self.rfile.read(n) if n else b"{}"
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("bad-request")
        return data

    def cookie(self):
        try:
            jar = http.cookies.SimpleCookie(self.headers.get("Cookie", ""))
            return jar[COOKIE].value if COOKIE in jar else ""
        except http.cookies.CookieError:
            return ""

    def signed_in(self):
        if self.owner() or not store.pin_set():
            return True
        return store.session_ok(self.cookie())

    def query(self):
        q = parse_qs(urlsplit(self.path).query, max_num_fields=20)
        return {k: v[0][:300] for k, v in q.items()}

    def tzo(self, q):
        try:
            v = int(q.get("tzo", "300"))
            return v if -900 <= v <= 900 else 300
        except ValueError:
            return 300

    # ---------- routing ----------
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def route(self, method):
        p = urlsplit(self.path).path
        try:
            if method != "GET" and method != "HEAD":
                # same-site JSON only, with the app's own header (a cross-site form can't send either)
                if self.headers.get("Sec-Fetch-Site", "same-origin") not in ("same-origin", "none") or self.headers.get("X-LTV") != "1":
                    return self.fail(403, "Blocked: this request didn't come from the app.")
            if p == "/api/healthz":
                return self.send_json(200, {"ok": True})
            if p == "/api/version":
                return self.send_json(200, {"version": c.VERSION})
            if p == "/api/session" and method == "GET":
                return self.send_json(200, {"pin_required": store.pin_set() and not self.owner(),
                                            "signed_in": self.signed_in(), "owner": self.owner(), "version": c.VERSION,
                                            "configured": bool(provider.load())})
            if p == "/api/pin/unlock" and method == "POST":
                return self.unlock()
            if p.startswith("/api/owner/"):
                if not self.owner():
                    return self.fail(404, "Not found.")
                return self.owner_route(method, p)
            if not self.signed_in():
                return self.fail(401, "Enter your PIN.", pin_required=True)
            if p == "/api/guide" and method == "GET":
                q = self.query()
                filt = q.get("filter", "all")
                if filt not in search.FILTERS:
                    filt = "all"
                off = max(0, min(int(q.get("offset", "0") or 0), 100000))
                return self.send_json(200, search.browse(filt, store.favorite_keys(), int(time.time()), off))
            if p == "/api/search" and method == "GET":
                q = self.query()
                return self.send_json(200, search.search(q.get("q", ""), q.get("filter", "all"), store.favorite_keys(),
                                                         int(time.time()), self.tzo(q)))
            if p == "/api/ask" and method == "POST":
                return self.ask()
            if p == "/api/quick-ask" and method == "POST":
                d = self.body()
                question = str(d.get("question", ""))[:200]
                res = search.run_plan(search.interpret(question), store.favorite_keys(), int(time.time()), self.tzo(d))
                res["source"] = "standard"
                return self.send_json(200, res)
            if p == "/api/channel" and method == "GET":
                return self.channel(self.query())
            if p == "/api/favorites":
                if method == "GET":
                    favs = store.favorite_keys()
                    res = search.browse("favorites", favs, int(time.time()), 0, 500)
                    return self.send_json(200, res)
                if method == "POST":
                    d = self.body()
                    key = str(d.get("key", ""))
                    if not re.fullmatch(r"[0-9a-f]{16}", key):
                        raise ValueError("bad-request")
                    name, chno = "", ""
                    conn = guide.connect()
                    if conn is not None:
                        try:
                            r = conn.execute("SELECT name, chno FROM channels WHERE key=?", (key,)).fetchone()
                            if r:
                                name, chno = r["name"], r["chno"] or ""
                        finally:
                            conn.close()
                    if d.get("on") and not name:
                        return self.fail(404, "That channel isn't in the guide any more.")
                    store.set_favorite(key, bool(d.get("on")), name, chno)
                    return self.send_json(200, {"ok": True, "fav": bool(d.get("on"))})
            if p == "/api/status" and method == "GET":
                return self.status()
            if p == "/api/refresh" and method == "POST":
                return self.manual_refresh()
            return self.fail(404, "Not found.")
        except (ValueError, json.JSONDecodeError, UnicodeDecodeError) as e:
            code = str(e) if str(e) in ("bad-request", "bad-mode", "bad-url", "bad-text", "missing-m3u", "missing-xtream", "bad-pin", "too-many") else "bad-request"
            return self.fail(400, plain_error(code))
        except Exception as e:
            c.log("api_error", path=p[:60], error=type(e).__name__, where=traceback.format_exc(limit=3)[-300:])
            return self.fail(500, "Something went wrong on the Umbrel. Try again in a minute.")

    # ---------- handlers ----------
    def unlock(self):
        d = self.body()
        if not store.pin_set():
            return self.send_json(200, {"ok": True})
        now = time.time()
        if now < _pin_fail["until"]:
            return self.fail(429, "Too many wrong tries. Wait 15 minutes and try again.")
        pin = str(d.get("pin", ""))
        if not re.fullmatch(r"\d{4,8}", pin) or not store.check_pin(pin):
            _pin_fail["n"] += 1
            if _pin_fail["n"] >= 5:
                _pin_fail.update(n=0, until=now + 900)
                store.add_event("pin", "Five wrong PIN tries; the PIN screen is locked for 15 minutes.")
            return self.fail(403, "That PIN isn't right.")
        _pin_fail["n"] = 0
        tok = store.new_session()
        attrs = f"{COOKIE}={tok}; Path=/; Max-Age={store.SESSION_DAYS * 86400}; HttpOnly; SameSite=Strict" + ("; Secure" if COOKIE_SECURE else "")
        return self.send_json(200, {"ok": True}, {"Set-Cookie": attrs})

    def ask(self):
        d = self.body()
        question = str(d.get("question", "")).strip()[:200]
        if not question:
            return self.fail(400, "Type a question first.")
        favs, now, tzo = store.favorite_keys(), int(time.time()), self.tzo(d)
        plan, why = ai.plan(question)
        if plan is None:
            res = search.run_plan(search.interpret(question), favs, now, tzo)
            res["source"] = "standard"
            res["note"] = {"busy": "The AI helper is busy right now, so this is the standard search.",
                           "off": "The AI helper is off, so this is the standard search.",
                           "resting": "The AI helper didn't answer a moment ago, so this is the standard search.",
                           "failed": "The AI helper didn't answer in time, so this is the standard search.",
                           "off-menu": "The AI helper's answer didn't make sense, so this is the standard search."}.get(why, "Standard search.")
        else:
            res = search.run_plan(plan, favs, now, tzo)
            res["source"] = "ai"
        return self.send_json(200, res)

    def channel(self, q):
        key = q.get("key", "")
        if not re.fullmatch(r"[0-9a-f]{16}", key):
            return self.fail(400, plain_error("bad-request"))
        conn = guide.connect()
        if conn is None:
            return self.fail(404, "No guide yet.")
        try:
            r = conn.execute("SELECT * FROM channels WHERE key=?", (key,)).fetchone()
            if not r:
                return self.fail(404, "That channel isn't in the guide any more.")
            favs = store.favorite_keys()
            ch = search._chan(r, favs)
            now = int(time.time())
            rows = conn.execute("SELECT * FROM programs WHERE epg=? AND stop > ? AND start < ? ORDER BY start LIMIT 60",
                                (r["epg"] or "\x00", now, now + 36 * 3600)).fetchall()
            ch["schedule"] = [search._prog(x) for x in rows]
            return self.send_json(200, ch)
        finally:
            conn.close()

    def status(self):
        last = health.LAST["value"]
        m = guide.meta()
        res = SCHED["refresh_result"]
        body = {
            "version": c.VERSION, "owner": self.owner(),
            "health": last, "history": [{"ts": h["ts"], "overall": h["overall"]} for h in store.health_history(24)],
            "events": store.events(20),
            "refresh": {"running": guide.STATE["running"], "step": guide.STATE["step"],
                        "last_result": res, "every_hours": store.refresh_hours(),
                        "built": float(m.get("built") or 0) or None},
            "provider": {k: v for k, v in provider.public_view(provider.load()).items() if k in ("configured", "mode")},
        }
        return self.send_json(200, body)

    def manual_refresh(self):
        if not provider.load():
            return self.fail(400, "No provider is set up yet. Add it on the Settings page.")
        if guide.STATE["running"]:
            return self.send_json(200, {"ok": True, "text": "A refresh is already running."})
        if time.time() - _manual["last"] < 300:
            return self.fail(429, "The guide was refreshed a few minutes ago. Try again in 5 minutes.")
        _manual["last"] = time.time()
        threading.Thread(target=run_refresh, args=("manual",), daemon=True).start()
        return self.send_json(200, {"ok": True, "text": "Refreshing the guide now. This can take a few minutes."})

    def owner_route(self, method, p):
        if p == "/api/owner/settings" and method == "GET":
            cfg = provider.load()
            return self.send_json(200, {"provider": provider.public_view(cfg), "refresh_hours": store.refresh_hours(),
                                        "pin_set": store.pin_set(), "ai": ai.status()})
        if p == "/api/owner/settings" and method == "PUT":
            d = self.body()
            if "refresh_hours" in d:
                h = d.get("refresh_hours")
                if h not in (6, 12, 24):
                    raise ValueError("bad-request")
                store.set_setting("refresh_hours", h)
            if "provider" in d:
                new = provider.update(provider.load(), d["provider"])
                provider.save(new)
                store.add_event("settings", "Provider details were saved on the Settings page.")
                SCHED["fail_count"] = 0
                SCHED["next_try"] = time.time() + 5
                c.log("provider_saved", mode=new["mode"])
            cfg = provider.load()
            return self.send_json(200, {"ok": True, "provider": provider.public_view(cfg), "refresh_hours": store.refresh_hours()})
        if p == "/api/owner/test" and method == "POST":
            cfg = provider.load()
            r = health.check_provider(cfg)
            return self.send_json(200, {"ok": r["state"] in ("good", "warn"), "text": r["text"], "state": r["state"]})
        if p == "/api/owner/pin" and method == "POST":
            d = self.body()
            pin = d.get("pin")
            if pin is None:
                store.set_pin(None)
                store.add_event("settings", "The phone PIN was turned off.")
                return self.send_json(200, {"ok": True, "pin_set": False})
            pin = str(pin)
            if not re.fullmatch(r"\d{4,8}", pin):
                raise ValueError("bad-pin")
            store.set_pin(pin)
            store.add_event("settings", "A phone PIN was set. Phones need it once to open the app.")
            return self.send_json(200, {"ok": True, "pin_set": True})
        if p == "/api/owner/forget" and method == "POST":
            d = self.body()
            if d.get("confirm") != "forget":
                raise ValueError("bad-request")
            provider.forget()
            redact.clear()
            store.add_event("settings", "Provider details were removed from the Umbrel.")
            return self.send_json(200, {"ok": True, "provider": provider.public_view({})})
        if p == "/api/owner/check-now" and method == "POST":
            res = health.run("manual")
            return self.send_json(200, {"ok": True, "health": res})
        return self.fail(404, "Not found.")


# ---------- background scheduler ----------
def run_refresh(reason):
    res = guide.refresh(reason)
    res["ts"] = time.time()
    SCHED["refresh_result"] = {"ts": res["ts"], "ok": res["ok"], "text": res["text"]}
    try:
        store.set_setting("last_refresh_result", json.dumps(SCHED["refresh_result"]))
        if res["ok"]:
            store.set_setting("last_refresh_ok", res["ts"])
            SCHED["fail_count"] = 0
            store.add_event("refresh", res["text"])
        else:
            SCHED["fail_count"] += 1
            store.add_event("refresh-failed", res["text"] + (" The app will try again in 30 minutes." if SCHED["fail_count"] <= 3 else ""))
    except sqlite3.Error:
        pass
    # gentle on the provider: retry at most 3 times, 30 minutes apart, then wait for the normal schedule
    if res["ok"] or SCHED["fail_count"] > 3:
        SCHED["next_try"] = time.time() + store.refresh_hours() * 3600
    else:
        SCHED["next_try"] = time.time() + RETRY_MIN * 60
    SCHED["next_health"] = min(SCHED["next_health"], time.time() + 5)
    return res


def scheduler():
    try:
        r = store.get_setting("last_refresh_result")
        SCHED["refresh_result"] = json.loads(r) if r else None
    except (sqlite3.Error, ValueError):
        pass
    last_ok = float(store.get_setting("last_refresh_ok", "0") or 0)
    built = float(guide.meta().get("built") or 0)
    due = max(last_ok, built) + store.refresh_hours() * 3600
    SCHED["next_try"] = max(time.time() + FIRST_DELAY_S, min(due, time.time() + store.refresh_hours() * 3600))
    if not built:
        SCHED["next_try"] = time.time() + FIRST_DELAY_S
    last_snap_day = None
    while True:
        try:
            now = time.time()
            if provider.load() and now >= SCHED.get("next_try", 0) and not guide.STATE["running"]:
                run_refresh("scheduled")
            if now >= SCHED["next_health"]:
                SCHED["next_health"] = now + HEALTH_MIN * 60
                health.run("scheduled")
            et = c.eastern(now)
            if et.hour == SNAP_HOUR and last_snap_day != et.date():
                last_snap_day = et.date()
                name = store.snapshot("nightly")
                if name:
                    c.log("snapshot", name=name)
        except Exception as e:
            c.log("scheduler_error", error=type(e).__name__)
        time.sleep(TICK_S)


def main():
    for d in ("db", "snapshots", "logs", "cache", "secret"):
        os.makedirs(c.path(d), exist_ok=True)
    store.init()
    provider.load()  # registers saved provider details with the redactor before anything is logged
    threading.Thread(target=scheduler, daemon=True).start()
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.daemon_threads = True
    c.log("api_started", version=c.VERSION, port=PORT)
    srv.serve_forever()


if __name__ == "__main__":
    main()
