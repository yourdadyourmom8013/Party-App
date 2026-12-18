"""Keeps the Live TV Helper running without any Docker powers (same idea as the Family app's supervisor).

Starts server.py, checks /api/healthz every 30 seconds, and restarts it if it stops or stops answering
3 times in a row, at most RESTART_LIMIT_PER_HOUR times an hour. After that it waits for the hour to pass
instead of looping. It can only restart its own program: no updates, no Umbrel changes, no deletions."""
import json, os, signal, subprocess, sys, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("LTV_DATA", "/data")
PORT = os.environ.get("API_PORT", "8080")
LIMIT = int(os.environ.get("RESTART_LIMIT_PER_HOUR", "3"))
CHECK_S = float(os.environ.get("SUPERVISOR_CHECK_S", "30"))
STATE_FILE = os.path.join(DATA, "logs", "supervisor-state.json")
# Test harness only (never set in docker-compose.yml): how to start Python on a box without the container.
PY_CMD = json.loads(os.environ["LTV_TEST_PYTHON_CMD"]) if os.environ.get("LTV_TEST_PYTHON_CMD") else [sys.executable]
state = {"restarts": [], "gave_up": False, "started": time.time()}
child = None
stopping = False


def save():
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f)
        os.replace(tmp, STATE_FILE)
    except OSError:
        pass


def log(event, **kw):
    print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "event": event, **kw}), flush=True)


def start():
    global child
    child = subprocess.Popen(PY_CMD + [os.path.join(HERE, "server.py")])
    log("started", pid=child.pid)


def stop_child():
    if child and child.poll() is None:
        child.terminate()
        try:
            child.wait(15)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(5)


def healthy():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/api/healthz", timeout=5) as r:
            return r.status == 200
    except Exception:
        return False


def on_term(*_):
    global stopping
    stopping = True
    stop_child()
    sys.exit(0)


def main():
    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    start()
    save()
    fails = 0
    time.sleep(min(CHECK_S, 10))
    while not stopping:
        dead = child.poll() is not None
        if not dead:
            fails = 0 if healthy() else fails + 1
        if dead or fails >= 3:
            now = time.time()
            state["restarts"] = [t for t in state["restarts"] if now - t < 3600]
            if len(state["restarts"]) >= LIMIT:
                if not state["gave_up"]:
                    log("restart_limit_reached", limit=LIMIT)
                state["gave_up"] = True
                save()
                time.sleep(CHECK_S)
                continue
            log("restarting", reason="stopped" if dead else "not answering")
            stop_child()
            state["restarts"].append(now)
            state["gave_up"] = False
            save()
            start()
            fails = 0
        time.sleep(CHECK_S)


if __name__ == "__main__":
    main()
