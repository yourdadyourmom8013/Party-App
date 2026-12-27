#!/usr/bin/env python3
"""Family Money 0.3.0 - a tiny no-AI texting-style page for the family finance wizard.

Python standard library only. Makes no network calls of its own.
Every change to the Finance files goes through the Finance folder's own wizard.py
(subprocess), so the wizard's logic, privacy rules and dashboard refresh stay in one place.
0.3.0 adds "My Dashboard": each phone's remembered person gets one big button that opens
their own visual dashboard (dashboard_katie.html or dashboard_justin.html) inline, with a Back bar.
Only those two fixed file names are ever served from the Finance folder.

Undo puts back an exact byte-for-byte copy of the Finance files taken just before the last
change, and only if nothing else has changed them since.
"""
import csv
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import helper as helper_mod
from urllib.parse import urlparse, parse_qs

VERSION = "0.3.0"
FINANCE_DIR = Path(os.environ.get("FINANCE_DIR", "/finance")).resolve()
STATE_DIR = Path(os.environ.get("STATE_DIR", "/data")).resolve()
SITE_DIR = Path(os.environ.get("SITE_DIR", str(Path(__file__).resolve().parent / "site"))).resolve()
PORT = int(os.environ.get("PORT", "8080"))
PEOPLE = ("Justin", "Katie")
LOCK = threading.Lock()


class UserError(Exception):
    pass


# ---------------------------------------------------------------- helpers
def read_csv(name):
    p = FINANCE_DIR / name
    if not p.exists():
        return []
    with p.open("r", encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def child_env():
    env = dict(os.environ)
    env["FINANCE_DIR"] = str(FINANCE_DIR)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


HELPER = None  # set in main()


def run_wizard(args, timeout=None):
    return HELPER.run_script(FINANCE_DIR / "wizard.py", args, cwd=FINANCE_DIR, env=child_env(), timeout=timeout)


def run_payoff_summary(who):
    try:
        code, out = HELPER.run_script(FINANCE_DIR / "payoff.py", ["--summary", "--viewer", who.lower()],
                                      cwd=FINANCE_DIR, env=child_env())
        return out if code == 0 else ""
    except Exception:
        return ""


def finance_files():
    out = []
    for root, dirs, files in os.walk(FINANCE_DIR):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in files:
            p = Path(root) / f
            if p.is_symlink():
                continue
            out.append(p.relative_to(FINANCE_DIR).as_posix())
    return sorted(out)


def finance_fingerprint():
    h = hashlib.sha256()
    for rel in finance_files():
        h.update(rel.encode())
        h.update(b"\0")
        h.update((FINANCE_DIR / rel).read_bytes())
        h.update(b"\0")
    return h.hexdigest()


def undo_dir():
    return STATE_DIR / "undo"


def load_undo():
    p = undo_dir() / "undo.json"
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text("utf-8"))
    except Exception:
        return None


def clear_undo():
    d = undo_dir()
    if d.exists():
        shutil.rmtree(d)


def snapshot_before(who, label):
    """Copy the Finance folder exactly, before a change."""
    HELPER.prune_if_low()
    HELPER.archive_current_undo(undo_dir())
    clear_undo()
    snap = undo_dir() / "files"
    snap.mkdir(parents=True, exist_ok=True)
    files = finance_files()
    for rel in files:
        dst = snap / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(FINANCE_DIR / rel, dst)
    return {"who": who, "label": label, "files": files, "before": finance_fingerprint(), "time": time.time()}


def finish_snapshot(meta):
    meta["after"] = finance_fingerprint()
    (undo_dir() / "undo.json").write_text(json.dumps(meta), "utf-8")


def restore_snapshot_files(meta):
    snap = undo_dir() / "files"
    keep = set(meta["files"])
    for rel in finance_files():
        if rel not in keep:
            (FINANCE_DIR / rel).unlink()
    for rel in meta["files"]:
        src = snap / rel
        dst = FINANCE_DIR / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def money(x):
    try:
        return "${:,.2f}".format(float(x))
    except Exception:
        return str(x)


def first_number(text):
    m = re.search(r"\$?(\d+(?:,\d{3})*(?:\.\d+)?)", text or "")
    return float(m.group(1).replace(",", "")) if m else None


def private_word(answer):
    return bool(re.search(r"\bprivate\b", answer or "", re.IGNORECASE))


def extract_plain_numbers(text):
    return [float(x.replace(",", "")) for x in re.findall(r"(?<![A-Za-z0-9_-])\$?(\d+(?:,\d{3})*(?:\.\d+)?)", text or "")]


def check_who(who):
    if who not in PEOPLE:
        raise UserError("Please pick Justin or Katie.")
    return who


# ---------------------------------------------------------------- idempotency (no double saves)
def idem_path():
    return STATE_DIR / "requests.json"


def idem_load():
    try:
        return json.loads(idem_path().read_text("utf-8"))
    except Exception:
        return {}


