"""Live legacy channel writers, including those missing from the roster."""

import json
import os
from pathlib import Path
import re
import time


_WRAPPERS = {
    "collab-agent", "collab-antigravity", "collab-claude", "collab-claude-headless",
    "collab-claude-win", "collab-codex", "collab-codex-ws",
    "collab-grok", "collab-grok-acp",
}
_PYTHON = re.compile(r"python(?:[0-9.]+)?$")


def _script_index(argv):
    if not argv:
        return None
    if Path(argv[0]).name.removesuffix(".py") in _WRAPPERS:
        return 0
    if not _PYTHON.fullmatch(Path(argv[0]).name):
        return None
    for index, arg in enumerate(argv[1:], 1):
        if arg in ("-c", "-m"):
            return None  # Python command/module arguments are not a script path.
        if arg.startswith("-"):
            continue
        return index if Path(arg).name.removesuffix(".py") in _WRAPPERS else None
    return None


def _option(argv, *names):
    for index, arg in enumerate(argv):
        key, equals, value = arg.partition("=")
        if key in names:
            if equals:
                return value
            if index + 1 < len(argv) and not argv[index + 1].startswith("-"):
                return argv[index + 1]
    return None


def _process_start(proc):
    fields = (proc / "stat").read_text().rpartition(")")[2].split()
    if fields[0] in {"Z", "X"}:
        return None
    return int(fields[19])


def _session(cwd, pid, started):
    for directory in (cwd / ".claude", Path("/tmp")):
        path = directory / f"collab-session-{pid}.json"
        try:
            with path.open() as stream:
                if os.fstat(stream.fileno()).st_mtime < started:
                    continue
                data = json.load(stream)
            if isinstance(data, dict) and data.get("projectPath") and Path(data["projectPath"]).resolve() == cwd:
                return data
        except (OSError, ValueError, TypeError):
            continue
    return {}


def live_wrappers(proc_root=Path("/proc")):
    """Return explicit local process evidence, or None when process inventory is unavailable."""
    try:
        processes = list(proc_root.iterdir())
        ticks = os.sysconf("SC_CLK_TCK")
        boot_time = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME)
    except (OSError, AttributeError, ValueError):
        return None
    result = []
    for proc in processes:
        if not proc.name.isdecimal():
            continue
        try:
            argv = os.fsdecode((proc / "cmdline").read_bytes()).rstrip("\0").split("\0")
            index = _script_index(argv)
            if index is None:
                continue
            start = _process_start(proc)
            if start is None:
                continue
            pid = int(proc.name)
            cwd = (proc / "cwd").resolve(strict=True)
            session = _session(cwd, pid, boot_time + start / ticks)
            if _process_start(proc) != start:  # PID changed while reading its identity.
                continue
        except (OSError, IndexError, ValueError):
            continue
        agent = session.get("displayName") or _option(argv[index + 1:], "--name", "-n", "--agent-name")
        channel = session.get("channelId") or _option(argv[index + 1:], "--channel", "-c")
        result.append({
            "pid": pid, "start_ticks": start, "wrapper": Path(argv[index]).name,
            "agent": agent if isinstance(agent, str) else None,
            "channel_id": channel if isinstance(channel, str) else None,
            "cwd": str(cwd),
        })
    return sorted(result, key=lambda row: row["pid"])


def matching_wrapper(rows, agent, channel, cwd=None):
    want_cwd = os.path.realpath(cwd) if cwd else None
    for row in rows or ():
        if channel and row["channel_id"] == channel and (row["agent"] or "").strip().casefold() == agent.casefold():
            return row
        if want_cwd and row.get("cwd") and os.path.realpath(row["cwd"]) == want_cwd:
            return row
    return None
