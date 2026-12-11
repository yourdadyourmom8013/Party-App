"""Watchdog (not AI). Checks health, makes and verifies snapshots, writes the status page,
creates approval requests, and carries out ONLY menu actions.

Standing permission (Justin, Dec 9, 2026): snapshots (kept forever), alerts, and restarting the family
app at most 3 times an hour. Everything else waits for an Approve (PIN on the status page, or the
Umbrel-login-protected admin page) and a valid single-use ticket.

No Docker socket. No network access beyond the app's own containers. Never deletes anything.
"""
import hashlib
import hmac
import html
import json
import os
import secrets
import shutil
import sqlite3
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import activity
import common as c
import menu

API_URL = os.environ.get("API_URL", "http://127.0.0.1:8080")
INTERVAL = c.env_float("CHECK_INTERVAL_S", 30)
DOWN_CHECKS = c.env_int("APP_DOWN_CHECKS", 3)
DISK_WARN = c.env_float("DISK_WARN_PCT", 80)
DISK_CRIT = c.env_float("DISK_CRIT_PCT", 90)
SNAP_HOUR = c.env_int("SNAPSHOT_HOUR_ET", 3)
SNAP_MAX_AGE_H = c.env_float("SNAPSHOT_MAX_AGE_H", 26)
REQUEST_TTL_S = c.env_int("REQUEST_TTL_S", 24 * 3600)
MAINT_WAIT_S = c.env_float("MAINTENANCE_WAIT_S", 60)
PIN_MAX_FAILS = 5
LOCK = threading.RLock()
ADMIN_HEADER = "X-Family-Admin-Channel"
ADMIN_VALUE = "umbrel-app-proxy"


# ---------------------------------------------------------------- small state helpers
def wstate():
    return c.read_json(c.p("control", "watchdog-state.json"), {}) or {}


def save_wstate(s):
    c.write_json(c.p("control", "watchdog-state.json"), s)


def ticket_key():
    path = c.p("control", "ticket.key")
    if not os.path.exists(path):
        c.atomic_write(path, secrets.token_bytes(32), mode=0o600)
        c.log("watchdog", "ticket_key_created")  # never logs the key itself
    with open(path, "rb") as f:
        return f.read()


def make_ticket(req):
    msg = f"{req['id']}|{req['action']}|{req.get('target', 'family-app')}|{int(req['expires'])}".encode()
    return hmac.new(ticket_key(), msg, hashlib.sha256).hexdigest()


def ticket_valid(req):
    t = req.get("ticket") or ""
    return bool(t) and hmac.compare_digest(t, make_ticket(req)) and c.now() < req["expires"] and not req.get("used")


# ---------------------------------------------------------------- snapshots
def snapshot_list():
    out = []
    d = c.p("snapshots")
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for n in names:
        if n.endswith(".json"):
            meta = c.read_json(os.path.join(d, n))
            if meta and meta.get("file"):
                out.append(meta)
    out.sort(key=lambda m: m.get("created", 0), reverse=True)
    return out


def latest_verified():
    for m in snapshot_list():
        if m.get("ok"):
            return m
    return None


def make_snapshot(reason):
    src = c.db_path()
    if not os.path.exists(src):
        return None
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    base = f"family-{stamp}Z-{reason}"
    final = c.p("snapshots", base + ".db")
    tmp = final + ".partial"
    c.ensure_dir(c.p("snapshots"))
    meta = {"file": base + ".db", "created": c.now(), "reason": reason}
    try:
        s = sqlite3.connect(src, timeout=10)
        d = sqlite3.connect(tmp)
        with d:
            s.backup(d)
        d.execute("PRAGMA journal_mode=DELETE")  # make the copy one self-contained file (no -wal/-shm beside it)
        d.close()
        s.close()
        with open(tmp, "rb") as f:
            os.fsync(f.fileno())
        os.replace(tmp, final)
        ok, detail = c.integrity(final, full=True)
        meta.update({"ok": ok, "detail": detail, "sha256": c.sha256_file(final), "size": os.path.getsize(final)})
    except (sqlite3.Error, OSError) as e:
        meta.update({"ok": False, "detail": c.scrub(e)})
    c.write_json(c.p("snapshots", base + ".json"), meta)
    c.log("watchdog", "snapshot", file=meta["file"], ok=meta["ok"], reason=reason)
    c.events_append("snapshot", "Made a checked copy of the family database." if meta["ok"]
                    else "A copy of the family database failed its check. It was kept and marked bad.",
                    ok=meta["ok"], file=meta["file"], reason=reason, kept=c.good_copies())
    return meta


