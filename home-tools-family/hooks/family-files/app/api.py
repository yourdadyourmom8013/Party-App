"""Family app backend (0.3.0): sign-in, family chat, grocery list, shared calendar, reminders, Today, phone notifications.

Every family endpoint needs a signed-in session. The only things that answer without one are:
  GET  /api/healthz          liveness (no family data)
  GET  /api/readyz           readiness (nginx blocks this at both doors; only the watchdog uses it)
  GET  /api/version
  GET  /api/auth/check       used by nginx to guard the app pages (answers 204 or 401, nothing else)
  GET  /api/auth/state       {signed_in: bool} (for the sign-in page)
  POST /api/auth/redeem      turn a one-time sign-in code into a session cookie

Signed in (session cookie "fam_s"):
  GET  /api/me, /api/today, /api/wait?rev=N (long poll), /api/chat?after=SEQ | ?before=SEQ, /api/grocery
  GET  /api/images/<id>.jpg
  POST /api/chat {id, body, image_id?}  POST /api/images (raw JPEG)  POST /api/grocery {id, text}
  POST /api/grocery/check {id, checked}  POST /api/grocery/clear-checked  POST /api/auth/logout
  GET  /api/events?from=&to=   POST /api/events {id,title,day,start_time,end_time,for_user,note}  POST /api/events/delete {id}
  GET  /api/reminders?show=open|done  POST /api/reminders {id,title,due_day,due_time,scope,assignee,note}
  POST /api/reminders/done {id,done}  POST /api/reminders/delete {id}
  GET  /api/push/key  POST /api/push/subscribe|unsubscribe|state|prefs|test  POST /api/presence {visible}
Admins (a signed-in admin, or the owner page behind the Umbrel login):
  GET  /api/family/members        (/admin/api/family/members)
  POST /api/family/code {name, role} or {user_id}   (/admin/api/family/code)
  POST /api/family/disable|enable|signout {user_id} (/admin/api/family/...)

Privacy: the status page is reachable by anyone on the tailnet (it must work when the database is down), so
sign-in activity and people's names are written only to the app's own log file, never to the status page.

Nothing here deletes family data. "Clear checked" archives grocery items; disabling a person keeps their
messages. The retired Phase 1 test board answers 410 and its table is kept untouched in the database.
"""
import collections
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import datetime

import common as c
import jpeg
import notify
import store

PORT = c.env_int("API_PORT", 8080)
BIND = os.environ.get("API_BIND", "127.0.0.1")  # loopback: only nginx (same network namespace) can reach it
DRILLS = os.environ.get("DRILLS_ENABLED", "0") == "1"
PUBLIC_URL = os.environ.get("FAMILY_PUBLIC_URL", "").rstrip("/")
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "1") == "1"
COOKIE = "fam_s"
SESSION_DAYS = 400
CODE_HOURS = c.env_int("SIGNIN_CODE_HOURS", 72)
ADMIN_HEADER, ADMIN_VALUE = "X-Family-Admin-Channel", "umbrel-app-proxy"
MAX_IMAGE = c.env_int("MAX_IMAGE_BYTES", 1_500_000)
MAX_TEXT = 4000
LONGPOLL_S = c.env_float("LONGPOLL_S", 25)
CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"  # no 0/O, 1/I/L look-alikes
ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
ALLDAY_REMINDER_TIME = "08:00"  # an all-day reminder comes due at 8:00 AM ET
notify.configure(os.environ.get("PUSH_URL", "http://127.0.0.1:8091"), os.environ.get("PUSH_TEST_HOSTS", ""))

DB_LOCK = threading.Lock()
STATE = {"conn": None, "degraded": False, "detail": "", "started": c.now(), "blocked": ""}
CHANGE = threading.Condition()
REV = [int(time.time() * 1000) * 1000]  # grows across restarts, so clients always notice a change
FAILS = collections.deque()  # times of wrong sign-in codes (whole app, not per person)
LOCK_UNTIL = [0.0]


def bump():
    with CHANGE:
        REV[0] += 1
        CHANGE.notify_all()


def record_db_health(ok, detail):
    c.write_json(c.p("control", "db-health.json"), {"ok": ok, "detail": detail, "checked_at": c.now(), "pid": os.getpid()})


def open_db():
    path = c.db_path()
    c.ensure_dir(os.path.dirname(path))
    if os.path.exists(path):
        ok, detail = c.integrity(path, full=False)
        if not ok:
            # Do NOT write to a damaged database and do NOT touch the file. The watchdog asks Justin.
            STATE["degraded"], STATE["detail"] = True, detail
            record_db_health(False, detail)
            c.log("api", "db_corrupt_readonly_mode", detail=detail)
            return
    try:
        conn = c.connect(path)
        STATE["conn"] = conn
        try_migrate()
        conn.execute("INSERT OR IGNORE INTO meta (k, v) VALUES ('created', ?)", (c.iso(),))
        conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('app_version', ?)", (c.VERSION,))
        conn.commit()
        record_db_health(True, "ok")
        c.log("api", "db_open", path=path, schema=store.schema_version(conn))
    except sqlite3.DatabaseError as e:
        STATE["conn"] = None
        STATE["degraded"], STATE["detail"] = True, c.scrub(e)
        record_db_health(False, STATE["detail"])
        c.log("api", "db_open_failed", detail=STATE["detail"])


def try_migrate():
    try:
        with DB_LOCK:
            store.migrate(STATE["conn"], c.db_path())
        STATE["blocked"] = ""
    except store.MigrationBlocked as e:
        if not STATE["blocked"]:
            c.events_append("migration", "The family database update is waiting: a safe copy could not be made first, "
                                         "so nothing was changed. It will try again by itself.", ok=False)
        STATE["blocked"] = c.scrub(e, 120)
        c.log("api", "migration_blocked", detail=STATE["blocked"])


def disk_flags():
    try:
        d = c.disk_usage(c.p("db"))
    except OSError:
        return {"used_pct": None, "uploads_paused": False}
    d["uploads_paused"] = d["used_pct"] >= c.env_float("DISK_CRIT_PCT", 90)
    return d


def h(s):
    return hashlib.sha256(s.encode()).hexdigest()


def new_code():
    raw = "".join(secrets.choice(CODE_ALPHABET) for _ in range(10))
    return raw[:5] + "-" + raw[5:]


