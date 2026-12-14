"""Why an agent cannot run: read the runtime's own words and name the real reason (plan 5m, contract v0.12).

A Claude Code transcript writes a failure as a top-level assistant record with "isApiErrorMessage": true, an `error` class
and, for a limit, `quotaLimits` with the reset time. Real records seen 26 Oct to 2 Nov 2026 are in fixtures/claude-errors.jsonl.
A bare exit code never reaches a person: an unknown failure still carries the runtime's own text.

Every other runtime has no transcript record, so its adapter hands the runtime's own error text (stderr, the error line on screen or the
error event) to `classify_runtime_text(runtime, text)`, which returns the same reason record. The wording it matches is in
fixtures/runtime-errors.json with where each line came from. Wording that was never seen is not guessed: it comes back `unknown` with the text."""
import re
import time
from datetime import datetime, timezone

REASONS = ("usage_limit", "rate_limit", "credit", "login_expired", "crash", "unknown")


def _iso(epoch):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def _iso_from_absolute(value):
    """A runtime's own absolute reset time as the same ISO form `_iso` gives, or None when it cannot be read.
    A time with no zone is taken as UTC, which is what the runtimes we have seen print."""
    text = str(value or "").strip().replace(" ", "T", 1)
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        stamp = datetime.fromisoformat(text)
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return stamp.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _text(rec):
    content = (rec.get("message") or {}).get("content")
    if isinstance(content, list) and content and isinstance(content[0], dict):
        return str(content[0].get("text") or "")
    return ""


def classify_claude_error(rec, credential_id=None, now=None):
    """The reason record for one Claude error record, or None when the record is not an error."""
    if not isinstance(rec, dict) or rec.get("isApiErrorMessage") is not True:
        return None
    error, text = str(rec.get("error") or ""), _text(rec)
    low = text.lower()
    model = (rec.get("message") or {}).get("model")
    out = {"reason": "unknown", "model": model if model and model != "<synthetic>" else None, "resets_at": None,
           "raw_text": text[:400], "nothing_ran": True}
    if _PROVIDER_BLOCK.search(text):
        # A Cloudflare "Attention Required" 403 from the API gateway is a block, not a sign-in problem, although Claude tags it authentication_failed and
        # prints "Please run /login" (13 Nov 2026: the owner was told the sign-in had expired). It clears by itself: try again soon.
        out.update(reason="provider_block", resets_at=_iso((time.time() if now is None else now) + PROVIDER_BLOCK_RETRY_S))
    elif _INFLIGHT_CREDIT_402.search(text):
        # OpenRouter 402 when concurrent in-flight reservations temporarily exceed available credits (Jack, 27 Nov 2026: SG-1-PSS7M-0213).
        # Not an empty account: retry once in-flight requests settle instead of holding forever or persisting as a credit hold across restarts.
        out.update(reason="rate_limit", resets_at=_iso((time.time() if now is None else now) + INFLIGHT_CREDIT_RETRY_S))
    elif error == "rate_limit" and isinstance(rec.get("quotaLimits"), dict):
        quota = rec["quotaLimits"]
        resets = quota.get("resetsAt")
        out.update(reason="usage_limit", window="weekly" if "seven" in str(quota.get("rateLimitType")) or "weekly" in low else "session")
        if isinstance(resets, (int, float)) and resets > 0:
            out["resets_at"] = _iso(resets)
    elif error == "billing_error" or "credit balance" in low or _RUNTIME_CREDIT.search(text):
        out["reason"] = "credit"
    elif error == "authentication_failed" and not ("api key" in low):
        out["reason"] = "login_expired"
        if credential_id:
            out["action"] = {"kind": "sign-in", "credential_id": credential_id}
    elif error in ("rate_limit", "overloaded_error", "overloaded") or re.search(r"\b429\b", text):
        out["reason"] = "rate_limit"
    return out


_PROVIDER_BLOCK = re.compile(r"attention required|cloudflare", re.I)
PROVIDER_BLOCK_RETRY_S = 90                        # a block at the gateway usually passes within a minute or two; the seat tries again then
_INFLIGHT_CREDIT_402 = re.compile(r"retry after in-flight requests settle|given your current in-flight requests", re.I)
INFLIGHT_CREDIT_RETRY_S = 60                       # OpenRouter in-flight credit reservations settle quickly; retry in a minute