# ---------------------------------------------------------------- incidents and requests
def open_incident(itype, facts):
    with LOCK:
        s = wstate()
        open_map = s.setdefault("open_incidents", {})
        iid = open_map.get(itype)
        path = None
        if iid:
            path = c.p("caretaker", "incidents", iid + ".json")
            inc = c.read_json(path)
            if inc and inc.get("status") == "open":
                inc["facts"] = facts
                inc["last_seen"] = c.now()
                c.write_json(path, inc)
                return inc
        iid = f"{itype}-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}"
        inc = {"id": iid, "type": itype, "status": "open", "opened": c.now(), "last_seen": c.now(),
               "facts": facts, "allowed_actions": menu.allowed_for(itype)}
        c.write_json(c.p("caretaker", "incidents", iid + ".json"), inc)
        open_map[itype] = iid
        save_wstate(s)
        c.log("watchdog", "incident_open", id=iid, type=itype)
        c.events_append("alert", menu.TEMPLATES.get(itype, ("Problem detected.",))[0], incident=iid)
        return inc


def close_incident(itype):
    with LOCK:
        s = wstate()
        iid = s.get("open_incidents", {}).pop(itype, None)
        if not iid:
            return
        path = c.p("caretaker", "incidents", iid + ".json")
        inc = c.read_json(path)
        if inc:
            inc["status"], inc["resolved"] = "resolved", c.now()
            c.write_json(path, inc)
        save_wstate(s)
        c.log("watchdog", "incident_resolved", id=iid, type=itype)
        c.events_append("resolved", f"Resolved: {menu.TEMPLATES.get(itype, ('problem',))[0]}", incident=iid)


def open_incidents():
    out = []
    for itype, iid in (wstate().get("open_incidents") or {}).items():
        inc = c.read_json(c.p("caretaker", "incidents", iid + ".json"))
        if inc:
            out.append(inc)
    return out


def requests_all():
    d = c.p("control", "requests")
    out = []
    try:
        for n in os.listdir(d):
            if n.endswith(".json"):
                r = c.read_json(os.path.join(d, n))
                if r:
                    out.append(r)
    except OSError:
        pass
    out.sort(key=lambda r: r.get("created", 0), reverse=True)
    return out


def save_request(r):
    c.write_json(c.p("control", "requests", r["id"] + ".json"), r)


def create_request(action, incident_id, reason):
    a = menu.ACTIONS[action]
    assert a["level"] == 1, "only level-1 actions use approvals"
    with LOCK:
        for r in requests_all():
            if r["action"] == action and r["status"] in ("pending", "approved", "executing"):
                return r
        rid = f"req-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}-{secrets.token_hex(3)}"
        r = {"id": rid, "action": action, "target": "family-app", "incident": incident_id, "reason": reason,
             "created": c.now(), "expires": c.now() + REQUEST_TTL_S, "status": "pending",
             "card": {k: a.get(k, "") for k in ("title", "what", "affects", "risk", "backup", "undo", "check")}}
        save_request(r)
        c.log("watchdog", "request_created", id=rid, action=action)
        c.events_append("approval", f"Needs your OK: {a['title']}", request=rid)
        return r


