"""Collect background jobs and timed reminders stopped when a Claude seat switches models (SG-1-PSS7M-0734).

When Session Manager moves a Claude seat to another model or runtime, killing the old Claude process
terminates any in-flight background shells/monitors/subagents and any session-only timed reminders
(`CronCreate`, `ScheduleWakeup`). This module scans the source seat's transcript right before the
old process is killed and formats a plain-English notice to deliver as the new seat's first message.
"""
from __future__ import annotations

import datetime
import json
import os
import re
import time

_TASK_ID_RE = re.compile(r"<task-id>\s*([A-Za-z0-9_-]{4,64})\s*</task-id>")
_TASK_STATUS_RE = re.compile(r"<status>\s*([A-Za-z_]+)\s*</status>")
_BG_CMD_ID_RE = re.compile(r"Command running in background with ID:\s*([A-Za-z0-9_-]{4,64})")
_MONITOR_ID_RE = re.compile(r"Monitor started \(task\s+([A-Za-z0-9_-]{4,64})")
_TASK_ENDED = frozenset(("completed", "failed", "killed", "stopped", "cancelled", "canceled", "error", "timeout"))
_MAX_DETAIL_CHARS = 360


def _iso_to_ms(ts) -> int | None:
    if isinstance(ts, (int, float)):
        return int(ts)
    if not isinstance(ts, str) or not ts:
        return None
    try:
        s = ts[:-1] + "+00:00" if ts.endswith("Z") else ts
        return int(datetime.datetime.fromisoformat(s).timestamp() * 1000)
    except ValueError:
        return None


def _ms_to_utc(ms: int | None) -> str | None:
    if not isinstance(ms, (int, float)) or ms <= 0:
        return None
    return datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _one_line(text: str | None, limit: int = _MAX_DETAIL_CHARS) -> str:
    if not isinstance(text, str):
        return ""
    clean = " ".join(text.split())
    if len(clean) <= limit:
        return clean
    return clean[: limit - 1].rstrip() + "…"


def _result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "\n".join(parts)
    return ""


def _handle_task_notification(content: str, jobs: dict[str, dict]) -> None:
    if "<task-notification>" not in content:
        return
    m = _TASK_ID_RE.search(content)
    if not m:
        return
    st = _TASK_STATUS_RE.search(content)
    status = st.group(1).lower() if st else ""
    if status in _TASK_ENDED or "Monitor expired" in content or "stream ended" in content:
        jobs.pop(m.group(1), None)