def idem_get(rid):
    if not rid:
        return None
    return idem_load().get(rid)


def idem_put(rid, code, res):
    if not rid:
        return
    d = idem_load()
    d[rid] = {"code": code, "res": res, "at": time.time()}
    if len(d) > 300:
        for k in sorted(d, key=lambda k: d[k].get("at", 0))[: len(d) - 300]:
            del d[k]
    try:
        tmp = idem_path().with_suffix(".tmp")
        tmp.write_text(json.dumps(d), "utf-8")
        os.replace(tmp, idem_path())
    except Exception:
        pass


def clean_rid(rid):
    rid = str(rid or "")
    return rid if re.fullmatch(r"[A-Za-z0-9-]{8,64}", rid) else ""


def finance_problem():
    """Plain message if the Finance folder can't be used, else None. Never creates or changes files."""
    f = FINANCE_DIR
    if not f.is_dir() or not (f / "wizard.py").is_file() or not (f / "setup_wizard.csv").is_file():
        return "Family Money can't find the Finance folder right now. Nothing was saved. Please tell Justin."
    if not os.access(f, os.W_OK) or not os.access(f / "setup_wizard.csv", os.W_OK):
        return "Family Money can read the Finance folder but isn't allowed to save to it. Nothing was saved. Please tell Justin."
    return None


# ---------------------------------------------------------------- wizard view
def wizard_rows():
    return read_csv("setup_wizard.csv")


def target_row(step):
    tf = step["target_file"].strip()
    tid = step["target_field_or_row"].strip()
    key = {"budget.csv": "item_id", "debts.csv": "debt_id", "accounts.csv": "account_id"}.get(tf)
    if not key or tid in ("bulk_accounts", "add_buckets"):
        return None
    for r in read_csv(tf):
        if (r.get(key) or "").strip() == tid:
            return r
    return None


def is_private_answer(step):
    ans = step.get("answer") or ""
    if re.search(r"\bprivate\b", ans, re.IGNORECASE) and not re.search(r"\b(unprivate|not private)\b", ans, re.IGNORECASE):
        return True
    row = target_row(step)
    if row and str(row.get("private", "no")).strip().lower() in ("yes", "true", "1"):
        owner = str(row.get("owner", "")).strip().lower()
        by = (step.get("answered_by") or "").strip().lower()
        if owner == by or owner not in ("justin", "katie"):
            return True
    return False


def short_name(step):
    tf = step["target_file"].strip()
    tid = step["target_field_or_row"].strip()
    row = target_row(step)
    if row:
        nm = row.get("category") or row.get("name") or tid
        return re.sub(r"\s*\(.*\)\s*", " ", nm).strip() if tf == "budget.csv" and tid.startswith("bill_") else nm
    names = {"last_respondent": "who is chatting", "bulk_accounts": "accounts", "add_buckets": "extra buckets",
             "strategy": "payoff style", "citi_promo_protection": "Citi promo protection",
             "leftover_plan": "leftover cash", "qualifying_children_u17": "kids under 17"}
    if tid in ("Justin", "Katie"):
        return tid + ("'s paystub" if tf == "paychecks.csv" else "'s W-2")
    return names.get(tid, tid)


