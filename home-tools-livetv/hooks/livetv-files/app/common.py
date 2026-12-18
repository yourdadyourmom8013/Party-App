"""Shared helpers for Live TV Helper (Python standard library only)."""
import datetime, json, os, threading, time

import redact

VERSION = "0.1.0"
DATA = os.environ.get("LTV_DATA", "/data")
_log_lock = threading.Lock()
LOG_MAX_BYTES = 2 * 1024 * 1024


def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def env_float(name, default):
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


def now():
    return time.time()


def path(*parts):
    return os.path.join(DATA, *parts)


def iso(ts=None):
    ts = now() if ts is None else ts
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ---- Eastern Time without a tz database (same rule the Family app uses) ----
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
    off = eastern_offset_hours(ts)
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).replace(tzinfo=None) + datetime.timedelta(hours=off)


def eastern_str(ts):
    if not ts:
        return "never"
    d = eastern(ts)
    hour = d.hour % 12 or 12
    return f"{d.strftime('%a %b')} {d.day}, {hour}:{d.minute:02d} {'AM' if d.hour < 12 else 'PM'} ET"


def atomic_write(p, data, mode=0o600):
    """Write a file so it is either the old version or the new one, never half written."""
    if isinstance(data, str):
        data = data.encode()
    tmp = p + ".tmp-" + str(os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, p)


def log(event, **fields):
    """One JSON line per event. EVERY string goes through the redactor first, so no provider address,
    user name, password or token can land in a log."""
    rec = {"ts": iso(), "event": redact.scrub(event, 80)}
    for k, v in fields.items():
        if isinstance(v, (int, float, bool)) or v is None:
            rec[k] = v
        else:
            rec[k] = redact.scrub(v, 400)
    line = json.dumps(rec, sort_keys=True)
    print(line, flush=True)
    try:
        d = path("logs")
        os.makedirs(d, exist_ok=True)
        f = os.path.join(d, "app.jsonl")
        with _log_lock:
            # The app's own diagnostic log is kept to about 4 MB (current + one older file).
            if os.path.exists(f) and os.path.getsize(f) > LOG_MAX_BYTES:
                os.replace(f, os.path.join(d, "app.older.jsonl"))
            with open(f, "a") as fh:
                fh.write(line + "\n")
    except OSError:
        pass
