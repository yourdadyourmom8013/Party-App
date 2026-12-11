"""Database layer for the Family app: opening, safety checks and schema migrations.

Migration rules (Phase 2 and later):
- Before ANY schema change: make a snapshot of the current database with SQLite's backup API, verify it
  (integrity_check + sha256), and record it. If the snapshot fails, the migration does NOT run.
- Migrations only ADD tables/columns/indexes. Nothing is dropped, renamed or deleted. The Phase 1
  "board" table stays in the file untouched (retired, no longer served).
- Each migration runs in one transaction and is recorded in the `migrations` table.
- After a successful migration, a second verified snapshot is taken ("post-migration").
"""
import os
import sqlite3
import time

import common as c

V1_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS board (id TEXT PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY CHECK (id = 1), ts REAL NOT NULL);
"""

MIGRATIONS = {
    2: """
CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY, applied REAL NOT NULL, snapshot TEXT);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  created REAL NOT NULL, disabled INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS signin_codes (
  code_hash TEXT PRIMARY KEY, user_id TEXT, new_name TEXT, new_role TEXT, created REAL NOT NULL,
  created_by TEXT NOT NULL, expires REAL NOT NULL, used_at REAL, used_session TEXT);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created REAL NOT NULL, last_seen REAL NOT NULL,
  cookie_set REAL NOT NULL, device TEXT, revoked_at REAL);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER, height INTEGER,
  user_id TEXT NOT NULL, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', image_id TEXT, created REAL NOT NULL);
CREATE TABLE IF NOT EXISTS grocery (
  id TEXT PRIMARY KEY, text TEXT NOT NULL, added_by TEXT NOT NULL, created REAL NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0, checked_by TEXT, checked_at REAL, archived_at REAL, updated REAL NOT NULL);
CREATE INDEX IF NOT EXISTS grocery_active ON grocery (archived_at, checked);
""",
    3: """
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', day TEXT NOT NULL,
  start_time TEXT, end_time TEXT, for_user TEXT, created_by TEXT NOT NULL, created REAL NOT NULL,
  updated REAL NOT NULL, deleted_at REAL);
CREATE INDEX IF NOT EXISTS events_day ON events (day, deleted_at);
CREATE TABLE IF NOT EXISTS reminders (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', due_day TEXT NOT NULL, due_time TEXT,
  due_ts REAL NOT NULL, scope TEXT NOT NULL CHECK (scope IN ('personal', 'family')), assignee TEXT,
  created_by TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL, done_at REAL, done_by TEXT,
  notified_at REAL, deleted_at REAL);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders (done_at, deleted_at, due_ts);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, session_hash TEXT, endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL, auth TEXT NOT NULL, device TEXT, created REAL NOT NULL, updated REAL NOT NULL,
  last_ok REAL, failures INTEGER NOT NULL DEFAULT 0, disabled_at REAL);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs (user_id, disabled_at);
CREATE TABLE IF NOT EXISTS notify_prefs (
  user_id TEXT PRIMARY KEY, chat INTEGER NOT NULL DEFAULT 1, calendar INTEGER NOT NULL DEFAULT 1,
  reminders INTEGER NOT NULL DEFAULT 1, preview INTEGER NOT NULL DEFAULT 0,
  updated REAL NOT NULL);
""",
}
LATEST = max(MIGRATIONS)


def schema_version(conn):
    try:
        row = conn.execute("SELECT v FROM meta WHERE k = 'schema_version'").fetchone()
        return int(row[0]) if row else 1
    except sqlite3.Error:
        return 1


def snapshot(conn_path, reason):
    """Verified snapshot in the watchdog's format (data/snapshots/<name>.db + .json). Returns meta or None."""
    snapdir = c.p("snapshots")
    if not os.path.isdir(snapdir):
        return None
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    base = f"family-{stamp}Z-{reason}"
    final = os.path.join(snapdir, base + ".db")
    tmp = final + ".partial"
    meta = {"file": base + ".db", "created": c.now(), "reason": reason}
    try:
        s = sqlite3.connect(conn_path, timeout=10)
        d = sqlite3.connect(tmp)
        with d:
            s.backup(d)
        d.execute("PRAGMA journal_mode=DELETE")
        d.close()
        s.close()
        with open(tmp, "rb") as f:
            os.fsync(f.fileno())
        os.replace(tmp, final)
        ok, detail = c.integrity(final, full=True)
        meta.update({"ok": ok, "detail": detail, "sha256": c.sha256_file(final), "size": os.path.getsize(final)})
    except (sqlite3.Error, OSError) as e:
        meta.update({"ok": False, "detail": c.scrub(e)})
    try:
        c.write_json(os.path.join(snapdir, base + ".json"), meta)
    except OSError as e:  # can't even record it: treat as failed (a copy nobody can find is not a safe copy)
        meta.update({"ok": False, "detail": c.scrub(e)})
    c.log("api", "snapshot", file=meta["file"], ok=meta["ok"], reason=reason)
    c.events_append("snapshot", ("Made a checked copy of the family database" if meta["ok"]
                                 else "A copy of the family database failed its check (kept, marked bad)") + f" ({reason}).",
                    ok=meta["ok"], file=meta["file"])
    return meta


class MigrationBlocked(Exception):
    pass


def migrate(conn, path):
    """Bring the database to LATEST. Returns list of applied versions. Raises MigrationBlocked if the
    pre-migration snapshot could not be made and verified (then nothing is changed).
    A brand-new, empty database (first install) is simply created at the latest layout."""
    fresh = conn.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0] == 0
    conn.executescript(V1_SCHEMA)
    conn.commit()
    current = schema_version(conn)
    applied = []
    if current >= LATEST:
        return applied
    if fresh:
        snap = {"file": "none (new database)"}
    else:
        snap = snapshot(path, f"pre-migration-v{current}-to-v{LATEST}")
        if not snap or not snap.get("ok"):
            raise MigrationBlocked("pre-migration snapshot failed: " + (snap or {}).get("detail", "snapshots folder missing"))
    for v in range(current + 1, LATEST + 1):
        try:
            conn.execute("BEGIN IMMEDIATE")
            for stmt in [s.strip() for s in MIGRATIONS[v].split(";") if s.strip()]:
                conn.execute(stmt)
            conn.execute("INSERT OR REPLACE INTO migrations (version, applied, snapshot) VALUES (?, ?, ?)",
                         (v, c.now(), snap["file"]))
            conn.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('schema_version', ?)", (str(v),))
            conn.execute("COMMIT")
        except sqlite3.Error:
            conn.execute("ROLLBACK")
            raise
        applied.append(v)
        c.log("api", "migrated", to=v, snapshot=snap["file"])
        if not fresh:
            c.events_append("migration", f"Updated the family database to version {v}. A checked copy was saved first.")
    if not fresh:
        snapshot(path, f"post-migration-v{LATEST}")
    return applied