def decide(request_id, decision, via):
    with LOCK:
        path = c.p("control", "requests", os.path.basename(str(request_id)) + ".json")
        r = c.read_json(path)
        if not r:
            return 404, {"error": "no-such-request"}
        if r["status"] != "pending":
            return 409, {"error": f"request is {r['status']}"}
        if c.now() >= r["expires"]:
            r["status"] = "expired"
            save_request(r)
            return 409, {"error": "expired"}
        if menu.ACTIONS.get(r["action"], {}).get("level") != 1:
            return 400, {"error": "action-not-approvable"}
        if decision == "approve":
            r.update({"status": "approved", "approved_at": c.now(), "approved_via": via})
            r["ticket"] = make_ticket(r)
            msg = f"Approved: {menu.ACTIONS[r['action']]['title']}"
        else:
            r.update({"status": "declined", "declined_at": c.now(), "declined_via": via})
            msg = f"Not now: {menu.ACTIONS[r['action']]['title']}"
        save_request(r)
        c.log("watchdog", "request_decided", id=r["id"], decision=decision, via=via)
        c.events_append("approval", msg, request=r["id"])
        return 200, {"ok": True, "status": r["status"]}


# ---------------------------------------------------------------- PIN (approval fallback)
def _pin_hash(pin, salt):
    return hashlib.scrypt(pin.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32).hex()


def pin_is_set():
    return bool(c.read_json(c.p("control", "pin.json")))


def set_pin(pin):
    if not (pin.isdigit() and 6 <= len(pin) <= 12):
        return 400, {"error": "PIN must be 6 to 12 digits"}
    salt = secrets.token_bytes(16)
    c.write_json(c.p("control", "pin.json"), {"salt": salt.hex(), "hash": _pin_hash(pin, salt), "set_at": c.now()}, mode=0o600)
    c.write_json(c.p("control", "pin-lockout.json"), {"fails": 0, "locked_until": 0, "locks": 0})
    c.log("watchdog", "pin_set")  # the PIN itself is never logged
    c.events_append("security", "The approval PIN was set or changed (from the Umbrel dashboard).")
    return 200, {"ok": True}


def check_pin(pin):
    with LOCK:
        lk = c.read_json(c.p("control", "pin-lockout.json"), {}) or {"fails": 0, "locked_until": 0, "locks": 0}
        if c.now() < lk.get("locked_until", 0):
            return False, f"Too many wrong PINs. Try again after {c.eastern_str(lk['locked_until'])}."
        rec = c.read_json(c.p("control", "pin.json"))
        if not rec:
            return False, "No approval PIN is set yet. Set it from the Umbrel dashboard (Family app > Open)."
        ok = hmac.compare_digest(_pin_hash(str(pin), bytes.fromhex(rec["salt"])), rec["hash"])
        if ok:
            lk.update({"fails": 0})
        else:
            lk["fails"] = lk.get("fails", 0) + 1
            if lk["fails"] >= PIN_MAX_FAILS:
                lk["locks"] = lk.get("locks", 0) + 1
                lk["locked_until"] = c.now() + min(15 * 60 * (2 ** (lk["locks"] - 1)), 24 * 3600)
                lk["fails"] = 0
                c.events_append("security", "Approval PIN locked after 5 wrong tries.")
        c.write_json(c.p("control", "pin-lockout.json"), lk)
        return ok, "ok" if ok else "Wrong PIN."


# ---------------------------------------------------------------- actions
def request_restart(kind, reason):
    rid = f"rr-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}-{secrets.token_hex(2)}"
    c.write_json(c.p("control", "restart-request.json"), {"id": rid, "kind": kind, "reason": reason, "ts": c.now()})
    c.log("watchdog", "restart_request", id=rid, kind=kind)
    return rid


def get_ready():
    try:
        with urllib.request.urlopen(API_URL + "/api/readyz", timeout=5) as r:
            return json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return json.loads(e.read() or b"{}")
        except ValueError:
            return {"ready": False, "reasons": [f"http-{e.code}"]}
    except Exception:
        return None


