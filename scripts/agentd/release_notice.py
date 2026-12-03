"""Report a manager restart that skipped release_preflight (SG-2-AB9VN-0043). It reports and never blocks: crash recovery must keep working.

The startup check (release_preflight.startup) records the restart here before the manager exists. Once the manager has its seats back, deliver() posts one line to
each channel that owns the platform. A notice that reaches nobody stays in the file and is tried again at the next start.

What it does not tell you: WHO restarted the manager (the startup check cannot see that), and a bare restart with unchanged files is not noticed at all."""
import asyncio
import hashlib
import os
from pathlib import Path
import sys

from .ids import now_ms, ulid
from .store import atomic_write_json, read_json

FILE = "release-notice.json"
KEEP, SHOWN = 5, 4
# SG-1, SG-2 and Engineering own the session manager. Client channels are never told: some of them are mirrored outside the team.
CHANNELS = "0549dda4-c6ea-4d11-a185-e2d796fdbe42,62cde56e-5e61-4ef1-b351-8172a5f7c300,3b994a27-0a17-46a9-99eb-03e38b6832e6"


def record(state, at, rebooted, changes):
    path = Path(state) / FILE
    pending = read_json(path, [])
    pending = pending if isinstance(pending, list) else []
    pending.append({"at": at, "rebooted": bool(rebooted), "files": [{"file": row["file"], "owner": row.get("owner")} for row in changes]})
    atomic_write_json(path, pending[-KEEP:])


def line(host, entry):
    files = entry["files"]
    shown = ", ".join(f"{row['file']} ({row.get('owner') or 'no owner recorded'})" for row in files[:SHOWN])
    if len(files) > SHOWN:
        shown += f" and {len(files) - SHOWN} more"
    reboot = "after a reboot, " if entry.get("rebooted") else ""
    when = entry["at"][:19].replace("T", " ")
    return (f"Session manager on {host} restarted outside release_preflight at {when} UTC, {reboot}loading changed code: {shown}. "
            "Anything in progress then may have been interrupted.")


async def _post(seats, channel, text, message_id):
    """One line in one channel, through a seat that is in it. A seat other than the lead posts when there is one, so the @mention reaches the lead."""
    lead = next((name for s in seats if (name := (s.rec.get("bridge") or {}).get("team_lead"))), None)

    def is_lead(s):
        return bool(lead) and (s.bridge.name or "").casefold() == lead.casefold()

    for poster in sorted(seats, key=is_lead):
        body = f"@{lead} {text}" if lead and not is_lead(poster) else text
        result = await asyncio.to_thread(poster.bridge.post, body, None, message_id)
        if result.get("success"):
            return True
    return False


async def _deliver_one(manager, entry, wanted):
    text = line(manager.host, entry)
    manager.publish({"event_id": ulid(), "seat_id": None, "kind": "manager.unreleased_restart", "ts": now_ms(), "host": manager.host,
                     "restarted_at": entry["at"], "files": [row["file"] for row in entry["files"]], "text": text})
    key = hashlib.sha256(f"{manager.host}|{entry['at']}".encode()).hexdigest()[:24]
    live = [s for s in manager.seats.values() if s.rec["state"] != "ended" and s.bridge is not None and s.bridge.joined]
    reached = False
    for channel in wanted:
        seats = [s for s in live if s.bridge.channel_id == channel]
        if seats:
            reached = await _post(seats, channel, text, f"release-{key}-{channel[:8]}") or reached
    if not reached and live and wanted:                      # no owning channel has a seat here, or none of the posts landed: the health route to Riley
        result = await asyncio.to_thread(live[0].bridge.escalate, "tool-health", f"session manager on {manager.host}", text, f"release:{key}", None, wanted[0])
        reached = bool(result.get("success")) and result.get("to") != "none"
    return reached


async def deliver(manager):
    path = Path(manager.dir) / FILE
    try:
        pending = read_json(path, [])
        if not pending:
            return
        wanted = [c.strip() for c in os.environ.get("AGENTD_RELEASE_NOTICE_CHANNELS", CHANNELS).split(",") if c.strip()]
        left = [entry for entry in pending if not await _deliver_one(manager, entry, wanted)]
        if left:
            atomic_write_json(path, left)
            print(f"agentd: {len(left)} restart notice(s) reached nobody; they will be tried at the next start", file=sys.stderr, flush=True)
        else:
            path.unlink(missing_ok=True)
    except Exception as e:                                    # reporting must never disturb the manager
        print(f"agentd: could not report a restart outside release_preflight: {e!r}", file=sys.stderr, flush=True)
