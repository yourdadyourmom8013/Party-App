"""Builds the local guide database (guide.db) from the playlist and the TV guide.

guide.db is a rebuildable copy of the provider's channel list and schedule. Each refresh builds a NEW file
(guide-new.db), checks it, then swaps it in with one atomic rename, so the app never sees a half-built guide.
If the playlist can't be fetched, the old guide stays. If only the TV guide fails, the new channel list keeps the
programmes from the old guide."""
import os, sqlite3, threading, time

import classify
import common as c
import fetcher
import m3u
import provider
import redact
import xmltv

_lock = threading.Lock()
MAX_M3U = c.env_int("MAX_M3U_MB", 60) * 1024 * 1024
MAX_XMLTV = c.env_int("MAX_XMLTV_MB", 250) * 1024 * 1024
STATE = {"running": False, "started": None, "step": ""}

SCHEMA = [
    "CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)",
    "CREATE TABLE channels (key TEXT PRIMARY KEY, name TEXT, name_n TEXT, grp TEXT, grp_n TEXT, chno TEXT, chno_i REAL, epg TEXT, cat TEXT, ord INTEGER)",
    "CREATE TABLE programs (id INTEGER PRIMARY KEY, epg TEXT, start INTEGER, stop INTEGER, title TEXT, sub TEXT, descr TEXT, cats TEXT, cat TEXT, hay TEXT, title_n TEXT)",
]
INDEXES = [
    "CREATE INDEX ch_epg ON channels(epg)",
    "CREATE INDEX ch_cat ON channels(cat)",
    "CREATE INDEX pr_epg_start ON programs(epg, start)",
    "CREATE INDEX pr_stop ON programs(stop)",
    "CREATE INDEX pr_start ON programs(start)",
]


def path():
    return c.path("db", "guide.db")


