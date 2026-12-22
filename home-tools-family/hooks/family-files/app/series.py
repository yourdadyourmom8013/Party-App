"""0.7.0: the records behind repeats and several dates, and writing out repeating calendar events ahead of time.

- A "series" row holds the plan (the rule, as JSON with dates only), the first day, how many days each one lasts, and a
  template (title, note, times, who it's for, who can see it ...) used for the ones still to be written out.
- Several hand-picked dates: one event (or reminder) row per date or range, all pointing at one series (rule "dates").
- A repeating EVENT is written out as real rows up to about a year ahead, and topped up every hour as time passes.
  So the calendar, Today, alerts, reactions, "who can see it" and deleting all work on ordinary rows, exactly as before,
  and a rolled-back app (0.6.0 code) still shows every written-out date with its own "who can see it".
- A repeating REMINDER keeps the 0.4.0 way: one open reminder at a time; ticking it off makes the next one (api.py).
Nothing here deletes anything. Every row written here carries its own visible_to.
"""
import datetime
import json
import uuid

import common as c
import recur

HORIZON_DAYS = c.env_int("SERIES_HORIZON_DAYS", 370)
REFILL_WHEN_DAYS = 30
MAX_FILL = 400


def today():
    return c.eastern(c.now()).date()


def new_id(prefix):
    return prefix + uuid.uuid4().hex


def create(conn, kind, rule, start_day, span_days, tpl, created_by, now, filled_n=0):
    sid = "s-" + uuid.uuid4().hex
    conn.execute("INSERT INTO series (id, kind, rule, start_day, span_days, tpl, filled_until, filled_n, created_by, created, updated) "
                 "VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
                 (sid, kind, json.dumps(rule, sort_keys=True), start_day, int(span_days or 0), json.dumps(tpl, sort_keys=True),
                  filled_n, created_by, now, now))
    return sid


def get(conn, sid):
    if not sid:
        return None
    r = conn.execute("SELECT id, kind, rule, start_day, span_days, tpl, filled_n, ended_at, filled_until FROM series WHERE id = ?", (sid,)).fetchone()
    if not r:
        return None
    try:
        rule, tpl = json.loads(r[2]), json.loads(r[5] or "{}")
    except ValueError:
        return None
    return {"id": r[0], "kind": r[1], "rule": rule, "start_day": r[3], "span_days": r[4] or 0, "tpl": tpl,
            "filled_n": r[6] or 0, "ended_at": r[7], "filled_until": r[8]}


def save(conn, s, now):
    conn.execute("UPDATE series SET rule = ?, tpl = ?, filled_n = ?, ended_at = ?, filled_until = ?, updated = ? WHERE id = ?",
                 (json.dumps(s["rule"], sort_keys=True), json.dumps(s["tpl"], sort_keys=True), s["filled_n"], s["ended_at"],
                  s["filled_until"], now, s["id"]))


def end(conn, s, last_day, now):
    """No more dates after last_day (or none at all if last_day is before the first day). Rows already written stay."""
    s["ended_at"] = now
    if last_day >= s["start_day"] and s["rule"].get("freq") != "dates":
        s["rule"] = dict(s["rule"], end="until", until=last_day)
        s["rule"].pop("count", None)
    save(conn, s, now)


def plus_days(day, n):
    return (datetime.date.fromisoformat(day) + datetime.timedelta(days=n)).isoformat()


def insert_event(conn, eid, tpl, day, end_day, sid, n, now):
    return conn.execute(
        "INSERT OR IGNORE INTO events (id, title, note, day, start_time, end_time, for_user, created_by, created, updated, end_day, "
        "alert, visible_to, series_id, occ_n, alerts_more) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (eid, tpl["title"], tpl.get("note", ""), day, tpl.get("start_time"), tpl.get("end_time"), tpl.get("for_user"),
         tpl["created_by"], now, now, end_day, tpl.get("alert"), tpl.get("visible_to"), sid, n, tpl.get("alerts_more"))).rowcount == 1


def fill_events(conn, s, now, first_id=None):
    """Write out the planned dates of a repeating event up to HORIZON_DAYS ahead. Returns the ids written."""
    if not s or s["ended_at"] or s["rule"].get("freq") == "dates":
        return []
    through = max((today() + datetime.timedelta(days=HORIZON_DAYS)).isoformat(), s["start_day"])   # the first one always shows
    occ = recur.occurrences(s["rule"], s["start_day"], after_n=s["filled_n"], through=through, max_items=MAX_FILL)
    ids = []
    for n, d in occ:
        eid = first_id if (n == 1 and first_id) else new_id("e-")
        end_day = plus_days(d, s["span_days"]) if s["span_days"] else None
        if insert_event(conn, eid, s["tpl"], d, end_day, s["id"], n, now):
            ids.append(eid)
    if occ:
        s["filled_n"] = occ[-1][0]
    s["filled_until"] = occ[-1][1] if len(occ) >= MAX_FILL else through
    save(conn, s, now)
    return ids


def topup(conn, lock):
    """Hourly: keep repeating events written out about a year ahead. Returns how many rows were added."""
    added = 0
    with lock:
        want = (today() + datetime.timedelta(days=HORIZON_DAYS - REFILL_WHEN_DAYS)).isoformat()
        sids = [r[0] for r in conn.execute("SELECT id FROM series WHERE kind = 'event' AND ended_at IS NULL "
                                           "AND (filled_until IS NULL OR filled_until < ?)", (want,)).fetchall()]
        for sid in sids:
            s = get(conn, sid)
            if s and s["rule"].get("freq") != "dates":
                added += len(fill_events(conn, s, c.now()))
        conn.commit()
    if added:
        c.log("api", "series_topup", rows=added)
    return added


# ---------------------------------------------------------------- 0.9.0: calendar_todos series (todo_series table)
def todo_create(conn, rule, start_day, span_days, tpl, created_by, now, filled_n=0):
    sid = "ts-" + uuid.uuid4().hex
    conn.execute("INSERT INTO todo_series (id, rule, start_day, span_days, tpl, filled_until, filled_n, created_by, created, updated) "
                 "VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
                 (sid, json.dumps(rule, sort_keys=True), start_day, int(span_days or 0), json.dumps(tpl, sort_keys=True),
                  filled_n, created_by, now, now))
    return sid


def todo_get(conn, sid):
    if not sid:
        return None
    r = conn.execute("SELECT id, rule, start_day, span_days, tpl, filled_n, ended_at, filled_until FROM todo_series WHERE id = ?", (sid,)).fetchone()
    if not r:
        return None
    try:
        rule, tpl = json.loads(r[1]), json.loads(r[4] or "{}")
    except ValueError:
        return None
    return {"id": r[0], "kind": "todo", "rule": rule, "start_day": r[2], "span_days": r[3] or 0, "tpl": tpl,
            "filled_n": r[5] or 0, "ended_at": r[6], "filled_until": r[7]}


def todo_save(conn, s, now):
    conn.execute("UPDATE todo_series SET rule = ?, tpl = ?, filled_n = ?, ended_at = ?, filled_until = ?, updated = ? WHERE id = ?",
                 (json.dumps(s["rule"], sort_keys=True), json.dumps(s["tpl"], sort_keys=True), s["filled_n"], s["ended_at"],
                  s["filled_until"], now, s["id"]))


def todo_end(conn, s, last_day, now):
    s["ended_at"] = now
    if last_day >= s["start_day"] and s["rule"].get("freq") != "dates":
        s["rule"] = dict(s["rule"], end="until", until=last_day)
        s["rule"].pop("count", None)
    todo_save(conn, s, now)