def friendly_question(step, who):
    n = int(step["step"])
    name = short_name(step)
    hint = step.get("hint", "")
    amt = first_number(hint)
    tf = step["target_file"].strip()
    tid = step["target_field_or_row"].strip()
    buttons = []
    hint_text = ""
    same = {"label": "Same as before", "answer": "same", "style": "primary"}
    skip = {"label": "Skip for now", "answer": "skip", "style": "secondary"}
    if n == 1:
        text = "Hi! Just checking who's using this."
        buttons = [{"label": "I'm " + who, "answer": who, "style": "primary"}]
    elif n in (2, 3):
        text = who + ", how much is your take-home pay each paycheck, and which days do you get paid?"
        if amt is not None:
            hint_text = "Last we had " + money(amt) + " per paycheck, twice a month (" + money(amt * 2) + " a month)."
        buttons = [dict(same), dict(skip)]
    elif n == 4:
        text = "Which checking and savings accounts do you use? Type nicknames and rough balances only, never account numbers."
        hint_text = "For example: Bills 1200, Household 800, Emergency 500"
        buttons = [dict(same), dict(skip)]
    elif tf == "budget.csv" and tid.startswith("bill_"):
        text = ("Is the " + name + " bill still about " + money(amt) + " a month?") if amt is not None else ("How much is the " + name + " bill each month?")
        if amt is not None:
            hint_text = "Last we had " + money(amt) + " a month."
            if "range" in hint:
                hint_text += " It usually runs " + hint.split("range", 1)[1].strip(" ()") + "."
        buttons = [dict(same)]
        if "cancel" in step["question"].lower():
            buttons.append({"label": "We cancelled it", "answer": "cancel", "style": "secondary"})
        buttons.append(dict(skip))
    elif tf == "budget.csv" and tid.startswith("sub_"):
        yearly = ""
        m = re.search(r"\((\d+(?:\.\d+)?)/yr\)", hint)
        if m:
            yearly = " That's " + money(m.group(1)) + " a year."
        text = "Do you want to keep " + name + "?" + ((" It's about " + money(amt) + " a month.") if amt is not None else "") + yearly
        if amt is not None:
            hint_text = "Last we had " + money(amt) + " a month."
        buttons = [{"label": "Keep it", "answer": "same", "style": "primary"},
                   {"label": "Cancel it", "answer": "cancel", "style": "secondary"}, dict(skip)]
    elif tf == "budget.csv" and tid == "add_buckets":
        text = "Do you want to add any extra budget buckets, like kids' sports or pets?"
        hint_text = "For example: Kids sports 75, Pets 60"
        buttons = [{"label": "No extra buckets", "answer": "none", "style": "primary"}, dict(skip)]
    elif tf == "budget.csv" and tid.startswith("bucket_"):
        text = "How much a month do you want to set aside for " + name + "?"
        if amt is not None:
            hint_text = "Last we had " + money(amt) + " a month."
        buttons = [dict(same), dict(skip)]
    elif tf == "debts.csv":
        text = "What's the " + name + " balance now?"
        if "APR missing" in step["question"]:
            text += " If you know the interest rate (APR), add it too, like: 5000, 24%."
        elif n == 40:
            text = "What's the Citi Retail Promo balance now? If you know the promo end date, add it too."
        if amt is not None:
            hint_text = "Last we had " + money(amt) + " (October 2026)."
            apr = re.search(r"(\d+(?:\.\d+)?)%\s*APR", step["question"])
            if apr and "missing" not in step["question"]:
                hint_text += " Interest rate " + apr.group(1) + "%."
        buttons = [dict(same), {"label": "It's paid off", "answer": "paid off", "style": "secondary"}, dict(skip)]
    elif tid == "strategy":
        text = "How do you want to pay off debts? Avalanche pays the highest interest rate first and saves the most money. Snowball pays the smallest balance first, for quick wins."
        buttons = [{"label": "Avalanche", "answer": "avalanche", "style": "primary"},
                   {"label": "Snowball", "answer": "snowball", "style": "secondary"}, dict(skip)]
    elif tid == "citi_promo_protection":
        text = "Should we set aside enough each month to pay off the Citi 0% promo before it ends in November 2027?"
        hint_text = "Right now this is on."
        buttons = [{"label": "Yes, keep it on", "answer": "on", "style": "primary"},
                   {"label": "No, turn it off", "answer": "off", "style": "secondary"}, dict(skip)]
    elif tid == "leftover_plan":
        text = "When there's money left over at the end of the month, what should happen to it?"
        hint_text = "Right now it goes to paying off debt."
        buttons = [{"label": "Pay off debt", "answer": "debt_payoff", "style": "primary"},
                   {"label": "Emergency savings", "answer": "emergency_reserve", "style": "secondary"},
                   {"label": "Split 50/50", "answer": "split_50_50", "style": "secondary"}, dict(skip)]
    elif tid == "qualifying_children_u17":
        text = "How many kids under 17 do you claim for the Child Tax Credit? This one's optional."
        hint_text = "For example: 1"
        buttons = [dict(skip)]
    elif tf == "paychecks.csv":
        text = who + ", do you want to share the numbers from your latest paystub? This is optional. Type them like the example, or skip."
        hint_text = "For example: " + re.sub(r"\s*\(or 'skip'\)", "", hint.replace("e.g. ", ""))
        buttons = [{"label": "Skip for now", "answer": "skip", "style": "primary"}]
    elif tf == "w2.csv":
        text = who + ", do you want to add last year's W-2 box numbers? Only boxes 1, 2, 16 and 17. Never your SSN or address. This is optional."
        hint_text = "For example: " + re.sub(r"\s*\(or 'skip'\)", "", hint.replace("e.g. ", ""))
        buttons = [{"label": "Skip for now", "answer": "skip", "style": "primary"}]
    else:
        text = step["question"]
        buttons = [dict(same), dict(skip)]
    return {"step": n, "section": step["section"], "text": text, "hint": hint_text, "buttons": buttons,
            "privateAllowed": n != 1, "forWho": step["owner"] if step["owner"].lower() != "either" else ""}


