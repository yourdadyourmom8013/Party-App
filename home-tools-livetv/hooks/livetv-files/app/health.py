"""The caretaker's health checks. Gentle and metadata-only: it never opens a video stream.

What it checks: the app and its databases, how fresh the guide is, whether the provider answers (shown only as
Reachable / Unreachable, never the address), the local AI helper, disk space, and the nightly safety copy.
What it may do on its own: nothing beyond writing these results (refresh retries and process restarts are
bounded and handled by the scheduler and supervisor). It never updates the app, changes Umbrel settings,
or deletes Justin's data."""
import json, os, shutil, sqlite3, time

import ai
import common as c
import fetcher
import guide
import provider
import redact
import store

LAST = {"value": None}
ORDER = {"good": 0, "info": 0, "warn": 1, "bad": 2}


def _chk(cid, label, state, text, **extra):
    d = {"id": cid, "label": label, "state": state, "text": redact.scrub(text, 300)}
    d.update(extra)
    return d


def check_app():
    try:
        ok_user = store.quick_check()
    except sqlite3.Error:
        ok_user = False
    ok_guide = True
    conn = guide.connect()
    if conn is not None:
        try:
            ok_guide = conn.execute("PRAGMA quick_check").fetchone()[0] == "ok"
        except sqlite3.Error:
            ok_guide = False
        finally:
            conn.close()
    if ok_user and ok_guide:
        return _chk("app", "App and database", "good", "Working normally.")
    if not ok_user:
        return _chk("app", "App and database", "bad", "Your favorites database failed its check. Nothing was changed; the nightly copies are safe in the snapshots folder.")
    return _chk("app", "App and database", "warn", "The guide copy failed its check. The next refresh rebuilds it from scratch.")


def check_guide(now, configured):
    m = guide.meta()
    if not configured:
        return _chk("guide", "TV guide", "info", "Not set up yet. Add your provider on the Settings page.")
    if not m:
        return _chk("guide", "TV guide", "warn", "No guide yet. The first refresh runs a minute after setup.")
    built = float(m.get("built") or 0)
    hours = store.refresh_hours()
    age_h = (now - built) / 3600
    n_ch, n_pr = int(m.get("channels") or 0), int(m.get("programs") or 0)
    until = float(m.get("guide_until") or 0)
    extra = {"built": built, "channels": n_ch, "programs": n_pr, "guide_until": until or None,
             "matched_channels": int(m.get("matched_channels") or 0)}
    if n_pr == 0:
        has_x = provider.public_view(provider.load()).get("has_guide")
        txt = f"{n_ch:,} channels, but no show listings" + (" yet (the TV guide hasn't come through)." if has_x else " (no TV guide link is saved).")
        return _chk("guide", "TV guide", "warn" if has_x else "info", txt, **extra)
    if until and until < now:
        return _chk("guide", "TV guide", "bad", "The show listings have run out. A refresh should fix it.", **extra)
    if age_h > max(3 * hours, 72):
        return _chk("guide", "TV guide", "bad", f"Last refreshed {int(age_h)} hours ago.", **extra)
    if age_h > 2 * hours or (until and until - now < 12 * 3600):
        return _chk("guide", "TV guide", "warn", "The guide is getting old or runs out soon. It refreshes on its own.", **extra)
    return _chk("guide", "TV guide", "good", f"{n_ch:,} channels and {n_pr:,} shows.", **extra)