def collect_stopped_work(transcript_path: str | None, *, now_ms: int | None = None) -> list[dict]:
    """Return open background jobs and session-only timed reminders in a Claude JSONL transcript.

    Must be called BEFORE killing the source Claude process, because killing Claude appends
    `<status>killed</status>` notifications for the jobs it just terminated.
    """
    if not transcript_path or not isinstance(transcript_path, str) or not os.path.isfile(transcript_path):
        return []
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    tool_uses: dict[str, tuple[str, dict, int | None]] = {}
    jobs: dict[str, dict] = {}
    reminders: dict[str, dict] = {}
    wakeups: dict[str, dict] = {}

    try:
        with open(transcript_path, "r", encoding="utf-8", errors="replace") as f:
            for raw in f:
                if not raw.strip():
                    continue
                try:
                    rec = json.loads(raw)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                rec_ts = _iso_to_ms(rec.get("timestamp"))
                rtype = rec.get("type")

                if rtype == "queue-operation" and rec.get("operation") == "enqueue":
                    content = rec.get("content")
                    if isinstance(content, str):
                        _handle_task_notification(content, jobs)
                    continue

                msg = rec.get("message")
                if not isinstance(msg, dict):
                    continue
                content = msg.get("content")

                if rtype == "assistant" and isinstance(content, list):
                    for blk in content:
                        if isinstance(blk, dict) and blk.get("type") == "tool_use":
                            bid = blk.get("id")
                            name = blk.get("name")
                            inp = blk.get("input")
                            if isinstance(bid, str) and isinstance(name, str) and isinstance(inp, dict):
                                tool_uses[bid] = (name, inp, rec_ts)
                    continue

                if rtype != "user":
                    continue

                if isinstance(content, str):
                    if content.startswith("<task-notification>"):
                        _handle_task_notification(content, jobs)
                    elif wakeups and not rec.get("isCompactSummary"):
                        wakeups.clear()
                    continue

                if not isinstance(content, list):
                    continue

                has_tool_result = any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)
                if not has_tool_result:
                    text = _result_text(content)
                    if text.startswith("<task-notification>"):
                        _handle_task_notification(text, jobs)
                    elif wakeups and text.strip() and not rec.get("isCompactSummary"):
                        wakeups.clear()
                    continue

                tur = rec.get("toolUseResult") if isinstance(rec.get("toolUseResult"), dict) else {}
                for blk in content:
                    if not isinstance(blk, dict) or blk.get("type") != "tool_result":
                        continue
                    if blk.get("is_error"):
                        continue
                    tuid = blk.get("tool_use_id")
                    call = tool_uses.get(tuid) if isinstance(tuid, str) else None
                    if not call:
                        continue
                    name, inp, call_ts = call
                    ts = rec_ts or call_ts
                    txt = _result_text(blk.get("content"))

                    if name == "Bash":
                        tid = tur.get("backgroundTaskId")
                        if not isinstance(tid, str) or not tid:
                            m = _BG_CMD_ID_RE.search(txt)
                            tid = m.group(1) if m else None
                        if tid:
                            jobs[tid] = {
                                "kind": "background_job",
                                "tool": "Bash",
                                "id": tid,
                                "description": _one_line(inp.get("description"), 180),
                                "command": _one_line(inp.get("command")),
                                "output_path": tur.get("backgroundOutputPath") if isinstance(tur.get("backgroundOutputPath"), str) else "",
                            }
                    elif name == "Monitor":
                        tid = tur.get("taskId")
                        if not isinstance(tid, str) or not tid:
                            m = _MONITOR_ID_RE.search(txt)
                            tid = m.group(1) if m else None
                        if tid:
                            persistent = bool(tur.get("persistent", inp.get("persistent", False)))
                            timeout_ms = tur.get("timeoutMs") or inp.get("timeout_ms")
                            expires_at = (ts + int(timeout_ms)) if (not persistent and ts and isinstance(timeout_ms, (int, float))) else None
                            jobs[tid] = {
                                "kind": "background_job",
                                "tool": "Monitor",
                                "id": tid,
                                "description": _one_line(inp.get("description"), 180),
                                "command": _one_line(inp.get("command")),
                                "persistent": persistent,
                                "expires_at_ms": expires_at,
                            }
                    elif name == "Agent":
                        if tur.get("status") == "async_launched" and isinstance(tur.get("agentId"), str) and tur["agentId"]:
                            tid = tur["agentId"]
                            jobs[tid] = {
                                "kind": "background_job",
                                "tool": "Agent",
                                "id": tid,
                                "description": _one_line(inp.get("description"), 180),
                                "command": _one_line(inp.get("prompt")),
                            }
                    elif name == "TaskStop":
                        tid = inp.get("task_id")
                        if isinstance(tid, str) and tid:
                            jobs.pop(tid, None)
                    elif name == "CronCreate":
                        if tur.get("durable") is True:
                            continue
                        cid = tur.get("id")
                        if not isinstance(cid, str) or not cid:
                            cid = tuid
                        recurring = bool(tur.get("recurring", inp.get("recurring", True)))
                        next_fire = tur.get("nextFireAt") if isinstance(tur.get("nextFireAt"), (int, float)) else None
                        reminders[cid] = {
                            "kind": "timed_reminder",
                            "tool": "CronCreate",
                            "id": cid,
                            "schedule": _one_line(tur.get("humanSchedule") or inp.get("cron"), 120),
                            "recurring": recurring,
                            "next_fire_at_ms": int(next_fire) if next_fire is not None else None,
                            "prompt": _one_line(inp.get("prompt")),
                        }
                    elif name == "CronDelete":
                        cid = inp.get("id")
                        if isinstance(cid, str) and cid:
                            reminders.pop(cid, None)
                    elif name == "ScheduleWakeup":
                        delay = inp.get("delaySeconds")
                        fire_at = (ts + int(delay) * 1000) if (ts and isinstance(delay, (int, float))) else None
                        wakeups[tuid] = {
                            "kind": "timed_reminder",
                            "tool": "ScheduleWakeup",
                            "id": tuid,
                            "delay_seconds": int(delay) if isinstance(delay, (int, float)) else None,
                            "fire_at_ms": fire_at,
                            "prompt": _one_line(inp.get("reason") or inp.get("prompt")),
                        }
    except OSError:
        return []

    out: list[dict] = []
    for item in jobs.values():
        exp = item.get("expires_at_ms")
        if exp is not None and exp <= now:
            continue
        out.append(item)
    for item in reminders.values():
        nf = item.get("next_fire_at_ms")
        if not item.get("recurring") and nf is not None and nf <= now:
            continue
        out.append(item)
    for item in wakeups.values():
        fa = item.get("fire_at_ms")
        if fa is not None and fa <= now:
            continue
        out.append(item)
    return out


def format_stopped_work_notice(items: list[dict], *, from_model: str | None = None, to_model: str | None = None) -> str | None:
    """Format a plain-English first message for the new seat listing stopped jobs and reminders."""
    if not items:
        return None
    jobs = [i for i in items if i.get("kind") == "background_job"]
    reminders = [i for i in items if i.get("kind") == "timed_reminder"]
    if not jobs and not reminders:
        return None

    move = f"from {from_model} to {to_model}" if (from_model and to_model) else "to a new model"
    lines = [
        f"Your session was moved {move}. Moving stopped the following background work from your previous session — check and start again anything you still need:"
    ]
    if jobs:
        lines.append("")
        lines.append("Stopped background jobs:")
        for j in jobs:
            label = f"- [{j.get('tool', 'Job')} {j.get('id', '?')}]"
            if j.get("description"):
                label += f" {j['description']}"
            parts = []
            if j.get("command"):
                parts.append(f"command: `{j['command']}`")
            if j.get("output_path"):
                parts.append(f"output: `{j['output_path']}`")
            if parts:
                label += " — " + "; ".join(parts)
            lines.append(label)
    if reminders:
        lines.append("")
        lines.append("Stopped timed reminders:")
        for r in reminders:
            kind = "recurring" if r.get("recurring") else "one-shot"
            if r.get("tool") == "ScheduleWakeup":
                when = f"in {r['delay_seconds']}s" if r.get("delay_seconds") is not None else "scheduled wakeup"
                at = _ms_to_utc(r.get("fire_at_ms"))
                if at:
                    when += f" (due {at})"
                label = f"- [ScheduleWakeup] {when}"
            else:
                sched = r.get("schedule") or "cron"
                at = _ms_to_utc(r.get("next_fire_at_ms"))
                when = f"`{sched}` ({kind}" + (f", next {at})" if at else ")")
                label = f"- [Reminder {r.get('id', '?')}] {when}"
            if r.get("prompt"):
                label += f" — {r['prompt']}"
            lines.append(label)
    return "\n".join(lines)
