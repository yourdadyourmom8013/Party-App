"""Fast local search over the guide database: channels (name, group, number) and shows (title, episode,
description, category), with plain-English time windows (On now, Up next, Tonight, Today, Tomorrow) and
categories (Sports, News, Movies, Kids, Favorites). Everything stays on the Umbrel."""
import difflib, re, sqlite3

import classify
import guide

FILTERS = ("all", "now", "next", "sports", "news", "movies", "kids", "favorites")
WHENS = ("now", "next", "tonight", "today", "tomorrow", "any")
STOP = set("""a an and any anything are at be can channel channels do does find for from get has have i im in is it
its me my of on or please right show shows showing some something tell that the there this to tv up us watch
watching we what whats when where which who will with you game games match matches program programs programme
currently playing airing tonight today tomorrow now next later soon coming time air live""".split())
GENERIC = {"sport", "sports", "movie", "movies", "film", "films", "news", "kids", "kid", "children", "cartoon", "cartoons"}
SYN = {
    "football": ["football", "nfl", "ncaaf"],
    "basketball": ["basketball", "nba", "ncaab", "wnba"],
    "baseball": ["baseball", "mlb"],
    "hockey": ["hockey", "nhl"],
    "soccer": ["soccer", "mls", "premier league", "futbol"],
    "fight": ["ufc", "boxing", "mma"],
    "racing": ["racing", "nascar", "f1", "formula 1", "indycar"],
}
MAX_RESULTS = 60
PAGE = 40


def tokens(q, drop_generic=False):
    words = classify.norm(q).split()
    out = []
    for w in words:
        if w in STOP or (drop_generic and w in GENERIC):
            continue
        if w not in out:
            out.append(w)
    return out[:6]