def check_provider(cfg):
    if not cfg:
        return _chk("provider", "IPTV provider", "info", "Not set up yet.")
    u = provider.urls(cfg)
    try:
        if cfg.get("mode") == "xtream":
            acct = provider.account_summary(fetcher.get_json(u["account"]))
            st = acct["status"].lower()
            exp = acct.get("expires")
            extra = {"account": acct}
            if st not in ("active", "unknown"):
                return _chk("provider", "IPTV provider", "bad", f"Reachable, but the account says: {acct['status']}.", **extra)
            if exp and exp < time.time():
                return _chk("provider", "IPTV provider", "bad", "Reachable, but the subscription has ended.", **extra)
            if exp and exp - time.time() < 7 * 86400:
                return _chk("provider", "IPTV provider", "warn", "Reachable. The subscription ends within a week.", **extra)
            return _chk("provider", "IPTV provider", "good", "Reachable. Account active.", **extra)
        r = fetcher.probe(u["m3u"])
        txt = f"Reachable (answered in {r['ms'] / 1000:.1f} s)."
        if u.get("xmltv"):
            try:
                fetcher.probe(u["xmltv"])
            except fetcher.FetchError as e:
                return _chk("provider", "IPTV provider", "warn", "Channel list reachable, but the TV guide link isn't: " + e.plain())
        return _chk("provider", "IPTV provider", "good", txt)
    except fetcher.FetchError as e:
        c.log("provider_check_failed", kind=e.kind, status=e.status)
        return _chk("provider", "IPTV provider", "bad", "Unreachable. " + e.plain(), kind=e.kind,
                    status_class=(str(e.status)[0] + "xx") if e.status else None)


def check_ai():
    s = ai.status(force=True)
    return _chk("ai", "AI helper (local)", "good" if s["state"] == "connected" else "info", s["text"])


def check_disk():
    try:
        u = shutil.disk_usage(c.DATA)
    except OSError:
        return _chk("disk", "Storage", "warn", "Couldn't read free space.")
    pct = int(u.used * 100 / u.total) if u.total else 0
    free_gb = u.free / 1e9
    state = "bad" if pct >= 90 else "warn" if pct >= 80 else "good"
    return _chk("disk", "Storage", state, f"{pct}% used, {free_gb:.0f} GB free.", used_pct=pct)


def check_backup(now):
    s = store.last_snapshot()
    if not s:
        return _chk("backup", "Safety copy", "info", "The first nightly copy of your favorites is made at about 3 AM ET.")
    age = (now - s["ts"]) / 3600
    state = "good" if age < 48 else "warn"
    return _chk("backup", "Safety copy", state, f"Last checked copy of your favorites: {int(age)} hours ago ({s['count']} kept).", ts=s["ts"])


def check_restarts():
    try:
        with open(c.path("logs", "supervisor-state.json")) as f:
            st = json.load(f)
    except (OSError, ValueError):
        return None
    n = len([t for t in st.get("restarts", []) if time.time() - t < 3600])
    if st.get("gave_up"):
        return _chk("restarts", "Self-repair", "bad", "The app had to restart several times this hour and is waiting before trying again.")
    if n:
        return _chk("restarts", "Self-repair", "warn", f"The app restarted itself {n} time(s) in the last hour.")
    return None


def run(trigger="scheduled"):
    now = time.time()
    cfg = provider.load()
    checks = [check_app(), check_guide(now, bool(cfg)), check_provider(cfg), check_ai(), check_disk(), check_backup(now)]
    r = check_restarts()
    if r:
        checks.append(r)
    worst = max((ORDER.get(x["state"], 0) for x in checks), default=0)
    if not cfg:
        overall, head = "setup", "Almost ready: add your provider on the Settings page."
    elif worst == 0:
        overall, head = "good", "All good"
    elif worst == 1:
        overall, head = "warn", "Mostly fine. One thing to keep an eye on."
    else:
        overall, head = "bad", "Something needs attention."
    res = {"ts": now, "overall": overall, "headline": head, "checks": checks, "trigger": trigger}
    prev = LAST["value"]
    LAST["value"] = res
    try:
        store.add_health(overall, checks)
        if prev and prev["overall"] != overall and overall in ("bad", "good", "warn"):
            bad = [x["label"] + ": " + x["text"] for x in checks if x["state"] in ("bad", "warn")]
            store.add_event("alert" if overall != "good" else "recovered", head + (" " + " ".join(bad) if bad else ""))
    except sqlite3.Error:
        pass
    c.log("health", overall=overall, trigger=trigger)
    return res
