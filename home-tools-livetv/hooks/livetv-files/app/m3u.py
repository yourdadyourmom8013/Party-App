"""M3U playlist reader. The playlist is UNTRUSTED provider data.

Keeps only channel facts (name, group, number, guide id). The video link on the line after each #EXTINF is
looked at only to tell live channels from movies/series (VOD), then thrown away: stream links carry the
account's user name and password, so they are never stored, logged or shown. Logos are dropped too (they are
outside links and the app loads nothing from the internet)."""
import hashlib, re

import classify
import redact

ATTR_RE = re.compile(r'([A-Za-z0-9_\-]{1,40})\s*=\s*"([^"]{0,500})"')
MAX_LINE = 8192
MAX_CHANNELS = 30000
VOD_EXT = (".mp4", ".mkv", ".avi", ".mov", ".m4v", ".wmv", ".flv", ".webm", ".mp3")


def _split_extinf(line):
    """'#EXTINF:-1 tvg-id="x" group-title="a,b",Channel Name' -> (attrs text, name). The name starts after the first comma outside quotes, so names may contain commas."""
    body = line[len("#EXTINF:"):]
    inq = False
    cut = -1
    for i, ch in enumerate(body):
        if ch == '"':
            inq = not inq
        elif ch == "," and not inq:
            cut = i
            break
    if cut < 0:
        return body, ""
    return body[:cut], body[cut + 1:]


def _kind(url_line):
    u = url_line.strip().lower().split("?")[0]
    if "/movie/" in u or "/series/" in u or u.endswith(VOD_EXT):
        return "vod"
    return "live"


def channel_key(tvg_id, name, group):
    return hashlib.sha256(f"{tvg_id}\x1f{name}\x1f{group}".encode()).hexdigest()[:16]


def _num(v):
    v = (v or "").strip()
    return v if re.fullmatch(r"\d{1,5}(?:\.\d{1,2})?", v) else ""


def parse(lines):
    """lines: iterable of str. Returns (channels, stats). Never raises on bad lines; skips them."""
    chans, seen = [], set()
    stats = {"lines": 0, "live": 0, "vod_skipped": 0, "bad": 0, "dupes": 0, "capped": False}
    pending = None
    extgrp = ""
    for raw in lines:
        stats["lines"] += 1
        if len(raw) > MAX_LINE:
            stats["bad"] += 1
            pending = None
            continue
        line = raw.strip().lstrip("\ufeff")
        if not line:
            continue
        if line.startswith("#EXTINF:"):
            attrs_txt, name = _split_extinf(line)
            attrs = {k.lower(): v for k, v in ATTR_RE.findall(attrs_txt)}
            name = name.strip() or attrs.get("tvg-name", "").strip()
            if not name:
                stats["bad"] += 1
                pending = None
                continue
            pending = {"attrs": attrs, "name": name}
            continue
        if line.startswith("#EXTGRP:"):
            extgrp = line[8:].strip()
            continue
        if line.startswith("#"):
            continue
        # a link line
        if pending is None:
            continue
        p, pending = pending, None
        if _kind(line) == "vod":
            stats["vod_skipped"] += 1
            continue
        a = p["attrs"]
        name = redact.scrub_guide(p["name"], 120).strip()
        group = redact.scrub_guide(a.get("group-title") or extgrp, 80).strip()
        extgrp = ""
        tvg_id = redact.scrub_guide(a.get("tvg-id", ""), 120).strip()
        tvg_name = redact.scrub_guide(a.get("tvg-name", ""), 120).strip()
        chno = _num(a.get("tvg-chno") or a.get("channel-number") or a.get("tvg-num") or a.get("channel-id"))
        if not name:
            stats["bad"] += 1
            continue
        key = channel_key(tvg_id, name, group)
        if key in seen:
            stats["dupes"] += 1
            continue
        if len(chans) >= MAX_CHANNELS:
            stats["capped"] = True
            break
        seen.add(key)
        chans.append({"key": key, "name": name, "group": group, "chno": chno, "tvg_id": tvg_id,
                      "tvg_name": tvg_name, "cat": classify.category(group, name)})
        stats["live"] += 1
    return chans, stats


def parse_file(path):
    with open(path, "r", encoding="utf-8", errors="replace", newline=None) as f:
        head = f.read(4096)
        f.seek(0)
        if "#EXTINF" not in head and "#EXTM3U" not in head:
            raise ValueError("not-m3u")
        return parse(f)
