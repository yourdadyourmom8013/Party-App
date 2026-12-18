"""XMLTV guide reader. The guide file is UNTRUSTED provider data.

- Streams through the file with iterparse and clears each element after use, so a big guide doesn't fill memory.
- Refuses any file that declares its own entities (<!ENTITY ...> or an internal DOCTYPE subset): that is how
  'billion laughs' and external-entity (XXE) tricks work. Python's expat also never fetches outside files.
- Caps the number of programmes and the length of every text field."""
import calendar, re, time
import xml.etree.ElementTree as ET

import classify
import redact

MAX_PROGRAMMES = 400000
MAX_CHANNELS = 40000
HEAD_BYTES = 262144
TIME_RE = re.compile(r"^\s*(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{2}:?\d{2}|Z|UTC|GMT)?")


class UnsafeXML(ValueError):
    pass


def parse_time(s):
    """'20261217183000 -0500' -> epoch seconds (UTC). No zone given -> treated as UTC. Bad -> None."""
    if not s:
        return None
    m = TIME_RE.match(s)
    if not m:
        return None
    y, mo, d, h, mi, se, tz = m.groups()
    try:
        base = calendar.timegm((int(y), int(mo), int(d), int(h), int(mi), int(se or 0), 0, 0, 0))
    except (ValueError, OverflowError):
        return None
    if not (1 <= int(mo) <= 12 and 1 <= int(d) <= 31 and int(h) <= 23 and int(mi) <= 59):
        return None
    if tz and tz not in ("Z", "UTC", "GMT"):
        tz = tz.replace(":", "")
        sign = -1 if tz[0] == "-" else 1
        off = sign * (int(tz[1:3]) * 3600 + int(tz[3:5]) * 60)
        base -= off
    return base


def check_prolog(fh):
    """Look at the start of the file (before the <tv> element) and refuse entity declarations."""
    head = fh.read(HEAD_BYTES)
    if isinstance(head, bytes):
        head = head.decode("utf-8", "replace")
    m = re.search(r"<tv[\s>/]", head)
    if not m:
        raise UnsafeXML("no-tv-root")
    prolog = head[: m.start()]
    if re.search(r"<!ENTITY", prolog, re.I) or re.search(r"<!DOCTYPE[^>]*\[", prolog, re.I):
        raise UnsafeXML("entities")
    fh.seek(0)


def _t(el, tag, n):
    x = el.find(tag)
    return redact.scrub_guide((x.text or "").strip(), n) if x is not None and x.text else ""


def parse_file(path, window_start=None, window_end=None, sink=None, keep=None):
    """Returns (channels {id: [display names]}, programmes [dict], stats).
    sink: if given, programmes are handed over in batches of 2,000 (and not kept in memory), so even a very
    big guide needs little memory. keep(channel_id, channels_so_far): skip programmes for channels that
    aren't in the playlist."""
    now = time.time()
    ws = window_start if window_start is not None else now - 3 * 3600
    we = window_end if window_end is not None else now + 4 * 86400
    chans, progs, batch = {}, [], []
    kept = 0
    stats = {"programmes_seen": 0, "kept": 0, "bad": 0, "capped": False, "other_channels": 0}
    with open(path, "rb") as fh:
        check_prolog(fh)
        root = None
        try:
            for ev, el in ET.iterparse(fh, events=("start", "end")):
                if ev == "start":
                    if root is None:
                        root = el
                        if el.tag != "tv":
                            raise UnsafeXML("no-tv-root")
                    continue
                if el.tag == "channel":
                    cid = (el.get("id") or "").strip()[:120]
                    if cid and len(chans) < MAX_CHANNELS:
                        names = [redact.scrub_guide((d.text or "").strip(), 120) for d in el.findall("display-name") if d.text]
                        chans[cid] = [n for n in names if n][:4]
                    el.clear()
                    root.clear()
                elif el.tag == "programme":
                    stats["programmes_seen"] += 1
                    st, sp = parse_time(el.get("start")), parse_time(el.get("stop"))
                    cid = (el.get("channel") or "").strip()[:120]
                    title = _t(el, "title", 200)
                    if not (cid and title and st):
                        stats["bad"] += 1
                    elif keep is not None and not keep(cid, chans):
                        stats["other_channels"] += 1
                    else:
                        if not sp or sp <= st:
                            sp = st + 1800
                        if sp > ws and st < we:
                            if kept >= MAX_PROGRAMMES:
                                stats["capped"] = True
                            else:
                                kept += 1
                                cats = [redact.scrub_guide((x.text or "").strip(), 60) for x in el.findall("category") if x.text][:4]
                                sub = _t(el, "sub-title", 200)
                                desc = _t(el, "desc", 600)
                                rec = {"epg": cid, "start": st, "stop": sp, "title": title, "sub": sub,
                                       "desc": desc, "cats": ", ".join(c for c in cats if c),
                                       "cat": classify.category(" ".join(cats), title)}
                                if sink is None:
                                    progs.append(rec)
                                else:
                                    batch.append(rec)
                                    if len(batch) >= 2000:
                                        sink(batch)
                                        batch = []
                    el.clear()
                    root.clear()
        except ET.ParseError:
            if not kept and not chans:
                raise ValueError("bad-xml")
            stats["truncated"] = True  # keep what was read before the broken part
    if batch:
        sink(batch)
    stats["kept"] = kept
    return chans, progs, stats