def local_day_start(now, tzo):
    """tzo = minutes the browser is behind UTC (JavaScript getTimezoneOffset); ET in winter is 300."""
    off = int(tzo) * 60
    return ((int(now) - off) // 86400) * 86400 + off


def window(when, now, tzo):
    day = local_day_start(now, tzo)
    if when == "now":
        return now, now + 1, "now"
    if when == "next":
        return now + 1, now + 4 * 3600, "next"
    if when == "tonight":
        return max(now, day + 17 * 3600), day + 24 * 3600 + 2 * 3600, "range"
    if when == "today":
        return now, max(day + 24 * 3600, now + 3 * 3600), "range"
    if when == "tomorrow":
        return day + 24 * 3600, day + 48 * 3600, "range"
    return now, now + 8 * 86400, "range"


def _word_clause(col, word):
    alts = SYN.get(word, [word])
    parts, params = [], []
    for a in alts:
        parts.append(f"(' ' || {col}) LIKE ?")
        params.append("% " + a.replace("%", "").replace("_", "") + "%")
    return "(" + " OR ".join(parts) + ")", params


def _chan(r, favs):
    return {"key": r["key"], "name": r["name"], "group": r["grp"], "chno": r["chno"] or "",
            "cat": classify.LABELS.get(r["cat"] or "", ""), "fav": r["key"] in favs}


def _prog(r):
    return {"title": r["title"], "sub": r["sub"] or "", "desc": r["descr"] or "", "start": r["start"],
            "stop": r["stop"], "cat": classify.LABELS.get(r["cat"] or "", ""), "cats": r["cats"] or ""}


def attach_now_next(conn, chans, now):
    """Adds 'now' and 'next' shows to channel cards (one query for the whole page)."""
    epgs = sorted({c.pop("_epg") for c in chans if c.get("_epg")})
    cur = {}
    for i in range(0, len(epgs), 400):
        part = epgs[i:i + 400]
        q = ("SELECT epg, start, stop, title, sub, descr, cats, cat FROM programs WHERE epg IN (%s) AND stop > ? "
             "AND start < ? ORDER BY epg, start" % ",".join("?" * len(part)))
        for r in conn.execute(q, (*part, now, now + 16 * 3600)):
            lst = cur.setdefault(r["epg"], [])
            if len(lst) < 2:
                lst.append(_prog(r))
    for ch in chans:
        e = ch.pop("_e", "")
        lst = cur.get(e, [])
        if lst and lst[0]["start"] <= now:
            ch["now"], ch["next"] = lst[0], (lst[1] if len(lst) > 1 else None)
        else:
            ch["now"], ch["next"] = None, (lst[0] if lst else None)
        ch.pop("_epg", None)
    return chans


def _with_epg(r, favs):
    d = _chan(r, favs)
    d["_epg"] = r["epg"] or ""
    d["_e"] = r["epg"] or ""
    return d


def _cat_clause(cat, now):
    return ("(c.cat = ? OR c.epg IN (SELECT epg FROM programs WHERE cat = ? AND stop > ? AND start < ?))",
            [cat, cat, now, now + 3 * 3600])


def browse(filt, favs, now, offset=0, limit=PAGE):
    """The Guide list (no search words): channel cards with what's on now and next."""
    conn = guide.connect()
    if conn is None:
        return {"ready": False, "channels": [], "more": False, "total": 0}
    try:
        where, params = ["1=1"], []
        if filt == "favorites":
            if not favs:
                return {"ready": True, "channels": [], "more": False, "total": 0}
            where.append("c.key IN (%s)" % ",".join("?" * len(favs)))
            params += sorted(favs)
        elif filt in ("sports", "news", "movies", "kids"):
            cl, p = _cat_clause(filt, now)
            where.append(cl)
            params += p
        if filt == "now" or filt in ("sports", "news", "movies", "kids"):
            where.append("c.epg IN (SELECT epg FROM programs WHERE start <= ? AND stop > ?)")
            params += [now, now]
        if filt == "next":
            where.append("c.epg IN (SELECT epg FROM programs WHERE start > ? AND start <= ?)")
            params += [now, now + 4 * 3600]
        fav_list = sorted(favs) or [""]
        order = "(c.key IN (%s)) DESC, c.chno_i IS NULL, c.chno_i, c.name_n" % ",".join("?" * len(fav_list))
        if filt == "next":
            order = "(SELECT MIN(start) FROM programs p WHERE p.epg = c.epg AND p.start > %d) IS NULL, (SELECT MIN(start) FROM programs p WHERE p.epg = c.epg AND p.start > %d), c.name_n" % (int(now), int(now))
            fav_list = []
        w = " AND ".join(where)
        total = conn.execute(f"SELECT COUNT(*) FROM channels c WHERE {w}", params).fetchone()[0]
        rows = conn.execute(f"SELECT c.* FROM channels c WHERE {w} ORDER BY {order} LIMIT ? OFFSET ?",
                            (*params, *fav_list, int(limit), int(offset))).fetchall()
        chans = attach_now_next(conn, [_with_epg(r, favs) for r in rows], now)
        return {"ready": True, "channels": chans, "more": offset + len(chans) < total, "total": total}
    finally:
        conn.close()


def _vocab(conn, now):
    words = set()
    for (n,) in conn.execute("SELECT name_n FROM channels LIMIT 30000"):
        words.update((n or "").split())
    for (n,) in conn.execute("SELECT title_n FROM programs WHERE stop > ? AND start < ? LIMIT 40000", (now, now + 2 * 86400)):
        words.update((n or "").split())
    return [w for w in words if len(w) >= 3]


def _run(conn, toks, filt, when, cat, favs, now, tzo, match_any=False):
    """Returns (channels, programs). match_any: a show or channel needs only ONE of the words (ranked by how many)."""
    joiner = " OR " if match_any else " AND "
    lo, hi, kind = window(when, now, tzo)
    # --- channels whose name, group or number match all the words
    chans = []
    if toks:
        where, params, wparts, wparams = [], [], [], []
        for t in toks:
            cl1, p1 = _word_clause("c.name_n", t)
            cl2, p2 = _word_clause("c.grp_n", t)
            wparts.append(f"({cl1} OR {cl2} OR c.chno = ?)")
            wparams += p1 + p2 + [t]
        where.append("(" + joiner.join(wparts) + ")")
        params += wparams
        if cat:
            where.append("c.cat = ?")
            params.append(cat)
        if filt == "favorites":
            where.append("c.key IN (%s)" % ",".join("?" * max(1, len(favs))))
            params += sorted(favs) or [""]
        rows = conn.execute("SELECT c.* FROM channels c WHERE " + " AND ".join(where) +
                            " ORDER BY c.chno_i IS NULL, c.chno_i, c.name_n LIMIT ?", (*params, 30)).fetchall()
        chans = attach_now_next(conn, [_with_epg(r, favs) for r in rows], now)
    # --- shows
    where, params = [], []
    if kind == "now":
        where.append("p.start <= ? AND p.stop > ?")
        params += [now, now]
    elif kind == "next":
        where.append("p.start > ? AND p.start <= ?")
        params += [lo, hi]
    else:
        where.append("p.stop > ? AND p.start < ?")
        params += [lo, hi]
    wparts, wparams = [], []
    for t in toks:
        cl, p = _word_clause("p.hay", t)
        cl2, p2 = _word_clause("ch.name_n", t)
        wparts.append(f"({cl} OR {cl2})")
        wparams += p + p2
    if wparts:
        where.append("(" + joiner.join(wparts) + ")")
        params += wparams
    if cat:
        where.append("(p.cat = ? OR ch.cat = ?)")
        params += [cat, cat]
    if filt == "favorites":
        where.append("ch.key IN (%s)" % ",".join("?" * max(1, len(favs))))
        params += sorted(favs) or [""]
    if not toks and not cat and filt not in ("favorites",) and when == "any":
        return chans, []
    title_rank = ""
    rank_params = []
    if toks and match_any:
        parts = []
        for t in toks:
            cl, p = _word_clause("p.hay", t)
            parts.append(cl)
            rank_params += p
        title_rank = "(" + " + ".join(parts) + ") DESC, "
    elif toks:
        parts = []
        for t in toks:
            cl, p = _word_clause("p.title_n", t)
            parts.append(cl)
            rank_params += p
        title_rank = "(" + " AND ".join(parts) + ") DESC, "
    sql = ("SELECT p.*, ch.key AS ckey, ch.name AS cname, ch.chno AS cchno, ch.grp AS cgrp, ch.cat AS ccat "
           "FROM programs p JOIN channels ch ON ch.key = (SELECT key FROM channels c2 WHERE c2.epg = p.epg ORDER BY c2.ord LIMIT 1) "
           "WHERE " + " AND ".join(where) + " ORDER BY " + title_rank + "p.start, ch.chno_i IS NULL, ch.chno_i LIMIT ?")
    rows = conn.execute(sql, (*params, *rank_params, MAX_RESULTS)).fetchall()
    progs = []
    for r in rows:
        d = _prog(r)
        d["channel"] = {"key": r["ckey"], "name": r["cname"], "chno": r["cchno"] or "", "group": r["cgrp"],
                        "fav": r["ckey"] in favs}
        d["on_now"] = r["start"] <= now < r["stop"]
        progs.append(d)
    return chans, progs


def search(q, filt="all", favs=frozenset(), now=0, tzo=300, when=None, cat=None, toks=None, match_any=False):
    if filt not in FILTERS:
        filt = "all"
    if when is None:
        when = {"now": "now", "next": "next"}.get(filt, "any")
    if cat is None and filt in ("sports", "news", "movies", "kids"):
        cat = filt
    conn = guide.connect()
    if conn is None:
        return {"ready": False, "channels": [], "programs": [], "corrected": None}
    try:
        toks = tokens(q) if toks is None else toks
        try:
            chans, progs = _run(conn, toks, filt, when, cat, favs, now, tzo, match_any)
            corrected = None
            if toks and not chans and not progs and not match_any:
                vocab = _vocab(conn, now)
                fixed = [(difflib.get_close_matches(t, vocab, n=1, cutoff=0.75) or [t])[0] if t not in SYN else t for t in toks]
                if fixed != toks:
                    chans, progs = _run(conn, fixed, filt, when, cat, favs, now, tzo)
                    if chans or progs:
                        corrected = " ".join(fixed)
        except sqlite3.Error:
            return {"ready": True, "channels": [], "programs": [], "corrected": None, "error": True}
        return {"ready": True, "channels": chans, "programs": progs, "corrected": corrected, "words": toks}
    finally:
        conn.close()


def interpret(question):
    """Standard (non-AI) reading of a plain-English question -> {keywords, category, when}."""
    n = " " + classify.norm(question) + " "
    when = "any"
    if re.search(r" (right now|now|currently|at the moment|on now) ", n):
        when = "now"
    elif " tonight " in n or " this evening " in n:
        when = "tonight"
    elif " tomorrow " in n:
        when = "tomorrow"
    elif re.search(r" (next|coming up|soon|starting soon) ", n):
        when = "next"
    elif re.search(r" (today|later|this afternoon) ", n):
        when = "today"
    cat = classify.category(question) or None
    kws = tokens(question, drop_generic=True)
    return {"keywords": kws, "category": cat or "any", "when": when}


def run_plan(plan, favs, now, tzo):
    cat = plan.get("category")
    cat = cat if cat in ("sports", "news", "movies", "kids") else None
    when = plan.get("when") if plan.get("when") in WHENS else "any"
    toks = []
    for k in plan.get("keywords") or []:
        for w in classify.norm(k).split():
            if w not in STOP and w not in GENERIC and w not in toks:
                toks.append(w)
    toks = toks[:6]
    # Try the plan as asked; if nothing matches, loosen it one step at a time (any of the words, then any
    # category, then any time), and say so. A small AI model sometimes guesses a category or time too tightly.
    attempts = [(toks, cat, when, False)]
    if len(toks) > 1:
        attempts.append((toks, cat, when, True))
    if cat and toks:
        attempts.append((toks, None, when, len(toks) > 1))
    if when != "any" and toks:
        attempts.append((toks, None, "any", len(toks) > 1))
    for i, (t, c_, w, anyw) in enumerate(attempts):
        res = search("", "all", favs, now, tzo, when=w, cat=c_, toks=t, match_any=anyw)
        if not res.get("ready") or res["programs"] or res["channels"]:
            break
    res["relaxed"] = bool(i and (res.get("programs") or res.get("channels")))
    res["understood"] = {"keywords": toks, "category": classify.LABELS.get(cat or "", "") or "Any", "when": when}
    return res