_RESET_IN = re.compile(r"(?:resets?|try again|available again)\s+in\s+((?:\d+\s*[a-z]+\s*(?:and\s+)?)+)", re.I)
_UNIT = re.compile(r"(\d+)\s*(d|h|m|s)", re.I)
_TRY_AT = re.compile(r"try again at\s+([^.\n]{3,40})", re.I)
# agy 1.5.16 stopped printing a countdown and now prints an absolute time ("model gemini-4-neon is out of quota until
# 2026-11-22T00:00:00Z"). Without this the sentence told a person the limit was used up and never when it comes back.
_RESET_UNTIL = re.compile(r"\b(?:out of quota|quota exhausted|available)\s+until\s+(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)", re.I)
# agy 1.5.30: "You've reached your weekly quota limit. Resets ..." and "Quota limit reached" (probe 12 Dec 2026, SG-1-PSS7M-0636).
_RUNTIME_LIMIT = re.compile(r"hit your usage limit|usage_limit_exceeded|quota reached|quota limit reached|reached your (?:[\w-]+ ){0,4}quota limit|quota (?:is )?exceeded|quota_exhausted|out of quota|exhausted your (?:quota|capacity)|usage limit", re.I)
# codex-cli 0.174.0 added workspace "spend cap" and "workspace credit limit" messages (probe 7 Dec 2026, SG-1-PSS7M-0363).
# agy 1.5.30: "Your AI credits balance is too low to continue.", "Out of AI credits" and "out of prepaid AI credits" (probe 12 Dec 2026, SG-1-PSS7M-0636).
_RUNTIME_CREDIT = re.compile(r"purchase more credits|out of (?:prepaid )?(?:AI )?credits|no credits|insufficient (?:credit|balance|funds)|prepaid balance is insufficient|prepaid wallet is empty|credits? balance|credit limit|spend(?:ing)? (?:limit|cap)|exceed(?:s|ed)? your available credits|available credits", re.I)
_GROK_BUILD_CREDIT = re.compile(r"\bGrok Build usage balance exhausted\b", re.I)
_RUNTIME_RATE = re.compile(r"experiencing high traffic|rate_limit_exceeded|rate limit|too many requests|server_overloaded|overloaded|\b429\b|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED", re.I)
_CAPACITY_EXHAUSTED = re.compile(r"MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|overloaded prefill queue", re.I)
CAPACITY_RETRY_S = 60                              # temporary model capacity congestion clears shortly; retry in a minute
_AGY_TRANSIENT_404 = re.compile(r"NOT_FOUND\s*\(code 404\):\s*Requested entity was not found", re.I)
AGY_TRANSIENT_404_RETRY_S = 30                     # transient upstream Gemini/Antigravity entity 404 mid-session (incident #332 / SG-1-PSS7M-0760)
_RUNTIME_LOGIN = re.compile(r"sign in again|log ?in again|signed in to another account|refresh token was rejected|not logged in|not signed in|"
                            r"UNAUTHENTICATED|unauthorized|\b401\b|incorrect api key|invalid api key|api key (?:is )?(?:missing|invalid|not set)|XAI_API_KEY|authentication required|"
                            # agy 1.5.16 says both of these where 1.5.14 said "Authentication required" (probe 24 Nov 2026);
                            # agy 1.5.23 --print also emits "error: authentication failed or timed out" (probe 3 Dec 2026);
                            # agy 1.5.25 added "Error: shared CLI server is not authenticated (...)" (probe 5 Dec 2026).
                            # agy 1.5.30 says "Authentication expired. Please log back in." mid-session (probe 12 Dec 2026, SG-1-PSS7M-0636).
                            r"authentication expired|log back in|not logged into|sign-in failed|authentication failed|not authenticated", re.I)
_KEY_RUNTIMES = ("grok", "deepseek")        # these sign in with an API key, so there is no sign-in button, only a key to fix


def _reset_seconds(text):
    """Seconds until the reset, from "Resets in 116h4m17s" or "try again in 4 days 2 hours 46 minutes"; None when the text has no countdown."""
    m = _RESET_IN.search(text)
    if not m:
        return None
    per = {"d": 86400, "h": 3600, "m": 60, "s": 1}
    return sum(int(n) * per[u.lower()] for n, u in _UNIT.findall(m.group(1))) or None


