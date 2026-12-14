"""Tool-server health for a seat: what `claude mcp list` says about each server the seat would load (contract v0.13, `seat.tools`)."""
import os
import re

# Windows interop servers paused while PC guard fences a seat (`PC_GUARD_FENCED=1`). Keep `spline` first.
INTEROP_TOOL_SERVERS = ("spline", "paper")
_INTEROP_SET = frozenset(INTEROP_TOOL_SERVERS)
PAUSED_WHILE_GAMING = "paused while gaming"

_ANSI = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]")
_LINE = re.compile(r"^(?P<name>.+?): (?P<target>.*?)\s+-\s+(?P<mark>[✔✘!✓✗×]|\?)\s*(?P<rest>.*)$")


def seat_fenced(env=None, base_env=None):
    """True when a seat's effective start environment carries PC_GUARD_FENCED=1."""
    src = os.environ if base_env is None else base_env
    val = src.get("PC_GUARD_FENCED")
    if env and "PC_GUARD_FENCED" in env:
        val = env["PC_GUARD_FENCED"]
    return str(val or "").strip() == "1"


def probe_subprocess_env(overrides=None, base_env=None):
    """Build a clean string-only env dict for tool-health probes, dropping variables explicitly mapped to None."""
    env = dict(os.environ if base_env is None else base_env)
    for k, v in (overrides or {}).items():
        if v is None:
            env.pop(k, None)
        else:
            env[k] = str(v)
    return env


def apply_fenced_tools(servers, fenced=False):
    """Mark unavailable interop-based tools as paused while gaming when the seat started fenced; leave unfenced results untouched."""
    if not fenced:
        return [dict(s) for s in (servers or [])]
    out = []
    for s in servers or []:
        entry = dict(s)
        if str(entry.get("name") or "").lower() in _INTEROP_SET and entry.get("status") != "connected":
            entry["status"] = "paused"
            entry["detail"] = PAUSED_WHILE_GAMING
        out.append(entry)
    return out


_CLAUDE_AI_TRANSIENT_HTTP = re.compile(
    r"\bhttp\s+5(?:02|03|04|2[0-6])\b|developers\.cloudflare\.com/support/troubleshooting/http-status-codes/",
    re.IGNORECASE,
)


def _is_claude_ai_unauthenticated(name, detail):
    """A claude.ai account connector waiting for sign-in sits on the user's claude.ai account,
    not in any seat's .mcp.json. It must not count as a broken seat tool (SG-1-PSS7M-0261)."""
    return str(name or "").strip().casefold().startswith("claude.ai ") and "needs authentication" in str(detail or "").casefold()


def _is_claude_ai_transient_outage(name, detail):
    """A claude.ai cloud connector sits on Anthropic/Cloudflare, outside any seat's .mcp.json.
    A transient upstream 5xx (502/503/504/520-526) from Cloudflare/upstream is not a broken local
    seat tool (SG-1-PSS7M-0507 / incident #171)."""
    return str(name or "").strip().casefold().startswith("claude.ai ") and bool(_CLAUDE_AI_TRANSIENT_HTTP.search(str(detail or "")))


def _is_optional_desktop_app_closed(name, detail):
    """Paper Desktop is an on-demand Windows GUI app (services/paper-mcp/bridge.py never starts it).
    When Paper Desktop is simply closed, bridge.py reports URLError; treat that as standby rather than
    a broken tool server (SG-1-PSS7M-0490 / incident #151), while real wrapper errors still fail."""
    low_name = str(name or "").strip().casefold()
    low_detail = str(detail or "").casefold()
    return low_name == "paper" and "paper desktop request failed (urlerror)" in low_detail


def parse_mcp_list(text):
    """[{name, status: "connected"|"failed"|"unauthenticated", detail}] from the output of `claude mcp list`. A seat-owned server that
    needs a sign-in counts as failed; a claude.ai account connector waiting for sign-in is marked unauthenticated and excluded from
    tool-health failure alarms. Lines that are not a server line (headings, diagnostics) are ignored."""
    out = []
    for raw in _ANSI.sub("", text or "").splitlines():
        m = _LINE.match(raw.strip())
        if not m:
            continue
        mark, rest = m.group("mark"), m.group("rest").strip()
        if mark in ("✔", "✓"):
            out.append({"name": m.group("name"), "status": "connected", "detail": ""})
        else:
            name = m.group("name")
            detail = rest.split("—", 1)[1].strip() if "—" in rest else rest
            if _is_claude_ai_unauthenticated(name, detail):
                status = "unauthenticated"
            elif _is_optional_desktop_app_closed(name, detail) or _is_claude_ai_transient_outage(name, detail):
                status = "standby"
            else:
                status = "failed"
            out.append({"name": name, "status": status, "detail": detail[:300]})
    return out


def failed_signature(servers):
    """What the owner was last told about: the failing server names with their reason. A new failure changes it, the same one does not."""
    return sorted(f'{s["name"]}|{s["detail"]}' for s in servers if s["status"] == "failed")


def codex_servers(states):
    """[{name, status: "connected"|"failed"|"pending", detail}] from Codex's own startup reports ({name: {state, error}}, from the app-server's
    `mcpServer/startupStatus/updated` notices). Codex's built-in apps server is not one of the seat's tools and is left out."""
    out = []
    for name, st in sorted((states or {}).items()):
        if str(name).startswith("codex_apps"):
            continue
        state = (st or {}).get("state")
        err_text = str((st or {}).get("error") or "")[:200]
        if state == "ready":
            status = "connected"
        elif state == "starting":
            status = "pending"
        elif _is_optional_desktop_app_closed(name, err_text):
            status = "standby"
        else:
            status = "failed"
        out.append({"name": name, "status": status, "detail": err_text if status in ("failed", "standby") else ""})
    return out
