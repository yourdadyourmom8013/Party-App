"""Phone notifications for the Family app (web push), Phase 3, extended in 0.4.0.

The api decides WHO gets a notification and WHAT it says; the small Node helper (push/push-helper.mjs,
127.0.0.1 only) holds the private notification key, encrypts and sends to Apple's/Google's push service.

Rules:
- Never sent to the person who caused it (your own message, your own event).
- Never sent to a phone whose Family app is open and on screen (Justin, Dec 10, 2026: no pop-ups while
  the app is being used, automatically, no setting). Decided here on the server, so the phone never gets a
  push it would have to hide. The service worker also checks for a visible window as a backup.
- The test button always shows a notification.
- Each person chooses chat / new calendar events / event alerts / reminders / groceries (every item, one summary a day
  at a time they pick, or off), and whether chat and grocery notifications show the text (off by default).
- 0.4.0: only people who can see something are ever told about it ("who can see it": everyone, or chosen people).
- 0.5.0: "Katie reacted ❤️ to your message" goes only to the message's author (never for your own reaction, at most
  once per person, message and emoji, and only if their "Reactions to my messages" choice is on). Read receipts never
  notify anyone.
- Scheduled notifications (event alerts, "remind again", the daily grocery summary) are recorded in the database
  BEFORE they are sent, so a restart never sends one twice.
- Push addresses and keys are never logged. A phone the push service says is gone is marked off, not deleted.
"""
import datetime
import hashlib
import json
import os
import queue
import re
import threading
import time
import urllib.request

import chatclean
import common as c
import series

PUSH_URL = None
TEST_HOSTS = []
PRESENCE = {}  # session_hash -> {"active": n, "last": ts, "start": ts, "hidden": ts}
PLOCK = threading.Lock()
JOBS = queue.Queue(maxsize=500)
ON_CHANGE = [lambda: None]   # 0.7.0: api.py sets this so open phones refresh after a top-up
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


