"""Shared helpers for the Family app (Phase 1). Python standard library only.

Rules baked in here:
- Nothing in this package deletes data, snapshots or logs.
- Files are written atomically (temp file + rename) so a crash never leaves half a file.
- No secrets are ever printed or logged.
"""
import datetime
import hashlib
import json
import os
import re
import sqlite3
import sys
import time

DATA = os.environ.get("FAMILY_DATA", "/data")
VERSION = "0.14.0"


def p(*parts):
    return os.path.join(DATA, *parts)


def now():
    return time.time()


def iso(ts=None):
    ts = now() if ts is None else ts
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---- Eastern Time without tzdata (the slim image has no time zone database) ----
# US rule since 2007: DST starts 2nd Sunday of March 2:00 local, ends 1st Sunday of November 2:00 local.
def _nth_sunday(year, month, n):
    d = datetime.date(year, month, 1)
    first = d + datetime.timedelta(days=(6 - d.weekday()) % 7)
    return first + datetime.timedelta(weeks=n - 1)


def eastern_offset_hours(ts):
    utc = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
    y = utc.year
    start = datetime.datetime.combine(_nth_sunday(y, 3, 2), datetime.time(7, 0), datetime.timezone.utc)
    end = datetime.datetime.combine(_nth_sunday(y, 11, 1), datetime.time(6, 0), datetime.timezone.utc)
    return -4 if start <= utc < end else -5


def eastern(ts):
    """A datetime in US Eastern Time (naive), for schedules and display."""
    off = eastern_offset_hours(ts)
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).replace(tzinfo=None) + datetime.timedelta(hours=off)


def eastern_str(ts):
    if not ts:
        return "never"
    d = eastern(ts)
    hour = d.hour % 12 or 12
    return f"{d.strftime('%a %b')} {d.day}, {d.year}, {hour}:{d.minute:02d} {'AM' if d.hour < 12 else 'PM'} ET"


def et_ts(day, hhmm):
    """Eastern-Time wall clock (YYYY-MM-DD, HH:MM) -> epoch seconds (handles daylight saving without a tz database)."""
    hh, mm = map(int, hhmm.split(":"))
    naive = datetime.datetime.combine(datetime.date.fromisoformat(day), datetime.time(hh, mm))
    base = (naive - datetime.datetime(1970, 1, 1)).total_seconds()
    off = eastern_offset_hours(base + 5 * 3600)
    return base - off * 3600


# ---- files ----
def ensure_dir(path):
    os.makedirs(path, exist_ok=True)


def atomic_write(path, data, mode=0o644):
    ensure_dir(os.path.dirname(path))
    tmp = f"{path}.tmp-{os.getpid()}"
    b = data.encode("utf-8") if isinstance(data, str) else data
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, b)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)


def write_json(path, obj, mode=0o644):
    atomic_write(path, json.dumps(obj, indent=2, sort_keys=True), mode)


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---- logging: JSON lines, never deleted. A file over 5 MB is renamed with a date and kept. ----
_SAFE = re.compile(r"[^A-Za-z0-9 _.,:;/()=+\-#%'\"]")


def scrub(text, limit=160):
    """Make a short, plain string safe to show and safe to give the AI (no control chars, no markup)."""
    s = _SAFE.sub("?", str(text))
    return s[:limit]


def log(component, event, **fields):
    rec = {"ts": iso(), "component": component, "event": event}
    rec.update(fields)
    line = json.dumps(rec, sort_keys=True)
    print(line, flush=True)
    try:
        path = p("logs", f"{component}.log")
        ensure_dir(os.path.dirname(path))
        if os.path.exists(path) and os.path.getsize(path) > 5 * 1024 * 1024:
            os.rename(path, p("logs", f"{component}-{time.strftime('%Y%m%d-%H%M%S')}.log"))
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def events_append(kind, message, **fields):
    """Human-readable event history for the status page (append only)."""
    rec = {"ts": now(), "kind": kind, "message": message}
    rec.update(fields)
    path = p("status", "events.jsonl")
    ensure_dir(os.path.dirname(path))
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec, sort_keys=True) + "\n")
    try:  # 0.4.0: noteworthy events also become a phone alert for admins (the api decides who and how often)
        import activity
        activity.queue_alert(rec)
    except Exception:
        pass


def good_copies():
    """How many checked database copies are kept (counts only; used for "(4 kept)" on the status page)."""
    n = 0
    try:
        for name in os.listdir(p("snapshots")):
            if name.endswith(".json"):
                m = read_json(os.path.join(p("snapshots"), name))
                if m and m.get("ok") and m.get("file"):
                    n += 1
    except OSError:
        pass
    return n


def events_tail(n=25):
    try:
        with open(p("status", "events.jsonl"), "r", encoding="utf-8") as f:
            lines = f.readlines()[-n:]
        return [json.loads(x) for x in lines if x.strip()]
    except (OSError, ValueError):
        return []


# ---- SQLite ----
def db_path():
    return p("db", "family.db")


def connect(path, readonly=False, timeout=5.0):
    if readonly:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=timeout, check_same_thread=False)
    else:
        conn = sqlite3.connect(path, timeout=timeout, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=FULL")
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def integrity(path, full=False):
    """Returns (ok, detail). Never modifies the file."""
    if not os.path.exists(path):
        return False, "missing"
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
        try:
            rows = conn.execute("PRAGMA integrity_check" if full else "PRAGMA quick_check").fetchall()
        finally:
            conn.close()
        ok = len(rows) == 1 and rows[0][0] == "ok"
        return ok, "ok" if ok else scrub("; ".join(str(r[0]) for r in rows[:3]))
    except sqlite3.DatabaseError as e:
        return False, scrub(e)


def disk_usage(path):
    st = os.statvfs(path)
    total = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    used_pct = 0.0 if total == 0 else round(100.0 * (total - free) / total, 1)
    return {"total_gb": round(total / 1e9, 1), "free_gb": round(free / 1e9, 1), "used_pct": used_pct}


def network_attached():
    """True if this container still has a real network interface (not just loopback).
    api and watchdog share the web container's network; if web is restarted on its own, Docker can leave
    them in an empty network. Exiting lets Docker restart them into the new one."""
    try:
        return any(n != "lo" for n in os.listdir("/sys/class/net"))
    except OSError:
        return True


def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def env_float(name, default):
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


if __name__ == "__main__":
    print(eastern_str(now()), file=sys.stderr)
