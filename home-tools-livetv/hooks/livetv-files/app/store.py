"""Justin's own small database (user.db): favorites, the refresh choice, the optional phone PIN, the health
history and what the caretaker did. Holds NO provider details (those are in data/secret/provider.json).

Safety: before any change to the database layout, a checked copy is saved in data/snapshots. A checked copy is
also made once a night (about 3 AM ET). Snapshots are tiny and are never deleted by the app."""
import hashlib, hmac, json, os, secrets, sqlite3, threading, time

import common as c

SCHEMA_VERSION = 1
_lock = threading.RLock()
MIGRATIONS = {
    1: [
        "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)",
        "CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT)",
        "CREATE TABLE IF NOT EXISTS favorites (key TEXT PRIMARY KEY, name TEXT NOT NULL, chno TEXT, added REAL NOT NULL)",
        "CREATE TABLE IF NOT EXISTS sessions (h TEXT PRIMARY KEY, created REAL NOT NULL, expires REAL NOT NULL)",
        "CREATE TABLE IF NOT EXISTS health (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, overall TEXT NOT NULL, body TEXT NOT NULL)",
        "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL)",
        "CREATE INDEX IF NOT EXISTS health_ts ON health(ts)",
        "CREATE INDEX IF NOT EXISTS events_ts ON events(ts)",
    ],
}
HEALTH_KEEP = 500
EVENTS_KEEP = 1000
SESSION_DAYS = 180


def db_path():
    return c.path("db", "user.db")


def connect():
    conn = sqlite3.connect(db_path(), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=FULL")
    return conn


def snapshot(reason):
    """Checked copy of user.db -> data/snapshots/user-<time>-<reason>.db. Returns the file name or None."""
    src = db_path()
    if not os.path.exists(src):
        return None
    d = c.path("snapshots")
    os.makedirs(d, exist_ok=True)
    name = f"user-{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}-{reason}.db"
    dst = os.path.join(d, name)
    tmp = dst + ".part"
    with _lock:
        s = sqlite3.connect(src, timeout=10)
        t = sqlite3.connect(tmp)
        try:
            s.backup(t)
        finally:
            s.close()
            t.close()
    chk = sqlite3.connect(tmp)
    try:
        okv = chk.execute("PRAGMA integrity_check").fetchone()[0]
    finally:
        chk.close()
    if okv != "ok":
        os.replace(tmp, dst + ".bad")
        c.log("snapshot_failed_check", reason=reason)
        return None
    os.replace(tmp, dst)
    os.chmod(dst, 0o600)
    return name


def init():
    os.makedirs(c.path("db"), exist_ok=True)
    existed = os.path.exists(db_path())
    with _lock:
        conn = connect()
        try:
            cur = 0
            if existed:
                try:
                    row = conn.execute("SELECT v FROM meta WHERE k='schema'").fetchone()
                    cur = int(row[0]) if row else 0
                except sqlite3.Error:
                    cur = 0
            if cur > SCHEMA_VERSION:
                raise SystemExit("user.db is newer than this app version; refusing to touch it")
            if cur < SCHEMA_VERSION:
                if existed and cur > 0:
                    conn.close()
                    if not snapshot(f"pre-migration-v{cur}-to-v{SCHEMA_VERSION}"):
                        raise SystemExit("could not make a checked copy before updating the database; stopping")
                    conn = connect()
                for v in range(cur + 1, SCHEMA_VERSION + 1):
                    with conn:
                        for sql in MIGRATIONS[v]:
                            conn.execute(sql)
                        conn.execute("INSERT OR REPLACE INTO meta(k, v) VALUES ('schema', ?)", (str(v),))
                c.log("db_schema", version=SCHEMA_VERSION)
            if get_setting("session_key", conn=conn) is None:
                set_setting("session_key", secrets.token_hex(32), conn=conn)
        finally:
            conn.close()


def get_setting(k, default=None, conn=None):
    own = conn is None
    conn = conn or connect()
    try:
        row = conn.execute("SELECT v FROM settings WHERE k=?", (k,)).fetchone()
        return row[0] if row else default
    finally:
        if own:
            conn.close()


def set_setting(k, v, conn=None):
    own = conn is None
    conn = conn or connect()
    try:
        with conn:
            if v is None:
                conn.execute("DELETE FROM settings WHERE k=?", (k,))
            else:
                conn.execute("INSERT OR REPLACE INTO settings(k, v) VALUES (?, ?)", (k, str(v)))
    finally:
        if own:
            conn.close()


def refresh_hours():
    try:
        h = int(get_setting("refresh_hours", "12"))
    except ValueError:
        h = 12
    return h if h in (6, 12, 24) else 12


# ---------- favorites ----------
def favorites():
    conn = connect()
    try:
        return [dict(r) for r in conn.execute("SELECT key, name, chno, added FROM favorites ORDER BY added")]
    finally:
        conn.close()


def favorite_keys():
    return {f["key"] for f in favorites()}


def set_favorite(key, on, name="", chno=""):
    conn = connect()
    try:
        with conn:
            if on:
                n = conn.execute("SELECT COUNT(*) FROM favorites").fetchone()[0]
                if n >= 500:
                    raise ValueError("too-many")
                conn.execute("INSERT OR IGNORE INTO favorites(key, name, chno, added) VALUES (?,?,?,?)",
                             (key, name[:120], chno[:10], c.now()))
            else:
                conn.execute("DELETE FROM favorites WHERE key=?", (key,))
    finally:
        conn.close()


# ---------- phone PIN (optional) ----------
def _pin_hash(pin, salt):
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), 200000).hex()


