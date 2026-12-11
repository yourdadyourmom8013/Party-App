"""Phone notifications for the Family app (web push), Phase 3.

The api decides WHO gets a notification and WHAT it says; the small Node helper (push/push-helper.mjs,
127.0.0.1 only) holds the private notification key, encrypts and sends to Apple's/Google's push service.

Rules:
- Never sent to the person who caused it (your own message, your own event).
- Never sent to a phone whose Family app is open and on screen (Justin, Dec 10, 2026: no pop-ups while
  the app is being used, automatically, no setting). Decided here on the server, so the phone never gets a
  push it would have to hide. The service worker also checks for a visible window as a backup.
- The test button always shows a notification.
- Each person chooses chat / calendar / reminders, and whether chat notifications show the message text.
- Push addresses and keys are never logged. A phone the push service says is gone is marked off, not deleted.
"""
import datetime
import hashlib
import json
import queue
import re
import threading
import time
import urllib.request

import common as c

PUSH_URL = None
TEST_HOSTS = []
PRESENCE = {}  # session_hash -> {"active": n, "last": ts, "start": ts, "hidden": ts}
PLOCK = threading.Lock()
JOBS = queue.Queue(maxsize=500)
STATS = {"sent": 0, "failed": 0, "skipped_open": 0, "last_error": ""}
OPEN_GRACE_S = c.env_int("PRESENCE_GRACE_S", 8)
# Same list as push/webpush.mjs: only the standard push services (no SSRF to anything else).
ALLOWED = [re.compile(x) for x in (r"^web\.push\.apple\.com$", r"^[a-z0-9-]+\.push\.apple\.com$", r"^fcm\.googleapis\.com$",
                                   r"^updates\.push\.services\.mozilla\.com$", r"^[a-z0-9-]+\.notify\.windows\.com$")]


def configure(push_url, test_hosts):
    global PUSH_URL, TEST_HOSTS
    PUSH_URL = push_url.rstrip("/")
    TEST_HOSTS = [x.strip() for x in test_hosts.split(",") if x.strip()]


# ---------------------------------------------------------------- presence (is the app open on that phone?)
# Automatic, no setting: while the app is on screen it sends a heartbeat every 15 s (and keeps a live-update
# connection open). The server skips pushing to that phone while either is recent. When the app goes to the
# background it says so, which ends the skip at once. If the phone just loses signal, the skip ends by itself
# after HEARTBEAT_FRESH_S.
HEARTBEAT_FRESH_S = c.env_int("PRESENCE_FRESH_S", 35)


def _p(session_hash):
    return PRESENCE.setdefault(session_hash, {"active": 0, "last": 0.0, "start": 0.0, "hidden": 0.0, "beat": 0.0})


def heartbeat(session_hash):
    with PLOCK:
        _p(session_hash)["beat"] = time.time()


def wait_started(session_hash):
    with PLOCK:
        p = _p(session_hash)
        p["active"] += 1
        p["start"] = time.time()


def wait_ended(session_hash):
    with PLOCK:
        p = PRESENCE.get(session_hash)
        if p:
            p["active"] = max(0, p["active"] - 1)
            p["last"] = time.time()


def went_hidden(session_hash):
    with PLOCK:
        _p(session_hash)["hidden"] = time.time()


def is_open(session_hash):
    if not session_hash:
        return False
    now = time.time()
    with PLOCK:
        p = PRESENCE.get(session_hash)
        if not p:
            return False
        beat_ok = now - p["beat"] < HEARTBEAT_FRESH_S and p["hidden"] < p["beat"]
        wait_ok = (p["active"] > 0 or now - p["last"] < OPEN_GRACE_S) and p["hidden"] < p["start"]
        return beat_ok or wait_ok


# ---------------------------------------------------------------- checks
def b64u_len(s):
    import base64
    try:
        return len(base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)))
    except Exception:
        return -1


def endpoint_ok(endpoint):
    from urllib.parse import urlsplit
    try:
        u = urlsplit(endpoint)
    except ValueError:
        return False
    if u.username or u.password or len(endpoint) > 1024:
        return False
    if u.netloc in TEST_HOSTS:
        return u.scheme in ("http", "https")
    try:
        port = u.port
    except ValueError:
        return False
    if u.scheme != "https" or (port not in (None, 443)):
        return False
    host = u.hostname or ""
    return any(rx.match(host) for rx in ALLOWED)


def ehash(endpoint):
    return hashlib.sha256(endpoint.encode()).hexdigest()