def describe_saved(step):
    ans = (step.get("answer") or "").strip()
    low = ans.lower()
    status = step.get("status")
    name = short_name(step)
    n = int(step["step"])
    row = target_row(step)
    tag = " 🔒 private" if is_private_answer(step) else ""
    tf = step["target_file"].strip()
    tid = step["target_field_or_row"].strip()
    if status == "skipped" or low in ("skip", "later", "pass"):
        return "Skipped " + name + " for now."
    if n == 1:
        return "Thanks! Let's get started."
    if tf == "budget.csv" and tid == "add_buckets":
        if low in ("none", "no", "same", "0"):
            return "Saved: no extra buckets."
        return "Saved: extra buckets added." + tag
    if tf == "budget.csv" and row:
        if str(row.get("active", "yes")).lower() == "no":
            return "Saved: " + name + " cancelled."
        return "Saved: " + name + " " + money(row.get("monthly_amount")) + "/mo." + tag
    if tf == "debts.csv" and row:
        if row.get("status") == "paid_off":
            return "Saved: " + name + " is paid off! 🎉" + tag
        return "Saved: " + name + " " + money(row.get("balance")) + "." + tag
    if tf == "accounts.csv":
        return "Saved: accounts." + tag
    if tf == "settings.csv":
        clean = re.sub(r"\bprivate\b", "", ans, flags=re.IGNORECASE).strip() or "saved"
        pretty = {"debt_payoff": "pay off debt", "emergency_reserve": "emergency savings",
                  "split_50_50": "split 50/50"}.get(clean.lower(), clean)
        return "Saved: " + name + " = " + pretty + "."
    if tf == "paychecks.csv":
        return "Saved: " + name + " numbers."
    if tf == "w2.csv":
        return "Saved: " + name + " numbers."
    return "Saved."


def progress(rows, who):
    total = len(rows)
    done = sum(1 for r in rows if r["status"] in ("answered", "skipped"))
    sections = []
    for r in rows:
        sec = r["section"]
        if not sections or sections[-1]["name"] != sec:
            sections.append({"name": sec, "done": 0, "total": 0})
        sections[-1]["total"] += 1
        if r["status"] in ("answered", "skipped"):
            sections[-1]["done"] += 1
    other = "Katie" if who == "Justin" else "Justin"
    mine_left = sum(1 for r in rows if r["status"] == "pending" and r["owner"].lower() in (who.lower(), "either"))
    other_left = sum(1 for r in rows if r["status"] == "pending" and r["owner"].lower() == other.lower())
    return {"done": done, "total": total, "sections": sections, "myLeft": mine_left,
            "otherLeft": other_left, "other": other}


def next_step_for(rows, who):
    for r in rows:
        if r["status"] == "pending" and r["owner"].lower() in (who.lower(), "either"):
            return r
    return None


def history_for(rows, who):
    """Only this person's own answers. The other person's answers are never sent."""
    out = []
    for r in rows:
        if r["status"] not in ("answered", "skipped"):
            continue
        if (r.get("answered_by") or "").strip().lower() != who.lower():
            continue
        if int(r["step"]) == 1:
            continue
        ans = (r.get("answer") or "").strip()
        shown = re.sub(r"\s*\bprivate\b\s*", " ", ans, flags=re.IGNORECASE).strip() or ans
        if r["status"] == "skipped":
            shown = "Skip for now"
        elif shown.lower() == "same":
            shown = "Same as before"
        out.append({"step": int(r["step"]), "section": r["section"], "question": friendly_question(r, who)["text"],
                    "answer": shown, "saved": describe_saved(r), "private": is_private_answer(r)})
    return out


def recent_logs(who):
    mine = []
    for r in read_csv("transactions.csv"):
        if (r.get("who") or "").strip().lower() != who.lower():
            continue
        mine.append({"date": r.get("date"), "amount": money(r.get("amount")), "direction": r.get("direction"),
                     "category": r.get("category"), "note": r.get("merchant_or_note", ""),
                     "private": str(r.get("private", "no")).lower() == "yes"})
    return mine[-15:]


def private_rollup_lines(who):
    """Lines like '🔒 Katie private: $12.50', exactly as payoff.py prints them for this viewer."""
    out = run_payoff_summary(who)
    return [ln.strip() for ln in out.splitlines() if ln.strip().startswith("🔒")]


def undo_info(who):
    meta = load_undo()
    if not meta or meta.get("who") != who:
        return None
    if finance_fingerprint() != meta.get("after"):
        return None
    return {"label": meta.get("label", "")}


def state(who, rollup=True):
    rows = wizard_rows()
    nxt = next_step_for(rows, who)
    # Step 1 only records who is chatting. Answer it with the chosen name.
    if nxt is not None and int(nxt["step"]) == 1 and os.access(FINANCE_DIR, os.W_OK) and os.access(FINANCE_DIR / "setup_wizard.csv", os.W_OK):
        try:
            run_wizard(["answer", "--who", who, "1", who])
            HELPER.note_our_write(finance_fingerprint())
        except helper_mod.ScriptTimeout:
            pass
        rows = wizard_rows()
        nxt = next_step_for(rows, who)
    s = {"version": VERSION, "who": who, "progress": progress(rows, who),
         "question": friendly_question(nxt, who) if nxt is not None else None,
         "history": history_for(rows, who), "logs": recent_logs(who), "undo": undo_info(who)}
    s["rollups"] = private_rollup_lines(who) if rollup else []
    return s


# ---------------------------------------------------------------- spending parser
NUM_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
             "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
             "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30,
             "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90}
