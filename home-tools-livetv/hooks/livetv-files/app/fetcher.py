"""Fetches ONLY the links saved in Settings (the playlist, the guide, the Xtream account summary).
Never fetches a video stream: there is no code path that takes a link out of the playlist.

Safety: http/https only; the address must be a public internet address (not the Umbrel, not the home
network, not Tailscale), checked on the exact address we connect to; at most 3 redirects, each checked again;
strict time limits and size caps; certificate checks stay on. Errors are reported as a plain category
("timeout", "dns", ...) and never include the link."""
import gzip, http.client, ipaddress, json, os, socket, ssl, time, urllib.parse, zlib

import common as c

UA = "Mozilla/5.0 (compatible; LiveTVHelper/" + c.VERSION + "; guide refresh)"
ALLOW_PRIVATE = os.environ.get("LTV_TEST_ALLOW_PRIVATE_FETCH") == "1"  # test harness only; never set in docker-compose.yml
MAX_REDIRECTS = 3

PLAIN = {
    "bad-url": "The saved link isn't a valid web address.",
    "blocked-address": "The saved link points at a home or private address, which this app won't fetch.",
    "dns": "The provider's address couldn't be found (internet down, or the address is wrong).",
    "refused": "The provider's server refused the connection.",
    "timeout": "The provider didn't answer in time.",
    "tls": "The provider's secure certificate didn't check out, so the app stopped (it won't skip that check).",
    "too-big": "The file was bigger than this app allows, so it stopped downloading.",
    "redirects": "The provider sent the app around too many redirects.",
    "http-4xx": "The provider said no (often a wrong user name or password, or the account has ended).",
    "http-5xx": "The provider's server had a problem on its side.",
    "http-other": "The provider gave an unexpected answer.",
    "network": "A network problem stopped the download.",
    "bad-data": "The provider's answer wasn't in the expected format.",
}


class FetchError(Exception):
    def __init__(self, kind, status=None):
        super().__init__(kind)
        self.kind = kind
        self.status = status

    def plain(self):
        return PLAIN.get(self.kind, PLAIN["network"])

    def __str__(self):  # never includes the link
        return self.kind + (f" ({self.status})" if self.status else "")


def ip_allowed(ip):
    if ALLOW_PRIVATE:
        return True
    ip = ipaddress.ip_address(ip)
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return ip.is_global and not ip.is_multicast


def _resolve(host, port):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise FetchError("dns")
    except UnicodeError:
        raise FetchError("bad-url")
    for fam, _, _, _, sa in infos:
        ipstr = sa[0].split("%")[0]
        try:
            if ip_allowed(ipstr):
                return sa[0], sa[1]
        except ValueError:
            continue
    raise FetchError("blocked-address")


class _Conn(http.client.HTTPConnection):
    def connect(self):
        ip, port = _resolve(self.host, self.port)
        self.sock = socket.create_connection((ip, port), self.timeout)


class _SConn(http.client.HTTPSConnection):
    def connect(self):
        ip, port = _resolve(self.host, self.port)
        sock = socket.create_connection((ip, port), self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


def check_url(url):
    if not isinstance(url, str) or len(url) > 2000 or any(ch.isspace() or not ch.isprintable() for ch in url):
        raise FetchError("bad-url")
    try:
        p = urllib.parse.urlsplit(url)
        port = p.port
    except ValueError:
        raise FetchError("bad-url")
    if p.scheme not in ("http", "https") or not p.hostname:
        raise FetchError("bad-url")
    return p, port


def _open(url, timeout, headers=None):
    """Returns (conn, response) after following at most 3 checked redirects."""
    for _ in range(MAX_REDIRECTS + 1):
        p, port = check_url(url)
        host = p.hostname
        if p.scheme == "https":
            conn = _SConn(host, port or 443, timeout=timeout, context=ssl.create_default_context())
        else:
            conn = _Conn(host, port or 80, timeout=timeout)
        target = (p.path or "/") + ("?" + p.query if p.query else "")
        h = {"User-Agent": UA, "Accept": "*/*", "Accept-Encoding": "gzip", "Connection": "close"}
        h.update(headers or {})
        try:
            conn.request("GET", target, headers=h)
            resp = conn.getresponse()
        except FetchError:
            conn.close()
            raise
        except (socket.timeout, TimeoutError):
            conn.close()
            raise FetchError("timeout")
        except ssl.SSLError:
            conn.close()
            raise FetchError("tls")
        except ConnectionRefusedError:
            conn.close()
            raise FetchError("refused")
        except (OSError, http.client.HTTPException):
            conn.close()
            raise FetchError("network")
        if resp.status in (301, 302, 303, 307, 308):
            loc = resp.getheader("Location") or ""
            conn.close()
            if not loc:
                raise FetchError("http-other", resp.status)
            url = urllib.parse.urljoin(url, loc)
            continue
        if 400 <= resp.status < 500:
            conn.close()
            raise FetchError("http-4xx", resp.status)
        if resp.status >= 500:
            conn.close()
            raise FetchError("http-5xx", resp.status)
        if not (200 <= resp.status < 300):
            conn.close()
            raise FetchError("http-other", resp.status)
        return conn, resp
    raise FetchError("redirects")


def download(url, dest, max_bytes, timeout=25, deadline_s=300):
    """Download to dest (decompressing gzip), never more than max_bytes after decompression."""
    conn, resp = _open(url, timeout)
    start = time.time()
    total = 0
    raw_total = 0
    dec = None
    first = True
    try:
        with open(dest + ".part", "wb") as out:
            while True:
                if time.time() - start > deadline_s:
                    raise FetchError("timeout")
                try:
                    chunk = resp.read(65536)
                except (socket.timeout, TimeoutError):
                    raise FetchError("timeout")
                except (OSError, http.client.HTTPException):
                    raise FetchError("network")
                if not chunk:
                    break
                raw_total += len(chunk)
                if raw_total > max_bytes:
                    raise FetchError("too-big")
                if first:
                    first = False
                    if chunk[:2] == b"\x1f\x8b":
                        dec = zlib.decompressobj(16 + zlib.MAX_WBITS)
                if dec is not None:
                    try:
                        data = dec.decompress(chunk, max_bytes - total + 1)
                    except zlib.error:
                        raise FetchError("bad-data")
                    if dec.unconsumed_tail:
                        raise FetchError("too-big")
                else:
                    data = chunk
                total += len(data)
                if total > max_bytes:
                    raise FetchError("too-big")
                out.write(data)
        os.replace(dest + ".part", dest)
    finally:
        conn.close()
        if os.path.exists(dest + ".part"):
            os.remove(dest + ".part")
    return {"bytes": total, "status": resp.status}


def probe(url, timeout=15):
    """Is the saved link answering? Asks for only the first 2 KB and hangs up. Metadata only."""
    t = time.time()
    conn, resp = _open(url, timeout, {"Range": "bytes=0-2047"})
    try:
        resp.read(4096)
    except Exception:
        pass
    finally:
        conn.close()
    return {"status": resp.status, "ms": int((time.time() - t) * 1000)}


def get_json(url, timeout=15, max_bytes=262144):
    conn, resp = _open(url, timeout)
    try:
        body = resp.read(max_bytes + 1)
    except (OSError, http.client.HTTPException):
        raise FetchError("network")
    finally:
        conn.close()
    if len(body) > max_bytes:
        raise FetchError("too-big")
    if body[:2] == b"\x1f\x8b":
        try:
            body = gzip.decompress(body)
        except OSError:
            raise FetchError("bad-data")
    try:
        return json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        raise FetchError("bad-data")