# ---------------------------------------------------------------- helper calls
def helper(method, path, body=None, timeout=15):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(PUSH_URL + path, data=data, method=method, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def helper_health():
    try:
        d = helper("GET", "/health", timeout=3)
        return "ok" if d.get("ok") and d.get("storage") == "ok" else ("temporary-key" if d.get("ok") else "down")
    except Exception:
        return "down"


def public_key():
    return helper("GET", "/key", timeout=3).get("publicKey")


# ---------------------------------------------------------------- sending
def send_to_user(conn, lock, uid, kind, payload, skip_open=True):
    """Send now to every active phone of one person. Returns (sent, failed, skipped_open)."""
    with lock:
        if kind != "test":
            pr = conn.execute("SELECT chat, calendar, reminders FROM notify_prefs WHERE user_id = ?", (uid,)).fetchone()
            col = {"chat": 0, "event": 1, "reminder": 2}[kind]
            if pr is not None and not pr[col]:
                return 0, 0, 0
        subs = conn.execute("SELECT endpoint_hash, endpoint, p256dh, auth, session_hash FROM push_subs "
                            "WHERE user_id = ? AND disabled_at IS NULL", (uid,)).fetchall()
    sent = failed = skipped = 0
    for eh, endpoint, p256dh, auth, sess in subs:
        if skip_open and is_open(sess):
            skipped += 1
            continue
        status = 0
        try:
            status = int(helper("POST", "/send", {"subscription": {"endpoint": endpoint, "keys": {"p256dh": p256dh, "auth": auth}},
                                                  "payload": payload, "ttl": 3600 if kind == "chat" else 6 * 3600,
                                                  "urgency": "high"}).get("status", 0))
        except Exception as e:
            STATS["last_error"] = c.scrub(type(e).__name__, 40)
        now = c.now()
        with lock:
            if 200 <= status < 300:
                sent += 1
                conn.execute("UPDATE push_subs SET last_ok = ?, failures = 0 WHERE endpoint_hash = ?", (now, eh))
            elif status in (404, 410):
                failed += 1
                conn.execute("UPDATE push_subs SET disabled_at = ? WHERE endpoint_hash = ?", (now, eh))
            else:
                failed += 1
                conn.execute("UPDATE push_subs SET failures = failures + 1, disabled_at = CASE WHEN failures + 1 >= 20 "
                             "THEN ? ELSE disabled_at END WHERE endpoint_hash = ?", (now, eh))
            conn.commit()
    STATS["sent"] += sent
    STATS["failed"] += failed
    STATS["skipped_open"] += skipped
    if sent or failed:
        c.log("api", "push", kind=kind, sent=sent, failed=failed, skipped_open=skipped)
    return sent, failed, skipped


def enqueue(uids, kind, payload):
    for uid in uids:
        try:
            JOBS.put_nowait((uid, kind, payload))
        except queue.Full:
            c.log("api", "push_queue_full")


def fmt_when(day, hhmm):
    d = datetime.date.fromisoformat(day)
    s = f"{d.strftime('%a %b')} {d.day}"
    if hhmm:
        hh, mm = map(int, hhmm.split(":"))
        s += f", {hh % 12 or 12}:{mm:02d} {'AM' if hh < 12 else 'PM'}"
    return s


def due_reminders(conn, lock):
    """Reminders that just came due -> who to tell. Marks them told first (never twice)."""
    now = c.now()
    out = []
    with lock:
        rows = conn.execute("SELECT id, title, due_day, due_time, scope, assignee, created_by, due_ts FROM reminders "
                            "WHERE done_at IS NULL AND deleted_at IS NULL AND notified_at IS NULL AND due_ts <= ?", (now,)).fetchall()
        for rid, title, day, tm, scope, assignee, creator, due_ts in rows:
            conn.execute("UPDATE reminders SET notified_at = ? WHERE id = ?", (now, rid))
            if now - due_ts > 12 * 3600:
                continue  # long overdue (e.g. the Umbrel was off): don't wake anyone for it now
            if scope == "personal":
                who = [creator]
            elif assignee:
                who = [assignee]
            else:
                who = [r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0").fetchall()]
            out.append((who, {"t": "reminder", "title": "Reminder", "body": title[:120] + (" (due " + fmt_when(day, tm) + ")" if tm else ""),
                              "url": "/#reminders", "tag": "rem-" + rid}))
        conn.commit()
    return out


def worker(get_conn, lock):
    """Background thread: sends queued notifications and checks reminders every 20 s."""
    last_scan = 0.0
    scan_every = c.env_int("REMINDER_SCAN_S", 20)
    while True:
        try:
            uid, kind, payload = JOBS.get(timeout=min(5, scan_every))
        except queue.Empty:
            uid = None
        try:
            conn = get_conn()
            if conn is None:
                continue
            if uid is not None:
                send_to_user(conn, lock, uid, kind, payload)
            if time.time() - last_scan > scan_every:
                last_scan = time.time()
                for who, payload in due_reminders(conn, lock):
                    for u in who:
                        send_to_user(conn, lock, u, "reminder", payload)
        except Exception as e:  # never let the notifier take the app down
            STATS["last_error"] = c.scrub(type(e).__name__, 40)
            c.log("api", "notifier_error", kind=c.scrub(type(e).__name__, 40))
            time.sleep(2)
