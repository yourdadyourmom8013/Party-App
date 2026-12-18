"""Repeats and several dates for calendar events and reminders (0.7.0). Plain date arithmetic, no outside code.

A rule (stored as JSON in the series table) looks like:
  {"freq": "daily" | "weekdays" | "weekly" | "monthly" | "yearly" | "dates",
   "interval": 1..99            every N days / weeks / months / years (daily, weekly, monthly, yearly)
   "byday": [0..6]              weekly only: Monday = 0 ... Sunday = 6 (for example Mon/Wed/Fri = [0, 2, 4])
   "monthly": "date" | "pos" | "last"   monthly only: on the same date (the 17th), on the same position
                                (the 2nd Tuesday), or on the last such weekday of the month (the last Friday)
   "end": "never" | "until" | "count", "until": "YYYY-MM-DD" (inclusive), "count": 1..500}
"dates" is a hand-picked list of days and ranges (no repeating; the rows themselves are the list).

Rules that people should know (said plainly in the app):
- The first day picked always counts as the first time, even if it isn't one of the chosen weekdays.
- "Every month on the 31st" (or 29th/30th) falls on the last day of shorter months (Feb 28, Apr 30...).
  "Every year on Feb 29" falls on Feb 28 in years without a Feb 29. (Same as 0.4.0's monthly repeat.)
- "After N times" counts every planned date from the first one, including dates that passed without being ticked off.
- Dates are calendar days in Eastern Time; a time like 9:00 AM stays 9:00 AM across daylight-saving changes.
"""
import datetime

FREQS = ("daily", "weekdays", "weekly", "monthly", "yearly")
ENDS = ("never", "until", "count")
MAX_INTERVAL = 99
MAX_COUNT = 500
MAX_YEARS = 10
DOW = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
DOW_LONG = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
MON = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
NTH = ("1st", "2nd", "3rd", "4th", "5th")


class BadRule(ValueError):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def D(s):
    return datetime.date.fromisoformat(s)


def last_of_month(y, m):
    return (datetime.date(y + (m == 12), m % 12 + 1, 1) - datetime.timedelta(days=1)).day


def add_months(y, m, k):
    t = y * 12 + (m - 1) + k
    return t // 12, t % 12 + 1


def nth_weekday(y, m, weekday, n):
    """The n-th (1..5) given weekday of a month, or None if that month doesn't have one; n = -1: the last one."""
    if n == -1:
        last = datetime.date(y, m, last_of_month(y, m))
        return last - datetime.timedelta(days=(last.weekday() - weekday) % 7)
    first = datetime.date(y, m, 1)
    d = first + datetime.timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))
    return d if d.month == m else None


def position_of(day):
    """(weekday, n, is_last) of a date: Dec 8, 2026 -> (1, 2, False) = the 2nd Tuesday."""
    d = D(day)
    return d.weekday(), (d.day - 1) // 7 + 1, d.day + 7 > last_of_month(d.year, d.month)