INCOME_RE = re.compile(r"\b(got paid|get paid|payday|pay ?check|paid me|received|income|deposited|earned)\b", re.I)
AMOUNT_RE = re.compile(r"(?<![\w.])\$?\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?![\w])")
FILLER = {"spent", "spend", "paid", "pay", "for", "on", "bought", "buy", "of", "the", "i", "we", "a", "an",
          "dollars", "dollar", "bucks", "today", "yesterday", "was", "is", "to", "my", "our", "in", "from"}


def words_to_number(text):
    """'forty five' -> '45', for dictation."""
    toks = text.split()
    out = []
    i = 0
    while i < len(toks):
        t = toks[i].lower().strip(".,!?")
        if t in NUM_WORDS:
            val = NUM_WORDS[t]
            j = i + 1
            if val >= 20 and val % 10 == 0 and j < len(toks):
                t2 = toks[j].lower().strip(".,")
                if t2 in NUM_WORDS and NUM_WORDS[t2] < 10:
                    val += NUM_WORDS[t2]
                    j += 1
            if j < len(toks) and toks[j].lower() == "hundred":
                val *= 100
                j += 1
                if j < len(toks) and toks[j].lower() in NUM_WORDS:
                    val += NUM_WORDS[toks[j].lower()]
                    j += 1
            out.append(str(val))
            i = j
            continue
        out.append(toks[i])
        i += 1
    return " ".join(out)


def parse_spending(text):
    raw = (text or "").strip()
    if not raw:
        return {"error": "empty"}
    if len(raw) > 200:
        return {"error": "long"}
    s = raw.replace("’", "'")
    private = False
    owner = None
    if re.search(r"\bprivate(ly)?\b", s, re.I):
        private = True
        s = re.sub(r"\b(keep\s+)?private(ly)?\b", " ", s, flags=re.I)
    if re.search(r"\b(joint|shared)\b", s, re.I):
        owner = "joint"
        s = re.sub(r"\b(joint|shared)\b", " ", s, flags=re.I)
    direction = "income" if INCOME_RE.search(s) else "expense"
    s = INCOME_RE.sub(" ", s)
    s = words_to_number(s)
    amounts = AMOUNT_RE.findall(s)
    if not amounts:
        return {"error": "noamount"}
    if len(amounts) > 1:
        return {"error": "manyamounts"}
    amount = float(amounts[0].replace(",", ""))
    if amount <= 0 or amount > 1000000:
        return {"error": "badamount"}
    rest = AMOUNT_RE.sub(" ", s, count=1)
    rest = re.sub(r"[^\w\s'&/.-]", " ", rest)
    cat_words, note_words = [], []
    after_at = False
    for w in rest.split():
        lw = w.lower()
        if lw == "at" and cat_words:
            after_at = True
            continue
        if after_at:
            note_words.append(w)
            continue
        if lw in FILLER:
            continue
        cat_words.append(w)
    category = " ".join(cat_words).strip(" .,-'")
    note = " ".join(note_words).strip(" .,-'")
    if not category:
        if direction == "income":
            category = "Paycheck"
        elif note:
            category, note = note, ""
        else:
            return {"error": "nocategory"}
    if len(category) > 60:
        return {"error": "long"}
    category = category[0].upper() + category[1:]
    return {"amount": round(amount, 2), "category": category, "note": note, "direction": direction,
            "private": private, "owner": owner}


PARSE_HELP = {
    "empty": "Type an amount and what it was for.",
    "noamount": "I didn't see an amount in that.",
    "manyamounts": "I saw more than one amount. Please send one at a time.",
    "badamount": "That amount doesn't look right.",
    "nocategory": "What was it for? Add a word after the amount.",
    "long": "That's a bit long. Keep it short.",
}