def classify_runtime_text(runtime, text, credential_id=None, now=None):
    """The reason record for the error text a runtime printed, or None when the text is empty.
    Same shape as classify_claude_error. `runtime` is codex, antigravity, grok, deepseek or ollama; the order of the checks is the point:
    a credit or limit wording is checked before the broad rate-limit words, and a limit is never read as a login problem."""
    text = str(text or "").strip()
    if not text:
        return None
    low = text.lower()
    out = {"reason": "unknown", "model": None, "resets_at": None, "raw_text": text[:400], "nothing_ran": True}
    secs = _reset_seconds(text)
    if secs:
        out["resets_at"] = _iso((time.time() if now is None else now) + secs)
    else:
        until = _RESET_UNTIL.search(text)
        if until:
            out["resets_at"] = _iso_from_absolute(until.group(1))   # an absolute time, read as written, never guessed at
    at = _TRY_AT.search(text)
    if at and not secs and not out.get("resets_at"):
        out["resets_text"] = at.group(1).strip()          # a clock time the runtime printed in its own format: shown as written, never guessed at
    if _INFLIGHT_CREDIT_402.search(text):
        out["reason"] = "rate_limit"
        if not out.get("resets_at"):
            out["resets_at"] = _iso((time.time() if now is None else now) + INFLIGHT_CREDIT_RETRY_S)
    elif _RUNTIME_CREDIT.search(text) or (runtime == "grok" and _GROK_BUILD_CREDIT.search(text)):
        out["reason"] = "credit"
    elif _RUNTIME_LIMIT.search(text):
        out["reason"] = "usage_limit"
    elif _RUNTIME_LOGIN.search(text):
        out["reason"] = "login_expired"
        if runtime in _KEY_RUNTIMES:
            out["credential_kind"] = "key"
        elif credential_id:
            out["action"] = {"kind": "sign-in", "credential_id": credential_id}
    elif _RUNTIME_RATE.search(text):
        out["reason"] = "rate_limit"
        if not out.get("resets_at") and _CAPACITY_EXHAUSTED.search(text):
            out["resets_at"] = _iso((time.time() if now is None else now) + CAPACITY_RETRY_S)
    elif runtime == "antigravity" and _AGY_TRANSIENT_404.search(text):
        out["reason"] = "rate_limit"
        if not out.get("resets_at"):
            out["resets_at"] = _iso((time.time() if now is None else now) + AGY_TRANSIENT_404_RETRY_S)
    if runtime == "antigravity" and "RESOURCE_EXHAUSTED" in text and out["reason"] == "rate_limit" and secs:
        out["reason"] = "usage_limit"                     # agy prints RESOURCE_EXHAUSTED for a used-up quota and always gives the reset time with it
    return out


def _clock(iso):
    """"2026-11-09T18:24:46Z" as a person reads it: "6:24 pm UTC" (and the day when it is not today, in UTC)."""
    try:
        t = time.strptime(iso, "%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, TypeError):
        return f"{iso} (UTC)"
    hour = t.tm_hour % 12 or 12
    text = f"{hour}:{t.tm_min:02d} {'am' if t.tm_hour < 12 else 'pm'} UTC"
    return text if time.strftime("%Y-%m-%d", time.gmtime()) == time.strftime("%Y-%m-%d", t) else f"{text} on {time.strftime('%-d %b', t)}"


def short_held(agent, info):
    """The short line for a person's next message in the same outage (task 352b54df): it is saved, and when it goes in. No second full explanation."""
    when = info.get("resets_at")
    back = f" at {_clock(when)}" if when else (f" at {info['resets_text']}" if info.get("resets_text") else " when it is back")
    return f"Still held: {agent} cannot take messages yet. Yours is saved and goes in{back}."


def plain_sentence(agent, info, provider=None):
    """One plain line for a person: what stopped, and when it comes back. `provider` names whose account it is (xAI, Anthropic, ...): without it a notice
    about a Grok seat read like a Gemini or Claude one (17 Nov 2026: "the account has no credit left" was taken for Zelenka's Gemini seats)."""
    r, when = info.get("reason"), info.get("resets_at")
    whose = f"{provider} " if provider else ""
    back = f" It resets at {_clock(when)}." if when else (f" It resets at {info['resets_text']}." if info.get("resets_text") else "")
    if r == "usage_limit":
        return f"{agent} cannot run: the {whose}usage limit is used up.{back} Nothing was run, and your message is held."
    if r == "provider_block":
        return f"{agent} cannot run right now: Anthropic's gateway refused the request (a Cloudflare block, HTTP 403). This is not a sign-in problem. Your message is held and the seat tries again in about a minute."
    if r == "rate_limit":
        if _CAPACITY_EXHAUSTED.search(str(info.get("raw_text") or "")):
            model_ref = f"this {whose}model" if whose else "this model"
            retry = f"will try again automatically at {_clock(when)}" if when else "will try again once capacity frees up"
            return (
                f"{agent} cannot run right now because {model_ref} has no free capacity (rate limiting). "
                f"Your message is held and {retry}, or you can move the work to another model or seat."
            )
        return f"{agent} cannot run right now: the provider is rate limiting it. Your message is held and will be delivered when it clears."
    if r == "credit":
        return f"{agent} cannot run: the {whose}account has no credit left. Nothing was run, and your message is held."
    if r == "login_expired" and info.get("credential_kind") == "key":
        return f"{agent} cannot run: its API key was refused or is missing. The key is in 1Password, and its owner can fix it. Your message is held until it is fixed."
    if r == "login_expired":
        return f"{agent} cannot run: its {whose}sign-in expired. Your message is held until someone signs in again."
    said = " ".join(str(info.get("raw_text") or "no reason given").split()).rstrip(".")      # its own words, on one line and without a doubled full stop
    return f"{agent} cannot run. The program said: {said}. Your message is held."
