"""Supervisor: first process in the api container. Keeps the api running WITHOUT Docker socket access.

- Starts api.py as a child process.
- If the child crashes, or stops answering /api/healthz 3 times in a row, it restarts the child.
- The watchdog can ask for a restart by writing control/restart-request.json (it never needs Docker powers).
- Standing permission: at most RESTART_LIMIT_PER_HOUR (3) automatic restarts per hour. After that it stops
  and waits; only an approved request (kind "approved") may restart past the limit.
- Maintenance: when the watchdog has an approved restore, control/maintenance.json says "stop-requested";
  the supervisor stops the child, confirms in control/maintenance-ack.json, and waits for "resume".
- Every restart is appended to control/restarts.jsonl (never deleted).
"""
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request

import common as c

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = c.env_int("API_PORT", 8080)
LIMIT = c.env_int("RESTART_LIMIT_PER_HOUR", 3)
POLL = c.env_float("SUPERVISOR_POLL_S", 2)
HEALTH_EVERY = c.env_float("SUPERVISOR_HEALTH_EVERY_S", 10)
HEALTH_FAILS = c.env_int("SUPERVISOR_HEALTH_FAILS", 3)

child = None
stopping = False


def start_child():
    global child
    child = subprocess.Popen([os.environ.get("PYTHON_BIN", sys.executable), os.path.join(HERE, "api.py")])
    c.log("supervisor", "child_started", pid=child.pid)


def stop_child(timeout=10):
    global child
    if child is None or child.poll() is not None:
        child = None
        return
    child.terminate()
    try:
        child.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait(timeout=5)
    child = None


def restarts_last_hour(kind=None):
    cutoff = c.now() - 3600
    n = 0
    try:
        with open(c.p("control", "restarts.jsonl"), encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("ts", 0) >= cutoff and r.get("kind") == "standing" and (kind is None or r.get("kind") == kind):
                    n += 1
    except OSError:
        pass
    return n


def record_restart(reason, kind):
    c.ensure_dir(c.p("control"))
    with open(c.p("control", "restarts.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps({"ts": c.now(), "reason": reason, "kind": kind}) + "\n")
    c.events_append("restart", f"Family app restarted ({reason}).", restart_kind=kind, reason=c.scrub(reason, 80))


def healthy():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/healthz", timeout=5) as r:
            return r.status == 200
    except Exception:
        return False


def write_state(state, **extra):
    s = {"state": state, "updated": c.now(), "child_pid": child.pid if child and child.poll() is None else None,
         "standing_restarts_last_hour": restarts_last_hour(), "limit_per_hour": LIMIT}
    s.update(extra)
    c.write_json(c.p("control", "supervisor-state.json"), s)


def try_restart(reason, kind="standing"):
    """Returns True if restarted."""
    if kind == "standing" and restarts_last_hour() >= LIMIT:
        c.log("supervisor", "restart_limit_reached", reason=reason)
        stop_child()
        write_state("gave-up", reason=reason, gave_up_at=c.now())
        return False
    stop_child()
    record_restart(reason, kind)
    start_child()
    return True


def on_term(signum, frame):
    global stopping
    stopping = True


def main():
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    c.ensure_dir(c.p("control"))
    ack = c.read_json(c.p("control", "restart-ack.json"), {}) or {}
    last_req = ack.get("last_id")
    maint = c.read_json(c.p("control", "maintenance.json"), {}) or {}
    in_maint = maint.get("state") == "stop-requested"
    gave_up = False
    if not in_maint:
        start_child()
    fails, last_health = 0, time.monotonic()
    detached = 0
    write_state("maintenance" if in_maint else "running")
    while not stopping:
        time.sleep(POLL)
        # 1) maintenance requests from the watchdog (only for approved actions)
        maint = c.read_json(c.p("control", "maintenance.json"), {}) or {}
        mack = c.read_json(c.p("control", "maintenance-ack.json"), {}) or {}
        if maint.get("state") == "stop-requested":
            if mack.get("id") != maint.get("id") or mack.get("state") != "stopped":
                stop_child()
                c.write_json(c.p("control", "maintenance-ack.json"), {"id": maint.get("id"), "state": "stopped", "ts": c.now()})
                c.log("supervisor", "maintenance_stopped", id=maint.get("id"))
            in_maint = True
            write_state("maintenance", maintenance_id=maint.get("id"))
            continue
        if in_maint and maint.get("state") == "resume":
            in_maint, gave_up = False, False
            start_child()
            c.write_json(c.p("control", "maintenance-ack.json"), {"id": maint.get("id"), "state": "resumed", "ts": c.now()})
            c.log("supervisor", "maintenance_resumed", id=maint.get("id"))
            fails, last_health = 0, time.monotonic()
        # 2) restart requests from the watchdog
        req = c.read_json(c.p("control", "restart-request.json"), {}) or {}
        if req.get("id") and req.get("id") != last_req:
            last_req = req["id"]
            c.write_json(c.p("control", "restart-ack.json"), {"last_id": last_req, "ts": c.now()})
            kind = "approved" if req.get("kind") == "approved" else "standing"
            c.log("supervisor", "restart_requested", id=last_req, kind=kind, reason=req.get("reason"))
            if try_restart("watchdog: " + c.scrub(req.get("reason", "request"), 60), kind):
                gave_up = False
            else:
                gave_up = True
            fails, last_health = 0, time.monotonic()
            continue
        if gave_up:
            write_state("gave-up")
            continue
        # 3) crash
        if child is not None and child.poll() is not None:
            code = child.returncode
            c.log("supervisor", "child_exited", code=code)
            gave_up = not try_restart(f"crashed (exit code {code})")
            fails, last_health = 0, time.monotonic()
            continue
        # 4) network detached (web container restarted alone): exit so Docker restarts us into its new network
        if os.environ.get("CHECK_NETWORK", "1") == "1":
            detached = 0 if c.network_attached() else detached + 1
            if detached >= 3:
                if restarts_last_hour() >= LIMIT:
                    write_state("gave-up", reason="network detached")
                    gave_up = True
                    continue
                record_restart("network detached from web; container restart", "standing")
                stop_child()
                write_state("restarting-container")
                sys.exit(1)
        # 5) hang
        if time.monotonic() - last_health >= HEALTH_EVERY:
            last_health = time.monotonic()
            if healthy():
                fails = 0
            else:
                fails += 1
                c.log("supervisor", "health_failed", count=fails)
                if fails >= HEALTH_FAILS:
                    gave_up = not try_restart("stopped answering (hung)")
                    fails = 0
        write_state("running")
    stop_child()
    write_state("stopped")
    c.log("supervisor", "exit")


if __name__ == "__main__":
    main()
