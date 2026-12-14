"""Fire-and-forget client for DevFlow's Postgres incident log (/api/incidents).

Used by Session Manager (agentd) so seat channel failures, bridge failures,
bind-conversation refusals, and resume-skipped faults land on /errors with
stable system+fingerprint grouping rather than only in local logs or chat.

Off switch: DEVFLOW_INCIDENTS_FROM_LOGS=0 disables reporting.
Never blocks the event loop and never raises into callers.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import urllib.request

_SCRIPTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

_NON_SLUG_RE = re.compile(r"[^a-z0-9:/_.-]+")


def enabled() -> bool:
    if os.environ.get("DEVFLOW_INCIDENTS_FROM_LOGS", "1").strip() == "0":
        return False
    if _under_test_runner() and os.environ.get("DEVFLOW_INCIDENTS_IN_TESTS", "0").strip() != "1":
        return False
    return True


def _under_test_runner() -> bool:
    """pytest sets PYTEST_CURRENT_TEST; `python -m unittest` sets nothing, so look at what __main__ is. A full test_manager run under unittest put
    15 fixture errors ("fake ... on testhost") on the live error board on 7 Dec 2026, because only the pytest check existed."""
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return True
    spec = getattr(sys.modules.get("__main__"), "__spec__", None)
    name = getattr(spec, "name", "") or ""
    return name.split(".")[0] in {"unittest", "pytest", "_pytest"}


def clean_fingerprint(*parts: object) -> str:
    tokens = []
    for raw in parts:
        text = str(raw or "").strip().lower()
        text = _NON_SLUG_RE.sub("-", text).strip("-")
        if text:
            tokens.append(text)
    return ":".join(tokens)[:180] or "unknown"


def _post_sync(payload: dict, base_url: str | None = None, timeout: float = 4.0) -> bool:
    base = (base_url or os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/")
    url = f"{base}/api/incidents"
    data = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    token = os.environ.get("DEVFLOW_API_TOKEN") or os.environ.get("DEVFLOW_FULL_ACCESS_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        try:
            import devflow_auth
            req = devflow_auth.request(url, data=data, headers=headers, method="POST")
        except Exception:
            req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= getattr(resp, "status", 200) < 300
    except Exception:
        return False


def report_incident(
    system: str,
    fingerprint: str,
    summary: str,
    *,
    state: str = "raise",
    detail: dict | None = None,
    base_url: str | None = None,
    sync: bool = False,
) -> bool:
    """Report a raise/clear event to /api/incidents. Fire-and-forget by default."""
    if not enabled():
        return False
    payload = {
        "system": str(system).strip() or "devflow/session-manager",
        "fingerprint": clean_fingerprint(fingerprint),
        "state": "clear" if state == "clear" else "raise",
        "summary": str(summary).strip()[:500] or "Session Manager error",
        "detail": detail if isinstance(detail, dict) else {},
    }
    if sync:
        return _post_sync(payload, base_url=base_url)
    t = threading.Thread(target=_post_sync, args=(payload, base_url), daemon=True, name="agentd-incident-report")
    t.start()
    return True