# ---------------------------------------------------------------- actions
def do_answer(who, step_no, answer, private):
    rows = wizard_rows()
    try:
        step_no = int(step_no)
    except Exception:
        raise UserError("Something went wrong. Please try again.")
    step = next((r for r in rows if int(r["step"]) == step_no), None)
    if step is None:
        raise UserError("That question wasn't found.")
    if step["owner"].lower() not in (who.lower(), "either"):
        raise UserError("That question is for " + step["owner"] + ".")
    nxt = next_step_for(rows, who)
    if step["status"] != "pending" or nxt is None or int(nxt["step"]) != step_no:
        raise UserError("That question was already answered. Here's the next one.")
    answer = str(answer or "").strip()
    if not answer:
        raise UserError("Type an answer, or tap one of the buttons.")
    if len(answer) > 300:
        raise UserError("That answer is a bit long. Please shorten it.")
    if answer.startswith("-") and re.match(r"^-\s*\$?\d", answer):
        raise UserError("Please use an amount above zero, or tap Skip for now.")
    # Pay questions: the wizard stores a typed paycheck as a monthly amount unless the answer
    # says "check", "twice" or "1st". If the person typed about one paycheck (half the monthly
    # hint or less), treat it as one paycheck so it isn't saved as half.
    if step_no in (2, 3) and not private_word(answer):
        low = answer.lower()
        nums = extract_plain_numbers(answer)
        hint_per = first_number(step.get("hint", ""))
        if len(nums) == 1 and hint_per and not any(k in low for k in ("check", "twice", "1st", "month", "/mo", "per mo")):
            if nums[0] <= hint_per * 1.5:
                answer = answer + " per paycheck"
    args = ["answer", "--who", who, str(step_no), answer]
    if private and step_no != 1:
        args.append("--private")
    snap = snapshot_before(who, "answer")
    try:
        code, out = run_wizard(args)
    except helper_mod.ScriptTimeout:
        restore_snapshot_files(snap)
        HELPER.note_our_write(finance_fingerprint())
        clear_undo()
        raise UserError("The money script got stuck, so I stopped it. Your answer wasn't saved. Please try again.")
    if code != 0 or "✅" not in out:
        restore_snapshot_files(snap)
        HELPER.note_our_write(finance_fingerprint())
        clear_undo()
        HELPER.script_failed("wizard.py")
        raise UserError("Sorry, that didn't save. Please try again.")
    finish_snapshot(snap)
    HELPER.note_our_write(finance_fingerprint())
    rows = wizard_rows()
    step = next(r for r in rows if int(r["step"]) == step_no)
    return {"saved": describe_saved(step), "step": step_no}


def do_log(who, text):
    p = parse_spending(text)
    if "error" in p:
        return {"ok": False, "message": PARSE_HELP.get(p["error"], "Sorry, I didn't understand that.") +
                " Try something like: 45 groceries"}
    args = ["log", "--who", who, "--direction", p["direction"]]
    if p["private"]:
        args.append("--private")
    if p["owner"] and not p["private"]:
        args += ["--owner", p["owner"]]
    args += ["--", "{:.2f}".format(p["amount"]), p["category"]]
    if p["note"]:
        args.append(p["note"])
    snap = snapshot_before(who, "log")
    try:
        code, out = run_wizard(args)
    except helper_mod.ScriptTimeout:
        restore_snapshot_files(snap)
        HELPER.note_our_write(finance_fingerprint())
        clear_undo()
        raise UserError("The money script got stuck, so I stopped it. That entry wasn't saved. Please try again.")
    if code != 0 or "✅" not in out:
        restore_snapshot_files(snap)
        HELPER.note_our_write(finance_fingerprint())
        clear_undo()
        HELPER.script_failed("wizard.py")
        raise UserError("Sorry, that didn't save. Please try again.")
    finish_snapshot(snap)
    HELPER.note_our_write(finance_fingerprint())
    amt = money(p["amount"])
    if p["direction"] == "income":
        msg = "Saved: got paid " + amt + (" (" + p["category"] + ")" if p["category"] != "Paycheck" else "")
    else:
        msg = "Saved: " + amt + " for " + p["category"].lower()
    if p["note"]:
        msg += " at " + p["note"]
    if p["private"]:
        msg += " 🔒 private"
    elif p["owner"] == "joint":
        msg += " (joint)"
    return {"ok": True, "saved": msg + "."}


def do_undo(who):
    if (undo_dir()).exists() and HELPER.check_undo() not in ("ok", "none"):
        raise UserError("The saved Undo copy can't be used, so I didn't undo. Nothing was changed.")
    meta = load_undo()
    if not meta or meta.get("who") != who:
        raise UserError("There's nothing to undo.")
    if finance_fingerprint() != meta.get("after"):
        HELPER.check_outside_change(finance_fingerprint())
        clear_undo()
        raise UserError("Something changed the money files since then, so I didn't undo. Nothing was changed.")
    restore_snapshot_files(meta)
    ok = finance_fingerprint() == meta.get("before")
    HELPER.note_our_write(finance_fingerprint())
    clear_undo()
    if not ok:
        raise UserError("Undo didn't finish cleanly. Please tell Justin.")
    return {"undone": True, "message": "Undone. It's back to how it was before."}



# ---------------------------------------------------------------- 0.3.0 My Dashboard
# Fixed allowlist: the URL part -> (person, file name). Nothing else from /finance is ever served.
DASHBOARDS = {
    "katie": ("Katie", "dashboard_katie.html"),
    "justin": ("Justin", "dashboard_justin.html"),
}
DASH_MAX_BYTES = 5 * 1024 * 1024
REFRESH_LOCK = threading.Lock()
LAST_REFRESH = {"at": 0.0, "ok": None}
REFRESH_MIN_GAP = 20.0  # seconds; opening both dashboards back to back runs payoff.py once