def connect():
    p = path()
    if not os.path.exists(p):
        return None
    conn = sqlite3.connect("file:" + p + "?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def meta():
    conn = connect()
    if conn is None:
        return {}
    try:
        return {r[0]: r[1] for r in conn.execute("SELECT k, v FROM meta")}
    except sqlite3.Error:
        return {}
    finally:
        conn.close()


def _match_epg(chans, xch):
    """tvg-id first (ignoring case), then the channel's name against the guide's display names."""
    by_id = {k.lower(): k for k in xch}
    by_name = {}
    for k, names in xch.items():
        for n in names:
            by_name.setdefault(classify.norm(n), k)
    out = {}
    for ch in chans:
        e = by_id.get(ch["tvg_id"].lower()) if ch["tvg_id"] else None
        if not e:
            e = by_name.get(classify.norm(ch["tvg_name"])) or by_name.get(classify.norm(ch["name"]))
        if not e and ch["tvg_id"]:
            e = ch["tvg_id"]  # some guides only have programmes, no <channel> list
        out[ch["key"]] = e or ""
    return out


def _build(chans, progs, xch, mstats, xstats, guide_ok, old):
    newp = c.path("db", "guide-new.db")
    for p in (newp, newp + "-journal"):
        if os.path.exists(p):
            os.remove(p)
    conn = sqlite3.connect("file:" + newp, uri=True)
    try:
        conn.execute("PRAGMA journal_mode=OFF")
        conn.execute("PRAGMA synchronous=OFF")
        for s in SCHEMA:
            conn.execute(s)
        epg = _match_epg(chans, xch) if xch is not None else {}
        rows = []
        for i, ch in enumerate(chans):
            e = epg.get(ch["key"], ch["tvg_id"]) if xch is not None else ch["tvg_id"]
            try:
                chi = float(ch["chno"]) if ch["chno"] else None
            except ValueError:
                chi = None
            rows.append((ch["key"], ch["name"], classify.norm(ch["name"] + " " + ch["tvg_name"]), ch["group"],
                         classify.norm(ch["group"]), ch["chno"], chi, e, ch["cat"], i))
        conn.executemany("INSERT INTO channels VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
        if isinstance(progs, str):
            # programmes were streamed into a staging file during the download (keeps memory low)
            conn.execute("ATTACH DATABASE ? AS stage", ("file:" + progs + "?mode=ro",))
            conn.execute("INSERT INTO programs(epg, start, stop, title, sub, descr, cats, cat, hay, title_n) "
                         "SELECT epg, start, stop, title, sub, descr, cats, cat, hay, title_n FROM stage.programs "
                         "WHERE epg IN (SELECT DISTINCT epg FROM channels WHERE epg != '')")
            conn.commit()
            conn.execute("DETACH DATABASE stage")
        elif progs is not None:
            used = {r[7] for r in rows if r[7]}
            conn.executemany(
                "INSERT INTO programs(epg, start, stop, title, sub, descr, cats, cat, hay, title_n) VALUES (?,?,?,?,?,?,?,?,?,?)",
                ((p["epg"], p["start"], p["stop"], p["title"], p["sub"], p["desc"], p["cats"], p["cat"],
                  classify.norm(" ".join((p["title"], p["sub"], p["cats"], p["desc"]))), classify.norm(p["title"]))
                 for p in progs if p["epg"] in used))
        elif old:
            # TV guide failed this time: keep the old programmes for channels that are still there
            conn.execute("ATTACH DATABASE ? AS old", ("file:" + old + "?mode=ro",))
            try:
                conn.execute("INSERT INTO programs(epg, start, stop, title, sub, descr, cats, cat, hay, title_n) "
                             "SELECT epg, start, stop, title, sub, descr, cats, cat, hay, title_n FROM old.programs "
                             "WHERE stop > ? AND epg IN (SELECT DISTINCT epg FROM channels)", (int(time.time()),))
                conn.commit()
            except sqlite3.Error:
                pass
            conn.execute("DETACH DATABASE old")
        for s in INDEXES:
            conn.execute(s)
        n_ch = conn.execute("SELECT COUNT(*) FROM channels").fetchone()[0]
        n_pr = conn.execute("SELECT COUNT(*) FROM programs").fetchone()[0]
        until = conn.execute("SELECT MAX(stop) FROM programs").fetchone()[0]
        matched = conn.execute("SELECT COUNT(DISTINCT c.key) FROM channels c JOIN programs p ON p.epg = c.epg").fetchone()[0] if n_pr else 0
        m = {"built": str(time.time()), "channels": str(n_ch), "programs": str(n_pr), "guide_until": str(until or ""),
             "matched_channels": str(matched), "vod_skipped": str(mstats.get("vod_skipped", 0)),
             "guide_ok": "1" if guide_ok else "0", "capped": "1" if (mstats.get("capped") or (xstats or {}).get("capped")) else "0"}
        conn.executemany("INSERT INTO meta VALUES (?,?)", m.items())
        conn.commit()
        if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("new guide failed its check")
    finally:
        conn.close()
    os.chmod(newp, 0o600)
    os.replace(newp, path())
    return m


STAGE_SQL = ("CREATE TABLE programs (epg TEXT, start INTEGER, stop INTEGER, title TEXT, sub TEXT, descr TEXT, "
             "cats TEXT, cat TEXT, hay TEXT, title_n TEXT)")


def _stage_guide(gf, chans, stage):
    """Stream the TV guide into a staging file, keeping only programmes for channels in the playlist."""
    for p in (stage, stage + "-journal"):
        if os.path.exists(p):
            os.remove(p)
    ids = {ch["tvg_id"].lower() for ch in chans if ch["tvg_id"]}
    names = {classify.norm(ch["name"]) for ch in chans} | {classify.norm(ch["tvg_name"]) for ch in chans if ch["tvg_name"]}
    memo = {}

    def keep(cid, xch):
        if cid not in memo:
            memo[cid] = cid.lower() in ids or any(classify.norm(n) in names for n in xch.get(cid, []))
        return memo[cid]
    sconn = sqlite3.connect(stage)
    try:
        sconn.execute("PRAGMA journal_mode=OFF")
        sconn.execute("PRAGMA synchronous=OFF")
        sconn.execute(STAGE_SQL)

        def sink(batch):
            sconn.executemany("INSERT INTO programs VALUES (?,?,?,?,?,?,?,?,?,?)",
                              ((p["epg"], p["start"], p["stop"], p["title"], p["sub"], p["desc"], p["cats"], p["cat"],
                                classify.norm(" ".join((p["title"], p["sub"], p["cats"], p["desc"]))), classify.norm(p["title"]))
                               for p in batch))
        xch, _, xstats = xmltv.parse_file(gf, sink=sink, keep=keep)
        sconn.commit()
    finally:
        sconn.close()
    return xch, xstats


def refresh(reason="scheduled"):
    """Fetch the playlist and the guide and rebuild guide.db. Returns a plain-English result dict.
    Never raises."""
    if not _lock.acquire(blocking=False):
        return {"ok": False, "text": "A refresh is already running."}
    STATE.update(running=True, started=time.time(), step="Getting the channel list")
    cache = c.path("cache")
    os.makedirs(cache, exist_ok=True)
    pl, gf = os.path.join(cache, "playlist.download"), os.path.join(cache, "guide.download")
    stage = os.path.join(cache, "guide-stage.db")
    t0 = time.time()
    try:
        cfg = provider.load()
        u = provider.urls(cfg)
        if not u.get("m3u"):
            return {"ok": False, "text": "No provider is set up yet. Add it on the Settings page."}
        try:
            fetcher.download(u["m3u"], pl, MAX_M3U)
            chans, mstats = m3u.parse_file(pl)
        except fetcher.FetchError as e:
            c.log("refresh_playlist_failed", kind=e.kind, status=e.status, reason=reason)
            return {"ok": False, "text": "Couldn't get the channel list. " + e.plain() + " The old guide is still in use."}
        except (ValueError, OSError, UnicodeError):
            c.log("refresh_playlist_unreadable", reason=reason)
            return {"ok": False, "text": "The channel list from the provider couldn't be read. The old guide is still in use."}
        if not chans:
            return {"ok": False, "text": "The provider's channel list had no live channels in it. The old guide is still in use."}
        xch, progs, xstats, guide_note = None, None, None, ""
        if u.get("xmltv"):
            STATE["step"] = "Getting the TV guide"
            try:
                fetcher.download(u["xmltv"], gf, MAX_XMLTV)
                STATE["step"] = "Reading the TV guide"
                xch, xstats = _stage_guide(gf, chans, stage)
                progs = stage
            except fetcher.FetchError as e:
                c.log("refresh_guide_failed", kind=e.kind, status=e.status, reason=reason)
                guide_note = " The TV guide couldn't be downloaded (" + e.plain().rstrip(".") + "), so shows are from the last good guide."
            except xmltv.UnsafeXML:
                c.log("refresh_guide_unsafe", reason=reason)
                guide_note = " The TV guide file looked unsafe or wasn't a TV guide, so it was skipped."
            except (ValueError, OSError):
                c.log("refresh_guide_unreadable", reason=reason)
                guide_note = " The TV guide file couldn't be read, so shows are from the last good guide."
        STATE["step"] = "Saving"
        old = path() if os.path.exists(path()) else None
        m = _build(chans, progs, xch, mstats, xstats, progs is not None, old)
        secs = int(time.time() - t0)
        c.log("refresh_done", channels=int(m["channels"]), programs=int(m["programs"]), seconds=secs, reason=reason)
        text = f"Guide refreshed: {int(m['channels']):,} channels, {int(m['programs']):,} shows." + guide_note
        if m.get("capped") == "1":
            text += " (The list was very long, so the app kept the first part of it.)"
        return {"ok": progs is not None or not u.get("xmltv"), "partial": bool(guide_note), "text": text}
    except Exception as e:  # never let a refresh take the app down
        c.log("refresh_error", error=type(e).__name__, reason=reason)
        return {"ok": False, "text": "The refresh hit an unexpected problem. The old guide is still in use."}
    finally:
        for p in (pl, gf, stage):
            for x in (p, p + ".part", p + "-journal"):
                if os.path.exists(x):
                    os.remove(x)
        STATE.update(running=False, step="")
        _lock.release()