def wait_for(pred, timeout):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(1)
    return False


def do_restore(r):
    mid = r["id"]
    c.write_json(c.p("control", "maintenance.json"), {"id": mid, "state": "stop-requested", "ts": c.now()})
    stopped = wait_for(lambda: (c.read_json(c.p("control", "maintenance-ack.json"), {}) or {}).get("id") == mid
                       and (c.read_json(c.p("control", "maintenance-ack.json"), {}) or {}).get("state") == "stopped",
                       MAINT_WAIT_S)
    if not stopped:
        c.write_json(c.p("control", "maintenance.json"), {"id": mid, "state": "resume", "ts": c.now()})
        return False, "The app did not stop in time, so nothing was changed."
    chosen = None
    for m in snapshot_list():
        if not m.get("ok"):
            continue
        f = c.p("snapshots", m["file"])
        if os.path.exists(f) and c.sha256_file(f) == m.get("sha256") and c.integrity(f, full=True)[0]:
            chosen = m
            break
    if not chosen:
        c.write_json(c.p("control", "maintenance.json"), {"id": mid, "state": "resume", "ts": c.now()})
        return False, "No checked snapshot passed its re-check, so nothing was changed."
    src = c.db_path()
    if os.path.exists(src) and c.integrity(src)[0]:
        make_snapshot("pre-restore")
    broken = c.p("db", f"broken-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}Z")
    c.ensure_dir(broken)
    kept = []
    for suffix in ("", "-wal", "-shm"):
        f = src + suffix
        if os.path.exists(f):
            os.rename(f, os.path.join(broken, os.path.basename(f)))  # renamed and kept, never deleted
            kept.append(os.path.basename(f))
    staging = src + ".restoring"
    shutil.copyfile(c.p("snapshots", chosen["file"]), staging)
    with open(staging, "rb") as f:
        os.fsync(f.fileno())
    ok, detail = c.integrity(staging, full=True)
    if not ok:
        # leave everything in place for a human; do not start on a bad file
        return False, f"The copied snapshot failed its check ({detail}). The app stays stopped; the damaged file is kept in {os.path.basename(broken)}."
    os.replace(staging, src)
    c.write_json(os.path.join(broken, "README.json"), {"why": "kept by the Family app caretaker during an approved restore",
                                                        "request": mid, "files": kept, "restored_from": chosen["file"],
                                                        "ts": c.now()})
    c.write_json(c.p("control", "maintenance.json"), {"id": mid, "state": "resume", "ts": c.now()})
    up = wait_for(lambda: (get_ready() or {}).get("ready") is True, MAINT_WAIT_S)
    when = c.eastern_str(chosen["created"])
    if up:
        return True, f"Restored the copy from {when}. The damaged file is kept in db/{os.path.basename(broken)}."
    return False, f"Restored the copy from {when}, but the app has not come back yet. The damaged file is kept in db/{os.path.basename(broken)}."


def execute_approved():
    for r in requests_all():
        if r.get("status") == "executing":
            # interrupted by a restart of the watchdog: never re-run automatically
            r.update({"status": "interrupted", "result": "The watchdog restarted during this action. It was not re-run. Ask again if needed."})
            save_request(r)
            m = c.read_json(c.p("control", "maintenance.json"), {}) or {}
            if m.get("id") == r["id"] and m.get("state") == "stop-requested" and os.path.exists(c.db_path()):
                c.write_json(c.p("control", "maintenance.json"), {"id": r["id"], "state": "resume", "ts": c.now()})
            continue
        if r.get("status") != "approved":
            if r.get("status") == "pending" and c.now() >= r.get("expires", 0):
                r["status"] = "expired"
                save_request(r)
            continue
        if not ticket_valid(r):
            r.update({"status": "rejected", "result": "Ticket check failed (expired, used or altered). Nothing was done."})
            save_request(r)
            c.log("watchdog", "ticket_rejected", id=r["id"])
            continue
        r.update({"status": "executing", "used": True, "started": c.now()})
        save_request(r)
        c.log("watchdog", "execute", id=r["id"], action=r["action"])
        if r["action"] == "RESTORE_LATEST_SNAPSHOT":
            ok, msg = do_restore(r)
        elif r["action"] == "RESTART_APP_EXTRA":
            request_restart("approved", "approved extra restart")
            ok = wait_for(lambda: (get_ready() or {}).get("ready") is True, MAINT_WAIT_S)
            msg = "Restarted the family app." if ok else "Asked for a restart, but the app has not come back yet."
        else:
            ok, msg = False, "Not an approvable action. Nothing was done."
        r.update({"status": "done" if ok else "failed", "finished": c.now(), "result": msg})
        save_request(r)
        c.events_append("action", msg, request=r["id"], ok=ok)