def refresh_dashboards(force=False):
    """Rebuild dashboard*.html with the Finance folder's own payoff.py. Returns True/False, or None if skipped.
    payoff.py only reads the CSVs (it rewrites the three dashboard files). If it fails, the last saved
    dashboard is still shown. Never raises."""
    with REFRESH_LOCK:
        now = time.time()
        if not force and LAST_REFRESH["ok"] is not None and now - LAST_REFRESH["at"] < REFRESH_MIN_GAP:
            return LAST_REFRESH["ok"]
        script = FINANCE_DIR / "payoff.py"
        ok = False
        if script.is_file() and not script.is_symlink() and os.access(FINANCE_DIR, os.W_OK):
            try:
                with LOCK:
                    code, _out = HELPER.run_script(script, ["--dashboard"], cwd=FINANCE_DIR, env=child_env(), timeout=60)
                    ok = code == 0
                    try:
                        HELPER.note_our_write(finance_fingerprint())
                    except Exception:
                        pass
            except Exception as e:
                sys.stderr.write("dashboard refresh error: %r\n" % (e,))
                ok = False
        LAST_REFRESH["at"] = time.time()
        LAST_REFRESH["ok"] = ok
        return ok


def read_dashboard(name):
    """Read one allowlisted dashboard file. Refuses symlinks and anything outside the Finance folder."""
    if name not in {v[1] for v in DASHBOARDS.values()}:
        return None
    p = FINANCE_DIR / name
    try:
        if p.is_symlink() or not p.is_file():
            return None
        if p.resolve().parent != FINANCE_DIR:
            return None
        if p.stat().st_size > DASH_MAX_BYTES:
            return None
        return p.read_bytes()
    except OSError:
        return None


def _bar(who_label, note=""):
    color = "#1d5fc2" if who_label == "Katie" else "#c2570a"
    note_html = ('<span class="fm-note">' + note + "</span>") if note else ""
    return (
        '<div class="fm-bar" style="background:' + color + '">' 
        '<a class="fm-back" href="../">&#8249; Back</a>'
        '<span class="fm-title">' + "My Dashboard</span>"
        '<a class="fm-refresh" href="?refresh=1" aria-label="Refresh numbers">&#8635; Refresh</a>'
        "</div>" + ('<div class="fm-note-row">' + note_html + "</div>" if note_html else "")
    )


BAR_CSS = (
    "<style>.fm-bar{position:sticky;top:0;z-index:99;display:flex;align-items:center;gap:8px;"
    "padding:calc(env(safe-area-inset-top, 0px) + 8px) 10px 8px;color:#fff;"
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;}"
    ".fm-bar a{color:#fff;text-decoration:none;font-weight:700;font-size:19px;min-height:44px;"
    "display:inline-flex;align-items:center;padding:0 10px;border-radius:14px;background:rgba(255,255,255,.18);white-space:nowrap;flex:none;}"
    ".fm-title{flex:1;min-width:0;text-align:center;font-weight:700;font-size:18px;white-space:nowrap;overflow:hidden;}"
    ".fm-note-row{background:#fff1d6;color:#7a4200;font:600 16px -apple-system,BlinkMacSystemFont,sans-serif;"
    "padding:8px 12px;text-align:center;}</style>"
)


def dashboard_page(key, force=False):
    who_label, fname = DASHBOARDS[key]
    refreshed = refresh_dashboards(force=force)
    data = read_dashboard(fname)
    if data is None:
        body = ("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
                "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">"
                "<title>My Dashboard</title>" + BAR_CSS + "</head><body style=\"margin:0;font-family:-apple-system,sans-serif\">"
                + _bar(who_label) +
                "<div style=\"padding:28px 20px;font-size:21px;line-height:1.4;text-align:center\">"
                "<p>&#128202;</p><p>Your dashboard isn't ready yet.</p>"
                "<p style=\"font-size:18px;color:#555\">Tap Refresh to try again. If it still doesn't show, tell Justin.</p>"
                "</div></body></html>")
        return 404, body
    text = data.decode("utf-8", errors="replace")
    note = "" if refreshed else "Showing the last saved numbers. Tap Refresh to try again."
    bar = BAR_CSS + _bar(who_label, note)
    low = text.lower()
    i = low.find("<body")
    if i != -1:
        j = text.find(">", i)
        text = text[:j + 1] + bar + text[j + 1:] if j != -1 else bar + text
    else:
        text = bar + text
    if "</head>" in low:
        k = low.find("</head>")
        text = text[:k] + '<meta name="apple-mobile-web-app-capable" content="yes">' + text[k:]
    return 200, text


DASH_CSP = ("default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; "
            "script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")

# ---------------------------------------------------------------- HTTP
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json"),
    "/sw.js": ("sw.js", "application/javascript; charset=utf-8"),
    "/icon-180.png": ("icon-180.png", "image/png"),
    "/icon-192.png": ("icon-192.png", "image/png"),
    "/icon-512.png": ("icon-512.png", "image/png"),
    "/favicon.svg": ("favicon.svg", "image/svg+xml"),
}
CSP = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; manifest-src 'self'; "
       "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'")


