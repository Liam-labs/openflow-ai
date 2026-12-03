"""Settings and native readback for a private Codex voice service."""

import hashlib
import json
import os
from pathlib import Path
import re
import tomllib

MODEL = "gpt-6.2-sol"
EFFORTS = frozenset(("low", "medium", "high", "xhigh"))
FEATURES = ("shell_tool", "apps", "multi_agent", "multi_agent_v2", "skill_search", "sleep_tool", "shell_snapshot", "unified_exec")


def safe_server_name(name):
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name)


def app_server_options():
    """Keep the account's credential store. Disable its configured tools for this process."""
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    try:
        with (home / "config.toml").open("rb") as handle:
            inherited = tomllib.load(handle).get("mcp_servers", {})
    except FileNotFoundError:
        inherited = {}
    if not isinstance(inherited, dict) or any(not safe_server_name(name) for name in inherited):
        raise ValueError("the Codex voice service could not safely isolate the account's configured tool names")
    flags = [part for feature in FEATURES for part in ("--disable", feature)]
    flags += ["-c", 'web_search="disabled"', "-c", 'approval_policy="never"',
              "-c", 'sandbox_mode="read-only"', "-c", "project_doc_max_bytes=0"]
    flags += [part for name in sorted(inherited) for part in ("-c", f"mcp_servers.{name}.enabled=false")]
    return flags


def thread_config(servers, effort):
    return {"model_reasoning_effort": effort, "mcp_servers": {
        server["name"]: {"url": server["url"], "enabled": True, "default_tools_approval_mode": "approve",
                         "http_headers": {entry["name"]: entry["value"] for entry in server["headers"]}}
        for server in servers
    }}


def fingerprint(servers, role):
    """Resume across a rotated credential at the same approved endpoint."""
    description = [(item["name"], item["url"], sorted(header["name"].lower() for header in item["headers"]))
                   for item in servers]
    return hashlib.sha256(json.dumps([sorted(description), role], ensure_ascii=False).encode("utf-8")).hexdigest()


async def verify_config(adapter):
    reply = await adapter.request("config/read", {"includeLayers": False})
    config = reply.get("config") or {}
    switches = config.get("features") or {}
    if (any(switches.get(feature) is not False for feature in FEATURES) or
            config.get("web_search") != "disabled" or config.get("approval_policy") != "never" or
            config.get("sandbox_mode") != "read-only"):
        raise RuntimeError("the Codex voice service could not verify its restricted tool settings")
    inherited = config.get("mcp_servers") or {}
    if any(row.get("enabled") is not False for row in inherited.values()):
        raise RuntimeError("the Codex voice service found an enabled tool outside its voice endpoint")
    # Thread overrides are merged separately by the app-server. Pin the disabled
    # servers in that layer too, where the one allowed HTTP configuration lives.
    configured = adapter.service_config["mcp_servers"]
    for name in inherited.keys() - configured.keys():
        configured[name] = {"enabled": False}


async def verify_thread(adapter, servers, effort):
    if adapter.live_config.get("model") != MODEL or adapter.live_config.get("effort") != effort:
        raise RuntimeError("Codex did not confirm the requested voice model and effort")
    wanted = {server["name"] for server in servers}
    view = await adapter.request("mcpServerStatus/list",
                                 {"threadId": adapter.thread_id, "detail": "toolsAndAuthOnly", "limit": 100})
    rows = view.get("data") or []
    active = {row.get("name") for row in rows if row.get("tools")}
    if view.get("nextCursor") or active != wanted:
        raise RuntimeError("Codex did not confirm the voice-only tool inventory")