# ---------------------------------------------------------------- the check loop
def check():
    s = wstate()
    sup = c.read_json(c.p("control", "supervisor-state.json"), {}) or {}
    dbh = c.read_json(c.p("control", "db-health.json"), {}) or {}
    ready = get_ready()
    try:
        disk = c.disk_usage(c.p("db"))
    except OSError:
        disk = {"used_pct": None, "free_gb": None, "total_gb": None}
    s = wstate()
    s["last_check"] = c.now()
    s["disk"] = disk
    s["ready"] = ready
    s["supervisor"] = sup
    sup_state = sup.get("state")

    # restart limit
    if sup_state == "gave-up":
        inc = open_incident("restart-limit", {"restarts_last_hour": sup.get("standing_restarts_last_hour"),
                                              "last_reason": c.scrub(sup.get("reason", ""), 80)})
        create_request("RESTART_APP_EXTRA", inc["id"], "automatic restart limit reached")
    else:
        close_incident("restart-limit")

    # database health
    corrupt = (dbh.get("ok") is False) or (ready is not None and "database-corrupt" in (ready.get("reasons") or []))
    if corrupt and sup_state != "maintenance":
        lv = latest_verified()
        inc = open_incident("db-corrupt", {"detail": c.scrub(dbh.get("detail", ""), 80),
                                           "newest_good_copy_age_hours": round((c.now() - lv["created"]) / 3600, 1) if lv else None})
        if lv:
            create_request("RESTORE_LATEST_SNAPSHOT", inc["id"], "database failed its check")
    elif not corrupt and ready and ready.get("ready"):
        close_incident("db-corrupt")

    # app answering?
    s = {**wstate(), **{k: s[k] for k in ("last_check", "disk", "ready", "supervisor")}}
    if sup_state in ("maintenance", "gave-up") or corrupt:
        fails = 0
    elif ready is None or not ready.get("ready"):
        fails = s.get("ready_fails", 0) + 1
    else:
        fails = 0
    s["ready_fails"] = fails
    save_wstate(s)  # save before opening/closing incidents (they update the same file)
    if fails >= DOWN_CHECKS:
        open_incident("app-down", {"failed_checks": fails, "supervisor_state": c.scrub(sup_state or "unknown", 20),
                                   "restarts_last_hour": sup.get("standing_restarts_last_hour"),
                                   "reasons": [c.scrub(x, 60) for x in ((ready or {}).get("reasons") or ["no-answer"])][:3]})
        if fails % DOWN_CHECKS == 0:
            request_restart("standing", "not ready for several checks")  # supervisor enforces 3/hour
    elif fails == 0 and ready and ready.get("ready"):
        close_incident("app-down")

    # disk
    used = disk.get("used_pct")
    if used is not None and used >= DISK_CRIT:
        close_incident("disk-warn")
        open_incident("disk-critical", {"used_pct": used, "free_gb": disk.get("free_gb")})
    elif used is not None and used >= DISK_WARN:
        close_incident("disk-critical")
        open_incident("disk-warn", {"used_pct": used, "free_gb": disk.get("free_gb")})
    else:
        close_incident("disk-warn")
        close_incident("disk-critical")

    # snapshots (standing permission); never when the db is damaged or the disk is critical
    can_snap = os.path.exists(c.db_path()) and not corrupt and not (used is not None and used >= DISK_CRIT) \
        and sup_state != "maintenance"
    et = c.eastern(c.now())
    today = et.strftime("%Y-%m-%d")
    s = wstate()
    if can_snap:
        if not snapshot_list():
            m = make_snapshot("first")
            s["last_snapshot_day"] = today
        elif et.hour >= SNAP_HOUR and s.get("last_snapshot_day") != today:
            m = make_snapshot("nightly")
            s["last_snapshot_day"] = today
        else:
            m = None
        save_wstate(s)
        if m is not None and not m.get("ok"):
            open_incident("snapshot-failed", {"file": c.scrub(m["file"], 80), "detail": c.scrub(m.get("detail"), 80)})
        elif m is not None:
            close_incident("snapshot-failed")
    lv = latest_verified()
    if os.path.exists(c.db_path()) and (lv is None or c.now() - lv["created"] > SNAP_MAX_AGE_H * 3600):
        open_incident("snapshot-stale", {"newest_good_copy_age_hours": round((c.now() - lv["created"]) / 3600, 1) if lv else None})
    else:
        close_incident("snapshot-stale")
    try:   # one tally per check; the status page shows a single "checked everything" line per day
        activity.note_check(not (wstate().get("open_incidents") or {}))
    except Exception as e:
        c.log("watchdog", "tally_error", error=c.scrub(repr(e), 80))


