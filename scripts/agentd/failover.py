"""Failover when a seat's provider says its usage or credit has run out (task 958c432b; plan: SG-1/plans/model-exhaustion-failover/Plan.md).

The decision lives here as plain functions so it can be tested without a seat. The manager owns the trigger (the provider's own limit signal, `seat.unavailable`),
the evidence of allowance and the switch itself (`seat.switch`, which carries the conversation). Nothing here polls and nothing here chooses a model by itself: the
choice is the one lookup, `model.select` with pick=closest (lib/model-select.ts).

Modes, read from .AppData/failover-settings.json on every event (so `off` stops it at once):
  off     nothing happens.
  shadow  the decision is made and recorded (`failover.decided`); no seat is switched.
A missing file is off: the feature does nothing until someone writes the file, so code that has not been released and switched on on purpose can never act by accident.
  on      the decision is carried out through seat.switch.
"""
import json
import os
import time

MODES = ("off", "shadow", "on")
PROVEN_RUNTIMES = ("claude", "codex", "antigravity")
FALLBACK_TARGETS = {
    "claude": ("codex",),
    "codex": ("claude",),
    "antigravity": ("codex",),           # SG-1-PSS7M-0736: Neon falls back to Codex only, never Claude
}
MIN_WAIT_S = 600                         # a limit that clears sooner than this is waited out, not worked around
MAX_DROP = 15                            # intelligence points a fallback may lose against the model that ran out; beyond that the seat holds
TARGET_CAP = 3                           # seats one outage may send to the same model
MAX_TRIES = 2                            # candidates tried before the seat holds as it does today
TRIGGER_REASONS = ("usage_limit", "credit")
MAX_USED_PERCENT = 85                    # a target whose busiest window is this full or fuller is not proof of allowance (a seat can use the rest in one long turn)


def settings_path():
    return os.environ.get("DEVFLOW_FAILOVER_FILE") or os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), ".AppData", "failover-settings.json")


def read_settings(path=None):
    """{"mode", "agents"}. A missing, unreadable or unknown file is off: failover acts only when the file says shadow or on. `agents` empty means every agent."""
    try:
        with open(path or settings_path()) as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return {"mode": "off", "agents": [], "maxUsedPercent": MAX_USED_PERCENT}
    mode = raw.get("mode") if isinstance(raw, dict) else None
    agents = [str(a).lower() for a in (raw.get("agents") or [])] if isinstance(raw, dict) and isinstance(raw.get("agents"), list) else []
    used = raw.get("maxUsedPercent") if isinstance(raw, dict) else None
    # optional: how full a target may be and still count as having allowance. Only a whole number from 50 to 99 is taken; anything else is the default.
    used = used if isinstance(used, int) and not isinstance(used, bool) and 50 <= used <= 99 else MAX_USED_PERCENT
    return {"mode": mode if mode in MODES else "off", "agents": agents, "maxUsedPercent": used}


def applies_to(settings, agent):
    return settings["mode"] != "off" and (not settings["agents"] or str(agent or "").lower() in settings["agents"])


def long_enough(down, now=None):
    """Only an outage that will last is worth a switch. Credit has no reset time (a person has to fund it), so it always is. A usage limit counts when its stated
    reset is more than MIN_WAIT_S away. A reset in the past, or a limit the provider gave no time for, is not acted on (an old record read again, or no evidence)."""
    if not down or down.get("reason") not in TRIGGER_REASONS:
        return False
    if down["reason"] == "credit":
        return True
    try:
        import datetime
        at = datetime.datetime.fromisoformat(str(down.get("resets_at")).replace("Z", "+00:00")).timestamp()
    except (ValueError, TypeError):
        return False
    return at - (time.time() if now is None else now) > MIN_WAIT_S


def selector_for(home_model, runtimes, exclude):
    return {"pick": "closest", "to": home_model, "runtime": ",".join(runtimes), "maxDrop": MAX_DROP, "exclude": list(exclude)}