def is_hidden(session_hash):
    """0.5.0 (read receipts): True if this phone's last word was "the app went to the background". A chat only counts
    as seen while the app is on screen, so a 'seen' report from a phone in this state is ignored."""
    with PLOCK:
        p = PRESENCE.get(session_hash)
        return bool(p) and p["hidden"] > max(p["beat"], p["start"])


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
        if kind in ("chat", "event", "reminder"):
            pr = conn.execute("SELECT chat, calendar, reminders FROM notify_prefs WHERE user_id = ?", (uid,)).fetchone()
            col = {"chat": 0, "event": 1, "reminder": 2}[kind]
            if pr is not None and not pr[col]:
                return 0, 0, 0
        elif kind == "alert":
            if not more_prefs(conn, uid)["cal_alerts"]:
                return 0, 0, 0
        elif kind == "reaction":   # 0.5.0: "Reactions to my messages" (on by default)
            if not more_prefs(conn, uid)["reactions"]:
                return 0, 0, 0
        elif kind == "grocery":
            if more_prefs(conn, uid)["grocery"] == "off":
                return 0, 0, 0
        subs = conn.execute("SELECT endpoint_hash, endpoint, p256dh, auth, session_hash FROM push_subs "
                            "WHERE user_id = ? AND disabled_at IS NULL", (uid,)).fetchall()
    if kind != "test":   # 0.14.0: lock-screen privacy, decided here so every kind of notification is covered
        with lock:
            if lock_hidden(conn, uid):
                payload = hide_for_lock_screen(kind, payload)
    sent = failed = skipped = 0
    for eh, endpoint, p256dh, auth, sess in subs:
        if skip_open and is_open(sess):
            skipped += 1
            continue
        status = 0
        try:
            status = int(helper("POST", "/send", {"subscription": {"endpoint": endpoint, "keys": {"p256dh": p256dh, "auth": auth}},
                                                  "payload": payload, "ttl": 3600 if kind in ("chat", "reaction") else 6 * 3600,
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



# 0.8.0: messages that waited on a phone (written clearly before they reached the Umbrel) are announced together.
# A phone that was offline sends its waiting messages one after another when it reconnects; instead of one push per
# message, the pushes for one chat are gathered for CATCHUP_WAIT_S and sent as ONE notification ("3 earlier messages
# from Katie"). Messages written normally are announced at once, exactly as before.
BACKDATED_S = c.env_int("BACKDATED_S", 120)
CATCHUP_WAIT_S = float(os.environ.get("CATCHUP_WAIT_S", "8"))
_CATCHUP = {}   # chat tag -> {"items": [(uid, sender name, text or None)], "timer": Timer}
_CLOCK = threading.Lock()


def backdated(written, received):
    return written is not None and received - written >= BACKDATED_S


def chat_catchup(uids, tag, sender, texts, plain_title, private):
    """Queue one back-dated message's pushes. texts: {uid: text if that person sees previews else None}."""
    with _CLOCK:
        st = _CATCHUP.get(tag)
        if not st:
            st = _CATCHUP[tag] = {"items": [], "timer": None}
            t = threading.Timer(CATCHUP_WAIT_S, _flush_catchup, (tag,))
            t.daemon = True
            st["timer"] = t
            t.start()
        for uid in uids:
            st["items"].append((uid, sender, texts.get(uid), plain_title, private))


def _flush_catchup(tag):
    with _CLOCK:
        st = _CATCHUP.pop(tag, None)
    if not st:
        return
    per = {}
    for uid, sender, text, plain_title, private in st["items"]:
        per.setdefault(uid, []).append((sender, text, plain_title))
    for uid, items in per.items():
        if len(items) == 1:
            sender, text, plain_title = items[0]
            payload = {"t": "chat", "title": plain_title, "body": text if text is not None else
                       (f"New private message from {sender}" if tag != "chat" else f"New message from {sender}"),
                       "url": "/#chat", "tag": tag}
        else:
            names = []
            for sender, _t, _p in items:
                if sender not in names:
                    names.append(sender)
            who = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
            shown = [t for _s, t, _p in items if t is not None]
            body = f"{len(items)} earlier messages from {who}" + (f". Last: \u201c{shown[-1]}\u201d" if len(shown) == len(items) else "")
            payload = {"t": "chat", "title": "Family chat" if tag == "chat" else "Private chat", "body": body, "url": "/#chat", "tag": tag}
        enqueue([uid], "chat", payload)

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


# ---------------------------------------------------------------- who may see / hear about something (0.4.0)
# visible_to is stored as ",id1,id2," (NULL = everyone). Simple text, no JSON functions needed, and ids never
# contain commas. The same rule is used by the api for every list, Today and every notification.
def vis_list(v):
    return [x for x in (v or "").split(",") if x] if v else None


def vis_store(ids):
    return ("," + ",".join(sorted(set(ids))) + ",") if ids is not None else None


def active_ids(conn):
    return [r[0] for r in conn.execute("SELECT id FROM users WHERE disabled = 0 ORDER BY created").fetchall()]


def audience(conn, visible_to):
    """Everyone who can see an item (active people only)."""
    act = active_ids(conn)
    lst = vis_list(visible_to)
    return act if lst is None else [u for u in act if u in lst]


def reminder_audience(conn, scope, assignee, creator, visible_to):
    if assignee:
        return [assignee] if assignee in active_ids(conn) else []
    if visible_to:
        return audience(conn, visible_to)
    if scope == "personal":
        return [creator]
    return active_ids(conn)


MORE_DEFAULT = {"cal_alerts": True, "grocery": "daily", "grocery_time": "17:00", "caretaker": "problems", "reactions": True, "receipts": True}
CARETAKER_CHOICES = ("problems", "all", "off")


def more_prefs(conn, uid):
    r = conn.execute("SELECT cal_alerts, grocery, grocery_time, caretaker, reactions, receipts FROM notify_more WHERE user_id = ?", (uid,)).fetchone()
    if not r:
        return dict(MORE_DEFAULT)
    return {"cal_alerts": bool(r[0]), "grocery": r[1] if r[1] in ("each", "daily", "off") else "daily",
            "grocery_time": r[2] or "17:00", "caretaker": r[3] if r[3] in CARETAKER_CHOICES else "problems",
            "reactions": bool(r[4]), "receipts": bool(r[5])}


# 0.14.0: "Hide message text on lock screen", per person. Kept in the existing meta table (key lockhide:<user id>),
# so the database layout does not change (no migration). On: every notification for that person says only
# "New message in Family" (chat) or "New update in Family" (everything else), with no sender and no content.
LOCKHIDE_PREFIX = "lockhide:"


def lock_hidden(conn, uid):
    try:
        r = conn.execute("SELECT v FROM meta WHERE k = ?", (LOCKHIDE_PREFIX + str(uid),)).fetchone()
    except Exception:
        return False
    return bool(r) and r[0] == "1"


def set_lock_hidden(conn, uid, on):
    conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", (LOCKHIDE_PREFIX + str(uid), "1" if on else "0"))


def hide_for_lock_screen(kind, payload):
    out = dict(payload or {})
    out["title"] = "Family"
    out["body"] = "New message in Family" if kind in ("chat", "reaction") else "New update in Family"
    return out


def previews_on(conn):
    return {r[0] for r in conn.execute("SELECT user_id FROM notify_prefs WHERE preview = 1").fetchall()}


def claim(conn, kind, item_id, fire_key):
    """Record a scheduled notification as sent. False if it already was (so it is never sent twice)."""
    return conn.execute("INSERT OR IGNORE INTO sent_alerts (kind, item_id, fire_key, sent) VALUES (?, ?, ?, ?)",
                        (kind, item_id, fire_key, c.now())).rowcount == 1


# ---------------------------------------------------------------- event alerts (before an event starts)
ALERT_MIN = {"at": 0, "15m": 15, "1h": 60, "1d": 1440, "1w": 7 * 1440}
ALERTS = ("none", "at", "15m", "1h", "1d", "1w", "1mo")
ALERT_DEFAULT = "1h"
LATE_OK_S = c.env_int("ALERT_LATE_OK_S", 2 * 3600)  # the Umbrel was off at alert time: still send if less late than this
ALLDAY_ALERT = "08:00"


def alert_fire(day, start, alert):
    """When an event's alert goes off (epoch seconds), or None.
    With a start time: that many minutes before it. All-day (or multi-day without a time): 8:00 AM on the first day,
    or 8:00 AM the day before for "1 day before". A multi-day event alerts once, for its first day."""
    alert = alert if alert in ALERTS else ALERT_DEFAULT
    if alert == "none":
        return None
    if start:
        if alert == "1mo":
            return c.et_ts(_minus_month(datetime.date.fromisoformat(day)).isoformat(), start)
        return c.et_ts(day, start) - ALERT_MIN[alert] * 60
    d = datetime.date.fromisoformat(day)
    if alert == "1d":
        d -= datetime.timedelta(days=1)
    elif alert == "1w":
        d -= datetime.timedelta(days=7)
    elif alert == "1mo":
        d = _minus_month(d)
    return c.et_ts(d.isoformat(), ALLDAY_ALERT)


def _minus_month(d):
    """Same day one calendar month earlier. If that month is shorter, use its last day (Mar 31 -> Feb 28)."""
    import calendar
    y, m = (d.year - 1, 12) if d.month == 1 else (d.year, d.month - 1)
    return datetime.date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def alert_list(alert, more):
    """0.8.0: all of an event's alerts, #1 first. #1 is the old "alert" column; #2 and #3 are in alerts_more (JSON).
    "none" means no alert. Repeats are dropped."""
    first = alert if alert in ALERTS else ALERT_DEFAULT
    out = [] if first == "none" else [first]
    if more and first != "none":
        try:
            extra = json.loads(more)
        except ValueError:
            extra = []
        for a in extra if isinstance(extra, list) else []:
            if a in ALERTS and a != "none" and a not in out and len(out) < MAX_ALERTS:
                out.append(a)
    return out or ["none"]


MAX_ALERTS = 3


def event_alerts(conn, lock):
    """Alerts before events start. 0.8.0: each event can have up to 3 (for example 1 day, 1 hour and 15 minutes before).
    Each one goes off on its own time, only to people who can see the event. If two alerts of one event would go off at
    the same moment, or one was already sent for that moment, only one notification is sent (claimed by the moment)."""
    now = c.now()
    today = c.eastern(now).date()
    # 0.12.0: look up to 32 days ahead so "1 week before" and "1 month before" can fire in time.
    lo, hi = (today - datetime.timedelta(days=1)).isoformat(), (today + datetime.timedelta(days=32)).isoformat()
    out = []
    with lock:
        rows = conn.execute("SELECT id, title, day, end_day, start_time, alert, visible_to, updated, alerts_more FROM events "
                            "WHERE deleted_at IS NULL AND day BETWEEN ? AND ?", (lo, hi)).fetchall()
        for eid, title, day, end_day, start, alert, vis, updated, more in rows:
            for a in alert_list(alert, more):
                fire = alert_fire(day, start, a)
                if fire is None or fire > now:
                    continue
                if fire < updated - 5:
                    continue  # made or moved after its alert time: no surprise alert for something you just typed
                if now - fire > LATE_OK_S:
                    continue
                if not claim(conn, "event", eid, f"{int(fire)}"):
                    continue
                ev_day = datetime.date.fromisoformat(day)
                rel = {0: "Today", 1: "Tomorrow"}.get((ev_day - today).days, fmt_when(day, None))
                body = f"{title[:100]}: {rel}" + (f", {fmt_when(day, start).split(', ', 1)[1]}" if start else "")
                if end_day and end_day > day:
                    body += f" (until {fmt_when(end_day, None)})"
                out.append((audience(conn, vis), {"t": "alert", "title": "Coming up", "body": body,
                                                  "url": "/#calendar", "tag": "al-" + eid}))
        conn.commit()
    return out


# ---------------------------------------------------------------- "remind again until done"
NAG_S = {"15m": 900, "1h": 3600, "1d": 86400}
# no repeat reminders between 10 PM and 7 AM Eastern (the first "it's due" one still comes); tests can set "0-0"
NAG_QUIET = tuple(int(x) for x in os.environ.get("NAG_QUIET_HOURS", "22-7").split("-"))


def reminder_nags(conn, lock):
    now = c.now()
    hr = c.eastern(now).hour
    if NAG_QUIET[0] != NAG_QUIET[1] and (hr >= NAG_QUIET[0] or hr < NAG_QUIET[1]):
        return []
    out = []
    with lock:
        rows = conn.execute("SELECT id, title, nag, nag_last, notified_at, scope, assignee, created_by, visible_to, due_ts "
                            "FROM calendar_todos WHERE done_at IS NULL AND deleted_at IS NULL AND notified_at IS NOT NULL "
                            "AND nag IN ('15m', '1h', '1d') AND due_ts <= ?", (now,)).fetchall()
        for rid, title, nag, last, told, scope, assignee, creator, vis, due_ts in rows:
            since = max(last or 0, told or 0, due_ts)
            if now - since < NAG_S[nag]:
                continue
            conn.execute("UPDATE calendar_todos SET nag_last = ? WHERE id = ?", (now, rid))
            out.append((reminder_audience(conn, scope, assignee, creator, vis),
                        {"t": "reminder", "title": "Still to do", "body": title[:120], "url": "/#calendar", "tag": "todo-" + rid}))
        conn.commit()
    return out


# ---------------------------------------------------------------- groceries: one summary a day
def grocery_summaries(conn, lock):
    now = c.now()
    et = c.eastern(now)
    today = et.date().isoformat()
    hhmm = f"{et.hour:02d}:{et.minute:02d}"
    out = []
    with lock:
        prev = previews_on(conn)
        for uid in active_ids(conn):
            pr = more_prefs(conn, uid)
            if pr["grocery"] != "daily" or hhmm < pr["grocery_time"]:
                continue
            r = conn.execute("SELECT grocery_last_day, grocery_last_ts FROM notify_more WHERE user_id = ?", (uid,)).fetchone()
            if r and r[0] == today:
                continue
            since = (r[1] if r and r[1] else now - 86400)
            items = conn.execute("SELECT g.text, u.name FROM grocery g LEFT JOIN users u ON u.id = g.added_by WHERE g.created > ? "
                                 "AND g.added_by != ? AND g.archived_at IS NULL AND g.checked = 0 ORDER BY g.created",
                                 (since, uid)).fetchall()
            conn.execute("INSERT INTO notify_more (user_id, updated, grocery_last_day, grocery_last_ts) VALUES (?, ?, ?, ?) "
                         "ON CONFLICT(user_id) DO UPDATE SET grocery_last_day = excluded.grocery_last_day, "
                         "grocery_last_ts = excluded.grocery_last_ts", (uid, now, today, now))
            if not items:
                continue  # sent only if something new was added
            n = len(items)
            names = sorted({x[1] or "Someone" for x in items})
            body = f"{n} new {'thing' if n == 1 else 'things'} on the grocery list (from {', '.join(names)})"
            if uid in prev:
                body += ": " + ", ".join(x[0] for x in items[:6]) + ("…" if n > 6 else "")
            out.append(([uid], {"t": "grocery", "title": "Groceries", "body": body[:200], "url": "/#grocery", "tag": "groc"}))
        conn.commit()
    return out


def due_reminders(conn, lock):
    """Reminders that just came due -> who to tell. Marks them told first (never twice)."""
    now = c.now()
    out = []
    with lock:
        rows = conn.execute("SELECT id, title, due_day, due_time, scope, assignee, created_by, due_ts, visible_to FROM calendar_todos "
                            "WHERE done_at IS NULL AND deleted_at IS NULL AND notified_at IS NULL AND due_ts <= ?", (now,)).fetchall()
        for rid, title, day, tm, scope, assignee, creator, due_ts, vis in rows:
            conn.execute("UPDATE calendar_todos SET notified_at = ? WHERE id = ?", (now, rid))
            if now - due_ts > 12 * 3600:
                continue  # long overdue (e.g. the Umbrel was off): don't wake anyone for it now
            who = reminder_audience(conn, scope, assignee, creator, vis)
            out.append((who, {"t": "reminder", "title": "To-do due", "body": title[:120] + (" (due " + fmt_when(day, tm) + ")" if tm else ""),
                              "url": "/#calendar", "tag": "todo-" + rid}))
        conn.commit()
    return out


# ---------------------------------------------------------------- caretaker alerts to admins (0.4.0)
# The caretaker (a separate program) drops one small file per noteworthy event into status/alerts/. Here each one
# becomes a phone notification for admins, depending on their choice on Me: Problems only (default) / Everything / Off.
# Routine events (a safety copy made, a problem cleared) only go to admins who chose Everything.
# Flood control, kept in the database so a restart doesn't reset it: the same kind of alert at most once per 30 minutes
# per person, and at most 6 caretaker alerts per person per hour (one "more news" note says so).
CT_SAME_GAP_S = c.env_int("CARETAKER_SAME_GAP_S", 1800)
CT_MAX_PER_HOUR = c.env_int("CARETAKER_MAX_PER_HOUR", 6)
CT_STALE_S = 24 * 3600


def caretaker_alerts(conn, lock):
    """Returns [(uid, payload)] to send now. Consumes the hand-off files."""
    d = c.p("status", "alerts")
    try:
        names = sorted(n for n in os.listdir(d) if n.endswith(".json"))[:40]
    except OSError:
        return []
    items = []
    for n in names:
        path = os.path.join(d, n)
        rec = c.read_json(path)
        try:
            os.remove(path)   # our own hand-off file
        except OSError:
            pass
        if isinstance(rec, dict) and rec.get("level") in ("problem", "routine") and isinstance(rec.get("text"), str) \
                and c.now() - float(rec.get("ts") or 0) < CT_STALE_S:
            items.append(rec)
    if not items:
        return []
    out = []
    now = c.now()
    with lock:
        admins = conn.execute("SELECT u.id, COALESCE(m.caretaker, 'problems') FROM users u LEFT JOIN notify_more m ON m.user_id = u.id "
                              "WHERE u.role = 'admin' AND u.disabled = 0").fetchall()
        for uid, mode in admins:
            if mode not in ("problems", "all"):
                continue
            held = 0
            for rec in items:
                if rec["level"] == "routine" and mode != "all":
                    continue
                key = uid + ":" + str(rec.get("key", ""))[:80]
                if conn.execute("SELECT 1 FROM sent_alerts WHERE kind = 'caretaker' AND item_id = ? AND sent > ?", (key, now - CT_SAME_GAP_S)).fetchone():
                    continue
                n = conn.execute("SELECT COUNT(*) FROM sent_alerts WHERE kind = 'caretaker' AND item_id LIKE ? AND sent > ?",
                                 (uid + ":%", now - 3600)).fetchone()[0]
                if n >= CT_MAX_PER_HOUR:
                    held += 1
                    continue
                conn.execute("INSERT OR IGNORE INTO sent_alerts (kind, item_id, fire_key, sent) VALUES ('caretaker', ?, ?, ?)",
                             (key, f"{now:.3f}", now))
                out.append((uid, {"t": "caretaker", "title": "Family caretaker", "body": rec["text"][:160], "url": "/", "tag": "caretaker"}))
            if held and not conn.execute("SELECT 1 FROM sent_alerts WHERE kind = 'caretaker' AND item_id = ? AND sent > ?",
                                         (uid + ":more", now - 3600)).fetchone():
                conn.execute("INSERT OR IGNORE INTO sent_alerts (kind, item_id, fire_key, sent) VALUES ('caretaker', ?, ?, ?)", (uid + ":more", f"{now:.3f}", now))
                out.append((uid, {"t": "caretaker", "title": "Family caretaker", "body": "More news from the caretaker. Open the status page to see it.",
                                  "url": "/", "tag": "caretaker"}))
        conn.commit()
    return out


def worker(get_conn, lock):
    """Background thread: sends queued notifications and checks reminders every 20 s."""
    last_scan = 0.0
    scan_every = c.env_int("REMINDER_SCAN_S", 20)
    last_topup = 0.0   # 0.7.0: repeating events are kept written out about a year ahead (checked every hour)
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
                try:
                    chatclean.sweep(conn, lock)   # disappearing messages: erase what has expired
                except Exception as e:
                    c.log("api", "sweep_error", kind=c.scrub(type(e).__name__, 40))
                if time.time() - last_topup > c.env_int("SERIES_TOPUP_S", 3600):
                    last_topup = time.time()
                    try:
                        if series.topup(conn, lock):
                            ON_CHANGE[0]()
                    except Exception as e:
                        c.log("api", "topup_error", kind=c.scrub(type(e).__name__, 40))
                for who, payload in due_reminders(conn, lock) + reminder_nags(conn, lock):
                    for u in who:
                        send_to_user(conn, lock, u, "reminder", payload)
                for uid2, payload in caretaker_alerts(conn, lock):
                    send_to_user(conn, lock, uid2, "caretaker", payload)
                for who, payload in event_alerts(conn, lock):
                    for u in who:
                        send_to_user(conn, lock, u, "alert", payload)
                for who, payload in grocery_summaries(conn, lock):
                    for u in who:
                        send_to_user(conn, lock, u, "grocery", payload)
        except Exception as e:  # never let the notifier take the app down
            STATS["last_error"] = c.scrub(type(e).__name__, 40)
            c.log("api", "notifier_error", kind=c.scrub(type(e).__name__, 40))
            time.sleep(2)