class Handler(BaseHTTPRequestHandler):
    server_version = "FamilyMoney/" + VERSION
    sys_version = ""

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def send(self, code, body, ctype, cache="no-store"):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_dashboard(self, code, html):
        body = html.encode("utf-8") if isinstance(html, str) else html
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Disposition", "inline")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", DASH_CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, code, obj):
        self.send(code, json.dumps(obj), "application/json; charset=utf-8")

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urlparse(self.path)
        path = u.path
        if path in STATIC:
            name, ctype = STATIC[path]
            p = SITE_DIR / name
            if not p.exists():
                return self.send(404, "Not found", "text/plain")
            cache = "no-cache" if name.endswith((".html", ".js", ".webmanifest", ".css")) else "max-age=86400"
            return self.send(200, p.read_bytes(), ctype, cache)
        if path.startswith("/dashboard/"):
            key = path[len("/dashboard/"):]
            if key not in DASHBOARDS:
                return self.send(404, "Not found", "text/plain")
            try:
                force = (parse_qs(u.query).get("refresh") or [""])[0] == "1"
                code, html = dashboard_page(key, force=force)
            except Exception as e:
                sys.stderr.write("dashboard error: %r\n" % (e,))
                code, html = 500, "<p>The dashboard couldn't be opened. Tap Back and try again.</p>"
            return self.send_dashboard(code, html)
        if path == "/api/helper":
            try:
                with LOCK:
                    rep = HELPER.run_checks(child_env(), finance_fingerprint)
                rep["version"] = VERSION
                return self.json(200, rep)
            except Exception as e:
                sys.stderr.write("helper error: %r\n" % (e,))
                return self.json(500, {"error": "helper"})
        if path == "/api/ping":
            return self.json(200, {"ok": True, "version": VERSION})
        if path == "/healthz":
            ok = (FINANCE_DIR / "wizard.py").exists() and (FINANCE_DIR / "setup_wizard.csv").exists()
            return self.json(200 if ok else 503, {"ok": ok, "version": VERSION})
        if path == "/api/state":
            q = parse_qs(u.query)
            try:
                who = check_who((q.get("who") or [""])[0])
                rollup = (q.get("rollup") or ["1"])[0] != "0"
                with LOCK:
                    problem = finance_problem()
                    if problem:
                        return self.json(503, {"error": problem})
                    st = state(who, rollup)
                    HELPER.note_our_write(finance_fingerprint())
                    return self.json(200, st)
            except UserError as e:
                return self.json(400, {"error": str(e)})
            except Exception as e:
                sys.stderr.write("state error: %r\n" % (e,))
                return self.json(500, {"error": "Something went wrong. Please try again."})
        return self.send(404, "Not found", "text/plain")

    def do_POST(self):
        u = urlparse(self.path)
        if u.path not in ("/api/answer", "/api/log", "/api/undo"):
            return self.send(404, "Not found", "text/plain")
        if "application/json" not in (self.headers.get("Content-Type") or ""):
            return self.json(415, {"error": "Bad request"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > 4096:
                return self.json(413, {"error": "Too long"})
            body = json.loads(self.rfile.read(n).decode("utf-8") or "{}")
            who = check_who(body.get("who"))
            rid = clean_rid(body.get("id"))
            with LOCK:
                prev = idem_get(rid)
                if prev is not None:
                    # Same request arrived again (for example resent after reconnecting). Don't save twice.
                    res = dict(prev["res"])
                    res["duplicate"] = True
                    try:
                        res["state"] = state(who)
                    except Exception:
                        pass
                    return self.json(prev["code"], res)
                problem = finance_problem()
                if problem:
                    HELPER.run_checks(child_env(), finance_fingerprint)
                    return self.json(503, {"error": problem})
                try:
                    if u.path == "/api/answer":
                        res = do_answer(who, body.get("step"), body.get("answer"), bool(body.get("private")))
                    elif u.path == "/api/log":
                        res = do_log(who, body.get("text"))
                    else:
                        res = do_undo(who)
                    code = 200
                except UserError as e:
                    res, code = {"error": str(e)}, 400
                try:
                    res["state"] = state(who)
                except Exception:
                    pass
                try:
                    HELPER.note_our_write(finance_fingerprint())
                except Exception:
                    pass
                idem_put(rid, code, {k: v for k, v in res.items() if k != "state"})
            return self.json(code, res)
        except UserError as e:
            return self.json(400, {"error": str(e)})
        except Exception as e:
            sys.stderr.write("post error: %r\n" % (e,))
            return self.json(500, {"error": "Something went wrong. Please try again."})


def main():
    global HELPER
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    HELPER = helper_mod.Helper(FINANCE_DIR, STATE_DIR)
    try:
        HELPER.run_checks(child_env(), finance_fingerprint)
    except Exception as e:
        sys.stderr.write("helper startup error: %r\n" % (e,))
    HELPER.start_loop(child_env, finance_fingerprint, LOCK)
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("Family Money %s on port %d, finance dir %s" % (VERSION, PORT, FINANCE_DIR), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