def norm_code(s):
    s = re.sub(r"[^A-Za-z0-9]", "", str(s or "")).upper()
    return s[:5] + "-" + s[5:] if len(s) == 10 else ""


def device_label(ua):
    ua = ua or ""
    for key, name in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"), ("Macintosh", "Mac"),
                      ("Windows", "Windows"), ("Linux", "Linux")):
        if key in ua:
            return name
    return "other"


def user_row(r):
    return {"id": r[0], "name": r[1], "role": r[2], "created": r[3], "disabled": bool(r[4])}


def eastern_hour():
    return c.eastern(c.now()).hour


def today_et():
    return c.eastern(c.now()).date().isoformat()


def check_day(v, field="day"):
    v = str(v or "")
    if not DAY_RE.match(v):
        raise HttpError(400, "bad-" + field)
    try:
        d = datetime.date.fromisoformat(v)
    except ValueError:
        raise HttpError(400, "bad-" + field)
    if not 2000 <= d.year <= 2100:
        raise HttpError(400, "bad-" + field)
    return v


def check_time(v, field="time"):
    if v in (None, ""):
        return None
    v = str(v)
    if not TIME_RE.match(v):
        raise HttpError(400, "bad-" + field)
    return v


def et_ts(day, hhmm):
    """Eastern-Time wall clock -> epoch seconds (handles daylight saving without a time zone database)."""
    hh, mm = map(int, (hhmm or ALLDAY_REMINDER_TIME).split(":"))
    naive = datetime.datetime.combine(datetime.date.fromisoformat(day), datetime.time(hh, mm))
    base = (naive - datetime.datetime(1970, 1, 1)).total_seconds()
    off = c.eastern_offset_hours(base + 5 * 3600)
    return base - off * 3600


def clean_text(v, n):
    return re.sub(r"[ \t]+", " ", str(v or "").replace("\r\n", "\n")).strip()[:n]


class HttpError(Exception):
    def __init__(self, code, error):
        super().__init__(error)
        self.code, self.error = code, error


