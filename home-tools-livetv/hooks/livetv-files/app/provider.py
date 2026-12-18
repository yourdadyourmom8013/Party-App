"""Provider details (entered by Justin on the Settings page, never in chat or in code).

Kept in data/secret/provider.json (readable only by the app's own user). This file is NOT in the app's
database snapshots. Nothing here is ever sent back to a browser: the Settings page only learns WHICH things
are saved, shown as https://[redacted]."""
import json, os, urllib.parse

import common as c
import fetcher
import redact

FILE_NAME = "provider.json"
MODES = ("m3u", "xtream")


def _file():
    return c.path("secret", FILE_NAME)


def load():
    try:
        with open(_file()) as f:
            cfg = json.load(f)
    except (OSError, ValueError):
        return {}
    if not isinstance(cfg, dict) or cfg.get("mode") not in MODES:
        return {}
    register(cfg)
    return cfg


def register(cfg):
    for k in ("m3u_url", "xmltv_url", "server"):
        redact.register_url(cfg.get(k))
    redact.register(cfg.get("username"), cfg.get("password"))
    for u in urls(cfg).values():
        redact.register_url(u)


def _clean_text(v, n=200):
    if v is None:
        return ""
    v = str(v).strip()
    if len(v) > n or any((not ch.isprintable()) for ch in v):
        raise ValueError("bad-text")
    return v


def _clean_url(v):
    v = _clean_text(v, 2000)
    if not v:
        return ""
    fetcher.check_url(v)  # raises FetchError("bad-url")
    return v


def xtream_base(server):
    p = urllib.parse.urlsplit(server)
    path = p.path.rstrip("/")
    for tail in ("/get.php", "/player_api.php", "/xmltv.php"):
        if path.endswith(tail):
            path = path[: -len(tail)]
    return urllib.parse.urlunsplit((p.scheme, p.netloc, path, "", ""))


def urls(cfg):
    """The links the app is allowed to fetch: the playlist, the guide, and (Xtream) the account summary."""
    if not cfg:
        return {}
    if cfg.get("mode") == "xtream":
        if not (cfg.get("server") and cfg.get("username") and cfg.get("password")):
            return {}
        base = xtream_base(cfg["server"])
        auth = {"username": cfg["username"], "password": cfg["password"]}
        return {
            "m3u": base + "/get.php?" + urllib.parse.urlencode({**auth, "type": "m3u_plus", "output": "ts"}),
            "xmltv": base + "/xmltv.php?" + urllib.parse.urlencode(auth),
            "account": base + "/player_api.php?" + urllib.parse.urlencode(auth),
        }
    out = {}
    if cfg.get("m3u_url"):
        out["m3u"] = cfg["m3u_url"]
    if cfg.get("xmltv_url"):
        out["xmltv"] = cfg["xmltv_url"]
    return out


def update(current, incoming):
    """Merge what the Settings page sent. An empty box means 'keep what is saved' (so the page never needs
    to be given the saved values). Raises ValueError('bad-...') with no secret in the message."""
    if not isinstance(incoming, dict):
        raise ValueError("bad-request")
    mode = incoming.get("mode")
    if mode not in MODES:
        raise ValueError("bad-mode")
    cur = dict(current) if current and current.get("mode") == mode else {}
    new = {"mode": mode}
    try:
        if mode == "m3u":
            new["m3u_url"] = _clean_url(incoming.get("m3u_url")) or cur.get("m3u_url", "")
            if incoming.get("clear_xmltv"):
                new["xmltv_url"] = ""
            else:
                new["xmltv_url"] = _clean_url(incoming.get("xmltv_url")) or cur.get("xmltv_url", "")
            if not new["m3u_url"]:
                raise ValueError("missing-m3u")
        else:
            new["server"] = _clean_url(incoming.get("server")) or cur.get("server", "")
            new["username"] = _clean_text(incoming.get("username")) or cur.get("username", "")
            new["password"] = _clean_text(incoming.get("password")) or cur.get("password", "")
            if not (new["server"] and new["username"] and new["password"]):
                raise ValueError("missing-xtream")
    except fetcher.FetchError:
        raise ValueError("bad-url")
    return new


def save(cfg):
    d = c.path("secret")
    os.makedirs(d, exist_ok=True)
    register(cfg)
    c.atomic_write(_file(), json.dumps(cfg), mode=0o600)


def forget():
    """Owner pressed 'Forget my provider details'. Removes only this one settings file."""
    try:
        os.remove(_file())
    except FileNotFoundError:
        pass


def public_view(cfg):
    """What the Settings page and API may see: which things are saved, never their values."""
    if not cfg:
        return {"configured": False, "mode": None}
    if cfg.get("mode") == "xtream":
        return {"configured": True, "mode": "xtream", "server": redact.mask_url(cfg.get("server")),
                "username_saved": bool(cfg.get("username")), "password_saved": bool(cfg.get("password")),
                "has_guide": True}
    return {"configured": True, "mode": "m3u", "m3u": redact.mask_url(cfg.get("m3u_url")),
            "xmltv": redact.mask_url(cfg.get("xmltv_url")), "has_guide": bool(cfg.get("xmltv_url"))}


def account_summary(data):
    """Keep only harmless account facts from an Xtream player_api answer (no user name, no password)."""
    if not isinstance(data, dict) or not isinstance(data.get("user_info"), dict):
        raise fetcher.FetchError("bad-data")
    ui = data["user_info"]
    if str(ui.get("auth", "1")) == "0":
        raise fetcher.FetchError("http-4xx", 401)

    def num(v):
        try:
            return int(float(v))
        except (TypeError, ValueError):
            return None
    status = str(ui.get("status") or "").strip()[:20]
    return {"status": redact.scrub(status, 20) or "Unknown", "expires": num(ui.get("exp_date")),
            "is_trial": str(ui.get("is_trial", "0")) == "1",
            "active_connections": num(ui.get("active_cons")), "max_connections": num(ui.get("max_connections"))}