def parse(obj, start_day):
    """Check and normalise a rule from the phone. None/{}/{"freq": "none"} -> None (doesn't repeat).
    Raises BadRule(code) for anything odd."""
    if obj in (None, "", "none") or obj == {}:
        return None
    if not isinstance(obj, dict):
        raise BadRule("bad-repeat")
    f = obj.get("freq")
    if f in (None, "none"):
        return None
    if f not in FREQS:
        raise BadRule("bad-repeat")
    try:
        interval = int(obj.get("interval")) if obj.get("interval") not in (None, "") else 1
    except (TypeError, ValueError):
        raise BadRule("bad-repeat-interval")
    if not 1 <= interval <= MAX_INTERVAL:
        raise BadRule("bad-repeat-interval")
    rule = {"freq": f, "interval": 1 if f == "weekdays" else interval}
    start = D(start_day)
    if f == "weekly":
        bd = obj.get("byday")
        if bd in (None, []):
            bd = [start.weekday()]
        if not isinstance(bd, list) or len(bd) > 7 or not all(isinstance(x, int) and not isinstance(x, bool) and 0 <= x <= 6 for x in bd):
            raise BadRule("bad-repeat-days")
        rule["byday"] = sorted(set(bd))
    if f == "monthly":
        mode = obj.get("monthly") or "date"
        if mode not in ("date", "pos", "last"):
            raise BadRule("bad-repeat")
        wd, n, is_last = position_of(start_day)
        if mode == "pos" and n == 5:
            mode = "last"   # there is no "5th Tuesday" in most months: the 5th one is always the last one
        if mode == "last" and not is_last:
            raise BadRule("bad-repeat")
        rule["monthly"] = mode
    end = obj.get("end") or "never"
    if end not in ENDS:
        raise BadRule("bad-repeat-end")
    rule["end"] = end
    if end == "until":
        u = str(obj.get("until") or "")
        try:
            ud = D(u)
        except ValueError:
            raise BadRule("bad-repeat-end")
        if ud < start or ud.year > start.year + MAX_YEARS:
            raise BadRule("bad-repeat-end")
        rule["until"] = u
    if end == "count":
        try:
            n = int(obj.get("count"))
        except (TypeError, ValueError):
            raise BadRule("bad-repeat-count")
        if not 1 <= n <= MAX_COUNT:
            raise BadRule("bad-repeat-count")
        rule["count"] = n
    return rule


def _raw(rule, start_day):
    """Every planned date after the first, in order (no end applied). Generator of datetime.date."""
    start = D(start_day)
    f, iv = rule["freq"], rule.get("interval", 1)
    limit = start.replace(year=min(start.year + MAX_YEARS + 1, 9999)) if not (start.month == 2 and start.day == 29) else datetime.date(min(start.year + MAX_YEARS + 1, 9999), 3, 1)
    if f == "daily":
        d = start
        while True:
            d += datetime.timedelta(days=iv)
            if d > limit:
                return
            yield d
    elif f == "weekdays":
        d = start
        while True:
            d += datetime.timedelta(days=1)
            if d > limit:
                return
            if d.weekday() < 5:
                yield d
    elif f == "weekly":
        week0 = start - datetime.timedelta(days=start.weekday())
        k = 0
        while True:
            wk = week0 + datetime.timedelta(weeks=k * iv)
            if wk > limit:
                return
            for x in rule["byday"]:
                d = wk + datetime.timedelta(days=x)
                if d > start:
                    yield d
            k += 1
    elif f == "monthly":
        mode = rule.get("monthly", "date")
        wd, n, _ = position_of(start_day)
        k = 1
        while True:
            y, m = add_months(start.year, start.month, k * iv)
            if datetime.date(y, m, 1) > limit:
                return
            if mode == "date":
                d = datetime.date(y, m, min(start.day, last_of_month(y, m)))
            elif mode == "last":
                d = nth_weekday(y, m, wd, -1)
            else:
                d = nth_weekday(y, m, wd, n)
            if d is not None:
                yield d
            k += 1
    elif f == "yearly":
        k = 1
        while True:
            y = start.year + k * iv
            if y > limit.year:
                return
            yield datetime.date(y, start.month, min(start.day, last_of_month(y, start.month)))
            k += 1


def occurrences(rule, start_day, after_n=0, through=None, max_items=1000):
    """[(n, 'YYYY-MM-DD')] planned dates, n = 1 for the first day picked. Only those with n > after_n and day <= through
    (a 'YYYY-MM-DD' or None). The rule's end (until / after N times) is applied."""
    out = []
    if rule is None:
        return out
    until = rule.get("until") if rule.get("end") == "until" else None
    count = rule.get("count") if rule.get("end") == "count" else None
    def gen():
        yield D(start_day)
        yield from _raw(rule, start_day)
    n = 0
    for d in gen():
        n += 1
        ds = d.isoformat()
        if count is not None and n > count:
            break
        if until is not None and ds > until:
            break
        if through is not None and ds > through:
            break
        if n > after_n:
            out.append((n, ds))
            if len(out) >= max_items:
                break
    return out