# ---------------------------------------------------------------- status page
def explanation_for(inc):
    """AI explanation if present and valid; otherwise the standard message."""
    e = c.read_json(c.p("caretaker", "explanations", inc["id"] + ".json"))
    allowed = menu.allowed_for(inc["type"])
    if e and e.get("suggested_action") in allowed and isinstance(e.get("summary"), str):
        return {"summary": c.scrub(e["summary"], 600), "cause": c.scrub(e.get("likely_cause", ""), 300),
                "action": e["suggested_action"], "source": f"Explained by the local AI ({c.scrub(e.get('model', ''), 40)})"}
    t = menu.TEMPLATES.get(inc["type"], ("Problem detected.", "", "NO_ACTION"))
    return {"summary": t[0], "cause": t[1], "action": t[2], "source": "Standard message"}


def write_status():
    s = wstate()
    sup = s.get("supervisor") or {}
    ready = s.get("ready") or {}
    disk = s.get("disk") or {}
    incs = open_incidents()
    reqs = requests_all()
    pending = [r for r in reqs if r["status"] == "pending" and c.now() < r["expires"]]
    lv = latest_verified()
    snaps = snapshot_list()
    hb = c.read_json(c.p("caretaker", "explanations", "caretaker-heartbeat.json"), {}) or {}
    daily = None
    try:
        dn = sorted(n for n in os.listdir(c.p("caretaker", "explanations")) if n.startswith("daily-"))
        daily = c.read_json(c.p("caretaker", "explanations", dn[-1])) if dn else None
    except OSError:
        pass

    if any(i["type"] in ("db-corrupt", "restart-limit", "app-down", "disk-critical") for i in incs):
        light, head = "red", "Something is wrong"
    elif incs or pending:
        light, head = "yellow", "Needs attention"
    else:
        light, head = "green", "All good"

    app_state = {"running": "Running", "maintenance": "Paused for an approved repair", "gave-up": "Stopped (restart limit reached)",
                 "stopped": "Stopped"}.get(sup.get("state"), "Unknown")
    if sup.get("state") == "running" and not ready.get("ready"):
        app_state = "Running but not ready"
    E = html.escape
    rows = [
        ("Family app", app_state),
        ("Database", "Damaged (not being written to)" if any(i["type"] == "db-corrupt" for i in incs) else "Healthy"),
        ("Last checked copy", f"{c.eastern_str(lv['created'])} ({len([m for m in snaps if m.get('ok')])} good copies kept)" if lv else "None yet"),
        ("Storage", f"{disk.get('used_pct')}% used, {disk.get('free_gb')} GB free" if disk.get("used_pct") is not None else "Unknown"),
        ("Automatic restarts this hour", f"{sup.get('standing_restarts_last_hour', 0)} of {sup.get('limit_per_hour', 3)}"),
        ("Caretaker AI", f"Last seen {c.eastern_str(hb.get('ts'))} ({E(str(hb.get('state', 'unknown')))})" if hb else "Not running yet"),
        ("Checked", c.eastern_str(s.get("last_check"))),
    ]
    parts = [f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Family app status</title><link rel="stylesheet" href="/status.css"></head>
<body><main><h1 class="light {light}">{E(head)}</h1>
<p class="small">This page refreshes when you pull down. Times are Eastern Time (ET).</p><table>"""]
    for k, v in rows:
        parts.append(f"<tr><th>{E(k)}</th><td>{E(str(v))}</td></tr>")
    parts.append("</table>")
    if pending:
        parts.append("<h2>Needs your OK</h2>")
        for r in pending:
            cd = r["card"]
            parts.append(f"""<section class="card" data-request="{E(r['id'])}"><h3>{E(cd['title'])}</h3>
<p><b>What happens:</b> {E(cd['what'])}</p><p><b>What it affects:</b> {E(cd['affects'])}</p>
<p><b>Risk:</b> {E(cd['risk'])}</p><p><b>Backup:</b> {E(cd['backup'])}</p>
<p><b>How to undo:</b> {E(cd['undo'])}</p><p><b>How we check it worked:</b> {E(cd['check'])}</p>
<p class="small">Asked {E(c.eastern_str(r['created']))}. Expires {E(c.eastern_str(r['expires']))}.</p>
<label>Approval PIN <input type="password" inputmode="numeric" autocomplete="off" class="pin"></label>
<button class="approve">Approve</button> <button class="decline">Not now</button><p class="msg"></p></section>""")
    if incs:
        parts.append("<h2>Problems</h2>")
        for inc in incs:
            ex = explanation_for(inc)
            a = menu.ACTIONS.get(ex["action"], menu.ACTIONS["NO_ACTION"])
            parts.append(f"""<section class="card"><h3>{E(ex['summary'])}</h3><p><b>Likely cause:</b> {E(ex['cause'])}</p>
<p><b>Suggested step:</b> {E(a['title'])}</p><p class="small">{E(ex['source'])}. Since {E(c.eastern_str(inc['opened']))}.</p>""")
            for step in menu.WRITTEN_STEPS.get(ex["action"], []):
                parts.append(f"<p class='step'>• {E(step)}</p>")
            parts.append("</section>")
    done = [r for r in reqs if r["status"] in ("done", "failed", "declined", "expired", "rejected", "interrupted")][:5]
    if done:
        parts.append("<h2>Recent decisions</h2><ul>")
        for r in done:
            parts.append(f"<li>{E(menu.ACTIONS.get(r['action'], {}).get('title', r['action']))}: {E(r['status'])}. {E(r.get('result', ''))}</li>")
        parts.append("</ul>")
    if daily:
        parts.append(f"<h2>Nightly note from the caretaker</h2><p>{E(c.scrub(daily.get('summary', ''), 600))}</p>"
                     f"<p class='small'>{E(c.scrub(daily.get('source', ''), 60))}, {E(c.eastern_str(daily.get('created')))}</p>")
    parts.append("""<h2>What the caretaker did</h2><div id="activity" data-state="loading"><p class="small">Loading\u2026</p></div>""")
    parts.append("<h2>Recent events</h2><ul>")
    for ev in reversed(c.events_tail(15)):
        parts.append(f"<li><span class='small'>{E(c.eastern_str(ev.get('ts')))}</span> {E(str(ev.get('message', '')))}</li>")
    parts.append("""</ul><h2>If the app won't open</h2><ol>
<li>On your phone, open the Tailscale app and make sure it says Connected.</li>
<li>At home, open the Umbrel dashboard (umbrel.local). Is the Family tile there and running?</li>
<li>If you just had a power cut, wait 5 minutes. The app starts by itself.</li>
<li>Still stuck? Send Grok a screenshot of this page and the Umbrel dashboard. Don't delete or reinstall anything.</li>
</ol><script src="/status.js"></script></main></body></html>""")
    c.atomic_write(c.p("status", "index.html"), "".join(parts))
    c.write_json(c.p("status", "state.json"), {"light": light, "headline": head, "updated": c.now(),
                                               "pending_requests": [r["id"] for r in pending],
                                               "open_incidents": [i["type"] for i in incs]})


# ---------------------------------------------------------------- approval HTTP endpoint (internal only)
class Handler(BaseHTTPRequestHandler):
    server_version = "family-watchdog"
    sys_version = ""

    def log_message(self, fmt, *args):
        pass

    def send(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 4096:
            raise ValueError
        return json.loads(self.rfile.read(n) or b"{}")

    def admin(self):
        return self.headers.get(ADMIN_HEADER) == ADMIN_VALUE

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/admin/api/pin-status" and self.admin():
            return self.send(200, {"pin_set": pin_is_set()})
        if path == "/admin/api/activity" and self.admin():
            return self.send(200, {"days": activity.entries()})
        if path == "/admin/api/requests" and self.admin():
            return self.send(200, {"pending": [{"id": r["id"], "card": r["card"], "expires": r["expires"]}
                                               for r in requests_all() if r["status"] == "pending" and c.now() < r["expires"]]})
        return self.send(404, {"error": "not-found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if self.headers.get("X-Requested-With") != "family-app":
            return self.send(403, {"error": "forbidden"})
        try:
            data = self.body()
        except ValueError:
            return self.send(400, {"error": "bad-request"})
        decision = "approve" if data.get("decision") == "approve" else "decline"
        if path == "/status/api/decide":
            ok, why = check_pin(str(data.get("pin", "")))
            if not ok:
                return self.send(403, {"error": why})
            code, out = decide(data.get("request_id"), decision, "pin")
            return self.send(code, out)
        if path == "/admin/api/decide" and self.admin():
            code, out = decide(data.get("request_id"), decision, "umbrel-login")
            return self.send(code, out)
        if path == "/admin/api/set-pin" and self.admin():
            code, out = set_pin(str(data.get("pin", "")))
            return self.send(code, out)
        return self.send(404, {"error": "not-found"})


def serve():
    srv = ThreadingHTTPServer((os.environ.get("WATCHDOG_BIND", "127.0.0.1"), c.env_int("WATCHDOG_PORT", 8081)), Handler)
    srv.daemon_threads = True
    srv.serve_forever()


def main():
    for d in ("snapshots", "status", "control/requests", "caretaker/incidents", "caretaker/explanations", "logs", "db"):
        c.ensure_dir(c.p(d))
    ticket_key()
    threading.Thread(target=serve, daemon=True).start()
    c.log("watchdog", "start", version=c.VERSION, api=API_URL)
    c.events_append("start", "Caretaker watchdog started.")
    detached = 0
    while True:
        if os.environ.get("CHECK_NETWORK", "1") == "1":
            detached = 0 if c.network_attached() else detached + 1
            if detached >= 3:
                c.log("watchdog", "network_detached_exit")
                os._exit(1)  # Docker restarts the watchdog into the web container's current network
        try:
            with LOCK:
                check()
            execute_approved()  # may wait up to a minute or two; approvals stay responsive
            with LOCK:
                write_status()
        except Exception as e:  # never die on one bad loop; log and continue
            c.log("watchdog", "loop_error", error=c.scrub(repr(e), 200))
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
