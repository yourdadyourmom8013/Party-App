"""Family app backend (0.7.0): sign-in, family chat, private chats, grocery list, shared calendar, reminders, Today,
phone notifications; 0.5.0 adds emoji reactions, GIFs (from the phone and the family GIF collection) and read receipts.

0.4.0 privacy rule ("who can see it"): an event, a reminder or a private chat is shown, counted, put on Today and
notified ONLY to the people it is for. This is enforced here on the server for every list, every edit/delete, every
picture and every notification; the phone never receives something it shouldn't show. Admins and the owner page get
no way around it: there is no endpoint that lists other people's private chats or hidden items.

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
  0.4.0: events also take end_day, alert, visible_to (null = everyone, or a list of people); reminders take
  visible_to, repeat, nag. GET /api/rooms  POST /api/rooms {members}  GET /api/rooms/msgs?room=&after=|before=
  POST /api/rooms/msgs {room,id,body,image_id?}  (private chats: members only, no admin access)
  GET  /api/push/key  POST /api/push/subscribe|unsubscribe|state|prefs|test  POST /api/presence {visible}
  0.5.0: POST /api/chat/react {id, room?, emoji, on}   POST /api/chat/seen {room?, seq}   POST /api/me/prefs {receipts}
  GET /api/gifs  POST /api/gifs/upload?label= (raw GIF)  POST /api/gifs/save {id, room?, label}
  POST /api/gifs/send {gif, id, room?}  POST /api/gifs/remove {id}
  0.6.0: POST /api/react {kind: event|reminder|grocery, id, emoji, on}   reactions on events, reminders and grocery items
  (returned with the lists as "rx": {emoji: [user ids]}, only for items the person can see)
  0.7.0: POST /api/events and /api/reminders also take dates: [{day, end_day?}, ...] (several days and ranges, any mix),
  rule: {freq: daily|weekdays|weekly|monthly|yearly, interval, byday, monthly: date|pos|last, end: never|until|count, until,
  count} or null, and scope: one|future (for an item that is part of a repeat or of several dates). POST /api/events/delete
  and /api/reminders/delete take scope: one|future|all. Lists add series_id, occ_n, group, rule, repeat_text. Every row
  keeps its own "who can see it"; changes to several rows at once only touch rows the person can see.
  GET /api/chat and /api/rooms/msgs also take rfrom=SEQ and then add the reactions (and, for your own messages, the read
  receipts) of the messages from that number on. All of these follow the same rule as messages: members of that chat
  only; admins and the owner page get nothing extra. Nothing here ever contacts anything outside the Umbrel.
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

import activity
import chatclean
import common as c
import gif
import jpeg
import notify
import recur
import series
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
MAX_GIF = c.env_int("MAX_GIF_BYTES", 10_000_000)   # 0.5.0: GIFs are sent as they are (not shrunk), so they may be bigger
REACTIONS = {"like": "\U0001F44D", "love": "\u2764\ufe0f", "laugh": "\U0001F602", "wow": "\U0001F62E", "sad": "\U0001F622", "pray": "\U0001F64F"}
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
    """Eastern-Time wall clock -> epoch seconds (an all-day reminder is due at 8:00 AM)."""
    return c.et_ts(day, hhmm or ALLDAY_REMINDER_TIME)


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
            # read and discard (bounded) so the connection stays sane, then refuse. 0.5.0: the web server now lets up to
            # 11 MB through to /api/images (GIFs), so a too-big photo must be drained here to get a clean "too large" answer.
            left = n if n <= 12 * 1048576 else 0
            while left > 0:
                chunk = self.rfile.read(min(left, 65536))
                if not chunk:
                    break
                left -= len(chunk)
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

    def reminders_retired(self):
        return self.send(410, {"error": "retired", "message": "Reminders moved into the Calendar as check-off to-dos."})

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

    # ---------------------------------------------------------------- who can see it (0.4.0)
    KEEP = object()

    def read_vis(self, conn, data, creator, also=()):
        """visible_to from the phone: missing -> KEEP (an edit doesn't change it), null/[] -> everyone (None),
        a list of people -> those people plus the person who made it (always) plus anyone in `also`."""
        if "visible_to" not in data:
            return self.KEEP
        v = data.get("visible_to")
        if v in (None, "", "everyone") or v == []:
            return None
        if not isinstance(v, list) or len(v) > 50:
            raise HttpError(400, "bad-visible-to")
        ids = {str(x) for x in v}
        if not ids <= set(notify.active_ids(conn)):
            raise HttpError(400, "no-such-person")
        return ids | {creator} | {x for x in also if x}

    def names(self, conn):
        return {r[0]: r[1] for r in conn.execute("SELECT id, name FROM users").fetchall()}

    def vis_out(self, v, names):
        lst = notify.vis_list(v)
        return {"visible_to": lst, "visible_names": [names.get(x, "Someone") for x in lst] if lst else None,
                "private": lst is not None}

    # ---------------------------------------------------------------- people
    def members(self, conn):
        with DB_LOCK:
            rows = conn.execute("SELECT id, name, role, created, disabled FROM users ORDER BY created").fetchall()
        return [user_row(r) for r in rows]

    def me(self):
        user, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            cp = self.chat_prefs(conn, user["id"])
        return self.send(200, {"me": user, "members": [m for m in self.members(conn) if not m["disabled"]],
                               "chat_prefs": cp, "rev": REV[0]}, refresh)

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
        # 0.8.0: "created" stays the time the Umbrel received the message (older phones show and sort by it).
        # "written" is when it was written on the phone (= created unless it waited to send); "received" = created.
        return [{"seq": r[0], "id": r[1], "user_id": r[2], "name": r[3] or "Someone", "body": r[4],
                 "image": (f"/api/images/{r[5]}.jpg" if r[5] else None), "w": r[6], "h": r[7], "created": r[8],
                 "sys": bool(r[9]), "gif": (len(r) > 10 and r[10] == "gif"),
                 "written": (r[11] if len(r) > 11 and r[11] is not None else r[8]), "received": r[8],
                 "edited_at": (r[12] if len(r) > 12 and r[12] is not None else None)}
                for r in rows]

    # ---- 0.8.0: the time a message was written on the phone, sent by the phone as "written" (epoch seconds).
    # Sanity limits: never later than the time it arrived (a phone clock a little ahead is fine), never more than
    # 7 days earlier. Missing or unreadable = arrived now. Older phones don't send it.
    WRITTEN_MAX_AGE_S = 7 * 86400

    def read_written(self, data, received):
        v = data.get("written")
        if v is None or isinstance(v, bool):
            return None
        try:
            v = float(v)
        except (TypeError, ValueError):
            return None
        if v != v or v in (float("inf"), float("-inf")):
            return None
        v = min(v, received)
        v = max(v, received - self.WRITTEN_MAX_AGE_S)
        return v if received - v >= 1 else None   # written just now: nothing to remember

    def chat_notify(self, others, previews, sender, body, what, written, received, room=None):
        """Chat pushes. Back-dated messages (written 2+ minutes before they arrived) are gathered into one push per chat."""
        tag = "room-" + room if room else "chat"
        title = f"{sender} (private)" if room else sender
        text = (body[:120] + ("…" if len(body) > 120 else "")) if body else what
        if notify.backdated(written, received):
            notify.chat_catchup(others, tag, sender, {uid: (text if uid in previews else None) for uid in others}, title, bool(room))
            return
        for uid in others:
            notify.enqueue([uid], "chat", {"t": "chat", "title": title,
                                           "body": text if uid in previews else
                                           (f"New private message from {sender}" if room else f"New message from {sender}"),
                                           "url": "/#chat", "tag": tag})

    MSG_SQL = ("SELECT m.seq, m.id, m.user_id, u.name, m.body, m.image_id, i.width, i.height, m.created, m.sys, i.kind, m.written, m.edited_at FROM messages m "
               "LEFT JOIN users u ON u.id = m.user_id LEFT JOIN images i ON i.id = m.image_id ")

    # ---------------------------------------------------------------- delete for everyone / disappearing messages (0.4.0)
    EXPIRE_WORDS = {"1d": "1 day", "1w": "1 week", "1m": "1 month"}

    def chat_expire_of(self, conn, chat_id):
        r = conn.execute("SELECT expire FROM chat_settings WHERE chat_id = ?", (chat_id,)).fetchone()
        return r[0] if r and r[0] in chatclean.TTL else "off"

    def gone_info(self, conn, chat_id, q):
        """What a phone needs to tidy its own copy: this chat's disappearing setting, the newest 'gone' number, and
        (when the phone says where it was up to) the ids deleted since. Only ids; never text."""
        top = conn.execute("SELECT COALESCE(MAX(seq), 0) FROM chat_gone").fetchone()[0]
        out = {"expire": self.chat_expire_of(conn, chat_id), "gs": top}
        if "gs" in q:
            try:
                have = int(q["gs"] or 0)
            except ValueError:
                have = -1
            row = conn.execute("SELECT v FROM meta WHERE k = 'gone_floor'").fetchone()
            floor = int(row[0]) if row and str(row[0]).isdigit() else 0
            if have < floor or have > top or have < 0:
                out["reset"] = True   # the phone is too far behind (or the Umbrel was restored): start its copy again
            else:
                out["gone"] = [r[0] for r in conn.execute("SELECT msg_id FROM chat_gone WHERE chat_id = ? AND seq > ? ORDER BY seq LIMIT 2000",
                                                         (chat_id, have)).fetchall()]
        return out

    def chat_delete(self):
        """Delete one of YOUR OWN messages, for everyone, for real."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        mid, room = str(data.get("id") or ""), str(data.get("room") or "")
        conn = self.conn()
        with DB_LOCK:
            if room:
                self.my_room(conn, room, user)
                table, chat_id = "room_messages", room
                r = conn.execute("SELECT user_id, image_id, sys FROM room_messages WHERE id = ? AND room_id = ?", (mid, room)).fetchone()
            else:
                table, chat_id = "messages", "family"
                r = conn.execute("SELECT user_id, image_id, sys FROM messages WHERE id = ?", (mid,)).fetchone()
            if r is None:
                return self.send(200, {"ok": True, "gone": True})   # already gone (a retry, or someone's timer got it first)
            if r[0] != user["id"] or r[2]:
                raise HttpError(403, "only-your-own")
            chatclean.erase(conn, table, chat_id, [(mid, r[1])])
        bump()
        return self.send(200, {"ok": True})

    def chat_expire(self):
        """Set how long messages in one chat last. Any member can; a note is posted in the chat."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        chat, expire = str(data.get("chat") or "family"), str(data.get("expire") or "")
        if expire not in chatclean.TTL:
            raise HttpError(400, "bad-expire")
        conn = self.conn()
        with DB_LOCK:
            if chat != "family":
                self.my_room(conn, chat, user)
            if self.chat_expire_of(conn, chat) == expire:
                return self.send(200, {"ok": True, "expire": expire})
            now = c.now()
            conn.execute("INSERT INTO chat_settings (chat_id, expire, updated, updated_by) VALUES (?, ?, ?, ?) "
                         "ON CONFLICT(chat_id) DO UPDATE SET expire = excluded.expire, updated = excluded.updated, updated_by = excluded.updated_by",
                         (chat, expire, now, user["id"]))
            note = (f"{user['name']} set messages to disappear after {self.EXPIRE_WORDS[expire]}." if expire != "off"
                    else f"{user['name']} turned off disappearing messages.")
            conn.execute(f"INSERT INTO {'messages' if chat == 'family' else 'room_messages'} "
                         f"(id, {'' if chat == 'family' else 'room_id, '}user_id, body, created, sys) VALUES (?, {'' if chat == 'family' else '?, '}?, ?, ?, 1)",
                         (("m-" + uuid.uuid4().hex,) + (() if chat == "family" else (chat,)) + (user["id"], note, now)))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "expire": expire})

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
            extra = self.gone_info(conn, "family", q)
            extra.update(self.rx_info(conn, "family", q, user))
        return self.send(200, dict({"messages": self.msg_rows(rows), "oldest": oldest, "rev": REV[0]}, **extra), refresh)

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
            # 0.4.0: only your own uploaded picture can be put in a message (a picture from a private chat can't be
            # re-posted to the family chat by its id)
            if image_id and not self.my_upload(conn, image_id, user):
                raise HttpError(400, "picture-not-found")
            if not body and not image_id:
                raise HttpError(400, "empty-message")
            now = c.now()
            written = self.read_written(data, now)
            fresh = conn.execute("INSERT OR IGNORE INTO messages (id, user_id, body, image_id, created, written) VALUES (?, ?, ?, ?, ?, ?)",
                                 (mid, user["id"], body, image_id, now, written)).rowcount == 1
            conn.commit()
            row = conn.execute("SELECT seq, created, written FROM messages WHERE id = ?", (mid,)).fetchone()
            seq = row[0]
            others = [r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0 AND id != ?", (user["id"],)).fetchall()]
            previews = {r[0] for r in conn.execute("SELECT user_id FROM notify_prefs WHERE preview = 1").fetchall()}
            what = self.picture_word(conn, image_id)
        bump()
        if fresh:  # a retried send (same id) never notifies twice
            self.chat_notify(others, previews, user["name"], body, what, written, now)
        return self.send(200, {"ok": True, "id": mid, "seq": seq, "written": row[2] if row[2] is not None else row[1], "received": row[1]})

    # ---------------------------------------------------------------- pictures
    def image_post(self):
        user, _, _ = self.session()
        ctype = (self.headers.get("Content-Type") or "").split(";")[0].strip()
        if ctype not in ("image/jpeg", "image/gif"):
            raise HttpError(415, "jpeg-only")
        if disk_flags().get("uploads_paused"):
            raise HttpError(507, "storage-almost-full")
        kind = None
        if ctype == "image/gif":   # 0.5.0: a GIF is kept as it is (still animated), after a strict check and clean-up
            data, w, hgt = self.read_gif()
            kind = "gif"
        else:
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
            conn.execute("INSERT OR IGNORE INTO images (id, sha256, bytes, width, height, user_id, created, kind) "
                         "VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (iid, sha, len(data), w, hgt, user["id"], c.now(), kind))
            conn.execute("INSERT OR IGNORE INTO image_uploads (image_id, user_id, created) VALUES (?, ?, ?)", (iid, user["id"], c.now()))
            conn.commit()
        return self.send(200, {"ok": True, "image_id": iid, "w": w, "h": hgt, "bytes": len(data), "gif": kind == "gif"})

    def read_gif(self):
        raw = self.read_raw(MAX_GIF)
        try:
            data, w, hgt, _frames = gif.clean(raw)
        except gif.BadImage as e:
            raise HttpError(400, "bad-picture:" + str(e))
        return data, w, hgt

    def picture_word(self, conn, image_id):
        if not image_id:
            return "sent a picture"
        r = conn.execute("SELECT kind FROM images WHERE id = ?", (image_id,)).fetchone()
        return "sent a GIF" if r and r[0] == "gif" else "sent a picture"

    def my_upload(self, conn, iid, user):
        return bool(conn.execute("SELECT 1 FROM images WHERE id = ? AND user_id = ?", (iid, user["id"])).fetchone()
                    or conn.execute("SELECT 1 FROM image_uploads WHERE image_id = ? AND user_id = ?", (iid, user["id"])).fetchone())

    def get_image(self, path):
        user, _, _ = self.session()
        m = re.match(r"^/api/images/(i-[0-9a-f]{32})\.jpg$", path)
        if not m:
            raise HttpError(404, "not-found")
        conn = self.conn()
        iid = m.group(1)
        with DB_LOCK:
            r = conn.execute("SELECT sha256, user_id FROM images WHERE id = ?", (iid,)).fetchone()
            # 0.4.0: a picture is shown only to someone who can see a message it is in (or who sent it)
            allowed = r is not None and (self.my_upload(conn, iid, user)
                                         or conn.execute("SELECT 1 FROM messages WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
                                         or conn.execute("SELECT 1 FROM room_messages rm JOIN room_members mb ON mb.room_id = rm.room_id "
                                                         "WHERE rm.image_id = ? AND mb.user_id = ? LIMIT 1", (iid, user["id"])).fetchone()
                                         # 0.5.0: the family GIF collection is for everyone who is signed in
                                         or conn.execute("SELECT 1 FROM gifs WHERE image_id = ? LIMIT 1", (iid,)).fetchone()
                                         # 0.9.0: photos attached to a note you can see
                                         or conn.execute("SELECT 1 FROM note_images ni JOIN notes n ON n.id = ni.note_id "
                                                         "WHERE ni.image_id = ? AND n.deleted_at IS NULL "
                                                         "AND (n.visible_to IS NULL OR instr(n.visible_to, ?) > 0) LIMIT 1",
                                                         (iid, "," + user["id"] + ",")).fetchone())
        if not allowed:
            raise HttpError(404, "not-found")
        try:
            with open(c.p("db", "uploads", r[0][:2], r[0] + ".jpg"), "rb") as f:
                data = f.read()
        except OSError:
            raise HttpError(404, "picture-missing")
        etag = '"' + r[0][:32] + '"'
        if self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "private, no-cache")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "image/gif" if gif.is_gif(data) else "image/jpeg")
        # 0.4.0: always ask the Umbrel first (a deleted picture must stop opening); "unchanged" answers are tiny
        self.send_header("Cache-Control", "private, no-cache")
        self.send_header("ETag", etag)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


    # ---------------------------------------------------------------- 0.12.0 staples (family-shared must-haves)
    STAPLE_STARTERS = ("Toilet paper", "Paper towels", "Dish pods", "Laundry detergent", "Trash bags", "Coffee")

    def staples_ensure(self, conn):
        """New table only. Older Family versions ignore it, so rolling back keeps working."""
        conn.execute("CREATE TABLE IF NOT EXISTS staples (id TEXT PRIMARY KEY, text TEXT NOT NULL, created_by TEXT NOT NULL, created REAL NOT NULL)")
        seeded = conn.execute("SELECT v FROM meta WHERE k = 'staples_seeded'").fetchone()
        if not seeded:
            now = c.now()
            for i, text in enumerate(self.STAPLE_STARTERS):
                conn.execute("INSERT INTO staples (id, text, created_by, created) VALUES (?, ?, ?, ?)",
                             ("st-start-" + str(i), text, "system", now + i * 0.001))
            conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('staples_seeded', '1')")
            conn.commit()

    def staples_list(self, conn):
        rows = conn.execute("SELECT id, text FROM staples ORDER BY created, text").fetchall()
        return [{"id": r[0], "text": r[1]} for r in rows]

    def staples_get(self):
        _, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            self.staples_ensure(conn)
            items = self.staples_list(conn)
        return self.send(200, {"items": items}, refresh)

    def staples_add(self):
        user, _, _ = self.session()
        data = self.read_json(2048)
        text = re.sub(r"\s+", " ", str(data.get("text") or "")).strip()[:80]
        if not text:
            raise HttpError(400, "empty-item")
        conn = self.conn()
        with DB_LOCK:
            self.staples_ensure(conn)
            dup = conn.execute("SELECT id FROM staples WHERE lower(text) = lower(?)", (text,)).fetchone()
            if dup:
                return self.send(200, {"ok": True, "id": dup[0], "items": self.staples_list(conn)})
            sid = "st-" + uuid.uuid4().hex
            conn.execute("INSERT INTO staples (id, text, created_by, created) VALUES (?, ?, ?, ?)", (sid, text, user["id"], c.now()))
            conn.commit()
            items = self.staples_list(conn)
        bump()
        return self.send(200, {"ok": True, "id": sid, "items": items})

    def staples_delete(self):
        self.session()
        data = self.read_json(1024)
        sid = str(data.get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            self.staples_ensure(conn)
            conn.execute("DELETE FROM staples WHERE id = ?", (sid,))
            conn.commit()
            items = self.staples_list(conn)
        bump()
        return self.send(200, {"ok": True, "items": items})

    def staples_restock(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        sid = str(data.get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            self.staples_ensure(conn)
            row = conn.execute("SELECT text FROM staples WHERE id = ?", (sid,)).fetchone()
            if not row:
                raise HttpError(404, "not-found")
            text = row[0]
            dup = conn.execute("SELECT id FROM grocery WHERE lower(text) = lower(?) AND checked = 0 AND archived_at IS NULL", (text,)).fetchone()
            already = bool(dup)
            if not dup:
                gid = "g-" + uuid.uuid4().hex
                now = c.now()
                conn.execute("INSERT INTO grocery (id, text, added_by, created, updated) VALUES (?, ?, ?, ?, ?)",
                             (gid, text, user["id"], now, now))
                conn.commit()
        if not already:
            bump()
        return self.send(200, {"ok": True, "already": already, "text": text})

    # ---------------------------------------------------------------- grocery
    def grocery_items(self, conn):
        rows = conn.execute("SELECT g.id, g.text, g.checked, ua.name, uc.name, g.created, g.checked_at, g.added_by FROM grocery g "
                            "LEFT JOIN users ua ON ua.id = g.added_by LEFT JOIN users uc ON uc.id = g.checked_by "
                            "WHERE g.archived_at IS NULL ORDER BY g.checked, "
                            "CASE WHEN g.checked = 1 THEN -g.checked_at ELSE g.created END").fetchall()
        return [{"id": r[0], "text": r[1], "checked": bool(r[2]), "added_by": r[3], "checked_by": r[4],
                 "created": r[5], "checked_at": r[6], "added_by_id": r[7]} for r in rows]

    def grocery_get(self):
        _, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            items = self.grocery_items(conn)
            chatclean.sweep_item_reactions(conn)
            rx = self.item_reacts(conn, "grocery")
        for i in items:
            if i["id"] in rx:
                i["rx"] = rx[i["id"]]
        with DB_LOCK:
            self.attach_seen(conn, "grocery", items, creator_key="added_by_id")
            stores = self.attach_prices(conn, items)   # 0.18.0
        return self.send(200, {"items": items, "stores": stores, "rev": REV[0]}, refresh)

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
            each = [u for u in notify.active_ids(conn) if u != user["id"] and notify.more_prefs(conn, u)["grocery"] == "each"]
            prev = notify.previews_on(conn)
        bump()
        for uid in each:  # "every item added" (never your own); "one summary a day" is sent by the notifier
            notify.enqueue([uid], "grocery", {"t": "grocery", "title": "Groceries",
                                              "body": f"{user['name']} added {text}" if uid in prev else f"{user['name']} added something to the grocery list",
                                              "url": "/#grocery", "tag": "groc"})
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

    def grocery_edit(self):
        """0.17.0: rename a grocery item. Anyone signed in may edit any item on the shared list (same as check-off).
        Keeps the item's id, so its reactions and "Seen by" stay with it. Nothing is deleted."""
        self.session()
        data = self.read_json(4096)
        gid = str(data.get("id") or "")
        text = re.sub(r"\s+", " ", str(data.get("text") or "")).strip()[:120]
        if not text:
            raise HttpError(400, "empty-item")
        conn = self.conn()
        with DB_LOCK:
            row = conn.execute("SELECT text FROM grocery WHERE id = ? AND archived_at IS NULL", (gid,)).fetchone()
            if not row:
                raise HttpError(404, "no-such-item")
            if row[0] == text:
                return self.send(200, {"ok": True, "id": gid, "text": text, "unchanged": True})
            dup = conn.execute("SELECT id FROM grocery WHERE lower(text) = lower(?) AND checked = 0 AND archived_at IS NULL AND id != ?",
                               (text, gid)).fetchone()
            if dup:
                raise HttpError(409, "already-on-list")
            conn.execute("UPDATE grocery SET text = ?, updated = ? WHERE id = ?", (text, c.now(), gid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": gid, "text": text})

    # ---------------------------------------------------------------- 0.18.0: store prices on grocery items
    MAX_PRICES = 12

    def attach_prices(self, conn, items):
        """Adds "prices" ([{store, cents}] cheapest first) to each grocery item. Returns the store names used so far."""
        if "grocery_prices" not in chatclean.tables(conn):
            for i in items:
                i["prices"] = []
            return []
        by = {}
        for iid, store, cents in conn.execute("SELECT item_id, store, cents FROM grocery_prices ORDER BY cents, store_key").fetchall():
            by.setdefault(iid, []).append({"store": store, "cents": cents})
        for i in items:
            i["prices"] = by.get(i["id"], [])
        seen, stores = set(), []
        for (store,) in conn.execute("SELECT store FROM grocery_prices ORDER BY updated DESC").fetchall():
            if store.lower() not in seen:
                seen.add(store.lower()); stores.append(store)
        return stores[:30]

    @staticmethod
    def parse_price(v):
        """'1', '1.5', '1.50', '$2', '$ 2.25' -> cents. Anything else -> None."""
        t = str(v if v is not None else "").strip().replace(" ", "")
        if t.startswith("$"):
            t = t[1:]
        if not re.fullmatch(r"(\d{1,4}(\.\d{1,2})?|\.\d{1,2})", t):
            return None
        whole, _, frac = t.partition(".")
        return int(whole or 0) * 100 + int((frac + "00")[:2])

    def clean_prices(self, raw):
        if not isinstance(raw, list) or len(raw) > self.MAX_PRICES:
            raise HttpError(400, "bad-prices")
        out, keys = [], set()
        for p in raw:
            if not isinstance(p, dict):
                raise HttpError(400, "bad-prices")
            store = re.sub(r"\s+", " ", str(p.get("store") or "")).strip()[:30]
            if not store:
                raise HttpError(400, "store-needed")
            if store.lower() in keys:
                raise HttpError(400, "store-twice")
            cents = self.parse_price(p.get("price"))
            if cents is None:
                raise HttpError(400, "bad-price")
            keys.add(store.lower())
            out.append((store.lower(), store, cents))
        return out

    def grocery_prices(self):
        """0.18.0: set the store prices of one grocery item to exactly the list sent (add, change, remove).
        Only this item's price rows change; the item itself, its reactions and 'Seen by' stay as they are."""
        user, _, _ = self.session()
        data = self.read_json(8192)
        gid = str(data.get("id") or "")
        prices = self.clean_prices(data.get("prices"))
        conn = self.conn()
        with DB_LOCK:
            if not conn.execute("SELECT 1 FROM grocery WHERE id = ? AND archived_at IS NULL", (gid,)).fetchone():
                raise HttpError(404, "no-such-item")
            old = {r[0]: (r[1], r[2]) for r in conn.execute("SELECT store_key, store, cents FROM grocery_prices WHERE item_id = ?", (gid,)).fetchall()}
            new = {k: (st, c_) for k, st, c_ in prices}
            if old == new:
                return self.send(200, {"ok": True, "id": gid, "unchanged": True})
            now = c.now()
            for k in old:
                if k not in new:   # the person removed this store price in the edit form
                    conn.execute("DELETE FROM grocery_prices WHERE item_id = ? AND store_key = ?", (gid, k))
            for k, (st, c_) in new.items():
                if old.get(k) != (st, c_):
                    conn.execute("INSERT INTO grocery_prices (item_id, store_key, store, cents, updated, updated_by) VALUES (?, ?, ?, ?, ?, ?) "
                                 "ON CONFLICT(item_id, store_key) DO UPDATE SET store = excluded.store, cents = excluded.cents, "
                                 "updated = excluded.updated, updated_by = excluded.updated_by", (gid, k, st, c_, now, user["id"]))
            conn.execute("UPDATE grocery SET updated = ? WHERE id = ?", (now, gid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": gid})

    # ---------------------------------------------------------------- 0.18.0: unread chat counts (private to each person)
    def chat_top(self, conn, chat):
        if chat == "family":
            return conn.execute("SELECT COALESCE(MAX(seq), 0) FROM messages").fetchone()[0]
        return conn.execute("SELECT COALESCE(MAX(seq), 0) FROM room_messages WHERE room_id = ?", (chat,)).fetchone()[0]

    def unread_counts(self, conn, user):
        """Messages from other people, newer than this person's own last-read place, per chat. Never shared with anyone
        else and not tied to the 'Send read receipts' choice."""
        uid = user["id"]
        chats = ["family"] + [r[0] for r in conn.execute("SELECT room_id FROM room_members WHERE user_id = ?", (uid,)).fetchall()]
        out = {}
        for chat in chats:
            row = conn.execute("SELECT seq FROM chat_reads WHERE user_id = ? AND chat_id = ?", (uid, chat)).fetchone()
            if row is None and chat != "family":
                # a private chat started after the update: everything in it from other people is new to this person
                row = (0,)
            if row is None:   # first time in the family chat (for example a person added after the update): start from now
                conn.execute("INSERT OR IGNORE INTO chat_reads (user_id, chat_id, seq, updated) VALUES (?, ?, ?, ?)",
                             (uid, chat, self.chat_top(conn, chat), c.now()))
                conn.commit()
                out[chat] = 0
                continue
            if chat == "family":
                n = conn.execute("SELECT COUNT(*) FROM messages WHERE seq > ? AND user_id != ? AND sys = 0", (row[0], uid)).fetchone()[0]
            else:
                n = conn.execute("SELECT COUNT(*) FROM room_messages WHERE room_id = ? AND seq > ? AND user_id != ? AND sys = 0",
                                 (chat, row[0], uid)).fetchone()[0]
            out[chat] = n
        return out

    def chat_unread(self):
        user, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            if "chat_reads" not in chatclean.tables(conn):
                return self.send(200, {"chats": {}, "total": 0}, refresh)
            counts = self.unread_counts(conn, user)
        return self.send(200, {"chats": counts, "total": sum(counts.values()), "rev": REV[0]}, refresh)

    def chat_read(self):
        """This person has this chat open on screen: remember the newest message as read, for them only."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        room = str(data.get("room") or "")
        conn = self.conn()
        with DB_LOCK:
            if room:
                self.my_room(conn, room, user)
            chat = room or "family"
            top = self.chat_top(conn, chat)
            try:
                seq = int(data["seq"]) if data.get("seq") is not None else top
            except (TypeError, ValueError):
                raise HttpError(400, "bad-request")
            seq = max(0, min(seq, top))
            conn.execute("INSERT INTO chat_reads (user_id, chat_id, seq, updated) VALUES (?, ?, ?, ?) "
                         "ON CONFLICT(user_id, chat_id) DO UPDATE SET seq = MAX(chat_reads.seq, excluded.seq), updated = excluded.updated",
                         (user["id"], chat, seq, c.now()))
            conn.commit()
            counts = self.unread_counts(conn, user)
        return self.send(200, {"ok": True, "chats": counts, "total": sum(counts.values())})

    def grocery_clear(self):
        self.session()
        conn = self.conn()
        with DB_LOCK:
            cur = conn.execute("UPDATE grocery SET archived_at = ? WHERE checked = 1 AND archived_at IS NULL", (c.now(),))
            conn.commit()
            chatclean.sweep_item_reactions(conn)   # 0.6.0
        bump()
        return self.send(200, {"ok": True, "archived": cur.rowcount})


    # ---------------------------------------------------------------- calendar
    def member_ids(self, conn):
        return {r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0").fetchall()}

    # 0.7.0: repeats and several dates. The plan (dates only, never names or text) is shown with each row the person can
    # already see; nothing about rows they can't see is ever added.
    def series_map(self, conn, kind):
        out = {}
        for sid, rule, start in conn.execute("SELECT id, rule, start_day FROM series WHERE kind = ?", (kind,)).fetchall():
            try:
                out[sid] = (json.loads(rule), start)
            except ValueError:
                pass
        return out

    def series_out(self, sid, n, smap, legacy=None, day=None):
        if sid and sid in smap:
            rule, start = smap[sid]
            if rule.get("freq") == "dates":
                return {"series_id": sid, "occ_n": n, "group": True, "rule": None, "repeat_text": recur.summary(rule, start)}
            return {"series_id": sid, "occ_n": n, "group": False, "rule": dict(rule, start_day=start), "repeat_text": recur.summary(rule, start)}
        if legacy:
            return {"series_id": None, "occ_n": None, "group": False, "rule": dict(legacy, start_day=day), "repeat_text": recur.summary(legacy, day)}
        return {"series_id": None, "occ_n": None, "group": False, "rule": None, "repeat_text": ""}

    def event_rows(self, rows, names, smap=None):
        out = []
        for r in rows:
            e = {"id": r[0], "title": r[1], "note": r[2], "day": r[3], "start_time": r[4], "end_time": r[5],
                 "all_day": r[4] is None, "for_user": r[6], "for_name": r[7], "created_by": r[8], "by_name": r[9],
                 "updated": r[10], "end_day": r[11] if r[11] and r[11] > r[3] else None,
                 "alert": r[12] if r[12] in notify.ALERTS else notify.ALERT_DEFAULT}
            e["alerts"] = notify.alert_list(r[12], r[16] if len(r) > 16 else None)   # 0.8.0: up to 3, #1 first
            e.update(self.vis_out(r[13], names))
            e.update(self.series_out(r[14], r[15], smap or {}))
            out.append(e)
        return out

    EVENT_SQL = ("SELECT e.id, e.title, e.note, e.day, e.start_time, e.end_time, e.for_user, fu.name, e.created_by, cu.name, "
                 "e.updated, e.end_day, e.alert, e.visible_to, e.series_id, e.occ_n, e.alerts_more FROM events e LEFT JOIN users fu ON fu.id = e.for_user "
                 "LEFT JOIN users cu ON cu.id = e.created_by ")
    # an event overlaps [from, to] and this person can see it
    EVENT_WHERE = ("e.deleted_at IS NULL AND e.day <= ? AND COALESCE(e.end_day, e.day) >= ? "
                   "AND (e.visible_to IS NULL OR instr(e.visible_to, ?) > 0) ")
    # the same "who can see it" rule for plain UPDATEs on events (several rows of one series at once)
    EVENT_SEEN = "(visible_to IS NULL OR instr(visible_to, ?) > 0)"
    MAX_EVENT_DAYS = 62
    MAX_DATES = 60          # several dates: at most this many days/ranges in one go
    MAX_REM_DAYS = 62       # several dates on a reminder: at most this many reminders in one go

    def events_get(self):
        user, _, refresh = self.session()
        q = self.query()
        start = check_day(q.get("from") or today_et(), "from")
        end = check_day(q.get("to") or (datetime.date.fromisoformat(start) + datetime.timedelta(days=62)).isoformat(), "to")
        if end < start or (datetime.date.fromisoformat(end) - datetime.date.fromisoformat(start)).days > 400:
            raise HttpError(400, "bad-range")
        conn = self.conn()
        with DB_LOCK:
            rows = conn.execute(self.EVENT_SQL + "WHERE " + self.EVENT_WHERE +
                                "ORDER BY e.day, e.start_time IS NOT NULL, e.start_time, e.title LIMIT 3000",
                                (end, start, "," + user["id"] + ",")).fetchall()
            names = self.names(conn)
            evs = self.event_rows(rows, names, self.series_map(conn, "event"))
            rx = self.item_reacts(conn, "event")
            for e in evs:
                if e["id"] in rx:
                    e["rx"] = rx[e["id"]]
            self.attach_seen(conn, "event", evs)
        return self.send(200, {"events": evs, "from": start, "to": end, "today": today_et(), "rev": REV[0]}, refresh)

    def seen_event(self, conn, eid, user):
        """The event row if this person can see it; otherwise 404 (we don't even say it exists).
        (deleted_at, visible_to, created_by, alert, end_day, series_id, occ_n, day, alerts_more)"""
        row = conn.execute("SELECT deleted_at, visible_to, created_by, alert, end_day, series_id, occ_n, day, alerts_more FROM events WHERE id = ?",
                           (eid,)).fetchone() if ID_RE.match(eid) else None
        if row and row[1] and ("," + user["id"] + ",") not in row[1]:
            raise HttpError(404, "no-such-event")
        return row

    def read_spans(self, data, key, end_key, max_len):
        """0.7.0: [(day, end_day or None)] from "dates" (several days and ranges, any mix) or the single day of older phones."""
        raw = data.get("dates")
        if raw is None:
            day = check_day(data.get(key), "day" if key == "day" else "due-day")
            end_day = check_day(data.get(end_key), "end-day") if end_key and data.get(end_key) else None
            raw = [{"day": day, "end_day": end_day}]
        if not isinstance(raw, list) or not 1 <= len(raw) <= self.MAX_DATES:
            raise HttpError(400, "bad-dates")
        spans = set()
        for x in raw:
            if isinstance(x, str):
                x = {"day": x}
            if not isinstance(x, dict):
                raise HttpError(400, "bad-dates")
            d = check_day(x.get("day"))
            e = check_day(x.get("end_day"), "end-day") if x.get("end_day") else None
            if e and e < d:
                raise HttpError(400, "end-day-before-start")
            if e and (datetime.date.fromisoformat(e) - datetime.date.fromisoformat(d)).days > max_len:
                raise HttpError(400, "too-many-days")
            spans.add((d, None if e == d else e))
        spans = sorted(spans)
        for a, b in zip(spans, spans[1:]):
            if (a[1] or a[0]) >= b[0]:
                raise HttpError(400, "dates-overlap")
        return spans

    def read_rule(self, data, day):
        """0.7.0: "rule" from the phone -> KEEP (not sent: an edit doesn't change the repeat), None (doesn't repeat) or a rule."""
        if "rule" not in data:
            return self.KEEP
        try:
            return recur.parse(data.get("rule"), day)
        except recur.BadRule as e:
            raise HttpError(400, e.code)

    EDIT_SCOPES = ("one", "future", "all")

    @classmethod
    def is_edit_scope(cls, data):
        """True when "scope" is the 0.7 "which dates" choice. For reminders, "scope" has meant personal/family
        since 0.3 (who sees it); those values are the old meaning and never an edit scope."""
        return data.get("scope") in cls.EDIT_SCOPES

    def read_scope(self, data, allowed=("one", "future")):
        s = data.get("scope")
        if s in ("personal", "family", None, ""):   # the old "who sees it" meaning (reminders), or not given
            s = "one"
        if s not in allowed:
            raise HttpError(400, "bad-scope")
        return s

    @staticmethod
    def same_rule(a, b):
        strip = lambda r: {k: v for k, v in (r or {}).items() if k not in ("start_day", "anchor")} or None
        return strip(a) == strip(b)

    @staticmethod
    def carry_rule(old, day):
        """The same repeat, starting on a new day (a date moved with "this and later ones"). None if it would have ended."""
        if old.get("end") == "until" and old.get("until", "") < day:
            return None
        o = {k: v for k, v in old.items() if k not in ("start_day", "anchor")}
        try:
            return recur.parse(o, day)
        except recur.BadRule:
            if o.get("freq") == "monthly":
                o["monthly"] = "pos"
                return recur.parse(o, day)
            return recur.parse(dict(o, byday=None), day)

    @staticmethod
    def span_days(day, end_day):
        return (datetime.date.fromisoformat(end_day) - datetime.date.fromisoformat(day)).days if end_day else 0

    def when_words(self, spans, start, rule):
        if rule:
            return notify.fmt_when(spans[0][0], start) + ", " + recur.summary(rule, spans[0][0]).lower()
        words = [recur.short_day(d) + ("\u2013" + recur.short_day(e) if e else "") for d, e in spans]
        if len(words) == 1:
            d, e = spans[0]
            return notify.fmt_when(d, start) + (f" to {notify.fmt_when(e, None)}" if e else "")
        if len(words) > 4:
            words = words[:3] + [f"{len(words) - 3} more dates"]
        return recur.join_words(words)

    def events_save(self):
        user, _, _ = self.session()
        data = self.read_json(16384)
        title = clean_text(data.get("title"), 120).replace("\n", " ")
        if not title:
            raise HttpError(400, "empty-title")
        spans = self.read_spans(data, "day", "end_day", self.MAX_EVENT_DAYS)
        day, end_day = spans[0]
        start = None if data.get("all_day") else check_time(data.get("start_time"), "start-time")
        end = check_time(data.get("end_time"), "end-time") if start else None
        if end and end <= start and any(not e for _, e in spans):
            raise HttpError(400, "end-before-start")
        note = clean_text(data.get("note"), 1000)
        for_user = str(data.get("for_user") or "") or None
        alert = data.get("alert")
        if alert is not None and alert not in notify.ALERTS:
            raise HttpError(400, "bad-alert")
        # 0.8.0: "alerts" = up to 3 alerts, e.g. ["1d", "1h", "15m"]. #1 goes in the old "alert" column, the rest in
        # alerts_more. A phone with the older page sends only "alert": then #1 changes and alerts #2/#3 stay as they were
        # (or go if it picks "None").
        alerts_in = data.get("alerts")
        if alerts_in is not None:
            if not isinstance(alerts_in, list) or len(alerts_in) > notify.MAX_ALERTS or any(a not in notify.ALERTS for a in alerts_in):
                raise HttpError(400, "bad-alert")
            chosen = []
            for a in alerts_in:
                if a != "none" and a not in chosen:
                    chosen.append(a)
            alert, more_new = (chosen[0] if chosen else "none"), (json.dumps(chosen[1:]) if len(chosen) > 1 else None)
            more_set = True
        else:
            more_new, more_set = None, alert == "none"
        rule = self.read_rule(data, day)
        if rule not in (None, self.KEEP) and len(spans) > 1:
            raise HttpError(400, "repeat-needs-one-date")
        modern = self.is_edit_scope(data) or "rule" in data or "dates" in data
        scope = self.read_scope(data)
        eid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        uid_s = "," + user["id"] + ","
        with DB_LOCK:
            if for_user and for_user not in self.member_ids(conn):
                raise HttpError(400, "no-such-person")
            row = self.seen_event(conn, eid, user)
            if row and row[0] is not None:
                raise HttpError(404, "event-was-deleted")
            creator = row[2] if row else user["id"]
            vis = self.read_vis(conn, data, creator, (for_user,))
            if row:
                vis_s = row[1] if vis is self.KEEP else notify.vis_store(vis)
                if vis is self.KEEP and vis_s and for_user and ("," + for_user + ",") not in vis_s:
                    vis_s = notify.vis_store(notify.vis_list(vis_s) + [for_user])
            else:
                vis_s = None if vis is self.KEEP else notify.vis_store(vis)
            tpl = {"title": title, "note": note, "start_time": start, "end_time": end, "for_user": for_user,
                   "alert": alert or (row[3] if row else None) or notify.ALERT_DEFAULT, "visible_to": vis_s, "created_by": creator,
                   "alerts_more": more_new if more_set else (row[8] if row else None)}
            if tpl["alert"] == "none":
                tpl["alerts_more"] = None
            more_val = tpl["alerts_more"]
            s = series.get(conn, row[5]) if row else None
            if row and s and len(spans) > 1:
                raise HttpError(400, "one-date-when-editing-series")
            if row and s and not modern:
                rule = self.KEEP   # a phone with the 0.6 page: changes only this one
            if row and s and s["rule"].get("freq") == "dates" and rule not in (None, self.KEEP):
                raise HttpError(400, "repeat-not-for-several-dates")
            if row and s and s["rule"].get("freq") != "dates" and rule is not self.KEEP and not self.same_rule(rule, s["rule"]) and scope == "one":
                raise HttpError(400, "repeat-change-needs-future")

            def update_row(rid, d, e, sid=self.KEEP, n=None):
                conn.execute("UPDATE events SET title = ?, note = ?, day = ?, start_time = ?, end_time = ?, for_user = ?, "
                             "end_day = ?, alert = COALESCE(?, alert), alerts_more = ?, visible_to = ?, updated = ?" +
                             ("" if sid is self.KEEP else ", series_id = ?, occ_n = ?") + " WHERE id = ?",
                             (title, note, d, start, end, for_user, e, alert, more_val, vis_s, now) + (() if sid is self.KEEP else (sid, n)) + (rid,))

            def new_series(first_id, first_exists):
                """Several dates or a repeat, starting with first_id (already a row, or to be made)."""
                nonlocal ids
                if len(spans) > 1:
                    sid = series.create(conn, "event", {"freq": "dates"}, day, 0, tpl, creator, now, filled_n=len(spans))
                    conn.execute("UPDATE series SET filled_until = '9999-12-31' WHERE id = ?", (sid,))
                    for i, (d, e) in enumerate(spans):
                        if i == 0 and first_exists:
                            update_row(first_id, d, e, sid, 1)
                            ids.append(first_id)
                        else:
                            nid = first_id if i == 0 else series.new_id("e-")
                            series.insert_event(conn, nid, tpl, d, e, sid, i + 1, now)
                            ids.append(nid)
                    return sid
                sid = series.create(conn, "event", rule, day, self.span_days(day, end_day), tpl, creator, now,
                                    filled_n=1 if first_exists else 0)
                sobj = series.get(conn, sid)
                if first_exists:
                    update_row(first_id, day, end_day, sid, 1)
                    ids.append(first_id)
                ids.extend(series.fill_events(conn, sobj, now, first_id=None if first_exists else first_id))
                return sid

            ids = []
            isnew = False
            if not row:
                if not ID_RE.match(eid):
                    eid = "e-" + uuid.uuid4().hex
                if len(spans) == 1 and rule in (None, self.KEEP):
                    isnew = conn.execute("INSERT OR IGNORE INTO events (id, title, note, day, start_time, end_time, for_user, created_by, "
                                         "created, updated, end_day, alert, visible_to, alerts_more) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                                         (eid, title, note, day, start, end, for_user, user["id"], now, now, end_day,
                                          alert or notify.ALERT_DEFAULT, vis_s, more_val)).rowcount == 1
                    ids = [eid]
                else:
                    new_series(eid, False)
                    isnew = True
            elif not s:
                # a plain event: stays plain, or becomes the first of several dates / of a repeat
                if len(spans) == 1 and rule in (None, self.KEEP):
                    update_row(eid, day, end_day)
                else:
                    new_series(eid, True)
                ids = ids or [eid]
            elif s["rule"].get("freq") == "dates":
                update_row(eid, day, end_day)
                if scope == "future":
                    # the same change for the later dates of the group (each keeps its own date)
                    conn.execute("UPDATE events SET title = ?, note = ?, start_time = ?, end_time = ?, for_user = ?, alert = COALESCE(?, alert), "
                                 "alerts_more = ?, visible_to = ?, updated = ? WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND day >= ? AND " + self.EVENT_SEEN,
                                 (title, note, start, end, for_user, alert, more_val, vis_s, now, s["id"], eid, row[7], uid_s))
                    s["tpl"] = tpl
                    series.save(conn, s, now)
                ids = [eid]
            else:
                old_day = row[7]
                same_plan = (rule is self.KEEP or self.same_rule(rule, s["rule"])) and day == old_day \
                    and self.span_days(day, end_day) == s["span_days"]
                if scope == "one":
                    update_row(eid, day, end_day)
                elif same_plan:
                    update_row(eid, day, end_day)
                    for rid, d in conn.execute("SELECT id, day FROM events WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND day >= ? AND "
                                               + self.EVENT_SEEN, (s["id"], eid, old_day, uid_s)).fetchall():
                        e2 = series.plus_days(d, s["span_days"]) if s["span_days"] else None
                        update_row(rid, d, e2)
                    s["tpl"] = tpl
                    series.save(conn, s, now)
                else:
                    # the plan changed from this one on: the old series stops before it, a new one starts here
                    conn.execute("UPDATE events SET deleted_at = ?, updated = ? WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND day >= ? AND "
                                 + self.EVENT_SEEN, (now, now, s["id"], eid, old_day, uid_s))
                    series.end(conn, s, series.plus_days(old_day, -1), now)
                    if rule is self.KEEP:
                        rule = self.carry_rule(s["rule"], day)
                    if rule is None:
                        update_row(eid, day, end_day, None, None)
                    else:
                        new_series(eid, True)
                ids = ids or [eid]
            conn.commit()
            chatclean.sweep_item_reactions(conn)
            others = [u for u in notify.audience(conn, vis_s) if u != user["id"]]
        bump()
        last = max((e or d) for d, e in spans)
        if isnew and last >= today_et():
            when_txt = self.when_words(spans, start, rule if rule not in (None, self.KEEP) else None)
            notify.enqueue(others, "event", {"t": "event", "title": f"New on the calendar ({user['name']})",
                                             "body": f"{title[:100]}, {when_txt}", "url": "/#calendar",
                                             "tag": "ev-" + eid})
        return self.send(200, {"ok": True, "id": eid, "ids": ids or [eid]})

    def events_delete(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        eid = str(data.get("id") or "")
        scope = self.read_scope(data, ("one", "future", "all"))
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            row = self.seen_event(conn, eid, user)
            n = conn.execute("UPDATE events SET deleted_at = ?, updated = ? WHERE id = ? AND deleted_at IS NULL", (now, now, eid)).rowcount
            s = series.get(conn, row[5]) if row else None
            if s and scope != "one":
                # only the ones this person can see (a "just this one" change may have hidden some from them)
                n += conn.execute("UPDATE events SET deleted_at = ?, updated = ? WHERE series_id = ? AND deleted_at IS NULL AND " + self.EVENT_SEEN +
                                  (" AND day >= ?" if scope == "future" else ""),
                                  (now, now, s["id"], "," + user["id"] + ",") + ((row[7],) if scope == "future" else ())).rowcount
                series.end(conn, s, series.plus_days(row[7], -1) if scope == "future" else "0000-00-00", now)
            conn.commit()
            chatclean.sweep_item_reactions(conn)   # 0.6.0: its reactions are erased with it
        bump()
        return self.send(200, {"ok": True, "changed": n})

    # ---------------------------------------------------------------- reminders
    REM_SQL = ("SELECT r.id, r.title, r.note, r.due_day, r.due_time, r.scope, r.assignee, au.name, r.created_by, cu.name, "
               "r.done_at, du.name, r.due_ts, r.visible_to, r.repeat, r.nag, r.series_id, r.occ_n, r.anchor_day FROM reminders r "
               "LEFT JOIN users au ON au.id = r.assignee LEFT JOIN users cu ON cu.id = r.created_by LEFT JOIN users du ON du.id = r.done_by ")
    REPEATS = ("none", "daily", "weekly", "monthly")
    NAGS = ("off", "15m", "1h", "1d")

    def rem_rows(self, rows, names, smap=None):
        now = c.now()
        out = []
        for r in rows:
            vis = r[13] or (notify.vis_store([r[8]]) if r[5] == "personal" else None)
            rep = r[14] if r[14] in self.REPEATS else "none"
            x = {"id": r[0], "title": r[1], "note": r[2], "due_day": r[3], "due_time": r[4], "scope": r[5],
                 "assignee": r[6], "assignee_name": r[7], "created_by": r[8], "by_name": r[9], "done": r[10] is not None,
                 "done_name": r[11], "overdue": r[10] is None and r[12] < now and (r[4] is not None or r[3] < today_et()),
                 "repeat": rep, "nag": r[15] if r[15] in self.NAGS else "off"}
            x.update(self.vis_out(vis, names))
            x.update(self.series_out(r[16], r[17], smap or {}, recur.legacy_rule(rep, r[3], r[18]) if not r[16] else None, r[3]))
            out.append(x)
        return out

    # who can see a reminder: its list if it has one (0.4.0); otherwise "just me" (0.3) = its maker; otherwise everyone
    VISIBLE_REM = ("r.deleted_at IS NULL AND (CASE WHEN r.visible_to IS NOT NULL THEN instr(r.visible_to, ?) > 0 "
                   "WHEN r.scope = 'personal' THEN r.created_by = ? ELSE 1 END) ")

    def rem_args(self, user):
        return ("," + user["id"] + ",", user["id"])

    def reminders_get(self):
        user, _, refresh = self.session()
        done = self.query().get("show") == "done"
        conn = self.conn()
        with DB_LOCK:
            if done:
                rows = conn.execute(self.REM_SQL + "WHERE " + self.VISIBLE_REM + "AND r.done_at IS NOT NULL "
                                    "ORDER BY r.done_at DESC LIMIT 100", self.rem_args(user)).fetchall()
            else:
                rows = conn.execute(self.REM_SQL + "WHERE " + self.VISIBLE_REM + "AND r.done_at IS NULL "
                                    "ORDER BY r.due_ts, r.title LIMIT 500", self.rem_args(user)).fetchall()
            names = self.names(conn)
            rems_out = self.rem_rows(rows, names, self.series_map(conn, "reminder"))
            rx = self.item_reacts(conn, "reminder")
            for x in rems_out:
                if x["id"] in rx:
                    x["rx"] = rx[x["id"]]
        return self.send(200, {"reminders": rems_out, "today": today_et(), "rev": REV[0]}, refresh)

    def own_reminder(self, conn, rid, user):
        """The reminder if this person can see it (then they may edit, tick or delete it); otherwise 404."""
        row = conn.execute("SELECT scope, created_by, deleted_at, visible_to FROM reminders WHERE id = ?", (rid,)).fetchone()
        if not row or row[2] is not None:
            raise HttpError(404, "no-such-reminder")
        if row[3]:
            if ("," + user["id"] + ",") not in row[3]:
                raise HttpError(404, "no-such-reminder")
        elif row[0] == "personal" and row[1] != user["id"]:
            raise HttpError(404, "no-such-reminder")
        return row

    REM_SEEN = ("(CASE WHEN visible_to IS NOT NULL THEN instr(visible_to, ?) > 0 WHEN scope = 'personal' THEN created_by = ? ELSE 1 END)")

    def insert_reminder(self, conn, rid, tpl, day, sid, n, now, repeat="none"):
        due = et_ts(day, tpl.get("due_time"))
        conn.execute("INSERT OR IGNORE INTO reminders (id, title, note, due_day, due_time, due_ts, scope, assignee, "
                     "created_by, created, updated, notified_at, visible_to, repeat, nag, anchor_day, series_id, occ_n) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (rid, tpl["title"], tpl.get("note", ""), day, tpl.get("due_time"), due, tpl["scope"], tpl.get("assignee"),
                      tpl["created_by"], now, now, now if due <= now else None, tpl.get("visible_to"), repeat, tpl.get("nag") or "off",
                      int(day[8:10]), sid, n))

    def reminders_save(self):
        user, _, _ = self.session()
        data = self.read_json(16384)
        title = clean_text(data.get("title"), 120).replace("\n", " ")
        if not title:
            raise HttpError(400, "empty-title")
        spans = self.read_spans(data, "due_day", None, self.MAX_REM_DAYS)
        days = []
        for d, e in spans:   # a range of days = one reminder for each day in it
            days.extend(series.plus_days(d, i) for i in range(self.span_days(d, e) + 1))
        if len(days) > self.MAX_REM_DAYS:
            raise HttpError(400, "too-many-days")
        day = days[0]
        tm = check_time(data.get("due_time"), "due-time")
        note = clean_text(data.get("note"), 1000)
        repeat = data.get("repeat")
        nag = data.get("nag")
        if repeat is not None and repeat not in self.REPEATS:
            raise HttpError(400, "bad-repeat")
        if nag is not None and nag not in self.NAGS:
            raise HttpError(400, "bad-nag")
        rule = self.read_rule(data, day)
        if rule not in (None, self.KEEP) and len(days) > 1:
            raise HttpError(400, "repeat-needs-one-date")
        modern = self.is_edit_scope(data) or "rule" in data or "dates" in data
        scope = self.read_scope(data)
        due = et_ts(day, tm)
        rid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        ids = []
        with DB_LOCK:
            exists = ID_RE.match(rid) and conn.execute("SELECT 1 FROM reminders WHERE id = ?", (rid,)).fetchone()
            old = self.own_reminder(conn, rid, user) if exists else None
            creator = old[1] if old else user["id"]
            assignee = str(data.get("assignee") or "") or None
            if assignee and assignee not in self.member_ids(conn):
                raise HttpError(400, "no-such-person")
            vis = self.read_vis(conn, data, creator, (assignee,))
            if vis is self.KEEP:
                if "scope" in data and data.get("scope") in ("personal", "family"):  # a phone with the 0.3 app
                    if data.get("scope") == "personal":
                        vis = notify.vis_list(old[3]) if old and old[3] else [creator]
                        if old is None or not old[3]:
                            assignee = None
                    else:
                        vis = None
                else:
                    vis = notify.vis_list(old[3]) if old and old[3] else ([creator] if old and old[0] == "personal" else None)
            if vis is not None and assignee and assignee not in vis:
                vis = list(vis) + [assignee]
            vis_s = notify.vis_store(vis)
            # older app versions only know "family"/"personal": anything not for everyone is stored as personal, so a
            # rolled-back app shows it to its maker only (never to more people than chosen)
            vscope = "family" if vis_s is None else "personal"
            extra = conn.execute("SELECT series_id, occ_n, due_day, repeat, anchor_day, nag FROM reminders WHERE id = ?", (rid,)).fetchone() if old else None
            s = series.get(conn, extra[0]) if extra else None
            tpl = {"title": title, "note": note, "due_time": tm, "scope": vscope, "assignee": assignee, "visible_to": vis_s,
                   "nag": nag or (extra[5] if extra else None) or "off", "created_by": creator}
            if s and len(days) > 1:
                raise HttpError(400, "one-date-when-editing-series")
            if s and not modern:
                rule, repeat = self.KEEP, None   # a phone with the 0.6 page: changes only this one, the repeat stays
            if s and s["rule"].get("freq") == "dates" and rule not in (None, self.KEEP):
                raise HttpError(400, "repeat-not-for-several-dates")
            if s and s["rule"].get("freq") != "dates" and rule is not self.KEEP and not self.same_rule(rule, s["rule"]) and scope == "one":
                raise HttpError(400, "repeat-change-needs-future")
            uargs = self.rem_args(user)

            def update_row(xid, d, sid=self.KEEP, n=None, rep=None):
                due2 = et_ts(d, tm)
                conn.execute("UPDATE reminders SET title = ?, note = ?, due_day = ?, due_time = ?, due_ts = ?, scope = ?, "
                             "assignee = ?, visible_to = ?, repeat = COALESCE(?, repeat), nag = COALESCE(?, nag), anchor_day = ?, "
                             "updated = ?, nag_last = CASE WHEN due_ts != ? THEN NULL ELSE nag_last END, "
                             "notified_at = CASE WHEN due_ts != ? AND ? > ? THEN NULL ELSE notified_at END" +
                             ("" if sid is self.KEEP else ", series_id = ?, occ_n = ?") + " WHERE id = ?",
                             (title, note, d, tm, due2, vscope, assignee, vis_s, rep, nag, int(d[8:10]), now, due2, due2, due2, now)
                             + (() if sid is self.KEEP else (sid, n)) + (xid,))

            def new_series(first_id, first_exists):
                if len(days) > 1:
                    sid = series.create(conn, "reminder", {"freq": "dates"}, day, 0, tpl, creator, now, filled_n=len(days))
                    for i, d in enumerate(days):
                        if i == 0 and first_exists:
                            update_row(first_id, d, sid, 1, "none")
                            ids.append(first_id)
                        else:
                            nid = first_id if i == 0 else series.new_id("r-")
                            self.insert_reminder(conn, nid, tpl, d, sid, i + 1, now)
                            ids.append(nid)
                    return
                sid = series.create(conn, "reminder", rule, day, 0, tpl, creator, now, filled_n=1)
                rep = recur.legacy_value(rule, day)
                if first_exists:
                    update_row(first_id, day, sid, 1, rep)
                else:
                    self.insert_reminder(conn, first_id, tpl, day, sid, 1, now, rep)
                ids.append(first_id)

            if not old:
                if not ID_RE.match(rid):
                    rid = "r-" + uuid.uuid4().hex
                if len(days) == 1 and rule in (None, self.KEEP):
                    # a plain reminder (also what phones with the 0.6 page make, with their own daily/weekly/monthly repeat)
                    self.insert_reminder(conn, rid, tpl, day, None, None, now, (repeat or "none") if rule is self.KEEP else "none")
                    ids = [rid]
                else:
                    new_series(rid, False)
            elif not s:
                legacy = recur.legacy_rule(extra[3], extra[2], extra[4]) if extra[3] in ("daily", "weekly", "monthly") else None
                if len(days) == 1 and (rule is self.KEEP or rule is None or (legacy and self.same_rule(rule, legacy) and day == extra[2])):
                    # stays plain: KEEP -> the old phone's "repeat" (if sent); None -> doesn't repeat; same old repeat -> kept as it was
                    rep = repeat if rule is self.KEEP else ("none" if rule is None else None)
                    update_row(rid, day, rep=rep)
                    if rule is not self.KEEP and rule is not None:
                        conn.execute("UPDATE reminders SET anchor_day = ? WHERE id = ?", (extra[4], rid))   # keep "the 31st"
                else:
                    new_series(rid, True)
                ids = ids or [rid]
            elif s["rule"].get("freq") == "dates":
                update_row(rid, day)
                if scope == "future":
                    conn.execute("UPDATE reminders SET title = ?, note = ?, due_time = ?, scope = ?, assignee = ?, visible_to = ?, "
                                 "nag = COALESCE(?, nag), updated = ? WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND done_at IS NULL "
                                 "AND due_day >= ? AND " + self.REM_SEEN, (title, note, tm, vscope, assignee, vis_s, nag, now, s["id"], rid, extra[2]) + uargs)
                    for xid, d in conn.execute("SELECT id, due_day FROM reminders WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND done_at IS NULL "
                                               "AND due_day >= ?", (s["id"], rid, extra[2])).fetchall():
                        due2 = et_ts(d, tm)
                        conn.execute("UPDATE reminders SET due_ts = ?, notified_at = CASE WHEN due_ts != ? AND ? > ? THEN NULL ELSE notified_at END, "
                                     "nag_last = CASE WHEN due_ts != ? THEN NULL ELSE nag_last END WHERE id = ? AND " + self.REM_SEEN,
                                     (due2, due2, due2, now, due2, xid) + uargs)
                    s["tpl"] = tpl
                    series.save(conn, s, now)
                ids = [rid]
            else:
                same_plan = (rule is self.KEEP or self.same_rule(rule, s["rule"])) and day == extra[2]
                if scope == "one" or same_plan:
                    update_row(rid, day)
                    if scope == "future":
                        s["tpl"] = tpl
                        series.save(conn, s, now)
                else:
                    series.end(conn, s, series.plus_days(extra[2], -1), now)
                    if rule is self.KEEP:
                        rule = self.carry_rule(s["rule"], day)
                    if rule is None:
                        update_row(rid, day, None, None, "none")
                    else:
                        new_series(rid, True)
                ids = ids or [rid]
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": rid, "ids": ids or [rid]})

    @staticmethod
    def next_due_day(day, repeat, anchor):
        d = datetime.date.fromisoformat(day)
        if repeat == "daily":
            return (d + datetime.timedelta(days=1)).isoformat()
        if repeat == "weekly":
            return (d + datetime.timedelta(days=7)).isoformat()
        y, m = (d.year + 1, 1) if d.month == 12 else (d.year, d.month + 1)
        last = (datetime.date(y + (m == 12), m % 12 + 1, 1) - datetime.timedelta(days=1)).day
        return datetime.date(y, m, min(anchor or d.day, last)).isoformat()

    def make_next(self, conn, rid, r, now):
        """A repeating reminder was ticked off (or just this one was deleted): make the next one. Returns its id or None.
        r = (done_at, repeat, due_day, due_time, anchor_day, next_id, title, note, scope, assignee, created_by, visible_to, nag, series_id, occ_n)"""
        s = series.get(conn, r[13])
        if s and s["rule"].get("freq") != "dates":
            if s["ended_at"]:
                return None
            tpl = s["tpl"]
            n, floor = r[14] or 1, series.plus_days(today_et(), -1)
            while True:
                nx = recur.next_after(s["rule"], s["start_day"], n, floor)
                if nx is None:
                    return None
                n, day = nx
                if et_ts(day, tpl.get("due_time")) > now:
                    break
                floor = None
            nxt = "r-" + uuid.uuid4().hex
            self.insert_reminder(conn, nxt, tpl, day, s["id"], n, now, recur.legacy_value(s["rule"], s["start_day"]))
            return nxt
        if s or r[1] not in ("daily", "weekly", "monthly"):
            return None
        day = r[2]
        for _ in range(1000):
            day = self.next_due_day(day, r[1], r[4])
            if et_ts(day, r[3]) > now:
                break
        nxt = "r-" + uuid.uuid4().hex
        conn.execute("INSERT INTO reminders (id, title, note, due_day, due_time, due_ts, scope, assignee, created_by, "
                     "created, updated, visible_to, repeat, nag, anchor_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (nxt, r[6], r[7], day, r[3], et_ts(day, r[3]), r[8], r[9], r[10], now, now, r[11], r[1], r[12], r[4]))
        return nxt

    REM_FULL = ("SELECT done_at, repeat, due_day, due_time, anchor_day, next_id, title, note, scope, assignee, "
                "created_by, visible_to, nag, series_id, occ_n FROM reminders WHERE id = ?")

    def reminders_done(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        rid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        nxt = None
        with DB_LOCK:
            self.own_reminder(conn, rid, user)
            r = conn.execute(self.REM_FULL, (rid,)).fetchone()
            if data.get("done", True):
                conn.execute("UPDATE reminders SET done_at = COALESCE(done_at, ?), done_by = COALESCE(done_by, ?), updated = ? "
                             "WHERE id = ?", (now, user["id"], now, rid))
                if r[0] is None and not r[5]:
                    # a repeating reminder: ticking it off makes the next one (the finished one stays in "done")
                    nxt = self.make_next(conn, rid, r, now)
                    if nxt:
                        conn.execute("UPDATE reminders SET next_id = ? WHERE id = ?", (nxt, rid))
            else:
                conn.execute("UPDATE reminders SET done_at = NULL, done_by = NULL, updated = ? WHERE id = ?", (now, rid))
                if r[5]:  # undo: take back the next one we made, if nobody has touched it yet
                    conn.execute("UPDATE reminders SET deleted_at = ? WHERE id = ? AND done_at IS NULL AND updated = created", (now, r[5]))
                    conn.execute("UPDATE reminders SET next_id = NULL WHERE id = ?", (rid,))
            conn.commit()
            chatclean.sweep_item_reactions(conn)
        bump()
        return self.send(200, {"ok": True, "next_id": nxt})

    def reminders_delete(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        rid = str(data.get("id") or "")
        scope = self.read_scope(data, ("one", "future", "all"))
        conn = self.conn()
        now = c.now()
        nxt = None
        with DB_LOCK:
            self.own_reminder(conn, rid, user)
            r = conn.execute(self.REM_FULL, (rid,)).fetchone()
            conn.execute("UPDATE reminders SET deleted_at = ?, updated = ? WHERE id = ?", (now, now, rid))
            s = series.get(conn, r[13])
            if s and scope == "one" and s["rule"].get("freq") != "dates" and r[0] is None and not r[5] and self.is_edit_scope(data):
                nxt = self.make_next(conn, rid, r, now)   # skip just this one: the next one is made
            elif s and scope != "one":
                conn.execute("UPDATE reminders SET deleted_at = ?, updated = ? WHERE series_id = ? AND deleted_at IS NULL AND " + self.REM_SEEN +
                             (" AND done_at IS NULL AND due_day >= ?" if scope == "future" else ""),
                             (now, now, s["id"]) + self.rem_args(user) + ((r[2],) if scope == "future" else ()))
                series.end(conn, s, series.plus_days(r[2], -1) if scope == "future" else "0000-00-00", now)
            conn.commit()
            chatclean.sweep_item_reactions(conn)   # 0.6.0
        bump()
        return self.send(200, {"ok": True, "next_id": nxt})


    # ---------------------------------------------------------------- 0.9.0: calendar to-dos (folded from Reminders)
    TODO_SQL = ("SELECT r.id, r.title, r.note, r.due_day, r.end_day, r.due_time, r.scope, r.assignee, ua.name, r.created_by, uc.name, "
                "r.done_at, ud.name, r.due_ts, r.visible_to, r.repeat, r.nag, r.series_id, r.occ_n, r.anchor_day FROM calendar_todos r "
                "LEFT JOIN users ua ON ua.id = r.assignee LEFT JOIN users uc ON uc.id = r.created_by "
                "LEFT JOIN users ud ON ud.id = r.done_by ")
    VISIBLE_TODO = ("r.deleted_at IS NULL AND (CASE WHEN r.visible_to IS NOT NULL THEN instr(r.visible_to, ?) > 0 "
                    "WHEN r.scope = 'personal' THEN r.created_by = ? ELSE 1 END) ")
    TODO_SEEN = ("(CASE WHEN visible_to IS NOT NULL THEN instr(visible_to, ?) > 0 WHEN scope = 'personal' THEN created_by = ? ELSE 1 END)")
    TODO_FULL = ("SELECT done_at, repeat, due_day, end_day, due_time, anchor_day, next_id, title, note, scope, assignee, "
                 "created_by, visible_to, nag, series_id, occ_n FROM calendar_todos WHERE id = ?")

    def todo_series_map(self, conn):
        out = {}
        for sid, rule, start in conn.execute("SELECT id, rule, start_day FROM todo_series").fetchall():
            try:
                out[sid] = (json.loads(rule), start)
            except ValueError:
                pass
        return out

    def todo_rows(self, rows, names, smap=None):
        now = c.now()
        out = []
        for r in rows:
            vis = r[14] or (notify.vis_store([r[9]]) if r[6] == "personal" else None)
            rep = r[15] if r[15] in self.REPEATS else "none"
            end_d = r[4] if r[4] and r[4] > r[3] else None
            x = {"id": r[0], "title": r[1], "note": r[2], "due_day": r[3], "end_day": end_d, "due_time": r[5], "scope": r[6],
                 "assignee": r[7], "assignee_name": r[8], "created_by": r[9], "by_name": r[10], "done": r[11] is not None,
                 "done_name": r[12], "overdue": r[11] is None and r[13] < now and (r[5] is not None or (end_d or r[3]) < today_et()),
                 "repeat": rep, "nag": r[16] if r[16] in self.NAGS else "off"}
            x.update(self.vis_out(vis, names))
            x.update(self.series_out(r[17], r[18], smap or {}, recur.legacy_rule(rep, r[3], r[19]) if not r[17] else None, r[3]))
            out.append(x)
        return out

    def todos_get(self):
        user, _, refresh = self.session()
        q = self.query()
        show = q.get("show") or "all"
        frm = check_day(q.get("from"), "from") if q.get("from") else None
        to = check_day(q.get("to"), "to") if q.get("to") else None
        conn = self.conn()
        with DB_LOCK:
            conds = [self.VISIBLE_TODO]
            args = list(self.rem_args(user))
            if show == "done":
                conds.append("r.done_at IS NOT NULL")
            elif show == "open":
                conds.append("r.done_at IS NULL")
            if frm and to:
                conds.append("r.due_day <= ? AND COALESCE(r.end_day, r.due_day) >= ?")
                args.extend([to, frm])
            order = "ORDER BY r.done_at DESC LIMIT 200" if show == "done" else "ORDER BY r.done_at IS NOT NULL, r.due_day, r.due_ts, r.title LIMIT 500"
            rows = conn.execute(self.TODO_SQL + "WHERE " + " AND ".join(conds) + " " + order, tuple(args)).fetchall()
            names = self.names(conn)
            todos_out = self.todo_rows(rows, names, self.todo_series_map(conn))
            rx = self.item_reacts(conn, "todo")
            for x in todos_out:
                if x["id"] in rx:
                    x["rx"] = rx[x["id"]]
            self.attach_seen(conn, "todo", todos_out)
        return self.send(200, {"todos": todos_out, "today": today_et(), "rev": REV[0]}, refresh)

    def own_todo(self, conn, tid, user):
        row = conn.execute("SELECT scope, created_by, deleted_at, visible_to FROM calendar_todos WHERE id = ?", (tid,)).fetchone()
        if not row or row[2] is not None:
            raise HttpError(404, "no-such-todo")
        if row[3]:
            if ("," + user["id"] + ",") not in row[3]:
                raise HttpError(404, "no-such-todo")
        elif row[0] == "personal" and row[1] != user["id"]:
            raise HttpError(404, "no-such-todo")
        return row

    def insert_todo(self, conn, tid, tpl, day, end_day, sid, n, now, repeat="none"):
        due = et_ts(day, tpl.get("due_time"))
        ed = end_day if end_day and end_day > day else None
        conn.execute("INSERT OR IGNORE INTO calendar_todos (id, title, note, due_day, end_day, due_time, due_ts, scope, assignee, "
                     "created_by, created, updated, notified_at, visible_to, repeat, nag, anchor_day, series_id, occ_n) "
                     "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (tid, tpl["title"], tpl.get("note", ""), day, ed, tpl.get("due_time"), due, tpl["scope"], tpl.get("assignee"),
                      tpl["created_by"], now, now, now if due <= now else None, tpl.get("visible_to"), repeat, tpl.get("nag") or "off",
                      int(day[8:10]), sid, n))

    def todos_save(self):
        user, _, _ = self.session()
        data = self.read_json(16384)
        title = clean_text(data.get("title"), 120).replace("\n", " ")
        if not title:
            raise HttpError(400, "empty-title")
        spans = self.read_spans(data, "due_day", "end_day", self.MAX_REM_DAYS)
        day, end_day = spans[0]
        tm = check_time(data.get("due_time"), "due-time")
        note = clean_text(data.get("note"), 1000)
        repeat = data.get("repeat")
        nag = data.get("nag")
        if repeat is not None and repeat not in self.REPEATS:
            raise HttpError(400, "bad-repeat")
        if nag is not None and nag not in self.NAGS:
            raise HttpError(400, "bad-nag")
        rule = self.read_rule(data, day)
        if rule not in (None, self.KEEP) and len(spans) > 1:
            raise HttpError(400, "repeat-needs-one-date")
        modern = self.is_edit_scope(data) or "rule" in data or "dates" in data
        scope = self.read_scope(data)
        tid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        ids = []
        tell = []
        with DB_LOCK:
            exists = ID_RE.match(tid) and conn.execute("SELECT 1 FROM calendar_todos WHERE id = ?", (tid,)).fetchone()
            old = self.own_todo(conn, tid, user) if exists else None
            creator = old[1] if old else user["id"]
            assignee = str(data.get("assignee") or "") or None
            if assignee and assignee not in self.member_ids(conn):
                raise HttpError(400, "no-such-person")
            vis = self.read_vis(conn, data, creator, (assignee,))
            if vis is self.KEEP:
                vis = notify.vis_list(old[3]) if old and old[3] else ([creator] if old and old[0] == "personal" else None)
            if vis is not None and assignee and assignee not in vis:
                vis = list(vis) + [assignee]
            vis_s = notify.vis_store(vis)
            vscope = "family" if vis_s is None else "personal"
            extra = conn.execute("SELECT series_id, occ_n, due_day, repeat, anchor_day, nag, end_day FROM calendar_todos WHERE id = ?", (tid,)).fetchone() if old else None
            s = series.todo_get(conn, extra[0]) if extra else None
            tpl = {"title": title, "note": note, "due_time": tm, "scope": vscope, "assignee": assignee, "visible_to": vis_s,
                   "nag": nag or (extra[5] if extra else None) or "off", "created_by": creator}
            if s and len(spans) > 1:
                raise HttpError(400, "one-date-when-editing-series")
            if s and not modern:
                rule, repeat = self.KEEP, None
            if s and s["rule"].get("freq") == "dates" and rule not in (None, self.KEEP):
                raise HttpError(400, "repeat-not-for-several-dates")
            if s and s["rule"].get("freq") != "dates" and rule is not self.KEEP and not self.same_rule(rule, s["rule"]) and scope == "one":
                raise HttpError(400, "repeat-change-needs-future")
            uargs = self.rem_args(user)
            sp_days = self.span_days(day, end_day)

            def update_row(xid, d, ed, sid=self.KEEP, n=None, rep=None):
                due2 = et_ts(d, tm)
                ed2 = ed if ed and ed > d else None
                conn.execute("UPDATE calendar_todos SET title = ?, note = ?, due_day = ?, end_day = ?, due_time = ?, due_ts = ?, scope = ?, "
                             "assignee = ?, visible_to = ?, repeat = COALESCE(?, repeat), nag = COALESCE(?, nag), anchor_day = ?, "
                             "updated = ?, nag_last = CASE WHEN due_ts != ? THEN NULL ELSE nag_last END, "
                             "notified_at = CASE WHEN due_ts != ? AND ? > ? THEN NULL ELSE notified_at END" +
                             ("" if sid is self.KEEP else ", series_id = ?, occ_n = ?") + " WHERE id = ?",
                             (title, note, d, ed2, tm, due2, vscope, assignee, vis_s, rep, nag, int(d[8:10]), now, due2, due2, due2, now)
                             + (() if sid is self.KEEP else (sid, n)) + (xid,))

            def new_series(first_id, first_exists):
                if len(spans) > 1:
                    sid = series.todo_create(conn, {"freq": "dates"}, day, 0, tpl, creator, now, filled_n=len(spans))
                    for i, (d, ed) in enumerate(spans):
                        if i == 0 and first_exists:
                            update_row(first_id, d, ed, sid, 1, "none")
                            ids.append(first_id)
                        else:
                            nid = first_id if i == 0 else series.new_id("t-")
                            self.insert_todo(conn, nid, tpl, d, ed, sid, i + 1, now)
                            ids.append(nid)
                    return
                sid = series.todo_create(conn, rule, day, sp_days, tpl, creator, now, filled_n=1)
                rep = recur.legacy_value(rule, day)
                if first_exists:
                    update_row(first_id, day, end_day, sid, 1, rep)
                else:
                    self.insert_todo(conn, first_id, tpl, day, end_day, sid, 1, now, rep)
                ids.append(first_id)

            if not old:
                if not ID_RE.match(tid):
                    tid = "t-" + uuid.uuid4().hex
                if len(spans) == 1 and rule in (None, self.KEEP):
                    self.insert_todo(conn, tid, tpl, day, end_day, None, None, now, (repeat or "none") if rule is self.KEEP else "none")
                    ids = [tid]
                else:
                    new_series(tid, False)
                tell = [u for u in notify.reminder_audience(conn, vscope, assignee, creator, vis_s) if u != user["id"]]
            elif not s:
                legacy = recur.legacy_rule(extra[3], extra[2], extra[4]) if extra[3] in ("daily", "weekly", "monthly") else None
                if len(spans) == 1 and (rule is self.KEEP or rule is None or (legacy and self.same_rule(rule, legacy) and day == extra[2])):
                    rep = repeat if rule is self.KEEP else ("none" if rule is None else None)
                    update_row(tid, day, end_day, rep=rep)
                    if rule is not self.KEEP and rule is not None:
                        conn.execute("UPDATE calendar_todos SET anchor_day = ? WHERE id = ?", (extra[4], tid))
                else:
                    new_series(tid, True)
                ids = ids or [tid]
            elif s["rule"].get("freq") == "dates":
                update_row(tid, day, end_day)
                if scope == "future":
                    conn.execute("UPDATE calendar_todos SET title = ?, note = ?, due_time = ?, scope = ?, assignee = ?, visible_to = ?, "
                                 "nag = COALESCE(?, nag), updated = ? WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND done_at IS NULL "
                                 "AND due_day >= ? AND " + self.TODO_SEEN, (title, note, tm, vscope, assignee, vis_s, nag, now, s["id"], tid, extra[2]) + uargs)
                    for xid, d in conn.execute("SELECT id, due_day FROM calendar_todos WHERE series_id = ? AND id != ? AND deleted_at IS NULL AND done_at IS NULL "
                                               "AND due_day >= ?", (s["id"], tid, extra[2])).fetchall():
                        due2 = et_ts(d, tm)
                        conn.execute("UPDATE calendar_todos SET due_ts = ?, notified_at = CASE WHEN due_ts != ? AND ? > ? THEN NULL ELSE notified_at END, "
                                     "nag_last = CASE WHEN due_ts != ? THEN NULL ELSE nag_last END WHERE id = ? AND " + self.TODO_SEEN,
                                     (due2, due2, due2, now, due2, xid) + uargs)
                    s["tpl"] = tpl
                    series.todo_save(conn, s, now)
                ids = [tid]
            else:
                same_plan = (rule is self.KEEP or self.same_rule(rule, s["rule"])) and day == extra[2] and sp_days == s["span_days"]
                if scope == "one" or same_plan:
                    update_row(tid, day, end_day)
                    if scope == "future":
                        s["tpl"] = tpl
                        series.todo_save(conn, s, now)
                else:
                    series.todo_end(conn, s, series.plus_days(extra[2], -1), now)
                    if rule is self.KEEP:
                        rule = self.carry_rule(s["rule"], day)
                    if rule is None:
                        update_row(tid, day, end_day, None, None, "none")
                    else:
                        new_series(tid, True)
                ids = ids or [tid]
            conn.commit()
        bump()
        if tell:
            when = self.when_words(spans, tm, rule if rule not in (None, self.KEEP) else None)
            notify.enqueue(tell, "reminder", {"t": "reminder", "title": "Calendar to-do",
                                              "body": f"{user['name']} added: {title[:90]} ({when})",
                                              "url": "/#calendar", "tag": "todo-" + tid})
        return self.send(200, {"ok": True, "id": tid, "ids": ids or [tid]})

    def make_next_todo(self, conn, tid, r, now):
        s = series.todo_get(conn, r[14])
        if s and s["rule"].get("freq") != "dates":
            if s["ended_at"]:
                return None
            tpl = s["tpl"]
            n, floor = r[15] or 1, series.plus_days(today_et(), -1)
            while True:
                nx = recur.next_after(s["rule"], s["start_day"], n, floor)
                if nx is None:
                    return None
                n, day = nx
                if et_ts(day, tpl.get("due_time")) > now:
                    break
                floor = None
            nxt = "t-" + uuid.uuid4().hex
            ed = series.plus_days(day, s["span_days"]) if s["span_days"] else None
            self.insert_todo(conn, nxt, tpl, day, ed, s["id"], n, now, recur.legacy_value(s["rule"], s["start_day"]))
            return nxt
        if s or r[1] not in ("daily", "weekly", "monthly"):
            return None
        day = r[2]
        sp = self.span_days(r[2], r[3]) if r[3] else 0
        for _ in range(1000):
            day = self.next_due_day(day, r[1], r[5])
            if et_ts(day, r[4]) > now:
                break
        nxt = "t-" + uuid.uuid4().hex
        ed = series.plus_days(day, sp) if sp else None
        conn.execute("INSERT INTO calendar_todos (id, title, note, due_day, end_day, due_time, due_ts, scope, assignee, created_by, "
                     "created, updated, visible_to, repeat, nag, anchor_day) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                     (nxt, r[7], r[8], day, ed, r[4], et_ts(day, r[4]), r[9], r[10], r[11], now, now, r[12], r[1], r[13], r[5]))
        return nxt

    def todos_done(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        tid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        nxt = None
        with DB_LOCK:
            self.own_todo(conn, tid, user)
            r = conn.execute(self.TODO_FULL, (tid,)).fetchone()
            if data.get("done", True):
                conn.execute("UPDATE calendar_todos SET done_at = COALESCE(done_at, ?), done_by = COALESCE(done_by, ?), updated = ? "
                             "WHERE id = ?", (now, user["id"], now, tid))
                if r[0] is None and not r[6]:
                    nxt = self.make_next_todo(conn, tid, r, now)
                    if nxt:
                        conn.execute("UPDATE calendar_todos SET next_id = ? WHERE id = ?", (nxt, tid))
            else:
                conn.execute("UPDATE calendar_todos SET done_at = NULL, done_by = NULL, updated = ? WHERE id = ?", (now, tid))
                if r[6]:
                    conn.execute("UPDATE calendar_todos SET deleted_at = ? WHERE id = ? AND done_at IS NULL AND updated = created", (now, r[6]))
                    conn.execute("UPDATE calendar_todos SET next_id = NULL WHERE id = ?", (tid,))
            conn.commit()
            chatclean.sweep_item_reactions(conn)
        bump()
        return self.send(200, {"ok": True, "next_id": nxt})

    def todos_delete(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        tid = str(data.get("id") or "")
        scope = self.read_scope(data, ("one", "future", "all"))
        conn = self.conn()
        now = c.now()
        nxt = None
        with DB_LOCK:
            self.own_todo(conn, tid, user)
            r = conn.execute(self.TODO_FULL, (tid,)).fetchone()
            conn.execute("UPDATE calendar_todos SET deleted_at = ?, updated = ? WHERE id = ?", (now, now, tid))
            s = series.todo_get(conn, r[14])
            if s and scope == "one" and s["rule"].get("freq") != "dates" and r[0] is None and not r[6] and self.is_edit_scope(data):
                nxt = self.make_next_todo(conn, tid, r, now)
            elif s and scope != "one":
                conn.execute("UPDATE calendar_todos SET deleted_at = ?, updated = ? WHERE series_id = ? AND deleted_at IS NULL AND " + self.TODO_SEEN +
                             (" AND done_at IS NULL AND due_day >= ?" if scope == "future" else ""),
                             (now, now, s["id"]) + self.rem_args(user) + ((r[2],) if scope == "future" else ()))
                series.todo_end(conn, s, series.plus_days(r[2], -1) if scope == "future" else "0000-00-00", now)
            conn.commit()
            chatclean.sweep_item_reactions(conn)
        bump()
        return self.send(200, {"ok": True, "next_id": nxt})

    # ---------------------------------------------------------------- 0.9.0: Notes (iPhone Notes-style)
    VISIBLE_NOTE = "n.deleted_at IS NULL AND (n.visible_to IS NULL OR instr(n.visible_to, ?) > 0) "

    def own_note(self, conn, nid, user):
        if not ID_RE.match(nid or ""):
            raise HttpError(404, "no-such-note")
        row = conn.execute("SELECT created_by, title, visible_to, deleted_at, folder_id FROM notes WHERE id = ?", (nid,)).fetchone()
        if not row or row[3] is not None:
            raise HttpError(404, "no-such-note")
        if row[2] and ("," + user["id"] + ",") not in row[2]:
            raise HttpError(404, "no-such-note")
        return row

    def note_rows(self, conn, rows, names, rx_map=None):
        nids = [r[0] for r in rows]
        items_by = {}
        imgs_by = {}
        if nids:
            q = ",".join("?" * len(nids))
            for it in conn.execute(f"SELECT id, note_id, pos, text, checked, checked_by, checked_at FROM note_items WHERE note_id IN ({q}) ORDER BY pos, id", nids).fetchall():
                items_by.setdefault(it[1], []).append({
                    "id": it[0], "text": it[3], "checked": bool(it[4]),
                    "checked_by": names.get(it[5]) if it[5] else None, "checked_at": it[6]
                })
            for im in conn.execute(f"SELECT note_id, image_id FROM note_images WHERE note_id IN ({q}) ORDER BY pos, created", nids).fetchall():
                imgs_by.setdefault(im[0], []).append(im[1])
        out = []
        rx_map = rx_map or {}
        for r in rows:
            x = {"id": r[0], "folder_id": r[1], "title": r[2], "body": r[3], "pinned": bool(r[4]),
                 "created_by": r[6], "by_name": names.get(r[6], "Someone"),
                 "updated_by": r[7], "updated_by_name": names.get(r[7], "Someone"),
                 "created": r[8], "updated": r[9],
                 "items": items_by.get(r[0], []), "images": imgs_by.get(r[0], [])}
            x.update(self.vis_out(r[5], names))
            if r[0] in rx_map:
                x["rx"] = rx_map[r[0]]
            out.append(x)
        return out

    def notes_get(self):
        user, _, refresh = self.session()
        q = self.query()
        folder = (q.get("folder") or "").strip()
        search = (q.get("q") or "").strip().lower()
        conn = self.conn()
        uarg = "," + user["id"] + ","
        with DB_LOCK:
            names = self.names(conn)
            all_rows = conn.execute(
                "SELECT id, folder_id, title, body, pinned, visible_to, created_by, updated_by, created, updated "
                "FROM notes n WHERE " + self.VISIBLE_NOTE + "ORDER BY n.pinned DESC, n.updated DESC LIMIT 500",
                (uarg,)).fetchall()
            rx = self.item_reacts(conn, "note")
            all_notes = self.note_rows(conn, all_rows, names, rx)
            self.attach_seen(conn, "note", all_notes)
            fcounts = {}
            for n in all_notes:
                if n["folder_id"]:
                    fcounts[n["folder_id"]] = fcounts.get(n["folder_id"], 0) + 1
            frows = conn.execute("SELECT id, name, created_by, created, updated FROM note_folders WHERE deleted_at IS NULL ORDER BY lower(name)").fetchall()
            folders = []
            for fid, fname, fby, fcr, fup in frows:
                if fby == user["id"] or fcounts.get(fid, 0) > 0:
                    folders.append({"id": fid, "name": fname, "created_by": fby, "by_name": names.get(fby, "Someone"),
                                    "count": fcounts.get(fid, 0)})
            notes = all_notes
            if folder == "unfiled":
                notes = [n for n in notes if not n["folder_id"]]
            elif folder and folder != "all":
                notes = [n for n in notes if n["folder_id"] == folder]
            if search:
                def hit(n):
                    if search in (n["title"] or "").lower() or search in (n["body"] or "").lower():
                        return True
                    return any(search in (it["text"] or "").lower() for it in n["items"])
                notes = [n for n in notes if hit(n)]
        return self.send(200, {"folders": folders, "notes": notes, "total": len(all_notes), "rev": REV[0]}, refresh)

    def notes_save(self):
        user, _, _ = self.session()
        data = self.read_json(65536)
        nid = str(data.get("id") or "")
        title = clean_text(data.get("title"), 160).replace("\n", " ")
        body = clean_text(data.get("body"), 20000)
        raw_items = data.get("items")
        raw_images = data.get("images")
        if raw_items is not None and not isinstance(raw_items, list):
            raise HttpError(400, "bad-items")
        if raw_images is not None and not isinstance(raw_images, list):
            raise HttpError(400, "bad-images")
        items = []
        if raw_items is not None:
            for it in raw_items[:200]:
                if not isinstance(it, dict):
                    continue
                txt = clean_text(it.get("text"), 500).replace("\n", " ")
                if not txt:
                    continue
                iid = str(it.get("id") or "")
                if not ID_RE.match(iid):
                    iid = "ni-" + uuid.uuid4().hex
                items.append((iid, txt, 1 if it.get("checked") else 0))
        images = []
        if raw_images is not None:
            seen_im = set()
            for im in raw_images[:20]:
                im_s = str(im or "")
                if re.match(r"^i-[0-9a-f]{32}$", im_s) and im_s not in seen_im:
                    seen_im.add(im_s)
                    images.append(im_s)
        if not title and not body and not items and not images:
            raise HttpError(400, "empty-note")
        folder_id = data.get("folder_id")
        if folder_id is not None:
            folder_id = str(folder_id).strip() or None
        pinned_in = data.get("pinned")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            exists = ID_RE.match(nid) and conn.execute("SELECT 1 FROM notes WHERE id = ?", (nid,)).fetchone()
            old = self.own_note(conn, nid, user) if exists else None
            creator = old[0] if old else user["id"]
            if folder_id:
                f = conn.execute("SELECT id FROM note_folders WHERE id = ? AND deleted_at IS NULL", (folder_id,)).fetchone()
                if not f:
                    raise HttpError(400, "no-such-folder")
            vis = self.read_vis(conn, data, creator)
            if vis is self.KEEP:
                vis = notify.vis_list(old[2]) if old else [creator]
            vis_s = notify.vis_store(vis)
            existing_imgs = {r[0] for r in conn.execute("SELECT image_id FROM note_images WHERE note_id = ?", (nid,)).fetchall()} if old else set()
            for im_s in images:
                if im_s not in existing_imgs and not self.my_upload(conn, im_s, user):
                    raise HttpError(403, "not-your-picture")
            if not old:
                if not ID_RE.match(nid):
                    nid = "n-" + uuid.uuid4().hex
                conn.execute(
                    "INSERT INTO notes (id, folder_id, title, body, pinned, visible_to, created_by, updated_by, created, updated) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (nid, folder_id, title, body, 1 if pinned_in else 0, vis_s, creator, user["id"], now, now))
            else:
                fid_save = old[4] if "folder_id" not in data else folder_id
                pin_sql = ", pinned = ?" if pinned_in is not None else ""
                pin_args = (1 if pinned_in else 0,) if pinned_in is not None else ()
                conn.execute(
                    "UPDATE notes SET folder_id = ?, title = ?, body = ?, visible_to = ?, updated_by = ?, updated = ?" + pin_sql + " WHERE id = ?",
                    (fid_save, title, body, vis_s, user["id"], now) + pin_args + (nid,))
            if raw_items is not None:
                prev_chk = {r[0]: (r[1], r[2], r[3]) for r in conn.execute("SELECT id, checked, checked_by, checked_at FROM note_items WHERE note_id = ?", (nid,)).fetchall()}
                conn.execute("DELETE FROM note_items WHERE note_id = ?", (nid,))
                for pos, (iid, txt, chk) in enumerate(items):
                    p = prev_chk.get(iid)
                    if chk:
                        cby = p[1] if (p and p[0]) else user["id"]
                        cat = p[2] if (p and p[0]) else now
                    else:
                        cby, cat = None, None
                    conn.execute("INSERT INTO note_items (id, note_id, pos, text, checked, checked_by, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                                 (iid, nid, pos, txt, chk, cby, cat))
            if raw_images is not None:
                conn.execute("DELETE FROM note_images WHERE note_id = ?", (nid,))
                for pos, im_s in enumerate(images):
                    conn.execute("INSERT OR IGNORE INTO note_images (note_id, image_id, pos, added_by, created) VALUES (?, ?, ?, ?, ?)",
                                 (nid, im_s, pos, user["id"], now))
            conn.commit()
            names = self.names(conn)
            row = conn.execute("SELECT id, folder_id, title, body, pinned, visible_to, created_by, updated_by, created, updated FROM notes WHERE id = ?", (nid,)).fetchone()
            rx = self.item_reacts(conn, "note")
            note_out = self.note_rows(conn, [row], names, rx)[0]
        bump()
        return self.send(200, {"ok": True, "id": nid, "note": note_out})

    def notes_check(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        nid = str(data.get("note_id") or "")
        iid = str(data.get("item_id") or "")
        checked = bool(data.get("checked", True))
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            self.own_note(conn, nid, user)
            cur = conn.execute("UPDATE note_items SET checked = ?, checked_by = ?, checked_at = ? WHERE id = ? AND note_id = ?",
                               (1 if checked else 0, user["id"] if checked else None, now if checked else None, iid, nid))
            if cur.rowcount == 0:
                raise HttpError(404, "no-such-item")
            conn.execute("UPDATE notes SET updated = ?, updated_by = ? WHERE id = ?", (now, user["id"], nid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "checked": checked})

    def notes_pin(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        nid = str(data.get("id") or "")
        pinned = bool(data.get("pinned", True))
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            self.own_note(conn, nid, user)
            conn.execute("UPDATE notes SET pinned = ?, updated = ?, updated_by = ? WHERE id = ?", (1 if pinned else 0, now, user["id"], nid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "pinned": pinned})

    def notes_delete(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        nid = str(data.get("id") or "")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            self.own_note(conn, nid, user)
            conn.execute("UPDATE notes SET deleted_at = ?, updated = ?, updated_by = ? WHERE id = ?", (now, now, user["id"], nid))
            conn.commit()
            chatclean.sweep_item_reactions(conn)
        bump()
        return self.send(200, {"ok": True})

    def folders_save(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        fid = str(data.get("id") or "")
        name = clean_text(data.get("name"), 60).replace("\n", " ")
        if not name:
            raise HttpError(400, "empty-name")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            if ID_RE.match(fid) and conn.execute("SELECT 1 FROM note_folders WHERE id = ? AND deleted_at IS NULL", (fid,)).fetchone():
                conn.execute("UPDATE note_folders SET name = ?, updated = ? WHERE id = ?", (name, now, fid))
            else:
                fid = "nf-" + uuid.uuid4().hex
                conn.execute("INSERT INTO note_folders (id, name, created_by, created, updated) VALUES (?, ?, ?, ?, ?)",
                             (fid, name, user["id"], now, now))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": fid, "name": name})

    def folders_delete(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        fid = str(data.get("id") or "")
        if not ID_RE.match(fid):
            raise HttpError(404, "no-such-folder")
        conn = self.conn()
        now = c.now()
        with DB_LOCK:
            row = conn.execute("SELECT id FROM note_folders WHERE id = ? AND deleted_at IS NULL", (fid,)).fetchone()
            if not row:
                raise HttpError(404, "no-such-folder")
            conn.execute("UPDATE notes SET folder_id = NULL, updated = ? WHERE folder_id = ? AND deleted_at IS NULL", (now, fid))
            conn.execute("UPDATE note_folders SET deleted_at = ?, updated = ? WHERE id = ?", (now, now, fid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True})

    # ---------------------------------------------------------------- 0.6.0: reactions on events, reminders and grocery items
    # The same six emoji as chat. Same privacy rule as the lists: you can react to, and see reactions on, only items you
    # can see (events and reminders follow "Who can see it"; groceries are for everyone signed in). The creator is told,
    # following the same "Reactions to my messages" choice as chat, and only if the creator can still see the item.
    ITEM_WORD = {"event": "event", "reminder": "reminder", "todo": "to-do", "note": "note", "grocery": "grocery item"}

    def item_reacts(self, conn, kind):
        out = {}
        if "item_reactions" not in chatclean.tables(conn):
            return out
        for iid, emo, uid in conn.execute("SELECT item_id, emoji, user_id FROM item_reactions WHERE kind = ? ORDER BY created LIMIT 20000",
                                          (kind,)).fetchall():
            out.setdefault(iid, {}).setdefault(emo, []).append(uid)
        return out

    def item_receipts(self, conn, kind):
        out = {}
        if "item_read_receipts" not in chatclean.tables(conn):
            return out
        for iid, uid, seen in conn.execute("SELECT item_id, user_id, seen FROM item_read_receipts WHERE kind = ? ORDER BY seen LIMIT 30000",
                                           (kind,)).fetchall():
            out.setdefault(iid, []).append([uid, seen])
        return out

    def attach_seen(self, conn, kind, items, creator_key="created_by"):
        """Attach seen_by=[[user_id, seen_ts], ...] to each item, filtered to people allowed to see it (never creator)."""
        if not items:
            return
        raw = self.item_receipts(conn, kind)
        if not raw:
            return
        active = set(notify.active_ids(conn))
        for it in items:
            recs = raw.get(it["id"])
            if not recs:
                continue
            creator = it.get(creator_key)
            if kind == "grocery":
                allowed = active
            elif it.get("visible_to"):
                allowed = set(it["visible_to"]) & active
            else:
                allowed = active
            vis = [r for r in recs if r[0] in allowed and r[0] != creator]
            if vis:
                it["seen_by"] = vis

    def item_seen(self):
        """0.16.0: mark one or more visible items (event, todo, note, grocery, reminder) as seen on screen."""
        user, sh, _ = self.session()
        data = self.read_json(16384)
        single = "items" not in data
        if single:
            raw_list = [{"kind": data.get("kind"), "id": data.get("id")}]
        else:
            raw_list = data.get("items")
            if not isinstance(raw_list, list) or len(raw_list) > 50:
                raise HttpError(400, "bad-request")
        conn = self.conn()
        if notify.is_hidden(sh):
            return self.send(200, {"ok": True, "recorded": False})
        with DB_LOCK:
            if not notify.more_prefs(conn, user["id"])["receipts"]:
                return self.send(200, {"ok": True, "recorded": False, "off": True})
            now = c.now()
            n = 0
            for entry in raw_list:
                if not isinstance(entry, dict):
                    if single:
                        raise HttpError(400, "bad-request")
                    continue
                kind = str(entry.get("kind") or "")
                iid = str(entry.get("id") or "")
                if kind not in self.ITEM_WORD or not ID_RE.match(iid):
                    if single:
                        raise HttpError(400 if kind not in self.ITEM_WORD else 404, "bad-kind" if kind not in self.ITEM_WORD else "no-such-item")
                    continue
                try:
                    creator, _title, _aud = self.reactable_item(conn, kind, iid, user)
                except HttpError:
                    if single:
                        raise
                    continue
                if creator == user["id"]:
                    continue
                n += conn.execute(
                    "INSERT OR IGNORE INTO item_read_receipts (kind, item_id, user_id, seen) VALUES (?, ?, ?, ?)",
                    (kind, iid, user["id"], now)).rowcount
            if n > 0:
                conn.commit()
        if n > 0:
            bump()
        return self.send(200, {"ok": True, "recorded": True, "new": max(0, n)})

    def item_audience(self, conn, kind, iid):
        if kind == "event":
            v = conn.execute("SELECT visible_to FROM events WHERE id = ?", (iid,)).fetchone()
            return notify.audience(conn, v[0] if v else None)
        if kind == "note":
            v = conn.execute("SELECT visible_to FROM notes WHERE id = ?", (iid,)).fetchone()
            return notify.audience(conn, v[0] if v else None)
        if kind == "todo":
            r = conn.execute("SELECT scope, created_by, visible_to FROM calendar_todos WHERE id = ?", (iid,)).fetchone()
            if r and r[2]:
                return notify.audience(conn, r[2])
            if r and r[0] == "personal":
                return [r[1]]
            return notify.active_ids(conn)
        r = conn.execute("SELECT scope, created_by, visible_to FROM reminders WHERE id = ?", (iid,)).fetchone()
        if r[2]:
            return notify.audience(conn, r[2])
        if r[0] == "personal":
            return [r[1]]
        return notify.active_ids(conn)

    def reactable_item(self, conn, kind, iid, user):
        """(creator, title, who can see it) if this person can see the item; otherwise 404 (we don't say it exists)."""
        if not ID_RE.match(iid):
            raise HttpError(404, "no-such-item")
        if kind == "event":
            row = self.seen_event(conn, iid, user)
            if not row or row[0] is not None:
                raise HttpError(404, "no-such-event")
            title = conn.execute("SELECT title FROM events WHERE id = ?", (iid,)).fetchone()[0]
            return row[2], title, self.item_audience(conn, "event", iid)
        if kind == "todo":
            row = self.own_todo(conn, iid, user)
            title = conn.execute("SELECT title FROM calendar_todos WHERE id = ?", (iid,)).fetchone()[0]
            return row[1], title, self.item_audience(conn, "todo", iid)
        if kind == "note":
            row = self.own_note(conn, iid, user)
            title = row[1] or "note"
            return row[0], title, self.item_audience(conn, "note", iid)
        if kind == "reminder":
            row = self.own_reminder(conn, iid, user)
            title = conn.execute("SELECT title FROM reminders WHERE id = ?", (iid,)).fetchone()[0]
            return row[1], title, self.item_audience(conn, "reminder", iid)
        row = conn.execute("SELECT added_by, text FROM grocery WHERE id = ? AND archived_at IS NULL", (iid,)).fetchone()
        if not row:
            raise HttpError(404, "no-such-item")
        return row[0], row[1], notify.active_ids(conn)

    def item_react(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        kind, iid, emo = str(data.get("kind") or ""), str(data.get("id") or ""), str(data.get("emoji") or "")
        on = data.get("on", True) is not False
        if kind not in self.ITEM_WORD:
            raise HttpError(400, "bad-kind")
        if emo not in REACTIONS:
            raise HttpError(400, "bad-reaction")
        conn = self.conn()
        tell = None
        with DB_LOCK:
            creator, title, audience = self.reactable_item(conn, kind, iid, user)
            if on:
                changed = conn.execute("INSERT OR IGNORE INTO item_reactions (kind, item_id, user_id, emoji, created) VALUES (?, ?, ?, ?, ?)",
                                       (kind, iid, user["id"], emo, c.now())).rowcount == 1
                conn.commit()
                if changed and creator != user["id"] and creator in notify.active_ids(conn) and creator in audience \
                        and notify.claim(conn, "ireact", kind + ":" + iid, user["id"] + ":" + emo):
                    conn.commit()
                    show_text = creator in notify.previews_on(conn) and title
                    tell = (creator, {"t": "reaction", "title": {"event": "Calendar", "todo": "Calendar", "note": "Notes", "reminder": "Reminders", "grocery": "Groceries"}[kind],
                                      "body": f"{user['name']} reacted {REACTIONS[emo]} to your {self.ITEM_WORD[kind]}"
                                              + (f": \u201c{title[:80]}{'\u2026' if len(title) > 80 else ''}\u201d" if show_text else ""),
                                      "url": "/#" + {"event": "calendar", "todo": "calendar", "note": "notes", "reminder": "reminders", "grocery": "grocery"}[kind],
                                      "tag": "react-" + kind + "-" + iid})
            else:
                changed = chatclean.remove_item_reaction(conn, kind, iid, user["id"], emo)
        if changed:
            bump()
        if tell:
            notify.enqueue([tell[0]], "reaction", tell[1])
        return self.send(200, {"ok": True, "on": on})

    # ---------------------------------------------------------------- private chats (0.4.0)
    # A private chat is a fixed group of people (2 or more, you included). Only its members can list it, read it,
    # write to it or see its pictures; nobody else is told it exists, admins and the owner page included.
    def my_room(self, conn, room, user):
        if not ID_RE.match(room or "") or not conn.execute("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?",
                                                          (room, user["id"])).fetchone():
            raise HttpError(404, "no-such-chat")

    def room_list(self, conn, user):
        names = self.names(conn)
        out = []
        for (rid,) in conn.execute("SELECT room_id FROM room_members WHERE user_id = ?", (user["id"],)).fetchall():
            mem = [r[0] for r in conn.execute("SELECT user_id FROM room_members WHERE room_id = ? ORDER BY added, user_id", (rid,)).fetchall()]
            last = conn.execute("SELECT m.seq, m.body, m.image_id, m.created, m.user_id FROM room_messages m WHERE room_id = ? "
                                "ORDER BY seq DESC LIMIT 1", (rid,)).fetchone()
            others = [names.get(u, "Someone") for u in mem if u != user["id"]]
            out.append({"id": rid, "expire": self.chat_expire_of(conn, rid), "members": [{"id": u, "name": names.get(u, "Someone")} for u in mem],
                        "name": " & ".join(others) or "Just you", "last_seq": last[0] if last else 0,
                        "last": ({"name": names.get(last[4], "Someone"), "body": last[1] or ("(picture)" if last[2] else ""),
                                  "created": last[3]} if last else None)})
        out.sort(key=lambda x: -(x["last"]["created"] if x["last"] else 0))
        return out

    def rooms_get(self):
        user, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            rooms = self.room_list(conn, user)
        return self.send(200, {"rooms": rooms, "rev": REV[0]}, refresh)

    def rooms_make(self):
        user, _, _ = self.session()
        data = self.read_json(2048)
        mem = data.get("members")
        if not isinstance(mem, list) or not mem or len(mem) > 50:
            raise HttpError(400, "pick-someone")
        conn = self.conn()
        with DB_LOCK:
            ids = {str(x) for x in mem} | {user["id"]}
            if not ids <= set(notify.active_ids(conn)):
                raise HttpError(400, "no-such-person")
            if len(ids) < 2:
                raise HttpError(400, "pick-someone")
            key = ",".join(sorted(ids))
            r = conn.execute("SELECT id FROM rooms WHERE member_key = ?", (key,)).fetchone()
            if r:
                rid = r[0]
            else:
                rid = "c-" + uuid.uuid4().hex
                now = c.now()
                conn.execute("INSERT INTO rooms (id, created_by, created, member_key) VALUES (?, ?, ?, ?)", (rid, user["id"], now, key))
                for u in sorted(ids):
                    conn.execute("INSERT INTO room_members (room_id, user_id, added) VALUES (?, ?, ?)", (rid, u, now))
                conn.commit()
            room = [x for x in self.room_list(conn, user) if x["id"] == rid][0]
        bump()
        return self.send(200, {"ok": True, "room": room})

    RMSG_SQL = ("SELECT m.seq, m.id, m.user_id, u.name, m.body, m.image_id, i.width, i.height, m.created, m.sys, i.kind, m.written, m.edited_at FROM room_messages m "
                "LEFT JOIN users u ON u.id = m.user_id LEFT JOIN images i ON i.id = m.image_id ")

    def room_msgs_get(self):
        user, _, refresh = self.session()
        q = self.query()
        room = q.get("room", "")
        conn = self.conn()
        with DB_LOCK:
            self.my_room(conn, room, user)
            if "after" in q:
                rows = conn.execute(self.RMSG_SQL + "WHERE m.room_id = ? AND m.seq > ? ORDER BY m.seq LIMIT 200", (room, int(q["after"] or 0))).fetchall()
            elif "before" in q:
                rows = conn.execute(self.RMSG_SQL + "WHERE m.room_id = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT 50", (room, int(q["before"] or 0))).fetchall()[::-1]
            else:
                rows = conn.execute(self.RMSG_SQL + "WHERE m.room_id = ? ORDER BY m.seq DESC LIMIT 60", (room,)).fetchall()[::-1]
            oldest = conn.execute("SELECT MIN(seq) FROM room_messages WHERE room_id = ?", (room,)).fetchone()[0]
            extra = self.gone_info(conn, room, q)
            extra.update(self.rx_info(conn, room, q, user))
        return self.send(200, dict({"room": room, "messages": self.msg_rows(rows), "oldest": oldest, "rev": REV[0]}, **extra), refresh)

    def room_msgs_post(self):
        user, _, _ = self.session()
        data = self.read_json(32768)
        room = str(data.get("room") or "")
        mid = str(data.get("id") or "")
        if not ID_RE.match(mid):
            mid = "m-" + uuid.uuid4().hex
        body = str(data.get("body") or "").replace("\r\n", "\n").strip()[:MAX_TEXT]
        image_id = str(data.get("image_id") or "") or None
        conn = self.conn()
        with DB_LOCK:
            self.my_room(conn, room, user)
            if image_id and not self.my_upload(conn, image_id, user):
                raise HttpError(400, "picture-not-found")
            if not body and not image_id:
                raise HttpError(400, "empty-message")
            if conn.execute("SELECT 1 FROM messages WHERE id = ?", (mid,)).fetchone():
                mid = "m-" + uuid.uuid4().hex
            now = c.now()
            written = self.read_written(data, now)
            fresh = conn.execute("INSERT OR IGNORE INTO room_messages (id, room_id, user_id, body, image_id, created, written) VALUES (?, ?, ?, ?, ?, ?, ?)",
                                 (mid, room, user["id"], body, image_id, now, written)).rowcount == 1
            conn.commit()
            row = conn.execute("SELECT seq, created, written FROM room_messages WHERE id = ?", (mid,)).fetchone()
            seq = row[0]
            act = set(notify.active_ids(conn))
            others = [r[0] for r in conn.execute("SELECT user_id FROM room_members WHERE room_id = ? AND user_id != ?", (room, user["id"])).fetchall() if r[0] in act]
            previews = notify.previews_on(conn)
            what = self.picture_word(conn, image_id)
        bump()
        if fresh:
            self.chat_notify(others, previews, user["name"], body, what, written, now, room)
        return self.send(200, {"ok": True, "id": mid, "seq": seq, "written": row[2] if row[2] is not None else row[1], "received": row[1]})

    # ---------------------------------------------------------------- reactions, read receipts, GIFs (0.5.0)
    # Same privacy rule as the messages themselves: the family chat is for every signed-in person, a private chat only
    # for its members (admins and the owner page included: no way in). Reactions and receipts store ids only.
    def chat_msg(self, conn, user, room, mid):
        """The message (family chat, or a private chat you're in). Returns (chat_id, table, author, image_id, sys, body)."""
        if room:
            self.my_room(conn, room, user)
            r = conn.execute("SELECT user_id, image_id, sys, body FROM room_messages WHERE id = ? AND room_id = ?", (mid, room)).fetchone()
            chat_id, table = room, "room_messages"
        else:
            r = conn.execute("SELECT user_id, image_id, sys, body FROM messages WHERE id = ?", (mid,)).fetchone()
            chat_id, table = "family", "messages"
        if r is None:
            raise HttpError(404, "message-gone")
        return chat_id, table, r[0], r[1], bool(r[2]), r[3]

    def rx_info(self, conn, chat_id, q, user):
        """Reactions (everyone's) and read receipts (only on YOUR messages) for this chat's messages from seq `rfrom` on."""
        if "rfrom" not in q:
            return {}
        try:
            rfrom = max(0, int(q["rfrom"] or 0))
        except ValueError:
            rfrom = 0
        table, extra, args = ("messages", "", ()) if chat_id == "family" else ("room_messages", "AND m.room_id = ? ", (chat_id,))
        reacts = {}
        for mid, emo, uid in conn.execute(f"SELECT r.msg_id, r.emoji, r.user_id FROM reactions r JOIN {table} m ON m.id = r.msg_id "
                                          f"WHERE r.chat_id = ? AND m.seq >= ? {extra}ORDER BY r.created LIMIT 5000",
                                          (chat_id, rfrom) + args).fetchall():
            reacts.setdefault(mid, {}).setdefault(emo, []).append(uid)
        receipts = {}
        for mid, uid, seen in conn.execute(f"SELECT rr.msg_id, rr.user_id, rr.seen FROM read_receipts rr JOIN {table} m ON m.id = rr.msg_id "
                                           f"WHERE rr.chat_id = ? AND m.seq >= ? AND rr.user_id != m.user_id {extra}ORDER BY rr.seen LIMIT 5000",
                                           (chat_id, rfrom) + args).fetchall():
            receipts.setdefault(mid, []).append([uid, seen])
        edits = {}
        for mid, body, ed in conn.execute(f"SELECT m.id, m.body, m.edited_at FROM {table} m "
                                          f"WHERE m.seq >= ? AND m.edited_at IS NOT NULL {extra}LIMIT 5000",
                                          (rfrom,) + args).fetchall():
            edits[mid] = [body, ed]
        return {"rfrom": rfrom, "reacts": reacts, "receipts": receipts, "edits": edits}

    def chat_edit(self):
        """0.16.0: edit your own sent message in Family chat or a private chat. No history kept."""
        user, _, _ = self.session()
        data = self.read_json(32768)
        mid = str(data.get("id") or "")
        room = str(data.get("room") or "")
        body = str(data.get("body") or "").replace("\r\n", "\n").strip()[:MAX_TEXT]
        if not ID_RE.match(mid):
            raise HttpError(404, "message-gone")
        conn = self.conn()
        with DB_LOCK:
            _chat_id, table, author, image_id, sys_note, _old = self.chat_msg(conn, user, room, mid)
            if sys_note:
                raise HttpError(400, "bad-request")
            if author != user["id"]:
                raise HttpError(403, "not-yours")
            if not body and not image_id:
                raise HttpError(400, "empty-message")
            now = c.now()
            conn.execute(f"UPDATE {table} SET body = ?, edited_at = ? WHERE id = ?", (body, now, mid))
            conn.commit()
        bump()
        return self.send(200, {"ok": True, "id": mid, "body": body, "edited_at": now})

    def chat_react(self):
        """Add or take back one emoji reaction. One per person per emoji per message."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        mid, room, emo, on = str(data.get("id") or ""), str(data.get("room") or ""), str(data.get("emoji") or ""), data.get("on", True) is not False
        if emo not in REACTIONS:
            raise HttpError(400, "bad-reaction")
        if not ID_RE.match(mid):
            raise HttpError(404, "message-gone")
        conn = self.conn()
        tell = None
        with DB_LOCK:
            chat_id, _t, author, _img, sys_note, body = self.chat_msg(conn, user, room, mid)
            if sys_note:
                raise HttpError(400, "cant-react-to-note")
            if on:
                changed = conn.execute("INSERT OR IGNORE INTO reactions (chat_id, msg_id, user_id, emoji, created) VALUES (?, ?, ?, ?, ?)",
                                       (chat_id, mid, user["id"], emo, c.now())).rowcount == 1
                conn.commit()
                if changed and author != user["id"] and author in notify.active_ids(conn) \
                        and (chat_id == "family" or conn.execute("SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?", (chat_id, author)).fetchone()) \
                        and notify.claim(conn, "react", mid, user["id"] + ":" + emo):   # never twice for the same person, message and emoji
                    conn.commit()
                    show_text = author in notify.previews_on(conn) and body
                    tell = (author, {"t": "reaction", "title": "Family chat" if chat_id == "family" else f"Private chat with {user['name']}",
                                     "body": f"{user['name']} reacted {REACTIONS[emo]} to your message"
                                             + (f": \u201c{body[:80]}{'…' if len(body) > 80 else ''}\u201d" if show_text else ""),
                                     "url": "/#chat", "tag": "react-" + ("chat" if chat_id == "family" else "room-" + chat_id)})
            else:
                changed = chatclean.remove_reaction(conn, chat_id, mid, user["id"], emo)
        if changed:
            bump()
        if tell:
            notify.enqueue([tell[0]], "reaction", tell[1])
        return self.send(200, {"ok": True, "on": on})

    def chat_seen(self):
        """Read receipts: this person has the chat open and on screen up to message `seq`. Ignored if they turned
        receipts off, or if their phone last said the app went to the background."""
        user, sh, _ = self.session()
        data = self.read_json(1024)
        room = str(data.get("room") or "")
        try:
            seq = int(data.get("seq") or 0)
        except (TypeError, ValueError):
            raise HttpError(400, "bad-request")
        conn = self.conn()
        if notify.is_hidden(sh):
            return self.send(200, {"ok": True, "recorded": False})
        with DB_LOCK:
            if room:
                self.my_room(conn, room, user)
            if not notify.more_prefs(conn, user["id"])["receipts"]:
                return self.send(200, {"ok": True, "recorded": False, "off": True})
            if room:
                n = conn.execute("INSERT OR IGNORE INTO read_receipts (chat_id, msg_id, user_id, seen) SELECT ?, m.id, ?, ? FROM room_messages m "
                                 "WHERE m.room_id = ? AND m.seq <= ? AND m.user_id != ? AND m.sys = 0 AND NOT EXISTS "
                                 "(SELECT 1 FROM read_receipts r WHERE r.msg_id = m.id AND r.user_id = ?) ORDER BY m.seq DESC LIMIT 200",
                                 (room, user["id"], c.now(), room, seq, user["id"], user["id"])).rowcount
            else:
                n = conn.execute("INSERT OR IGNORE INTO read_receipts (chat_id, msg_id, user_id, seen) SELECT 'family', m.id, ?, ? FROM messages m "
                                 "WHERE m.seq <= ? AND m.user_id != ? AND m.sys = 0 AND NOT EXISTS "
                                 "(SELECT 1 FROM read_receipts r WHERE r.msg_id = m.id AND r.user_id = ?) ORDER BY m.seq DESC LIMIT 200",
                                 (user["id"], c.now(), seq, user["id"], user["id"])).rowcount
            conn.commit()
        if n > 0:
            bump()
        return self.send(200, {"ok": True, "recorded": True, "new": max(0, n)})

    def me_prefs(self):
        """Choices that aren't about notifications (so they work even with notifications off): read receipts."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        if "receipts" not in data:
            raise HttpError(400, "bad-request")
        conn = self.conn()
        with DB_LOCK:
            conn.execute("INSERT INTO notify_more (user_id, receipts, updated) VALUES (?, ?, ?) "
                         "ON CONFLICT(user_id) DO UPDATE SET receipts = excluded.receipts, updated = excluded.updated",
                         (user["id"], int(bool(data["receipts"])), c.now()))
            conn.commit()
            out = {"receipts": notify.more_prefs(conn, user["id"])["receipts"]}
        return self.send(200, {"ok": True, "chat_prefs": out})

    def chat_prefs(self, conn, uid):
        return {"receipts": notify.more_prefs(conn, uid)["receipts"]}

    # ---- GIFs. A GIF in the collection and a GIF in a message never share a file: saving to the collection and
    # sending from it each make a separate copy, so deleting (or a timer erasing) a message erases only that copy.
    def gif_copy(self, conn, iid, user):
        r = conn.execute("SELECT sha256, width, height, kind FROM images WHERE id = ?", (iid,)).fetchone()
        if not r or r[3] != "gif":
            raise HttpError(400, "not-a-gif")
        try:
            with open(c.p("db", "uploads", r[0][:2], r[0] + ".jpg"), "rb") as f:
                data = f.read()
        except OSError:
            raise HttpError(404, "picture-missing")
        return self.store_gif_copy(conn, data, r[1], r[2], user)

    def store_gif_copy(self, conn, data, w, hgt, user):
        key = hashlib.sha256(data + secrets.token_bytes(16)).hexdigest()   # its own file name, so it is its own copy
        d = c.p("db", "uploads", key[:2])
        c.ensure_dir(d)
        c.atomic_write(os.path.join(d, key + ".jpg"), data, 0o640)
        iid = "i-" + key[:32]
        conn.execute("INSERT INTO images (id, sha256, bytes, width, height, user_id, created, kind) VALUES (?, ?, ?, ?, ?, ?, ?, 'gif')",
                     (iid, key, len(data), w, hgt, user["id"], c.now()))
        return iid

    def gif_rows(self, conn, user):
        names = self.names(conn)
        rows = conn.execute("SELECT g.id, g.image_id, g.label, g.added_by, g.created, i.width, i.height FROM gifs g "
                            "JOIN images i ON i.id = g.image_id ORDER BY g.created DESC LIMIT 500").fetchall()
        return [{"id": r[0], "image": f"/api/images/{r[1]}.jpg", "label": r[2], "added_by": names.get(r[3], "Someone"),
                 "mine": r[3] == user["id"], "can_remove": r[3] == user["id"] or user["role"] == "admin",
                 "created": r[4], "w": r[5], "h": r[6]} for r in rows]

    def gifs_get(self):
        user, _, refresh = self.session()
        conn = self.conn()
        with DB_LOCK:
            out = self.gif_rows(conn, user)
        return self.send(200, {"gifs": out, "rev": REV[0]}, refresh)

    def gif_label(self, v):
        return clean_text(v, 40).replace("\n", " ")

    def gifs_upload(self):
        """Add a GIF from your phone straight into the family collection (raw GIF body; label in ?label=)."""
        user, _, _ = self.session()
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() != "image/gif":
            raise HttpError(415, "gif-only")
        if disk_flags().get("uploads_paused"):
            raise HttpError(507, "storage-almost-full")
        from urllib.parse import unquote_plus
        label = self.gif_label(unquote_plus(self.query().get("label", ""))[:200])
        data, w, hgt = self.read_gif()
        conn = self.conn()
        with DB_LOCK:
            iid = self.store_gif_copy(conn, data, w, hgt, user)
            gid = "g-" + uuid.uuid4().hex
            conn.execute("INSERT INTO gifs (id, image_id, label, added_by, created) VALUES (?, ?, ?, ?, ?)", (gid, iid, label, user["id"], c.now()))
            conn.commit()
            row = [g for g in self.gif_rows(conn, user) if g["id"] == gid]
        bump()
        return self.send(200, {"ok": True, "gif": row[0] if row else None})

    def gifs_save(self):
        """'Save to family GIFs' from a GIF in a chat you can see."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        mid, room = str(data.get("id") or ""), str(data.get("room") or "")
        label = self.gif_label(data.get("label"))
        if disk_flags().get("uploads_paused"):
            raise HttpError(507, "storage-almost-full")
        conn = self.conn()
        with DB_LOCK:
            if not ID_RE.match(mid):
                raise HttpError(404, "message-gone")
            _chat, _t, _a, image_id, _s, _b = self.chat_msg(conn, user, room, mid)
            if not image_id:
                raise HttpError(400, "not-a-gif")
            iid = self.gif_copy(conn, image_id, user)
            gid = "g-" + uuid.uuid4().hex
            conn.execute("INSERT INTO gifs (id, image_id, label, added_by, created) VALUES (?, ?, ?, ?, ?)", (gid, iid, label, user["id"], c.now()))
            conn.commit()
            row = [g for g in self.gif_rows(conn, user) if g["id"] == gid]
        bump()
        return self.send(200, {"ok": True, "gif": row[0] if row else None})

    def gifs_send(self):
        """Send a GIF from the family collection into the family chat or one of your private chats (as its own copy)."""
        user, _, _ = self.session()
        data = self.read_json(1024)
        gid, room, mid = str(data.get("gif") or ""), str(data.get("room") or ""), str(data.get("id") or "")
        caption = str(data.get("body") or "").replace("\r\n", "\n").strip()[:MAX_TEXT]   # 0.14.0: optional caption from the preview tray
        if not ID_RE.match(mid):
            mid = "m-" + uuid.uuid4().hex
        if disk_flags().get("uploads_paused"):
            raise HttpError(507, "storage-almost-full")
        conn = self.conn()
        with DB_LOCK:
            if room:
                self.my_room(conn, room, user)
            if conn.execute("SELECT 1 FROM messages WHERE id = ?", (mid,)).fetchone() or \
                    conn.execute("SELECT 1 FROM room_messages WHERE id = ?", (mid,)).fetchone():
                return self.send(200, {"ok": True, "id": mid, "again": True})   # a retry: already sent
            g = conn.execute("SELECT image_id FROM gifs WHERE id = ?", (gid,)).fetchone()
            if not g:
                raise HttpError(404, "gif-gone")
            iid = self.gif_copy(conn, g[0], user)
            now = c.now()
            if room:
                conn.execute("INSERT INTO room_messages (id, room_id, user_id, body, image_id, created) VALUES (?, ?, ?, ?, ?, ?)",
                             (mid, room, user["id"], caption, iid, now))
                act = set(notify.active_ids(conn))
                others = [r[0] for r in conn.execute("SELECT user_id FROM room_members WHERE room_id = ? AND user_id != ?", (room, user["id"])).fetchall() if r[0] in act]
            else:
                conn.execute("INSERT INTO messages (id, user_id, body, image_id, created) VALUES (?, ?, ?, ?, ?)", (mid, user["id"], caption, iid, now))
                others = [r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0 AND id != ?", (user["id"],)).fetchall()]
            conn.commit()
            previews = notify.previews_on(conn)
        bump()
        for uid in others:
            notify.enqueue([uid], "chat", {"t": "chat", "title": f"{user['name']} (private)" if room else user["name"],
                                           "body": "sent a GIF" if uid in previews else
                                           (f"New private message from {user['name']}" if room else f"New message from {user['name']}"),
                                           "url": "/#chat", "tag": "room-" + room if room else "chat"})
        return self.send(200, {"ok": True, "id": mid})

    def gifs_remove(self):
        """Remove a GIF from the family collection: the person who added it, or an admin. Erased for real."""
        user, _, _ = self.session()
        gid = str(self.read_json(1024).get("id") or "")
        conn = self.conn()
        with DB_LOCK:
            r = conn.execute("SELECT added_by FROM gifs WHERE id = ?", (gid,)).fetchone()
            if not r:
                return self.send(200, {"ok": True, "gone": True})
            if r[0] != user["id"] and user["role"] != "admin":
                raise HttpError(403, "only-your-own-gif")
            chatclean.erase_collection_gif(conn, gid)
        bump()
        return self.send(200, {"ok": True})

    # ---------------------------------------------------------------- notifications
    def prefs(self, conn, uid):
        r = conn.execute("SELECT chat, calendar, reminders, preview FROM notify_prefs WHERE user_id = ?", (uid,)).fetchone()
        r = r or (1, 1, 1, 0)
        out = {"chat": bool(r[0]), "calendar": bool(r[1]), "reminders": bool(r[2]), "preview": bool(r[3])}
        out.update(notify.more_prefs(conn, uid))
        return out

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

    # 0.14.0: "Hide message text on lock screen", per person (separate from the older notification choices)
    def lockhide_get(self):
        user, _, _ = self.session()
        conn = self.conn()
        with DB_LOCK:
            on = notify.lock_hidden(conn, user["id"])
        return self.send(200, {"lock_hide": on})

    def lockhide_post(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        if not isinstance(data.get("lock_hide"), bool):
            raise HttpError(400, "bad-lock-hide")
        conn = self.conn()
        with DB_LOCK:
            notify.set_lock_hidden(conn, user["id"], data["lock_hide"])
            conn.commit()
            on = notify.lock_hidden(conn, user["id"])
        return self.send(200, {"ok": True, "lock_hide": on})

    def push_prefs(self):
        user, _, _ = self.session()
        data = self.read_json(1024)
        conn = self.conn()
        with DB_LOCK:
            cur = self.prefs(conn, user["id"])
            for k in ("chat", "calendar", "reminders", "preview", "cal_alerts", "reactions"):
                if k in data:
                    cur[k] = bool(data[k])
            if "grocery" in data:
                if data["grocery"] not in ("each", "daily", "off"):
                    raise HttpError(400, "bad-grocery-choice")
                cur["grocery"] = data["grocery"]
            if "grocery_time" in data:
                cur["grocery_time"] = check_time(data["grocery_time"], "grocery-time") or "17:00"
            if "caretaker" in data:
                if user["role"] != "admin":
                    raise HttpError(403, "admins-only")
                if data["caretaker"] not in notify.CARETAKER_CHOICES:
                    raise HttpError(400, "bad-caretaker-choice")
                cur["caretaker"] = data["caretaker"]
            conn.execute("INSERT OR REPLACE INTO notify_prefs (user_id, chat, calendar, reminders, preview, updated) "
                         "VALUES (?, ?, ?, ?, ?, ?)", (user["id"], int(cur["chat"]), int(cur["calendar"]),
                                                     int(cur["reminders"]), int(cur["preview"]), c.now()))
            conn.execute("INSERT INTO notify_more (user_id, cal_alerts, grocery, grocery_time, caretaker, reactions, updated) VALUES (?, ?, ?, ?, ?, ?, ?) "
                         "ON CONFLICT(user_id) DO UPDATE SET cal_alerts = excluded.cal_alerts, grocery = excluded.grocery, "
                         "grocery_time = excluded.grocery_time, caretaker = excluded.caretaker, reactions = excluded.reactions, updated = excluded.updated",
                         (user["id"], int(cur["cal_alerts"]), cur["grocery"], cur["grocery_time"], cur["caretaker"], int(cur["reactions"]), c.now()))
            conn.commit()
        return self.send(200, {"ok": True, "prefs": cur})

    def caretaker_activity(self):
        """The caretaker's plain-English activity list: admins only (a signed-in admin, or the owner page)."""
        self.require_admin()
        return self.send(200, {"days": activity.entries()})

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
            msgs = self.msg_rows(conn.execute(self.MSG_SQL + "WHERE m.sys = 0 ORDER BY m.seq DESC LIMIT 3").fetchall()[::-1])
            names = self.names(conn)
            events = self.event_rows(conn.execute(self.EVENT_SQL + "WHERE " + self.EVENT_WHERE +
                                                  "ORDER BY e.day, e.start_time IS NOT NULL, e.start_time LIMIT 8",
                                                  (week, td, "," + user["id"] + ",")).fetchall(), names, self.series_map(conn, "event"))
            todos = self.todo_rows(conn.execute(self.TODO_SQL + "WHERE " + self.VISIBLE_TODO + "AND r.done_at IS NULL AND r.due_day <= ? "
                                                "ORDER BY r.due_ts LIMIT 10", self.rem_args(user) + (td,)).fetchall(), names, self.todo_series_map(conn))
            cp = self.chat_prefs(conn, user["id"])
            rxt = self.item_reacts(conn, "todo")
            for x in todos:
                if x["id"] in rxt:
                    x["rx"] = rxt[x["id"]]
            self.attach_seen(conn, "event", events)
            self.attach_seen(conn, "todo", todos)
            notes_n = conn.execute("SELECT COUNT(*) FROM notes n WHERE " + self.VISIBLE_NOTE, ("," + user["id"] + ",",)).fetchone()[0]
        open_items = [i for i in items if not i["checked"]]
        return self.send(200, {"greeting": f"{greet}, {user['name']}", "date_et": c.eastern_str(c.now()).rsplit(",", 1)[0],
                               "me": user, "members": [m for m in self.members(conn) if not m["disabled"]],
                               "grocery": {"open": len(open_items), "preview": [i["text"] for i in open_items[:5]]},
                               "chat": msgs, "events": events, "todos_due": todos, "reminders_due": todos, "notes_count": notes_n,
                               "today": td, "chat_prefs": cp, "rev": REV[0]}, refresh)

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
    ("GET", "/api/staples"): Handler.staples_get,
    ("POST", "/api/staples"): Handler.staples_add,
    ("POST", "/api/staples/delete"): Handler.staples_delete,
    ("POST", "/api/staples/restock"): Handler.staples_restock,
    ("POST", "/api/grocery"): Handler.grocery_add,
    ("POST", "/api/grocery/check"): Handler.grocery_check,
    ("POST", "/api/grocery/edit"): Handler.grocery_edit,   # 0.17.0
    ("POST", "/api/grocery/prices"): Handler.grocery_prices,   # 0.18.0
    ("GET", "/api/chat/unread"): Handler.chat_unread,   # 0.18.0
    ("POST", "/api/chat/read"): Handler.chat_read,   # 0.18.0
    ("POST", "/api/grocery/clear-checked"): Handler.grocery_clear,
    ("GET", "/api/family/members"): Handler.family_members,
    ("POST", "/api/family/code"): Handler.family_code,
    ("POST", "/api/family/disable"): lambda s: s._set_user("disable"),
    ("POST", "/api/family/enable"): lambda s: s._set_user("enable"),
    ("POST", "/api/family/signout"): lambda s: s._set_user("signout"),
    ("GET", "/api/events"): Handler.events_get,
    ("POST", "/api/events"): Handler.events_save,
    ("POST", "/api/events/delete"): Handler.events_delete,
    ("GET", "/api/reminders"): Handler.reminders_retired,
    ("POST", "/api/reminders"): Handler.reminders_retired,
    ("POST", "/api/reminders/done"): Handler.reminders_retired,
    ("POST", "/api/reminders/delete"): Handler.reminders_retired,
    ("GET", "/api/todos"): Handler.todos_get,
    ("POST", "/api/todos"): Handler.todos_save,
    ("POST", "/api/todos/done"): Handler.todos_done,
    ("POST", "/api/todos/delete"): Handler.todos_delete,
    ("GET", "/api/notes"): Handler.notes_get,
    ("POST", "/api/notes"): Handler.notes_save,
    ("POST", "/api/notes/check"): Handler.notes_check,
    ("POST", "/api/notes/pin"): Handler.notes_pin,
    ("POST", "/api/notes/delete"): Handler.notes_delete,
    ("POST", "/api/notes/folders"): Handler.folders_save,
    ("POST", "/api/notes/folders/delete"): Handler.folders_delete,
    ("GET", "/api/push/key"): Handler.push_key,
    ("POST", "/api/push/subscribe"): Handler.push_subscribe,
    ("POST", "/api/push/unsubscribe"): Handler.push_unsubscribe,
    ("POST", "/api/push/state"): Handler.push_state,
    ("POST", "/api/push/prefs"): Handler.push_prefs,
    ("GET", "/api/push/lockhide"): Handler.lockhide_get,      # 0.14.0
    ("POST", "/api/push/lockhide"): Handler.lockhide_post,    # 0.14.0
    ("POST", "/api/push/test"): Handler.push_test,
    ("POST", "/api/presence"): Handler.presence,
    ("GET", "/api/rooms"): Handler.rooms_get,
    ("POST", "/api/rooms"): Handler.rooms_make,
    ("GET", "/api/rooms/msgs"): Handler.room_msgs_get,
    ("POST", "/api/rooms/msgs"): Handler.room_msgs_post,
    ("GET", "/api/caretaker/activity"): Handler.caretaker_activity,
    ("GET", "/api/family/activity"): Handler.caretaker_activity,
    ("POST", "/api/chat/delete"): Handler.chat_delete,
    ("POST", "/api/chat/edit"): Handler.chat_edit,
    ("POST", "/api/item/seen"): Handler.item_seen,
    ("POST", "/api/chat/expire"): Handler.chat_expire,
    ("POST", "/api/chat/react"): Handler.chat_react,
    ("POST", "/api/react"): Handler.item_react,
    ("POST", "/api/chat/seen"): Handler.chat_seen,
    ("POST", "/api/me/prefs"): Handler.me_prefs,
    ("GET", "/api/gifs"): Handler.gifs_get,
    ("POST", "/api/gifs/upload"): Handler.gifs_upload,
    ("POST", "/api/gifs/save"): Handler.gifs_save,
    ("POST", "/api/gifs/send"): Handler.gifs_send,
    ("POST", "/api/gifs/remove"): Handler.gifs_remove,
    ("POST", "/api/drill/crash"): Handler.drill_crash,
    ("POST", "/api/drill/hang"): Handler.drill_hang,
}


def main():
    open_db()
    chatclean.on_change = bump
    notify.ON_CHANGE[0] = bump
    threading.Thread(target=notify.worker, args=(lambda: None if STATE["degraded"] or STATE["blocked"] else STATE["conn"], DB_LOCK),
                     daemon=True, name="notifier").start()
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.daemon_threads = True
    c.log("api", "listening", port=PORT, version=c.VERSION, drills=DRILLS)
    srv.serve_forever()


if __name__ == "__main__":
    main()
