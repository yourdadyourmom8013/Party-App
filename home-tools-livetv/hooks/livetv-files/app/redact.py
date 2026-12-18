"""The ONE redaction helper. Everything the app logs, shows as an error, or puts on the Status page passes
through scrub(). Provider details (server address, user name, password, tokens, the playlist and guide links)
are registered here when they are loaded, and are replaced by [redacted] wherever they appear."""
import re, threading, urllib.parse

_lock = threading.Lock()
_secrets = set()
MASK = "[redacted]"

URL_RE = re.compile(r"(?i)\b([a-z][a-z0-9+.\-]{1,15})://[^\s\"'<>()]+")
WWW_RE = re.compile(r"(?i)\bwww\.[^\s\"'<>()]+")
KV_RE = re.compile(r"(?i)\b(user(?:name)?|pass(?:word)?|pwd|token|key|auth|apikey|api_key|secret|session|sig|signature)=([^&\s\"'<>]+)")
IP_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b")
# host:port or bare domain names (example.com, cdn.example.tv:8080)
HOST_RE = re.compile(r"(?i)\b(?:[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24})(?::\d{1,5})?\b")
_SAFE_WORDS = {"app.jsonl", "guide.db", "user.db", "provider.json"}


def _variants(v):
    out = {v}
    out.add(urllib.parse.quote(v, safe=""))
    out.add(urllib.parse.quote_plus(v))
    out.add(urllib.parse.quote(v))
    return {x for x in out if x}


def register(*values):
    """Remember provider details so they can be scrubbed. Values shorter than 3 characters are not
    registered (they would mangle ordinary words); user names and passwords that short are still never logged
    because the app never logs them in the first place."""
    with _lock:
        for v in values:
            if v is None:
                continue
            v = str(v).strip()
            if len(v) >= 3:
                _secrets.update(_variants(v))


def register_url(url):
    """Register a whole link plus its host, user info, path pieces and query values."""
    if not url:
        return
    register(url)
    try:
        p = urllib.parse.urlsplit(url)
    except ValueError:
        return
    register(p.netloc, p.hostname, p.username, p.password, p.path if len(p.path) > 1 else None, p.query)
    for seg in p.path.split("/"):
        if len(seg) >= 4:
            register(seg)
    for _, val in urllib.parse.parse_qsl(p.query, keep_blank_values=False):
        register(val)


def clear():
    with _lock:
        _secrets.clear()


def _replace_secrets(s):
    with _lock:
        secrets = sorted(_secrets, key=len, reverse=True)
    for sec in secrets:
        if sec in s:
            s = s.replace(sec, MASK)
        elif sec.lower() in s.lower():
            s = re.sub(re.escape(sec), MASK, s, flags=re.I)
    return s


def scrub(text, limit=300):
    """For logs, error messages, the Status page and anything else the app says about itself."""
    s = "" if text is None else str(text)
    s = _replace_secrets(s)
    s = URL_RE.sub(lambda m: m.group(1).lower() + "://" + MASK, s)
    s = WWW_RE.sub(MASK, s)
    s = KV_RE.sub(lambda m: m.group(1) + "=" + MASK, s)
    s = IP_RE.sub(MASK, s)
    s = HOST_RE.sub(lambda m: m.group(0) if m.group(0).lower() in _SAFE_WORDS else MASK, s)
    s = "".join(ch if ch.isprintable() else " " for ch in s)
    return s[:limit]


def scrub_guide(text, limit=600):
    """For channel names and programme text from the provider (untrusted). Removes registered provider
    details and any links, but keeps ordinary words like 'ESPN2.us' channel ids readable."""
    s = "" if text is None else str(text)
    s = _replace_secrets(s)
    s = URL_RE.sub("[link removed]", s)
    s = KV_RE.sub(lambda m: m.group(1) + "=" + MASK, s)
    s = "".join(ch if (ch.isprintable() or ch == "\n") else " " for ch in s)
    return s[:limit]


def mask_url(url):
    """What the app shows instead of a saved link: just the kind of link."""
    if not url:
        return ""
    try:
        scheme = urllib.parse.urlsplit(str(url)).scheme.lower()
    except ValueError:
        scheme = ""
    return (scheme + "://" + MASK) if scheme in ("http", "https") else MASK
