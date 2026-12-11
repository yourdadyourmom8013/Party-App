"""What the caretaker did, in plain English (0.4.0).

Two jobs, both built from the caretaker's own event history (status/events.jsonl) and its check counters:
  entries()  -> the last 7 days, newest first, grouped by day, times in Eastern Time (shown on the status page for
                signed-in admins, and on the owner page)
  plain() / level()  -> the one-line wording and how noteworthy an event is (used for "Caretaker alerts" on phones)

Privacy: every line is built from FIXED wording plus a few numbers. Free text from the event history is never
copied through (only text that exactly matches the caretaker's own built-in problem and action names is used), so
no chat text, chat names, event titles, people's names or file names can ever appear here. The caretaker never
reads that content in the first place.
"""
import datetime
import json
import os

import common as c

try:
    import menu
    KNOWN_PROBLEMS = {t[0] for t in menu.TEMPLATES.values()}
    KNOWN_ACTIONS = {a["title"] for a in menu.ACTIONS.values()}
except Exception:  # pragma: no cover
    KNOWN_PROBLEMS, KNOWN_ACTIONS = set(), set()

DAYS = 7
SNAP_WORDS = {"nightly": "Made the nightly safety copy", "first": "Made the first safety copy",
              "pre-restore": "Made a safety copy before putting an older one back"}
RESTART_WORDS = (("hung", "because it stopped answering"), ("stopped answering", "because it stopped answering"),
                 ("crashed", "because it crashed"), ("not ready", "because it wasn't ready for several checks"),
                 ("approved", "(extra restart you approved)"), ("network", "because its network connection was lost"))


def level(rec):
    """'problem' (worth a phone alert), 'routine' (list only; phone alert only if an admin chose Everything), or None."""
    k = rec.get("kind")
    if k in ("restart", "alert"):
        return "problem"
    if k == "snapshot":
        return "routine" if rec.get("ok", True) else "problem"
    if k == "approval":
        return "problem" if str(rec.get("message", "")).startswith("Needs your OK") else "routine"
    if k == "action":
        return "routine" if rec.get("ok", True) else "problem"
    if k == "migration":
        return "problem" if "waiting" in str(rec.get("message", "")) else "routine"
    if k in ("resolved", "security", "start"):
        return "routine"
    return None


def plain(rec):
    """One plain-English sentence for an event, or None if it shouldn't be listed."""
    k, msg = rec.get("kind"), str(rec.get("message", ""))
    if k == "snapshot":
        reason = str(rec.get("reason") or "")
        kept = rec.get("kept")
        if not rec.get("ok", True):
            return "A safety copy didn't pass its check. It was kept, marked bad, and will never be used."
        base = SNAP_WORDS.get(reason) or ("Made a safety copy before updating the family database" if reason.startswith("pre-migration")
                                         else "Made a safety copy after updating the family database" if reason.startswith("post-migration")
                                         else "Made a safety copy")
        return base + (f" ({kept} kept)" if isinstance(kept, int) and kept > 0 else "")
    if k == "restart":
        r = str(rec.get("reason") or msg).lower()
        why = next((w for key, w in RESTART_WORDS if key in r), "")
        return "Restarted Family" + (" " + why if why else "")
    if k == "alert":
        return ("Noticed a problem: " + msg) if msg in KNOWN_PROBLEMS else "Noticed a problem (see the status page)."
    if k == "resolved":
        what = msg[len("Resolved: "):] if msg.startswith("Resolved: ") else ""
        return ("Problem cleared: " + what) if what in KNOWN_PROBLEMS else "A problem cleared up by itself."
    if k == "approval":
        for pre, word in (("Needs your OK: ", "Asked for your OK: "), ("Approved: ", "You approved: "), ("Not now: ", "You said not now to: ")):
            if msg.startswith(pre):
                t = msg[len(pre):]
                return word + (t if t in KNOWN_ACTIONS else "a repair")
        return None
    if k == "action":
        return "Carried out a repair you approved." if rec.get("ok", True) else "A repair you approved didn't work. See the status page."
    if k == "migration":
        if "waiting" in msg:
            return "The family database update is waiting: a safe copy couldn't be made first, so nothing was changed."
        return "Updated the family database. A checked safety copy was made first."
    if k == "security":
        if "sign-in is paused" in msg:
            return "Several wrong sign-in codes were tried, so sign-in paused for 15 minutes."
        if "locked" in msg:
            return "The approval PIN was locked after 5 wrong tries."
        if "PIN was set" in msg:
            return "The approval PIN was set or changed."
        return None
    if k == "start":
        return "The caretaker started."
    return None


