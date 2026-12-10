"""Stand-in Family app backend (Phase 1).

A tiny "family board" so the safety net has real data to protect. Data lives in SQLite in app data.
The real app (chat, lists, calendar, reminders) replaces the board in Phase 2 on the same foundation.

Endpoints (all under /api):
  GET  /api/healthz   liveness: process answers and its database lock is not stuck
  GET  /api/readyz    readiness: database passes its check and accepts a write; disk space
  GET  /api/version
  GET  /api/board     last 50 notes
  POST /api/board     {"id": optional client id, "author": "...", "body": "..."} (retry-safe)
  Drills (only when DRILLS_ENABLED=1, used on the test copy): POST /api/drill/crash, /api/drill/hang
"""
import json
import os
import sqlite3
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import common as c

PORT = c.env_int("API_PORT", 8080)
BIND = os.environ.get("API_BIND", "127.0.0.1")  # loopback: only nginx (same network namespace) can reach it
DRILLS = os.environ.get("DRILLS_ENABLED", "0") == "1"
DB_LOCK = threading.Lock()
STATE = {"conn": None, "degraded": False, "detail": "", "started": c.now()}

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS board (id TEXT PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), ts REAL NOT NULL);
"""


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
        conn.executescript(SCHEMA)
        conn.execute("INSERT OR IGNORE INTO meta (k, v) VALUES ('created', ?)", (c.iso(),))
        conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('app_version', ?)", (c.VERSION,))
        conn.commit()
        STATE["conn"] = conn
        record_db_health(True, "ok")
        c.log("api", "db_open", path=path)
    except sqlite3.DatabaseError as e:
        STATE["degraded"], STATE["detail"] = True, c.scrub(e)
        record_db_health(False, STATE["detail"])
        c.log("api", "db_open_failed", detail=STATE["detail"])


def disk_flags():
    try:
        d = c.disk_usage(c.p("db"))
    except OSError:
        return {"used_pct": None, "uploads_paused": False}
    d["uploads_paused"] = d["used_pct"] >= c.env_float("DISK_CRIT_PCT", 90)
    return d


class Handler(BaseHTTPRequestHandler):
    server_version = "family-api"
    sys_version = ""

    def log_message(self, fmt, *args):  # quiet; nginx keeps access logs
        pass

    def send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit=8192):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("too large")
        raw = self.rfile.read(n) if n else b"{}"
        return json.loads(raw or b"{}")

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/healthz":
            if not DB_LOCK.acquire(timeout=2):
                return self.send(503, {"live": False, "reason": "lock-stuck"})
            try:
                if STATE["conn"] is not None:
                    STATE["conn"].execute("SELECT 1").fetchone()
            finally:
                DB_LOCK.release()
            return self.send(200, {"live": True, "db": "corrupt" if STATE["degraded"] else "ok"})
        if path == "/api/readyz":
            reasons = []
            if STATE["degraded"]:
                reasons.append("database-corrupt")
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
            return self.send(200 if not reasons else 503, {"ready": not reasons, "reasons": reasons, "disk": d,
                                                          "version": c.VERSION, "uptime_s": int(c.now() - STATE["started"])})
        if path == "/api/version":
            return self.send(200, {"version": c.VERSION})
        if path == "/api/board":
            if STATE["degraded"]:
                return self.send(503, {"error": "database-unavailable"})
            with DB_LOCK:
                rows = STATE["conn"].execute(
                    "SELECT id, author, body, created FROM board ORDER BY created DESC LIMIT 50").fetchall()
            return self.send(200, {"notes": [{"id": r[0], "author": r[1], "body": r[2], "created": r[3]} for r in rows]})
        return self.send(404, {"error": "not-found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/board":
            if STATE["degraded"]:
                return self.send(503, {"error": "database-unavailable"})
            try:
                data = self.read_body()
            except ValueError:
                return self.send(400, {"error": "bad-request"})
            author = str(data.get("author", "")).strip()[:40]
            body = str(data.get("body", "")).strip()[:1000]
            nid = str(data.get("id") or uuid.uuid4())[:64]
            if not author or not body:
                return self.send(400, {"error": "author-and-body-required"})
            with DB_LOCK:
                STATE["conn"].execute("INSERT OR IGNORE INTO board (id, author, body, created) VALUES (?, ?, ?, ?)",
                                      (nid, author, body, c.now()))
                STATE["conn"].commit()
            return self.send(200, {"ok": True, "id": nid})
        if DRILLS and path == "/api/drill/crash":
            c.log("api", "drill_crash")
            os._exit(3)
        if DRILLS and path == "/api/drill/hang":
            c.log("api", "drill_hang")

            def hang():
                DB_LOCK.acquire()
                while True:
                    time.sleep(3600)
            threading.Thread(target=hang, daemon=True).start()
            return self.send(200, {"ok": True, "drill": "hang"})
        return self.send(404, {"error": "not-found"})


def main():
    open_db()
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.daemon_threads = True
    c.log("api", "listening", port=PORT, version=c.VERSION, drills=DRILLS)
    srv.serve_forever()


if __name__ == "__main__":
    main()