def other_runtimes(source_runtime, home_runtime=None):
    """The runtimes a conversation can move to from `source_runtime`. (The same runtime shares the account that just ran out; Antigravity falls back to Codex only and never hops onward to Claude.)"""
    targets = list(FALLBACK_TARGETS.get(source_runtime, ()))
    if home_runtime and home_runtime != source_runtime:
        allowed = {home_runtime, *FALLBACK_TARGETS.get(home_runtime, ())}
        targets = [r for r in targets if r in allowed]
    return targets


async def _call(fn, *args):
    out = fn(*args)
    return await out if hasattr(out, "__await__") else out


async def decide(home_model, source_runtime, select, evidence, tried=(), counts=None, home_runtime=None):
    """What to do about one stopped seat. `select(selector)` is the one lookup, `evidence(runtime)` is the provider's own proof that a runtime has allowance (or None);
    either may be a plain function or a coroutine. Returns {"action": "switch", "target": {...}, "evidence": {...}, "attempts": [...]} or {"action": "hold", "why": "...",
    "attempts": [...]}. A lookup that finds nothing is a hold, never an error: the seat then waits exactly as it does today."""
    runtimes = other_runtimes(source_runtime, home_runtime=home_runtime)
    if not runtimes:
        if home_runtime and home_runtime != source_runtime and source_runtime in FALLBACK_TARGETS:
            return {"action": "hold", "kind": "no_candidate", "why": f"a {home_runtime} seat on {source_runtime} fallback has no other allowed fallback runtime", "attempts": []}
        return {"action": "hold", "kind": "unsupported", "why": f"a {source_runtime} seat cannot be switched yet: only Claude, Codex and Antigravity (to Codex) today", "attempts": []}
    counts = counts or {}
    excluded, attempts = list(tried), []
    for _ in range(MAX_TRIES):
        answer = await _call(select, selector_for(home_model, runtimes, excluded))
        if not isinstance(answer, dict) or not answer.get("ok"):
            reason = (answer or {}).get("reason") if isinstance(answer, dict) else None
            # a lookup that says "nothing matches" is a real answer (no_candidate); one that could not be asked or read is not (no_answer): the API key is only for the first
            return {"action": "hold", "kind": "no_candidate" if reason else "no_answer", "why": reason or "the model lookup gave no answer", "attempts": attempts}
        target = {k: answer.get(k) for k in ("id", "apiId", "runtime", "label", "why", "gap", "asOf")}
        if counts.get(target["id"], 0) >= TARGET_CAP:
            attempts.append({"id": target["id"], "skipped": f"{TARGET_CAP} seats already sent there for this outage"})
            excluded.append(target["id"])
            continue
        proof = await _call(evidence, target["runtime"])
        if not proof:
            attempts.append({"id": target["id"], "skipped": f"no proof that {target['runtime']} has allowance"})
            excluded.append(target["id"])
            continue
        return {"action": "switch", "target": target, "evidence": proof, "attempts": attempts}
    return {"action": "hold", "kind": "no_candidate", "why": "no candidate had proven allowance and room", "attempts": attempts}


def codex_proof(reading, max_used=MAX_USED_PERCENT):
    """Allowance from Codex's own `account/rateLimits/read`. Proof needs the provider to say ordinary usage is allowed, nothing reached, and both windows under `max_used` percent."""
    if not isinstance(reading, dict):
        return None
    limits = reading.get("rateLimits") or {}
    if reading.get("ordinaryUsageAllowed") is False or limits.get("rateLimitReachedType") or limits.get("spendControlReached"):
        return None
    used = [w.get("usedPercent") for w in (limits.get("primary"), limits.get("secondary")) if isinstance(w, dict) and w.get("usedPercent") is not None]
    if not used or max(used) >= max_used:
        return None
    return {"source": "codex account/rateLimits/read", "usedPercent": max(used), "limitPercent": max_used, "plan": limits.get("planType")}