class Handler(BaseHTTPRequestHandler):
    server_version = "family-api"
    sys_version = ""

    def log_message(self, fmt, *args):  # quiet; nginx keeps access logs
        pass

    # ---------------------------------------------------------------- plumbing
    def send(self, code, obj, cookies=()):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for ck in cookies:
            self.send_header("Set-Cookie", ck)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_raw(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            # read and discard (bounded) so the connection stays sane, then refuse
            raise HttpError(413, "too-large")
        return self.rfile.read(n) if n else b""

    def read_json(self, limit=16384):
        raw = self.read_raw(limit)
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            raise HttpError(400, "bad-request")
        if not isinstance(data, dict):
            raise HttpError(400, "bad-request")
        return data

    def query(self):
        q = {}
        if "?" in self.path:
            for part in self.path.split("?", 1)[1].split("&"):
                if "=" in part:
                    k, v = part.split("=", 1)
                    q[k] = v
        return q

    def cookie_token(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE and v:
                return v
        return None

    def cookie(self, value, max_age):
        flags = "; Secure" if COOKIE_SECURE else ""
        return f"{COOKIE}={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{flags}"

    def admin_channel(self):
        return self.headers.get(ADMIN_HEADER) == ADMIN_VALUE

    def conn(self):
        if STATE["degraded"] or STATE["conn"] is None:
            raise HttpError(503, "database-unavailable")
        if STATE["blocked"]:
            raise HttpError(503, "update-waiting")
        return STATE["conn"]

    def session(self):
        """Returns (user dict, session hash, refresh-cookie list) or raises 401."""
        tok = self.cookie_token()
        if not tok or len(tok) > 100:
            raise HttpError(401, "sign-in-needed")
        th = h(tok)
        conn = self.conn()
        with DB_LOCK:
            r = conn.execute("SELECT s.user_id, s.last_seen, s.cookie_set, u.name, u.role, u.disabled, s.revoked_at "
                             "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?", (th,)).fetchone()
            if not r or r[5] or r[6] is not None:
                raise HttpError(401, "sign-in-needed")
            now = c.now()
            if now - r[1] > SESSION_DAYS * 86400:
                raise HttpError(401, "sign-in-needed")
            refresh = []
            if now - r[1] > 600 or now - r[2] > 30 * 86400:
                upd_cookie = now - r[2] > 30 * 86400
                conn.execute("UPDATE sessions SET last_seen = ?, cookie_set = ? WHERE token_hash = ?",
                             (now, now if upd_cookie else r[2], th))
                conn.commit()
                if upd_cookie:
                    refresh = [self.cookie(tok, SESSION_DAYS * 86400)]
        return {"id": r[0], "name": r[3], "role": r[4]}, th, refresh

    def require_admin(self):
        if self.admin_channel():
            return {"id": "umbrel-owner", "name": "Owner page", "role": "admin"}
        user, _, _ = self.session()
        if user["role"] != "admin":
            raise HttpError(403, "admins-only")
        return user

    # ---------------------------------------------------------------- dispatch
    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def dispatch(self, method):
        path = self.path.split("?", 1)[0]
        try:
            if method == "POST" and self.headers.get("X-Requested-With") != "family-app" and not path.startswith("/api/drill/"):
                raise HttpError(403, "forbidden")
            fn = ROUTES.get((method, path))
            if fn is None:
                if method == "GET" and path.startswith("/api/images/"):
                    return self.get_image(path)
                if path.startswith("/admin/api/family/") and self.admin_channel():
                    fn = ROUTES.get((method, "/api/family/" + path[len("/admin/api/family/"):]))
                if fn is None:
                    raise HttpError(404, "not-found")
            return fn(self)
        except HttpError as e:
            cookies = [self.cookie("", 0)] if e.code == 401 and self.cookie_token() else []
            return self.send(e.code, {"error": e.error}, cookies)
        except (BrokenPipeError, ConnectionResetError):
            return None
        except sqlite3.Error as e:
            c.log("api", "db_error", path=path, detail=c.scrub(e))
            return self.send(503, {"error": "database-error"})
        except (ValueError, TypeError):
            return self.send(400, {"error": "bad-request"})

    # ---------------------------------------------------------------- health
    def healthz(self):
        if not DB_LOCK.acquire(timeout=2):
            return self.send(503, {"live": False, "reason": "lock-stuck"})
        try:
            if STATE["conn"] is not None:
                STATE["conn"].execute("SELECT 1").fetchone()
        finally:
            DB_LOCK.release()
        return self.send(200, {"live": True, "db": "corrupt" if STATE["degraded"] else "ok"})

    def readyz(self):
        reasons = []
        if STATE["blocked"] and not STATE["degraded"]:
            try_migrate()
        if STATE["degraded"]:
            reasons.append("database-corrupt")
        elif STATE["blocked"]:
            reasons.append("update-waiting-for-safe-copy")
        elif not DB_LOCK.acquire(timeout=2):
            reasons.append("lock-stuck")
        else:
            try:
                STATE["conn"].execute("INSERT OR REPLACE INTO heartbeat (id, ts) VALUES (1, ?)", (c.now(),))
                STATE["conn"].commit()
            except sqlite3.Error as e:
                reasons.append("database-write-failed:" + c.scrub(e, 80))
            finally:
                DB_LOCK.release()
        d = disk_flags()
        schema = None
        if STATE["conn"] is not None and not STATE["degraded"]:
            with DB_LOCK:
                schema = store.schema_version(STATE["conn"])
        return self.send(200 if not reasons else 503, {"ready": not reasons, "reasons": reasons, "disk": d,
                                                      "version": c.VERSION, "schema": schema,
                                                      "uptime_s": int(c.now() - STATE["started"])})

    def version(self):
        return self.send(200, {"version": c.VERSION})

    def board_retired(self):
        return self.send(410, {"error": "retired", "message": "The test board was replaced by family chat."})

    # ---------------------------------------------------------------- auth
    def auth_check(self):
        try:
            self.session()
        except HttpError as e:
            if e.code == 503:  # let pages load so the app can show "having trouble" instead of a sign-in loop
                return self.send_empty(204)
            return self.send_empty(401)
        return self.send_empty(204)

    def send_empty(self, code):
        self.send_response(code)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def auth_state(self):
        try:
            user, _, _ = self.session()
            return self.send(200, {"signed_in": True, "name": user["name"]})
        except HttpError as e:
            if e.code == 503:
                raise
            return self.send(200, {"signed_in": False})

    def redeem(self):
        data = self.read_json(2048)
        conn = self.conn()
        now = c.now()
        while FAILS and now - FAILS[0] > 900:
            FAILS.popleft()
        if now < LOCK_UNTIL[0]:
            raise HttpError(429, "too-many-tries")
        code = norm_code(data.get("code"))
        row = None
        if code:
            with DB_LOCK:
                row = conn.execute("SELECT code_hash, user_id, new_name, new_role, expires, used_at FROM signin_codes "
                                   "WHERE code_hash = ?", (h(code),)).fetchone()
        if not row or row[5] is not None or now > row[4]:
            FAILS.append(now)
            time.sleep(0.5)
            if len(FAILS) >= 10:
                LOCK_UNTIL[0] = now + 900
                FAILS.clear()
                c.events_append("security", "Several wrong or used sign-in codes were tried, so sign-in is paused for "
                                            "15 minutes. Codes already in use are not affected.", ok=False)
                c.log("api", "signin_lockout")
            why = "code-used" if row and row[5] is not None else "code-expired" if row else "code-not-valid"
            raise HttpError(400, why)
        token = secrets.token_urlsafe(32)
        th = h(token)
        dev = device_label(self.headers.get("User-Agent"))
        with DB_LOCK:
            conn.execute("BEGIN IMMEDIATE")
            try:
                # single use: only the first request that flips used_at wins
                cur = conn.execute("UPDATE signin_codes SET used_at = ?, used_session = ? WHERE code_hash = ? AND used_at IS NULL",
                                   (now, th[:16], row[0]))
                if cur.rowcount != 1:
                    conn.execute("ROLLBACK")
                    raise HttpError(400, "code-used")
                uid = row[1]
                if uid:
                    u = conn.execute("SELECT disabled FROM users WHERE id = ?", (uid,)).fetchone()
                    if not u or u[0]:
                        conn.execute("ROLLBACK")
                        raise HttpError(400, "code-not-valid")
                else:
                    uid = "u-" + secrets.token_hex(6)
                    conn.execute("INSERT INTO users (id, name, role, created, disabled) VALUES (?, ?, ?, ?, 0)",
                                 (uid, row[2], row[3], now))
                conn.execute("INSERT INTO sessions (token_hash, user_id, created, last_seen, cookie_set, device) "
                             "VALUES (?, ?, ?, ?, ?, ?)", (th, uid, now, now, now, dev))
                name = conn.execute("SELECT name FROM users WHERE id = ?", (uid,)).fetchone()[0]
                conn.execute("COMMIT")
            except sqlite3.Error:
                conn.execute("ROLLBACK")
                raise
        c.log("api", "signed_in", user=uid, device=dev)
        bump()
        return self.send(200, {"ok": True, "name": name}, [self.cookie(token, SESSION_DAYS * 86400)])

    def logout(self):
        tok = self.cookie_token()
        if tok and STATE["conn"] is not None and not STATE["degraded"]:
            with DB_LOCK:
                STATE["conn"].execute("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                                      (c.now(), h(tok)))
                STATE["conn"].execute("UPDATE push_subs SET disabled_at = ? WHERE session_hash = ? AND disabled_at IS NULL",
                                      (c.now(), h(tok)))
                STATE["conn"].commit()
        return self.send(200, {"ok": True}, [self.cookie("", 0)])

    # ---------------------------------------------------------------- people
    def members(self, conn):
        with DB_LOCK:
            rows = conn.execute("SELECT id, name, role, created, disabled FROM users ORDER BY created").fetchall()
        return [user_row(r) for r in rows]

    def me(self):
        user, _, refresh = self.session()
        conn = self.conn()
        return self.send(200, {"me": user, "members": [m for m in self.members(conn) if not m["disabled"]],
                               "rev": REV[0]}, refresh)

    def family_members(self):
        self.require_admin()
        conn = self.conn()
        out = self.members(conn)
        with DB_LOCK:
            for m in out:
                r = conn.execute("SELECT COUNT(*), MAX(last_seen) FROM sessions WHERE user_id = ? AND revoked_at IS NULL",
                                 (m["id"],)).fetchone()
                m["devices"], m["last_seen"] = r[0], r[1]
                m["last_seen_et"] = c.eastern_str(r[1]) if r[1] else "never"
            pending = conn.execute("SELECT COALESCE(u.name, s.new_name), s.expires FROM signin_codes s LEFT JOIN users u "
                                   "ON u.id = s.user_id WHERE s.used_at IS NULL AND s.expires > ?", (c.now(),)).fetchall()
        return self.send(200, {"members": out, "open_codes": [{"for": p[0], "expires_et": c.eastern_str(p[1])} for p in pending]})

    def family_code(self):
        admin = self.require_admin()
        data = self.read_json(2048)
        conn = self.conn()
        now = c.now()
        uid = str(data.get("user_id") or "")
        name, role = None, None
        with DB_LOCK:
            if uid:
                r = conn.execute("SELECT name, disabled FROM users WHERE id = ?", (uid,)).fetchone()
                if not r:
                    raise HttpError(404, "no-such-person")
                if r[1]:
                    raise HttpError(400, "person-is-turned-off")
                name = r[0]
            else:
                uid = None
                name = re.sub(r"\s+", " ", str(data.get("name") or "")).strip()[:40]
                role = "admin" if data.get("role") == "admin" else "member"
                if not name:
                    raise HttpError(400, "name-needed")
                if conn.execute("SELECT 1 FROM users WHERE lower(name) = lower(?) AND disabled = 0", (name,)).fetchone():
                    raise HttpError(409, "name-already-used")
            code = new_code()
            expires = now + CODE_HOURS * 3600
            conn.execute("INSERT INTO signin_codes (code_hash, user_id, new_name, new_role, created, created_by, expires) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?)", (h(code), uid, None if uid else name, role, now, admin["id"], expires))
            conn.commit()
        c.log("api", "signin_code_made", by=admin["id"], for_existing=bool(uid))
        link = (PUBLIC_URL + "/login.html#join=" + code) if PUBLIC_URL else ""
        return self.send(200, {"ok": True, "for": name, "code": code, "link": link,
                               "expires": expires, "expires_et": c.eastern_str(expires)})

    def _set_user(self, action):
        admin = self.require_admin()
        data = self.read_json(1024)
        uid = str(data.get("user_id") or "")
        conn = self.conn()
        if action in ("disable",) and uid == admin["id"]:
            raise HttpError(400, "cannot-turn-off-yourself")
        with DB_LOCK:
            r = conn.execute("SELECT name, role FROM users WHERE id = ?", (uid,)).fetchone()
            if not r:
                raise HttpError(404, "no-such-person")
            now = c.now()
            if action == "disable":
                admins = conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?",
                                      (uid,)).fetchone()[0]
                if r[1] == "admin" and admins == 0 and not self.admin_channel():
                    raise HttpError(400, "last-admin")
                conn.execute("UPDATE users SET disabled = 1 WHERE id = ?", (uid,))
                conn.execute("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", (now, uid))
                conn.execute("UPDATE signin_codes SET expires = ? WHERE user_id = ? AND used_at IS NULL", (now, uid))
                conn.execute("UPDATE push_subs SET disabled_at = ? WHERE user_id = ? AND disabled_at IS NULL", (now, uid))
            elif action == "enable":
                conn.execute("UPDATE users SET disabled = 0 WHERE id = ?", (uid,))
            elif action == "signout":
                conn.execute("UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", (now, uid))
                conn.execute("UPDATE push_subs SET disabled_at = ? WHERE user_id = ? AND disabled_at IS NULL", (now, uid))
            conn.commit()
        c.log("api", "member_" + action, user=uid)
        bump()
        return self.send(200, {"ok": True})

    # ---------------------------------------------------------------- change feed
    def wait(self):
        user, sh, _ = self.session()
        try:
            rev = int(self.query().get("rev", "0"))
        except ValueError:
            rev = 0
        deadline = time.monotonic() + LONGPOLL_S
        notify.wait_started(sh)  # this phone has the app open and on screen
        try:
            with CHANGE:
                while REV[0] == rev and time.monotonic() < deadline:
                    CHANGE.wait(timeout=max(0.1, deadline - time.monotonic()))
        finally:
            notify.wait_ended(sh)
        return self.send(200, {"rev": REV[0]})

    def presence(self):
        _, sh, _ = self.session()
        data = self.read_json(256)
        if data.get("visible"):
            notify.heartbeat(sh)
        else:
            notify.went_hidden(sh)
        return self.send(200, {"ok": True})

    # ---------------------------------------------------------------- chat
    def msg_rows(self, rows):
        return [{"seq": r[0], "id": r[1], "user_id": r[2], "name": r[3] or "Someone", "body": r[4],
                 "image": (f"/api/images/{r[5]}.jpg" if r[5] else None), "w": r[6], "h": r[7], "created": r[8]}
                for r in rows]

    MSG_SQL = ("SELECT m.seq, m.id, m.user_id, u.name, m.body, m.image_id, i.width, i.height, m.created FROM messages m "
               "LEFT JOIN users u ON u.id = m.user_id LEFT JOIN images i ON i.id = m.image_id ")

    def chat_get(self):
        user, _, refresh = self.session()
        conn = self.conn()
        q = self.query()
        with DB_LOCK:
            if "after" in q:
                rows = conn.execute(self.MSG_SQL + "WHERE m.seq > ? ORDER BY m.seq LIMIT 200", (int(q["after"] or 0),)).fetchall()
            elif "before" in q:
                rows = conn.execute(self.MSG_SQL + "WHERE m.seq < ? ORDER BY m.seq DESC LIMIT 50", (int(q["before"] or 0),)).fetchall()[::-1]
            else:
                rows = conn.execute(self.MSG_SQL + "ORDER BY m.seq DESC LIMIT 60").fetchall()[::-1]
            oldest = conn.execute("SELECT MIN(seq) FROM messages").fetchone()[0]
        return self.send(200, {"messages": self.msg_rows(rows), "oldest": oldest, "rev": REV[0]}, refresh)

    def chat_post(self):
        user, _, _ = self.session()
        data = self.read_json(32768)
        mid = str(data.get("id") or "")
        if not ID_RE.match(mid):
            mid = "m-" + uuid.uuid4().hex
        body = str(data.get("body") or "").replace("\r\n", "\n").strip()[:MAX_TEXT]
        image_id = str(data.get("image_id") or "") or None
        conn = self.conn()
        with DB_LOCK:
            if image_id and not conn.execute("SELECT 1 FROM images WHERE id = ?", (image_id,)).fetchone():
                raise HttpError(400, "picture-not-found")
            if not body and not image_id:
                raise HttpError(400, "empty-message")
            fresh = conn.execute("INSERT OR IGNORE INTO messages (id, user_id, body, image_id, created) VALUES (?, ?, ?, ?, ?)",
                                 (mid, user["id"], body, image_id, c.now())).rowcount == 1
            conn.commit()
            row = conn.execute("SELECT seq, created FROM messages WHERE id = ?", (mid,)).fetchone()
            seq = row[0]
            others = [r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0 AND id != ?", (user["id"],)).fetchall()]
            previews = {r[0] for r in conn.execute("SELECT user_id FROM notify_prefs WHERE preview = 1").fetchall()}
        bump()
        if fresh:  # a retried send (same id) never notifies twice
            for uid in others:
                text = (body[:120] + ("…" if len(body) > 120 else "")) if body else "sent a picture"
                notify.enqueue([uid], "chat", {"t": "chat", "title": user["name"],
                                               "body": text if uid in previews else f"New message from {user['name']}",
                                               "url": "/#chat", "tag": "chat"})
        return self.send(200, {"ok": True, "id": mid, "seq": seq})

    # ---------------------------------------------------------------- pictures
    def image_post(self):
        user, _, _ = self.session()
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "image/jpeg":
            raise HttpError(415, "jpeg-only")
        if disk_flags().get("uploads_paused"):
            raise HttpError(507, "storage-almost-full")
        raw = self.read_raw(MAX_IMAGE)
        try:
            data, w, hgt = jpeg.clean(raw)
        except jpeg.BadImage as e:
            raise HttpError(400, "bad-picture:" + str(e))
        sha = hashlib.sha256(data).hexdigest()
        d = c.p("db", "uploads", sha[:2])
        c.ensure_dir(d)
        f = os.path.join(d, sha + ".jpg")
        if not os.path.exists(f):
            c.atomic_write(f, data, 0o640)
        iid = "i-" + sha[:32]
        conn = self.conn()
        with DB_LOCK:
            conn.execute("INSERT OR IGNORE INTO images (id, sha256, bytes, width, height, user_id, created) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?)", (iid, sha, len(data), w, hgt, user["id"], c.now()))
            conn.commit()
        return self.send(200, {"ok": True, "image_id": iid, "w": w, "h": hgt, "bytes": len(data)})

    def get_image(self, path):
        self.session()
        m = re.match(r"^/api/images/(i-[0-9a-f]{32})\.jpg$", path)
        if not m:
            raise HttpError(404, "not-found")
        conn = self.conn()
        with DB_LOCK:
            r = conn.execute("SELECT sha256 FROM images WHERE id = ?", (m.group(1),)).fetchone()
        if not r:
            raise HttpError(404, "not-found")
        try:
            with open(c.p("db", "uploads", r[0][:2], r[0] + ".jpg"), "rb") as f:
                data = f.read()
        except OSError:
            raise HttpError(404, "picture-missing")
        self.send_response(200)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Cache-Control", "private, max-age=31536000, immutable")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # ---------------------------------------------------------------- grocery
    def grocery_items(self, conn):
        rows = conn.execute("SELECT g.id, g.text, g.checked, ua.name, uc.name, g.created, g.checked_at FROM grocery g "
                            "LEFT JOIN users ua ON ua.id = g.added_by LEFT JOIN users uc ON uc.id = g.checked_by "
                            "WHERE g.archived_at IS NULL ORDER BY g.checked, "
                            "CASE WHEN g.checked = 1 THEN -g.checked_at ELSE g.created END").fetchall()
        return [{"id": r[0], "text": r[1], "checked": bool(r[2]), "added_by": r[3], "checked_by": r[4],
                 "created": r[5], "checked_at": r[6]} for r in rows]

    def grocery_get(self):
        _, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            items = self.grocery_items(conn)
        return self.send(200, {"items": items, "rev": REV[0]}, refresh)

    def grocery_add(self):
        user, _, _ = self.session()
        data = self.read_json(4096)
        text = re.sub(r"\s+", " ", str(data.get("text") or "")).strip()[:120]
        if not text:
            raise HttpError(400, "empty-item")
        gid = str(data.get("id") or "")
        if not ID_RE.match(gid):
            gid = "g-" + uuid.uuid4().hex
        conn = self.conn()
        with DB_LOCK:
            same = conn.execute("SELECT id FROM grocery WHERE id = ?", (gid,)).fetchone()
            dup = conn.execute("SELECT id FROM grocery WHERE lower(text) = lower(?) AND checked = 0 AND archived_at IS NULL",
                               (text,)).fetchone()
            if same:
                return self.send(200, {"ok": True, "id": gid, "existing": True})
            if dup:
                return self.send(200, {"ok": True, "id": dup[0], "already_on_list": True})
            now = c.now()
            conn.execute("INSERT INTO grocery (id, text, added_by, created, updated) VALUES (?, ?, ?, ?, ?)",
                         (gid, text, user["id"], now, now))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": gid})

    def grocery_check(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        gid = str(data.get("id") or "")
        checked = 1 if data.get("checked") else 0
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            cur = conn.execute("UPDATE grocery SET checked = ?, checked_by = ?, checked_at = ?, updated = ? "
                               "WHERE id = ? AND archived_at IS NULL",
                               (checked, user["id"] if checked else None, now if checked else None, now, gid))
            conn.commit()
        if cur.rowcount != 1:
            raise HttpError(404, "no-such-item")
        bump()
        return self.send(200, {"ok": True})

    def grocery_clear(self):
        self.session()
        conn = self.conn()
        with DB_LOCK:
            cur = conn.execute("UPDATE grocery SET archived_at = ? WHERE checked = 1 AND archived_at IS NULL", (c.now(),))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "archived": cur.rowcount})


    # ---------------------------------------------------------------- calendar
    def member_ids(self, conn):
        return {r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0").fetchall()}

    def event_rows(self, rows):
        return [{"id": r[0], "title": r[1], "note": r[2], "day": r[3], "start_time": r[4], "end_time": r[5],
                 "all_day": r[4] is None, "for_user": r[6], "for_name": r[7], "created_by": r[8], "by_name": r[9],
                 "updated": r[10]} for r in rows]

    EVENT_SQL = ("SELECT e.id, e.title, e.note, e.day, e.start_time, e.end_time, e.for_user, fu.name, e.created_by, cu.name, "
                 "e.updated FROM events e LEFT JOIN users fu ON fu.id = e.for_user LEFT JOIN users cu ON cu.id = e.created_by ")

    def events_get(self):
        user, _, refresh = self.session()
        q = self.query()
        start = check_day(q.get("from") or today_et(), "from")
        end = check_day(q.get("to") or (datetime.date.fromisoformat(start) + datetime.timedelta(days=62)).isoformat(), "to")
        if end < start or (datetime.date.fromisoformat(end) - datetime.date.fromisoformat(start)).days > 400:
            raise HttpError(400, "bad-range")
        conn = self.conn()
        with DB_LOCK:
            rows = conn.execute(self.EVENT_SQL + "WHERE e.deleted_at IS NULL AND e.day BETWEEN ? AND ? "
                                "ORDER BY e.day, e.start_time IS NOT NULL, e.start_time, e.title LIMIT 1000", (start, end)).fetchall()
        return self.send(200, {"events": self.event_rows(rows), "from": start, "to": end, "today": today_et(), "rev": REV[0]}, refresh)

    def events_save(self):
        user, _, _ = self.session()
        data = self.read_json(8192)
        title = clean_text(data.get("title"), 120).replace("\n", " ")
        if not title:
            raise HttpError(400, "empty-title")
        day = check_day(data.get("day"))
        start = None if data.get("all_day") else check_time(data.get("start_time"), "start-time")
        end = check_time(data.get("end_time"), "end-time") if start else None
        if end and end <= start:
            raise HttpError(400, "end-before-start")
        note = clean_text(data.get("note"), 1000)
        for_user = str(data.get("for_user") or "") or None
        eid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            if for_user and for_user not in self.member_ids(conn):
                raise HttpError(400, "no-such-person")
            row = conn.execute("SELECT deleted_at FROM events WHERE id = ?", (eid,)).fetchone() if ID_RE.match(eid) else None
            if row and row[0] is not None:
                raise HttpError(404, "event-was-deleted")
            if row:
                conn.execute("UPDATE events SET title = ?, note = ?, day = ?, start_time = ?, end_time = ?, for_user = ?, "
                             "updated = ? WHERE id = ?", (title, note, day, start, end, for_user, now, eid))
                isnew = False
            else:
                if not ID_RE.match(eid):
                    eid = "e-" + uuid.uuid4().hex
                isnew = conn.execute("INSERT OR IGNORE INTO events (id, title, note, day, start_time, end_time, for_user, created_by, "
                                     "created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                     (eid, title, note, day, start, end, for_user, user["id"], now, now)).rowcount == 1
            conn.commit()
            others = sorted(self.member_ids(conn) - {user["id"]})
        bump()
        if isnew and day >= today_et():
            notify.enqueue(others, "event", {"t": "event", "title": f"New on the calendar ({user['name']})",
                                             "body": f"{title[:100]}, {notify.fmt_when(day, start)}", "url": "/#calendar",
                                             "tag": "ev-" + eid})
        return self.send(200, {"ok": True, "id": eid})

    def events_delete(self):
        user, _, _ = self.session()
        eid = str(self.read_json(1024).get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            n = conn.execute("UPDATE events SET deleted_at = ?, updated = ? WHERE id = ? AND deleted_at IS NULL",
                             (c.now(), c.now(), eid)).rowcount
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "changed": n})

    # ---------------------------------------------------------------- reminders
    REM_SQL = ("SELECT r.id, r.title, r.note, r.due_day, r.due_time, r.scope, r.assignee, au.name, r.created_by, cu.name, "
               "r.done_at, du.name, r.due_ts FROM reminders r LEFT JOIN users au ON au.id = r.assignee "
               "LEFT JOIN users cu ON cu.id = r.created_by LEFT JOIN users du ON du.id = r.done_by ")

    def rem_rows(self, rows):
        now = c.now()
        return [{"id": r[0], "title": r[1], "note": r[2], "due_day": r[3], "due_time": r[4], "scope": r[5],
                 "assignee": r[6], "assignee_name": r[7], "created_by": r[8], "by_name": r[9], "done": r[10] is not None,
                 "done_name": r[11], "overdue": r[10] is None and r[12] < now and (r[4] is not None or r[3] < today_et())}
                for r in rows]

    VISIBLE_REM = "r.deleted_at IS NULL AND (r.scope = 'family' OR r.created_by = ?) "

    def reminders_get(self):
        user, _, refresh = self.session()
        done = self.query().get("show") == "done"
        conn = self.conn()
        with DB_LOCK:
            if done:
                rows = conn.execute(self.REM_SQL + "WHERE " + self.VISIBLE_REM + "AND r.done_at IS NOT NULL "
                                    "ORDER BY r.done_at DESC LIMIT 100", (user["id"],)).fetchall()
            else:
                rows = conn.execute(self.REM_SQL + "WHERE " + self.VISIBLE_REM + "AND r.done_at IS NULL "
                                    "ORDER BY r.due_ts, r.title LIMIT 500", (user["id"],)).fetchall()
        return self.send(200, {"reminders": self.rem_rows(rows), "today": today_et(), "rev": REV[0]}, refresh)

    def own_reminder(self, conn, rid, user):
        row = conn.execute("SELECT scope, created_by, deleted_at FROM reminders WHERE id = ?", (rid,)).fetchone()
        if not row or row[2] is not None or (row[0] == "personal" and row[1] != user["id"]):
            raise HttpError(404, "no-such-reminder")
        return row

    def reminders_save(self):
        user, _, _ = self.session()
        data = self.read_json(8192)
        title = clean_text(data.get("title"), 120).replace("\n", " ")
        if not title:
            raise HttpError(400, "empty-title")
        day = check_day(data.get("due_day"), "due-day")
        tm = check_time(data.get("due_time"), "due-time")
        scope = "personal" if data.get("scope") == "personal" else "family"
        assignee = (str(data.get("assignee") or "") or None) if scope == "family" else None
        note = clean_text(data.get("note"), 1000)
        due = et_ts(day, tm)
        rid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            if assignee and assignee not in self.member_ids(conn):
                raise HttpError(400, "no-such-person")
            exists = ID_RE.match(rid) and conn.execute("SELECT 1 FROM reminders WHERE id = ?", (rid,)).fetchone()
            if exists:
                self.own_reminder(conn, rid, user)
                # changing the due time re-arms the notification (only if the new time is still ahead)
                conn.execute("UPDATE reminders SET title = ?, note = ?, due_day = ?, due_time = ?, due_ts = ?, scope = ?, "
                             "assignee = ?, updated = ?, notified_at = CASE WHEN due_ts != ? AND ? > ? THEN NULL "
                             "ELSE notified_at END WHERE id = ?",
                             (title, note, day, tm, due, scope, assignee, now, due, due, now, rid))
            else:
                if not ID_RE.match(rid):
                    rid = "r-" + uuid.uuid4().hex
                # already past when made: don't notify about it
                conn.execute("INSERT OR IGNORE INTO reminders (id, title, note, due_day, due_time, due_ts, scope, assignee, "
                             "created_by, created, updated, notified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                             (rid, title, note, day, tm, due, scope, assignee, user["id"], now, now, now if due <= now else None))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": rid})

    def reminders_done(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        rid = str(data.get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            self.own_reminder(conn, rid, user)
            if data.get("done", True):
                conn.execute("UPDATE reminders SET done_at = COALESCE(done_at, ?), done_by = COALESCE(done_by, ?), updated = ? "
                             "WHERE id = ?", (c.now(), user["id"], c.now(), rid))
            else:
                conn.execute("UPDATE reminders SET done_at = NULL, done_by = NULL, updated = ? WHERE id = ?", (c.now(), rid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True})

    def reminders_delete(self):
        user, _, _ = self.session()
        rid = str(self.read_json(1024).get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            self.own_reminder(conn, rid, user)
            conn.execute("UPDATE reminders SET deleted_at = ?, updated = ? WHERE id = ?", (c.now(), c.now(), rid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True})

    # ---------------------------------------------------------------- notifications
    def prefs(self, conn, uid):
        r = conn.execute("SELECT chat, calendar, reminders, preview FROM notify_prefs WHERE user_id = ?", (uid,)).fetchone()
        r = r or (1, 1, 1, 0)
        return {"chat": bool(r[0]), "calendar": bool(r[1]), "reminders": bool(r[2]), "preview": bool(r[3])}

    def push_key(self):
        self.session()
        try:
            key = notify.public_key()
        except Exception:
            raise HttpError(503, "notifications-not-ready")
        return self.send(200, {"publicKey": key})

    def read_sub(self, data):
        sub = data.get("subscription") or {}
        endpoint = str(sub.get("endpoint") or "")
        keys = sub.get("keys") or {}
        p256dh, auth = str(keys.get("p256dh") or ""), str(keys.get("auth") or "")
        if not notify.endpoint_ok(endpoint):
            raise HttpError(400, "push-service-not-allowed")
        if notify.b64u_len(p256dh) != 65 or notify.b64u_len(auth) != 16:
            raise HttpError(400, "bad-subscription")
        return endpoint, p256dh, auth

    def push_subscribe(self):
        user, sh, _ = self.session()
        endpoint, p256dh, auth = self.read_sub(self.read_json(4096))
        device = c.scrub(self.headers.get("User-Agent", ""), 60)
        eh = notify.ehash(endpoint)
        now = c.now()
        conn = self.conn()
        with DB_LOCK:
            conn.execute("INSERT INTO push_subs (endpoint_hash, user_id, session_hash, endpoint, p256dh, auth, device, created, updated) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint_hash) DO UPDATE SET user_id = excluded.user_id, "
                         "session_hash = excluded.session_hash, p256dh = excluded.p256dh, auth = excluded.auth, "
                         "device = excluded.device, updated = excluded.updated, failures = 0, disabled_at = NULL",
                         (eh, user["id"], sh, endpoint, p256dh, auth, device, now, now))
            conn.execute("INSERT OR IGNORE INTO notify_prefs (user_id, updated) VALUES (?, ?)", (user["id"], now))
            conn.commit()
        c.log("api", "push_on", user=user["id"])
        return self.send(200, {"ok": True, "on": True})

    def push_unsubscribe(self):
        user, _, _ = self.session()
        data = self.read_json(4096)
        endpoint = str((data.get("subscription") or {}).get("endpoint") or data.get("endpoint") or "")
        conn = self.conn()
        with DB_LOCK:
            conn.execute("UPDATE push_subs SET disabled_at = ? WHERE endpoint_hash = ? AND user_id = ? AND disabled_at IS NULL",
                         (c.now(), notify.ehash(endpoint), user["id"]))
            conn.commit()
        c.log("api", "push_off", user=user["id"])
        return self.send(200, {"ok": True, "on": False})

    def push_state(self):
        user, _, _ = self.session()
        endpoint = str(self.read_json(4096).get("endpoint") or "")
        conn = self.conn()
        with DB_LOCK:
            on = bool(endpoint) and conn.execute("SELECT 1 FROM push_subs WHERE endpoint_hash = ? AND user_id = ? AND disabled_at IS NULL",
                                                 (notify.ehash(endpoint), user["id"])).fetchone() is not None
            phones = conn.execute("SELECT COUNT(*) FROM push_subs WHERE user_id = ? AND disabled_at IS NULL", (user["id"],)).fetchone()[0]
            prefs = self.prefs(conn, user["id"])
        return self.send(200, {"on": on, "devices_on": phones, "prefs": prefs, "helper": notify.helper_health()})

    def push_prefs(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        conn = self.conn()
        with DB_LOCK:
            cur = self.prefs(conn, user["id"])
            for k in ("chat", "calendar", "reminders", "preview"):
                if k in data:
                    cur[k] = bool(data[k])
            conn.execute("INSERT OR REPLACE INTO notify_prefs (user_id, chat, calendar, reminders, preview, updated) "
                         "VALUES (?, ?, ?, ?, ?, ?)", (user["id"], int(cur["chat"]), int(cur["calendar"]),
                                                     int(cur["reminders"]), int(cur["preview"]), c.now()))
            conn.commit()
        return self.send(200, {"ok": True, "prefs": cur})

    def push_test(self):
        user, _, _ = self.session()
        conn = self.conn()
        # the test always shows, even with the app open (that's when you press it)
        sent, failed, _ = notify.send_to_user(conn, DB_LOCK, user["id"], "test",
                                              {"t": "test", "title": "Family", "body": "Test notification: it works!",
                                               "url": "/#settings", "tag": "test"}, skip_open=False)
        if not sent and not failed:
            raise HttpError(400, "notifications-not-on")
        return self.send(200, {"ok": sent > 0, "sent": sent, "failed": failed})

    # ---------------------------------------------------------------- today
    def today(self):
        user, _, refresh = self.session()
        conn = self.conn()
        hr = eastern_hour()
        greet = "Good morning" if 4 <= hr < 12 else "Good afternoon" if 12 <= hr < 17 else "Good evening"
        td = today_et()
        week = (datetime.date.fromisoformat(td) + datetime.timedelta(days=7)).isoformat()
        with DB_LOCK:
            items = self.grocery_items(conn)
            msgs = self.msg_rows(conn.execute(self.MSG_SQL + "ORDER BY m.seq DESC LIMIT 3").fetchall()[::-1])
            events = self.event_rows(conn.execute(self.EVENT_SQL + "WHERE e.deleted_at IS NULL AND e.day BETWEEN ? AND ? "
                                                  "ORDER BY e.day, e.start_time IS NOT NULL, e.start_time LIMIT 8", (td, week)).fetchall())
            rems = self.rem_rows(conn.execute(self.REM_SQL + "WHERE " + self.VISIBLE_REM + "AND r.done_at IS NULL AND r.due_day <= ? "
                                              "ORDER BY r.due_ts LIMIT 10", (user["id"], td)).fetchall())
        open_items = [i for i in items if not i["checked"]]
        return self.send(200, {"greeting": f"{greet}, {user['name']}", "date_et": c.eastern_str(c.now()).rsplit(",", 1)[0],
                               "me": user, "members": [m for m in self.members(conn) if not m["disabled"]],
                               "grocery": {"open": len(open_items), "preview": [i["text"] for i in open_items[:5]]},
                               "chat": msgs, "events": events, "reminders_due": rems, "today": td, "rev": REV[0]}, refresh)

    # ---------------------------------------------------------------- drills (test copy only)
    def drill_crash(self):
        if not DRILLS:
            raise HttpError(404, "not-found")
        c.log("api", "drill_crash")
        os._exit(3)

    def drill_hang(self):
        if not DRILLS:
            raise HttpError(404, "not-found")
        c.log("api", "drill_hang")

        def hang():
            DB_LOCK.acquire()
            while True:
                time.sleep(3600)
        threading.Thread(target=hang, daemon=True).start()
        return self.send(200, {"ok": True, "drill": "hang"})


ROUTES = {
    ("GET", "/api/healthz"): Handler.healthz,
    ("GET", "/api/readyz"): Handler.readyz,
    ("GET", "/api/version"): Handler.version,
    ("GET", "/api/board"): Handler.board_retired,
    ("POST", "/api/board"): Handler.board_retired,
    ("GET", "/api/auth/check"): Handler.auth_check,
    ("GET", "/api/auth/state"): Handler.auth_state,
    ("POST", "/api/auth/redeem"): Handler.redeem,
    ("POST", "/api/auth/logout"): Handler.logout,
    ("GET", "/api/me"): Handler.me,
    ("GET", "/api/today"): Handler.today,
    ("GET", "/api/wait"): Handler.wait,
    ("GET", "/api/chat"): Handler.chat_get,
    ("POST", "/api/chat"): Handler.chat_post,
    ("POST", "/api/images"): Handler.image_post,
    ("GET", "/api/grocery"): Handler.grocery_get,
    ("POST", "/api/grocery"): Handler.grocery_add,
    ("POST", "/api/grocery/check"): Handler.grocery_check,
    ("POST", "/api/grocery/clear-checked"): Handler.grocery_clear,
    ("GET", "/api/family/members"): Handler.family_members,
    ("POST", "/api/family/code"): Handler.family_code,
    ("POST", "/api/family/disable"): lambda s: s._set_user("disable"),
    ("POST", "/api/family/enable"): lambda s: s._set_user("enable"),
    ("POST", "/api/family/signout"): lambda s: s._set_user("signout"),
    ("GET", "/api/events"): Handler.events_get,
    ("POST", "/api/events"): Handler.events_save,
    ("POST", "/api/events/delete"): Handler.events_delete,
    ("GET", "/api/reminders"): Handler.reminders_get,
    ("POST", "/api/reminders"): Handler.reminders_save,
    ("POST", "/api/reminders/done"): Handler.reminders_done,
    ("POST", "/api/reminders/delete"): Handler.reminders_delete,
    ("GET", "/api/push/key"): Handler.push_key,
    ("POST", "/api/push/subscribe"): Handler.push_subscribe,
    ("POST", "/api/push/unsubscribe"): Handler.push_unsubscribe,
    ("POST", "/api/push/state"): Handler.push_state,
    ("POST", "/api/push/prefs"): Handler.push_prefs,
    ("POST", "/api/push/test"): Handler.push_test,
    ("POST", "/api/presence"): Handler.presence,
    ("POST", "/api/drill/crash"): Handler.drill_crash,
    ("POST", "/api/drill/hang"): Handler.drill_hang,
}


def main():
    open_db()
    threading.Thread(target=notify.worker, args=(lambda: None if STATE["degraded"] or STATE["blocked"] else STATE["conn"], DB_LOCK),
                     daemon=True, name="notifier").start()
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.daemon_threads = True
    c.log("api", "listening", port=PORT, version=c.VERSION, drills=DRILLS)
    srv.serve_forever()


if __name__ == "__main__":
    main()
