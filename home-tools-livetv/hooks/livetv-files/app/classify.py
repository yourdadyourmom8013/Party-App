"""Plain-English categories (Sports, News, Movies, Kids) from channel groups, names and guide categories."""
import re, unicodedata

WORDS = {
    "sports": ["sport", "sports", "espn", "nfl", "nba", "mlb", "nhl", "ncaa", "ncaaf", "ncaab", "football", "soccer",
               "basketball", "baseball", "hockey", "golf", "tennis", "ufc", "mma", "boxing", "wwe", "wrestling",
               "racing", "nascar", "f1", "formula 1", "motorsport", "cricket", "rugby", "olympic", "olympics", "bein",
               "dazn", "fox sports", "fs1", "fs2", "tnt sports", "sec network", "big ten", "acc network", "redzone",
               "red zone", "premier league", "la liga", "bundesliga", "serie a", "mls", "pga", "college football",
               "monday night", "sunday night", "thursday night", "bowl", "playoff", "playoffs", "pregame", "kickoff"],
    "news": ["news", "cnn", "msnbc", "fox news", "cnbc", "bbc world", "abc news", "cbs news", "nbc news", "weather",
             "bloomberg", "c-span", "cspan", "newsmax", "sky news", "headline", "newsnation", "nightly news",
             "world news", "local news", "evening news", "today show", "good morning america"],
    "movies": ["movie", "movies", "film", "films", "cinema", "hbo", "showtime", "starz", "cinemax", "tcm", "amc",
               "hallmark movies", "epix", "mgm", "flix", "feature film", "lifetime movies", "fxm", "sundance"],
    "kids": ["kids", "children", "childrens", "cartoon", "cartoons", "disney junior", "disney channel",
             "disney xd", "nick", "nickelodeon", "nick jr", "boomerang", "pbs kids", "animation",
             "animated", "babytv", "universal kids"],
}
CATS = tuple(WORDS)
_ORDER = ("kids", "sports", "news", "movies")  # 'Disney Junior' is kids even though 'movies' could also match


def norm(text):
    """lowercase, accents removed, anything that isn't a letter or digit becomes a space"""
    t = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode().lower()
    return " ".join(re.sub(r"[^a-z0-9]+", " ", t).split())


_PATTERNS = {cat: re.compile(r"(?:^| )(?:" + "|".join(re.escape(norm(w)) for w in ws) + r")(?: |$)") for cat, ws in WORDS.items()}


def category(*texts):
    hay = " " + " ".join(norm(t) for t in texts if t) + " "
    for cat in _ORDER:
        if _PATTERNS[cat].search(hay):
            return cat
    return ""


LABELS = {"sports": "Sports", "news": "News", "movies": "Movies", "kids": "Kids", "": ""}