def _label(day, today):
    d = datetime.date.fromisoformat(day)
    t = datetime.date.fromisoformat(today)
    if d == t:
        return "Today"
    if d == t - datetime.timedelta(days=1):
        return "Yesterday"
    return d.strftime("%A, %b ") + str(d.day)


def _clock(dt):
    return f"{dt.hour % 12 or 12}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"


def read_events():
    out = []
    try:
        with open(c.p("status", "events.jsonl"), encoding="utf-8") as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def entries(now=None, checks=None):
    """[{day, label, items:[{ts, time, text, problem}]}] newest day first, newest line first."""
    now = now or c.now()
    today = c.eastern(now).strftime("%Y-%m-%d")
    first = (c.eastern(now) - datetime.timedelta(days=DAYS - 1)).strftime("%Y-%m-%d")
    days = {}
    for rec in read_events():
        ts = rec.get("ts") or 0
        text = plain(rec)
        if not text:
            continue
        et = c.eastern(ts)
        day = et.strftime("%Y-%m-%d")
        if day < first or day > today:
            continue
        days.setdefault(day, []).append({"ts": ts, "time": _clock(et), "text": text, "problem": level(rec) == "problem"})
    if checks is None:
        checks = (c.read_json(c.p("status", "checks.json"), {}) or {})
    for day, v in checks.items():
        if day < first or day > today or not v.get("n"):
            continue
        n, bad = int(v["n"]), int(v.get("bad", 0))
        et = c.eastern(v.get("last") or now)
        text = (f"Checked everything all day: all good ({n} checks)" if not bad else
                f"Checked everything: all good except {bad} of {n} checks that found a problem (see the lines above and below)")
        if day == today:
            text = text.replace("all day: ", "so far: ")
        days.setdefault(day, []).append({"ts": v.get("last") or now, "time": _clock(et), "text": text, "problem": False, "grouped": True})
    out = []
    for day in sorted(days, reverse=True):
        items = sorted(days[day], key=lambda x: -x["ts"])
        out.append({"day": day, "label": _label(day, today), "items": items})
    for day in (today, ):   # always show today, even when nothing happened yet
        if not out or out[0]["day"] != day:
            out.insert(0, {"day": day, "label": "Today", "items": []})
    return out


def note_check(ok_all, now=None):
    """Count one health check for today (called by the watchdog each loop). Keeps 8 days."""
    now = now or c.now()
    day = c.eastern(now).strftime("%Y-%m-%d")
    path = c.p("status", "checks.json")
    data = c.read_json(path, {}) or {}
    v = data.get(day) or {"n": 0, "bad": 0}
    v["n"] += 1
    v["bad"] += 0 if ok_all else 1
    v["last"] = now
    data[day] = v
    for old in sorted(data)[:-8]:
        data.pop(old, None)
    c.write_json(path, data)


# ---- phone alerts: a tiny hand-off folder between the caretaker (any process) and the api's notifier ----
def queue_alert(rec):
    """Called for every caretaker event. Writes a small file for the api to turn into a phone notification
    (it decides who gets it and how often). Never raises."""
    try:
        lv, text = level(rec), plain(rec)
        if not lv or not text:
            return
        d = c.p("status", "alerts")
        c.ensure_dir(d)
        name = f"{int(rec.get('ts', c.now()) * 1000)}-{os.getpid()}-{os.urandom(3).hex()}.json"
        c.write_json(os.path.join(d, name), {"ts": rec.get("ts", c.now()), "level": lv, "text": text,
                                             "key": f"{rec.get('kind')}:{text[:60]}"})
    except Exception:
        pass
