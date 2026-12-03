"""What is left of the Gemini plan behind Antigravity (agy), read from agy itself.

`agy -p "/usage" --output-format json` answers without calling a model (0 turns, 0 tokens; probed on agy 1.5.9, 14 Nov 2026). It names each group of models
and, for each, a weekly and a five-hour bucket: `remaining_fraction` (0..1) and `reset_time` (UTC). The plan allowance belongs to the Google account, so one
reading covers every seat on this machine that signs in with it."""
from datetime import datetime
import json
import re
import subprocess
import threading
import time

CACHE_S = 60          # the window is read every minute at most; agy answers in about a second
TIMEOUT_S = 30


def parse_usage(text):
    """The groups in agy's `/usage` json, or None when it is not that shape. A bucket without a number is left out: never a guessed one."""
    try:
        doc = json.loads(text)
    except (TypeError, ValueError):
        return None
    if not isinstance(doc, dict) or doc.get("status") != "SUCCESS":
        return None
    groups = (((doc.get("command") or {}).get("data") or {}).get("groups"))
    if not isinstance(groups, list):
        return None
    out = []
    for g in groups:
        if not isinstance(g, dict) or not g.get("name"):
            continue
        buckets = []
        for b in g.get("buckets") or []:
            frac = b.get("remaining_fraction") if isinstance(b, dict) else None
            if isinstance(frac, bool) or not isinstance(frac, (int, float)):
                continue
            frac = min(1.0, max(0.0, float(frac)))
            buckets.append({"window": b.get("window") or "", "name": b.get("name") or "", "remaining_fraction": frac,
                            "used_percent": round((1.0 - frac) * 100, 1), "reset_time": b.get("reset_time") or None})
        out.append({"name": g["name"], "models": _models(g.get("description")), "buckets": buckets})
    return out


def _models(description):
    text = str(description or "")
    return text.split(":", 1)[1].strip() if ":" in text else ""


def model_quota(reading, families, now):
    """Classify explicit current buckets for all supplied native model families."""
    if not reading.get("ok") or not families:
        return "unverified"
    groups = reading["groups"]
    for family in families:
        names = [
            group for group in groups
            if family in {
                re.sub(r"[^a-z0-9]+", "-", name.strip().lower()).strip("-")
                for name in group["models"].split(",")
            }
        ]
        if len(names) != 1:
            return "unverified"
        windows = {}
        for bucket in names[0]["buckets"]:
            window = bucket["window"]
            if window not in {"weekly", "5h"}:
                continue
            if window in windows:
                return "unverified"
            try:
                reset = datetime.fromisoformat(str(bucket["reset_time"]).replace("Z", "+00:00"))
                if reset.tzinfo is None or reset.timestamp() <= now:
                    return "unverified"
            except ValueError:
                return "unverified"
            windows[window] = bucket["remaining_fraction"]
        if windows.keys() != {"weekly", "5h"}:
            return "unverified"
        if any(fraction <= 0 for fraction in windows.values()):
            return "exhausted"
    return "available"


class QuotaReader:
    """Runs agy and keeps the last answer. `run` is injectable for tests: (argv, timeout) -> (returncode, stdout).

    One agy run at a time (single flight): callers that arrive while it runs wait for it, so a burst of window refreshes starts one process, not one each.
    An answer older than CACHE_S is still returned at once while a fresh read runs in the background, because agy takes seconds to start on a busy machine
    and the window must not wait for it (its `read_at` says how old the numbers are). Only the very first call, with nothing cached, waits."""

    def __init__(self, program, run=None, clock=time.time):
        self.program, self.clock = program, clock
        self.run = run or self._run
        self.cached = None
        self.at = 0.0
        self.lock = threading.Lock()          # held while agy runs
        self.refreshing = False

    @staticmethod
    def _run(argv, timeout):
        done = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)
        return done.returncode, done.stdout

    def read(self):
        """{ok: True, groups, read_at} or {ok: False, reason}. A failed read never replaces a good one."""
        if not self.program:
            return {"ok": False, "reason": "agy is not installed on this machine"}
        now = self.clock()
        if self.cached and now - self.at < CACHE_S:
            return self.cached
        if self.cached:                       # stale: answer now, refresh behind it
            if not self.refreshing:
                self.refreshing = True
                threading.Thread(target=self._refresh_quietly, daemon=True).start()
            return self.cached
        return self._refresh()

    def _refresh_quietly(self):
        try:
            self._refresh()
        finally:
            self.refreshing = False

    def _refresh(self):
        with self.lock:
            now = self.clock()
            if self.cached and now - self.at < CACHE_S:
                return self.cached            # another caller read it while this one waited for the lock
            sample = self.read_fresh()
            if not sample["ok"]:
                return self.cached or sample
            self.cached = sample
            self.at = self.clock()
            return self.cached

    def read_fresh(self):
        """Query Antigravity now and return any failure without using the UI cache."""
        if not self.program:
            return {"ok": False, "reason": "agy is not installed on this machine"}
        try:
            code, stdout = self.run([self.program, "-p", "/usage", "--output-format", "json"], TIMEOUT_S)
        except (OSError, subprocess.SubprocessError) as error:
            return {"ok": False, "reason": f"agy could not run: {type(error).__name__}"}
        groups = parse_usage(stdout) if code == 0 else None
        if groups is None:
            return {"ok": False, "reason": "agy gave no usage reading (not signed in, or its /usage output changed)"}
        return {"ok": True, "groups": groups, "read_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.clock()))}