def pin_set():
    return bool(get_setting("pin_hash"))


def set_pin(pin):
    conn = connect()
    try:
        with conn:
            if pin is None:
                conn.execute("DELETE FROM settings WHERE k IN ('pin_hash','pin_salt')")
            else:
                salt = secrets.token_hex(16)
                set_setting("pin_salt", salt, conn=conn)
                set_setting("pin_hash", _pin_hash(pin, salt), conn=conn)
            conn.execute("DELETE FROM sessions")  # a new or removed PIN signs every phone out
    finally:
        conn.close()


def check_pin(pin):
    h, salt = get_setting("pin_hash"), get_setting("pin_salt")
    if not h or not salt:
        return False
    return hmac.compare_digest(h, _pin_hash(pin, salt))


def new_session():
    tok = secrets.token_urlsafe(32)
    h = hashlib.sha256(tok.encode()).hexdigest()
    conn = connect()
    try:
        with conn:
            conn.execute("DELETE FROM sessions WHERE expires < ?", (c.now(),))
            conn.execute("INSERT INTO sessions(h, created, expires) VALUES (?,?,?)", (h, c.now(), c.now() + SESSION_DAYS * 86400))
    finally:
        conn.close()
    return tok


def session_ok(tok):
    if not tok or len(tok) > 100:
        return False
    h = hashlib.sha256(tok.encode()).hexdigest()
    conn = connect()
    try:
        row = conn.execute("SELECT expires FROM sessions WHERE h=?", (h,)).fetchone()
        return bool(row and row[0] > c.now())
    finally:
        conn.close()


# ---------- health history and caretaker notes ----------
def add_health(overall, body):
    conn = connect()
    try:
        with conn:
            conn.execute("INSERT INTO health(ts, overall, body) VALUES (?,?,?)", (c.now(), overall, json.dumps(body)))
            # keep the most recent 500 checks (this is the app's own check history, not Justin's data)
            conn.execute("DELETE FROM health WHERE id <= (SELECT MAX(id) FROM health) - ?", (HEALTH_KEEP,))
    finally:
        conn.close()


def health_history(n=20):
    conn = connect()
    try:
        return [{"ts": r["ts"], "overall": r["overall"], "checks": json.loads(r["body"])}
                for r in conn.execute("SELECT ts, overall, body FROM health ORDER BY id DESC LIMIT ?", (n,))]
    finally:
        conn.close()


def add_event(kind, text):
    import redact
    conn = connect()
    try:
        with conn:
            conn.execute("INSERT INTO events(ts, kind, text) VALUES (?,?,?)", (c.now(), kind[:30], redact.scrub(text, 300)))
            conn.execute("DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - ?", (EVENTS_KEEP,))
    finally:
        conn.close()


def events(n=30):
    conn = connect()
    try:
        return [dict(r) for r in conn.execute("SELECT ts, kind, text FROM events ORDER BY id DESC LIMIT ?", (n,))]
    finally:
        conn.close()


def quick_check():
    conn = connect()
    try:
        return conn.execute("PRAGMA quick_check").fetchone()[0] == "ok"
    finally:
        conn.close()


def last_snapshot():
    d = c.path("snapshots")
    try:
        files = [f for f in os.listdir(d) if f.startswith("user-") and f.endswith(".db")]
    except OSError:
        return None
    if not files:
        return None
    newest = max(files, key=lambda f: os.path.getmtime(os.path.join(d, f)))
    return {"name": newest, "ts": os.path.getmtime(os.path.join(d, newest)), "count": len(files)}