def next_after(rule, start_day, n, day_floor=None):
    """The first planned date after occurrence n whose day is >= day_floor (if given). (n, day) or None."""
    until = rule.get("until") if rule.get("end") == "until" else None
    count = rule.get("count") if rule.get("end") == "count" else None
    k = 1
    for d in _raw(rule, start_day):
        k += 1
        ds = d.isoformat()
        if (count is not None and k > count) or (until is not None and ds > until):
            return None
        if k > n and (day_floor is None or ds >= day_floor):
            return k, ds
    return None


def legacy_rule(repeat, start_day, anchor=None):
    """0.4.0-0.6.0 reminders only had repeat = daily / weekly / monthly (monthly kept the day it was first set for)."""
    if repeat == "daily":
        return {"freq": "daily", "interval": 1, "end": "never"}
    if repeat == "weekly":
        return {"freq": "weekly", "interval": 1, "byday": [D(start_day).weekday()], "end": "never"}
    if repeat == "monthly":
        return {"freq": "monthly", "interval": 1, "monthly": "date", "end": "never", "anchor": anchor}
    return None


def legacy_value(rule, start_day):
    """What to write in the old 'repeat' column so that a rolled-back app (0.6.0 code) does something right:
    only the three plain repeats it knows, and only when they never end; anything else = 'none'
    (the rolled-back app then simply doesn't make the next one)."""
    if not rule or rule.get("end") != "never" or rule.get("interval", 1) != 1:
        return "none"
    f = rule["freq"]
    if f == "daily":
        return "daily"
    if f == "weekly" and rule.get("byday") == [D(start_day).weekday()]:
        return "weekly"
    if f == "monthly" and rule.get("monthly") == "date":
        return "monthly"
    return "none"


def short_day(ds, with_year=False):
    d = D(ds)
    return f"{MON[d.month - 1]} {d.day}" + (f", {d.year}" if with_year else "")


def join_words(xs):
    xs = list(xs)
    if len(xs) <= 1:
        return "".join(xs)
    return ", ".join(xs[:-1]) + " and " + xs[-1]


def summary(rule, start_day):
    """Plain words: 'Every Mon, Wed and Fri, 10 times'."""
    if not rule:
        return ""
    f, iv = rule["freq"], rule.get("interval", 1)
    d = D(start_day)
    if f == "dates":
        return "One of several dates"
    if f == "daily":
        s = "Every day" if iv == 1 else f"Every {iv} days"
    elif f == "weekdays":
        s = "Every weekday (Mon\u2013Fri)"
    elif f == "weekly":
        days = rule.get("byday") or [d.weekday()]
        names = join_words(DOW[x] for x in days) if len(days) > 1 else DOW_LONG[days[0]]
        s = ("Every " if iv == 1 else f"Every {iv} weeks on ") + names
    elif f == "monthly":
        mode = rule.get("monthly", "date")
        wd, n, _ = position_of(start_day)
        what = (f"on the {d.day}{'th' if 11 <= d.day <= 13 else {1: 'st', 2: 'nd', 3: 'rd'}.get(d.day % 10, 'th')}" if mode == "date"
                else f"on the last {DOW_LONG[wd]}" if mode == "last" else f"on the {NTH[n - 1]} {DOW_LONG[wd]}")
        s = ("Every month " if iv == 1 else f"Every {iv} months ") + what
    else:
        s = ("Every year on " if iv == 1 else f"Every {iv} years on ") + short_day(start_day)
    if rule.get("end") == "until":
        s += ", until " + short_day(rule["until"], D(rule["until"]).year != d.year)
    elif rule.get("end") == "count":
        s += ", " + (f"{rule['count']} times" if rule["count"] != 1 else "once")
    return s
