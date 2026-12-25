"""Family Money 0.2.0 Helper (server side). Plain rules only, no AI, no network calls.

Checks the Finance folder and the money scripts, keeps a short plain-English list in the
app's own data folder, and only fixes what is safe:
- stops a stuck wizard.py / payoff.py run (that one subprocess only)
- removes its OWN old Undo copies in its own data folder when disk space is low (keeps the latest)
It never edits the Finance files, never creates them to "fix" a missing folder, never touches
Murmur's vault or settings, and never restarts anything.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

MAX_INCIDENTS = 40


def redact(text):
    """Remove links, long tokens, and anything that looks like a money amount."""
    s = str(text if text is not None else "")
    s = re.sub(r"\b(?:https?|wss?)://\S+", "[link removed]", s, flags=re.I)
    s = re.sub(r"\$[\d,]+(?:\.\d+)?", "[amount]", s)
    s = re.sub(r"\b\d[\d,]*\.\d+\b", "[amount]", s)
    s = re.sub(r"\b[0-9a-f]{32,}\b", "[removed]", s, flags=re.I)
    s = re.sub(r"[\u0000-\u001f\u007f]", " ", s)
    return s[:300]


class ScriptTimeout(Exception):
    pass


class Helper:
    def __init__(self, finance_dir, state_dir, timeout=None, interval=None, disk_low_mb=None):
        self.finance = Path(finance_dir)
        self.state = Path(state_dir)
        self.file = self.state / "helper.json"
        self.timeout = float(timeout if timeout is not None else os.environ.get("SCRIPT_TIMEOUT", "45"))
        self.interval = float(interval if interval is not None else os.environ.get("HELPER_INTERVAL", "60"))
        self.disk_low = float(disk_low_mb if disk_low_mb is not None else os.environ.get("DISK_LOW_MB", "200")) * 1024 * 1024
        self.lock = threading.RLock()
        self.data = {"v": 1, "incidents": [], "open": {}, "needsYou": {}, "lastFp": None, "lastOurs": None}
        self.checks = {}
        self._load()

    # ---------------------------------------------------------- persistence
    def _load(self):
        try:
            if self.file.exists():
                d = json.loads(self.file.read_text("utf-8"))
                if isinstance(d, dict) and d.get("v") == 1:
                    self.data.update(d)
        except Exception:
            pass

    def _save(self):
        try:
            self.state.mkdir(parents=True, exist_ok=True)
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.data), "utf-8")
            os.replace(tmp, self.file)
        except Exception:
            pass

    def add(self, kind, text, level="fixed"):
        with self.lock:
            items = self.data["incidents"]
            now = time.time()
            if items and items[-1]["kind"] == kind and now - items[-1]["at"] < 600:
                items[-1]["count"] = items[-1].get("count", 1) + 1
                items[-1]["at"] = now
            else:
                items.append({"at": now, "kind": kind, "text": redact(text), "level": level})
            if len(items) > MAX_INCIDENTS:
                del items[: len(items) - MAX_INCIDENTS]
            self._save()

    def set_problem(self, part, kind, text, level="needs-you"):
        """Record a problem that stays open until it clears. Saved on disk so a restart keeps it."""
        with self.lock:
            if part in self.data["open"]:
                if level == "needs-you":
                    self.data["needsYou"][part] = True
                    self._save()
                return
            self.data["open"][part] = {"kind": kind, "since": time.time()}
            if level == "needs-you":
                self.data["needsYou"][part] = True
            self.add(kind, text, level)
            self._save()

    def clear_problem(self, part, kind, text):
        with self.lock:
            if part not in self.data["open"]:
                return
            del self.data["open"][part]
            self.data["needsYou"].pop(part, None)
            self.add(kind, text, "fixed")
            self._save()

    # ---------------------------------------------------------- subprocess
    def run_script(self, script, args, cwd=None, env=None, timeout=None):
        """Run one Finance script. If it takes too long, stop that one process and raise ScriptTimeout."""
        t = self.timeout if timeout is None else timeout
        cmd = [sys.executable, str(script)] + [str(a) for a in args]
        p = subprocess.Popen(cmd, cwd=str(cwd or self.finance), env=env, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, text=True, start_new_session=True)
        try:
            out, err = p.communicate(timeout=t)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except Exception:
                p.kill()
            try:
                p.communicate(timeout=5)
            except Exception:
                pass
            name = Path(script).name
            self.add("script-stuck", "The money script " + name + " got stuck for more than " + str(int(t)) +
                     " seconds, so I stopped that one run. Nothing else was stopped.", "fixed")
            raise ScriptTimeout(name)
        return p.returncode, (out or "") + (err or "")

    def script_failed(self, name, detail=""):
        self.add("script-failed", "The money script " + name + " reported an error. Nothing was changed by the helper.", "fixed")

    # ---------------------------------------------------------- snapshots / disk
    def old_dir(self):
        return self.state / "undo-old"

    def archive_current_undo(self, undo_dir):
        """Keep the previous Undo copy as an old copy (in our own data folder) instead of dropping it."""
        try:
            if undo_dir.exists() and (undo_dir / "undo.json").exists():
                self.old_dir().mkdir(parents=True, exist_ok=True)
                dst = self.old_dir() / ("snap-" + str(int(time.time() * 1000)))
                shutil.move(str(undo_dir), str(dst))
        except Exception:
            pass

    def free_bytes(self):
        try:
            return shutil.disk_usage(self.state).free
        except Exception:
            return None

    def prune_if_low(self):
        free = self.free_bytes()
        if free is None or free >= self.disk_low:
            with self.lock:
                if "disk" in self.data["open"]:
                    self.clear_problem("disk", "disk-ok", "There is enough free space again.")
            return 0
        old = self.old_dir()
        removed = 0
        if old.exists():
            for d in sorted(old.iterdir()):
                if d.is_dir() and d.name.startswith("snap-"):
                    shutil.rmtree(d, ignore_errors=True)
                    removed += 1
        if removed:
            self.add("disk-pruned", "Space on the Umbrel was getting low, so I removed " + str(removed) +
                     " old Undo " + ("copy" if removed == 1 else "copies") + " that Family Money keeps in its own folder. "
                     "The latest Undo copy was kept. Nothing in the Finance folder was touched.", "fixed")
        free = self.free_bytes()
        if free is not None and free < self.disk_low:
            self.set_problem("disk", "disk-low", "Space on the Umbrel is low. Undo may not work until there is more room. "
                             "Please tell Grok: 'Family Money says disk space is low.'", "needs-you")
        return removed

    def check_undo(self):
        undo = self.state / "undo"
        meta_p = undo / "undo.json"
        if not undo.exists():
            self.clear_problem("undo", "undo-ok", "The Undo copy is fine again.")
            return "none"
        problem = None
        if not meta_p.exists():
            # a snapshot that was started but never finished (for example the app stopped mid-save)
            problem = "unfinished"
        else:
            try:
                meta = json.loads(meta_p.read_text("utf-8"))
                files = meta.get("files")
                if not isinstance(files, list) or "after" not in meta or "before" not in meta:
                    problem = "unreadable"
                else:
                    for rel in files:
                        if not (undo / "files" / rel).is_file():
                            problem = "incomplete"
                            break
            except Exception:
                problem = "unreadable"
        if problem:
            self.set_problem("undo", "undo-unusable", "The saved Undo copy can't be used, so Undo for the last change isn't available. "
                             "Nothing in the Finance folder was changed. Please tell Grok: 'Family Money's Undo copy is unusable.'", "needs-you")
            return problem
        self.clear_problem("undo", "undo-ok", "The Undo copy is fine again.")
        return "ok"

    # ---------------------------------------------------------- outside changes
    def note_our_write(self, fp):
        with self.lock:
            self.data["lastOurs"] = fp
            self.data["lastFp"] = fp
            self._save()

    def check_outside_change(self, fp):
        with self.lock:
            last = self.data.get("lastFp")
            if last is None:
                self.data["lastFp"] = fp
                self._save()
                return False
            if fp != last:
                self.data["lastFp"] = fp
                self._save()
                if fp != self.data.get("lastOurs"):
                    self.add("outside-change", "The money files were changed outside Family Money (probably Murmur). That's fine.", "info")
                    return True
            return False

    # ---------------------------------------------------------- checks
    def check_finance(self, env=None):
        f = self.finance
        res = {"folder": "ok", "writable": "ok", "wizard": "ok", "payoff": "ok"}
        if not f.is_dir() or not (f / "wizard.py").is_file() or not (f / "setup_wizard.csv").is_file():
            res.update(folder="missing", writable="unknown", wizard="unknown", payoff="unknown")
            self.set_problem("finance", "finance-missing", "Family Money can't find the Finance folder from Murmur. "
                             "I didn't create or change anything. Please tell Grok: 'Family Money can't find the Finance folder.'")
            self.checks = res
            return res
        writable = os.access(f, os.W_OK) and all(os.access(f / n, os.W_OK) for n in
                                                 ("setup_wizard.csv", "settings.csv", "budget.csv", "transactions.csv") if (f / n).exists())
        if not writable:
            res["writable"] = "read-only"
            self.set_problem("finance", "finance-readonly", "Family Money can read the Finance folder but isn't allowed to save to it. "
                             "I didn't change anything. Please tell Grok: 'Family Money says the Finance folder is read-only.'")
        # wizard.py status: reads only
        try:
            code, out = self.run_script(f / "wizard.py", ["status"], env=env, timeout=min(self.timeout, 30))
            if code != 0 or "Setup Wizard" not in out:
                res["wizard"] = "error"
        except ScriptTimeout:
            res["wizard"] = "stuck"
        except Exception:
            res["wizard"] = "error"
        try:
            code, out = self.run_script(f / "payoff.py", ["--help"], env=env, timeout=min(self.timeout, 30))
            if code != 0 or "payoff" not in out.lower():
                res["payoff"] = "error" if (f / "payoff.py").exists() else "missing"
        except ScriptTimeout:
            res["payoff"] = "stuck"
        except Exception:
            res["payoff"] = "error"
        bad = [k for k in ("wizard", "payoff") if res[k] != "ok"]
        if bad:
            names = " and ".join(k + ".py" for k in bad)
            self.set_problem("scripts", "scripts-failed", "The money script " + names + " didn't run properly. "
                             "Please tell Grok: 'Family Money says " + names + " didn't run.'")
        else:
            self.clear_problem("scripts", "scripts-ok", "The money scripts are running again.")
        if writable and not bad:
            self.clear_problem("finance", "finance-ok", "Family Money can reach the Finance folder again. Everything's fine now.")
        elif not bad and "finance" in self.data["open"] and self.data["open"]["finance"].get("kind") == "finance-missing":
            # folder is back but read-only: switch the open problem to read-only
            with self.lock:
                self.data["open"].pop("finance", None)
                self._save()
            self.set_problem("finance", "finance-readonly", "Family Money can read the Finance folder but isn't allowed to save to it. "
                             "I didn't change anything. Please tell Grok: 'Family Money says the Finance folder is read-only.'")
        self.checks = res
        return res

    def run_checks(self, env=None, fingerprint=None):
        with self.lock:
            self.check_finance(env)
            self.check_undo()
            self.prune_if_low()
            if fingerprint is not None and self.checks.get("folder") == "ok":
                try:
                    self.check_outside_change(fingerprint())
                except Exception:
                    pass
            return self.report()

    def start_loop(self, env_fn, fingerprint, lock):
        def loop():
            while True:
                time.sleep(self.interval)
                try:
                    with lock:
                        self.run_checks(env_fn(), fingerprint)
                except Exception as e:
                    sys.stderr.write("helper error: %r\n" % (e,))
        t = threading.Thread(target=loop, daemon=True)
        t.start()

    def status(self):
        if self.data["needsYou"]:
            return "needs-you"
        day = time.time() - 86400
        if any(i["at"] >= day and i["level"] == "fixed" for i in self.data["incidents"]):
            return "fixed"
        return "good"

    def report(self):
        with self.lock:
            return {"status": self.status(), "checks": dict(self.checks),
                    "incidents": list(reversed(self.data["incidents"][-20:])),
                    "open": sorted(self.data["open"].keys())}