def claude_proof(rate_limits, read_at_ms, now_ms, max_age_ms=15 * 60_000, max_used=MAX_USED_PERCENT):
    """Allowance from Claude's own statusline reading, as the manager received it from a live seat: both windows under `max_used` percent and the reading recent."""
    if not isinstance(rate_limits, dict) or not read_at_ms or now_ms - read_at_ms > max_age_ms:
        return None
    used = [w.get("used_percentage") for w in (rate_limits.get("five_hour"), rate_limits.get("seven_day")) if isinstance(w, dict) and w.get("used_percentage") is not None]
    if not used or max(used) >= max_used:
        return None
    return {"source": "claude statusline rate_limits", "usedPercent": max(used), "limitPercent": max_used, "ageMs": now_ms - read_at_ms}


class Ledger:
    """One entry per outage: which seats have been decided and how many went to each target. A seat is decided once per outage, so a repeated event for the same limit
    (every seat on the account hears the same one) never picks it twice."""

    def __init__(self):
        self.outages = {}

    def entry(self, key):
        return self.outages.setdefault(key, {"seats": set(), "counts": {}})

    def claim(self, key, seat_id):
        e = self.entry(key)
        if seat_id in e["seats"]:
            return None
        e["seats"].add(seat_id)
        return e

    def sent(self, key, target_id):
        e = self.entry(key)
        e["counts"][target_id] = e["counts"].get(target_id, 0) + 1


# ---- what the owner reads (F7): plain English, one line per switch and one per return -----------------------------------------------------------------------------------------

def plain_name(label):
    """A registry label without the decoration after its name: 'Haiku 5.5 \u26a1 1M' becomes 'Haiku 5.5'. Falls back to the text it was given."""
    out = []
    for ch in str(label or ""):
        if ord(ch) > 126:
            break
        out.append(ch)
    return "".join(out).strip() or str(label or "")


def _stamp(moment, beside=None):
    """A UTC time as a person reads it: "15:30 UTC", with the day in front ("28 Nov 09:01 UTC") when it is not the day of `beside`."""
    import datetime
    day = ""
    if beside is not None:
        other = datetime.datetime.fromtimestamp(beside, datetime.timezone.utc)
        if other.date() != moment.date():
            day = f"{moment.day} {moment.strftime('%b')} "
    return day + moment.strftime("%H:%M UTC")


def _clock(iso, beside=None):
    try:
        import datetime
        return _stamp(datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone(datetime.timezone.utc), beside)
    except (ValueError, TypeError):
        return None


def _not_before(epoch, beside=None):
    """The first whole minute at or after `epoch`: a return is never promised for a minute that is over before it can happen."""
    import datetime
    import math
    return _stamp(datetime.datetime.fromtimestamp(math.ceil(epoch / 60) * 60, datetime.timezone.utc), beside)


def switch_line(agent, provider, reason, resets_at, to_name, runtime_name, home_name, earliest_return=None, moved_at=None):
    """The one channel line when a seat is moved off a model whose usage or credit ran out. `earliest_return` (epoch seconds) is when the manager's return timer can first
    fire: the later of the reset and the minimum stay on a fallback. None means no timer is set, so no return is promised (SG-2-AB9VN-0046)."""
    what = "credit" if reason == "credit" else "usage"
    when = _clock(resets_at, moved_at) if reason != "credit" else None
    tail = f" until about {when}" if when else (" and needs topping up" if reason == "credit" else "")
    moved = f"{agent} ran out of {provider} {what}{tail}. It is now running on {to_name} ({runtime_name}) with its whole conversation"
    if reason == "credit":
        return f"{moved}, and can be moved back to {home_name} once the credit is topped up."
    if earliest_return is None:
        return f"{moved}. No reset time was given, so it stays there until it is moved back to {home_name}."
    return f"{moved}, and goes back to {home_name} by itself, at {_not_before(earliest_return, moved_at)} at the earliest."


def return_line(agent, home_name):
    return f"{agent} is back on {home_name}, with its whole conversation."

