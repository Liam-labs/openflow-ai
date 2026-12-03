"""Native host-local agent-reminder scheduler for devflow-agentd (SG-1-PSS7M-0220).

Guardrails:
1. Host-local seat ownership (Option 2): each devflow-agentd instance schedules and fires
   an agent-reminder ONLY when this host owns the target seat (channel_id + participant_id,
   including stopped/sleeping seats persisted in this host's seats store). The other host
   ignores it — no distributed lease required.
2. Deterministic slot execution ID: `slot-<jobId[:8]>-<YYYYMMDDTHHMMZ>` (matches
   lib/agentd-reminders-config.ts `slotExecutionId()` byte-for-byte). All deliveries go
   through the single authoritative DevFlow server (`POST $DEVFLOW_URL/api/cron` action
   `fire-agent-reminder`) so `appendMessageIfAbsent` on the server store guarantees
   exactly-once delivery even if a seat moves hosts on a minute boundary.
3. Missed-run grace window (15 minutes): after a restart, if the most recent scheduled slot
   within the last 15 minutes was missed (after `job.lastRun`) and not yet fired, fire that
   single latest slot ONCE. Never stack multiple missed runs.
"""
from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

DEFAULT_TIMEZONE = "Europe/London"
MISSED_RUN_GRACE_MINUTES = 15
POLL_INTERVAL_SECONDS = 20


def slot_execution_id(job_id: str, dt_utc: datetime) -> str:
    """Deterministic execution ID matching lib/agentd-reminders-config.ts slotExecutionId()."""
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=timezone.utc)
    else:
        dt_utc = dt_utc.astimezone(timezone.utc)
    return f"slot-{job_id[:8]}-{dt_utc.strftime('%Y%m%dT%H%MZ')}"


def _parse_cron_field(field: str, min_val: int, max_val: int, is_dow: bool = False) -> set[int]:
    values: set[int] = set()
    for part in field.split(","):
        part = part.strip()
        if not part:
            continue
        step = 1
        if "/" in part:
            base, step_str = part.split("/", 1)
            step = max(1, int(step_str))
        else:
            base = part
        if base == "*":
            start, end = min_val, max_val
        elif "-" in base:
            a, b = base.split("-", 1)
            start, end = int(a), int(b)
        else:
            start = end = int(base)
        for v in range(start, end + 1, step):
            if is_dow and v == 7:
                values.add(0)
            elif min_val <= v <= max_val:
                values.add(v)
    return values


_SPECIAL_CRON = {
    "@hourly": "0 * * * *",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@weekly": "0 0 * * 0",
    "@monthly": "0 0 1 * *",
}


def parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def cron_matches(schedule: str, dt_utc: datetime, tz_name: str | None = None) -> bool:
    """Return True if `schedule` (5-field cron, @macro, or ISO-8601 one-shot) matches `dt_utc`'s minute."""
    expr = (schedule or "").strip()
    if not expr:
        return False
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=timezone.utc)
    else:
        dt_utc = dt_utc.astimezone(timezone.utc)

    # One-shot ISO-8601 timestamp (e.g. 2026-12-07T09:00:00Z)
    if "T" in expr and " " not in expr:
        target = parse_iso_utc(expr)
        if target is None:
            return False
        return (
            dt_utc.year == target.year
            and dt_utc.month == target.month
            and dt_utc.day == target.day
            and dt_utc.hour == target.hour
            and dt_utc.minute == target.minute
        )

    expr = _SPECIAL_CRON.get(expr.lower(), expr)
    parts = expr.split()
    if len(parts) != 5:
        return False
    try:
        tz = ZoneInfo(tz_name or DEFAULT_TIMEZONE)
    except Exception:
        tz = ZoneInfo(DEFAULT_TIMEZONE)
    local_dt = dt_utc.astimezone(tz)
    try:
        mins = _parse_cron_field(parts[0], 0, 59)
        hours = _parse_cron_field(parts[1], 0, 23)
        doms = _parse_cron_field(parts[2], 1, 31)
        months = _parse_cron_field(parts[3], 1, 12)
        dows = _parse_cron_field(parts[4], 0, 7, is_dow=True)
    except ValueError:
        return False

    # Python weekday(): Monday=0..Sunday=6 -> cron dow: Sunday=0, Monday=1..Saturday=6
    cron_dow = (local_dt.weekday() + 1) % 7
    if local_dt.minute not in mins or local_dt.hour not in hours or local_dt.month not in months:
        return False
    dom_star = parts[2].strip() == "*"
    dow_star = parts[4].strip() == "*"
    if dom_star and dow_star:
        return True
    if dom_star:
        return cron_dow in dows
    if dow_star:
        return local_dt.day in doms
    return (local_dt.day in doms) or (cron_dow in dows)


def find_due_slot(
    job: dict,
    now_utc: datetime,
    *,
    grace_minutes: int = MISSED_RUN_GRACE_MINUTES,
    fired_slots: set[str] | None = None,
) -> tuple[str, datetime] | None:
    """Return `(slot_id, slot_dt_utc)` for the single due or most recent missed slot within `grace_minutes`.

    Never stacks multiple missed slots: checks `now_utc`'s minute first, then scans backwards
    `1..grace_minutes` and returns the single most recent matching minute strictly after `job.lastRun`.
    """
    if not job.get("enabled") or job.get("jobType") != "agent-reminder":
        return None
    if now_utc.tzinfo is None:
        now_utc = now_utc.replace(tzinfo=timezone.utc)
    else:
        now_utc = now_utc.astimezone(timezone.utc)
    current_min = now_utc.replace(second=0, microsecond=0)
    last_run = parse_iso_utc(job.get("lastRun"))
    schedule = job.get("schedule") or ""
    tz_name = job.get("timezone") or DEFAULT_TIMEZONE
    fired = fired_slots or set()

    for offset in range(0, max(0, grace_minutes) + 1):
        candidate = current_min - timedelta(minutes=offset)
        if not cron_matches(schedule, candidate, tz_name):
            continue
        # Already ran at or after this slot? Then this slot (and all earlier ones) are covered.
        if last_run is not None and last_run >= candidate:
            return None
        slot_id = slot_execution_id(job["id"], candidate)
        if slot_id in fired:
            return None
        return (slot_id, candidate)
    return None


def host_owns_reminder(seat_records: list[dict], job: dict) -> bool:
    """Option 2: return True iff this agentd host owns the target seat for `job`.

    Matches any seat persisted on this host (running, idle, working, hibernating, or stopped)
    whose bridge channel_id and participant_id match the job's reminder target.
    """
    ch_id = (job.get("reminderChannelId") or "").strip()
    p_id = (job.get("reminderParticipantId") or "").strip()
    if not ch_id or not p_id:
        return False
    for rec in seat_records:
        if not isinstance(rec, dict):
            continue
        bridge = rec.get("bridge") or {}
        if bridge.get("channel_id") != ch_id:
            continue
        if bridge.get("participant_id") == p_id:
            return True
    return False


def job_enabled_for_agentd(job: dict, cfg: dict | None) -> bool:
    """True when the server's rollout config delegates this job to agentd."""
    if not cfg or job.get("jobType") != "agent-reminder" or not job.get("enabled"):
        return False
    mode = cfg.get("mode") or "off"
    if mode == "all":
        return True
    if mode == "allowlist":
        return job.get("id") in (cfg.get("jobIds") or [])
    return False


class ReminderScheduler:
    """Lightweight host-local reminder loop attached to Manager."""

    def __init__(self, manager, *, devflow_url: str | None = None, poll_seconds: float = POLL_INTERVAL_SECONDS):
        self.manager = manager
        self.devflow_url = (devflow_url or os.environ.get("DEVFLOW_URL") or "http://127.0.0.1:3000").rstrip("/")
        self.poll_seconds = poll_seconds
        self.fired_slots: set[str] = set()
        self._task: asyncio.Task | None = None

    def start(self):
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._loop())

    def stop(self):
        if self._task and not self._task.done():
            self._task.cancel()
        self._task = None

    def _local_seat_records(self) -> list[dict]:
        # Include live seats and persisted stopped/sleeping seats from the host's store.
        by_id: dict[str, dict] = {}
        try:
            for rec in self.manager.store.all_seats():
                if isinstance(rec, dict) and rec.get("seat_id"):
                    by_id[rec["seat_id"]] = rec
        except Exception:
            pass
        for sid, seat in getattr(self.manager, "seats", {}).items():
            rec = getattr(seat, "rec", None)
            if isinstance(rec, dict):
                by_id[sid] = rec
        return list(by_id.values())

    def _fetch_cron_state(self) -> tuple[list[dict], dict]:
        req = urllib.request.Request(f"{self.devflow_url}/api/cron", method="GET")
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return data.get("jobs") or [], data.get("agentdReminders") or {"mode": "off", "jobIds": []}

    def _fire_on_server(self, job_id: str, execution_id: str) -> dict:
        payload = json.dumps({
            "action": "fire-agent-reminder",
            "jobId": job_id,
            "executionId": execution_id,
            "host": getattr(self.manager, "host", None) or os.uname().nodename,
        }).encode("utf-8")
        req = urllib.request.Request(
            f"{self.devflow_url}/api/cron",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))

    async def tick_once(self, now_utc: datetime | None = None) -> list[str]:
        now = now_utc or datetime.now(timezone.utc)
        try:
            jobs, cfg = await asyncio.to_thread(self._fetch_cron_state)
        except Exception:
            return []
        if (cfg.get("mode") or "off") == "off":
            return []
        seat_records = self._local_seat_records()
        fired_now: list[str] = []
        for job in jobs:
            if not job_enabled_for_agentd(job, cfg):
                continue
            if not host_owns_reminder(seat_records, job):
                continue
            due = find_due_slot(job, now, fired_slots=self.fired_slots)
            if not due:
                continue
            slot_id, _ = due
            self.fired_slots.add(slot_id)
            try:
                await asyncio.to_thread(self._fire_on_server, job["id"], slot_id)
                fired_now.append(slot_id)
            except Exception:
                self.fired_slots.discard(slot_id)
        # Keep fired_slots bounded
        if len(self.fired_slots) > 2000:
            self.fired_slots = set(list(self.fired_slots)[-1000:])
        return fired_now

    async def _loop(self):
        while True:
            try:
                await self.tick_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                pass
            await asyncio.sleep(self.poll_seconds)
