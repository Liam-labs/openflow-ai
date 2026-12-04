"""Event-driven PC Guard wake-up for waiting agent seats (SG-1-PSS7M-0248, 29 Nov 2026).

Operator rule (SG-2 message 3598e869): agents blocked by PC Guard must not use
timed reminders or polling to wait for a game to end. Instead:
- A blocked seat registers once with the session manager (`seat.wait_pc_free`, via
  `pc_guard.py wait [--reason "..."]`). The seat needs no timer and no background process.
- The session manager stores the wait durably in `<agentd-dir>/pc-guard-waiters.json`
  and watches PC Watch's state directory (`~/.local/state/pc-presence`) through its
  existing Linux `inotify` watcher.
- When PC Watch writes `state.json` with `watcher == "up"` and `playing == False`
  (never on `unknown` or stale state), the manager wakes every waiting seat once with
  one plain-English system message and clears its wait record.
- A single safety-net check runs on manager startup (after seat adoption) and in the
  existing 30 s manager sweep only while waiters exist, so a wake is never lost across a
  manager restart or a game restart.
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import store
from .ids import now_ms, ulid

STALE_SECONDS = 120.0
ADAPTER_RUNTIMES = ("codex", "grok", "antigravity")


def default_state_file() -> Path:
    base = os.environ.get("PC_PRESENCE_STATE_DIR") or str(Path.home() / ".local/state/pc-presence")
    return Path(base) / "state.json"


def _parse_iso(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def read_pc_state(state_file: Path | str | None = None, now: datetime | None = None) -> dict:
    """Read PC Watch's state.json using the exact same fail-closed rules as pc_guard.decision().

    Returns {"state": "free"|"busy"|"unknown", "game": str|None, "since_utc": str|None,
    "ended_utc": str|None, "reason": str}.
    """
    now = now or datetime.now(timezone.utc)
    path = Path(state_file) if state_file is not None else default_state_file()
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        updated = _parse_iso(raw["updated_utc"])
    except (OSError, ValueError, KeyError, TypeError):
        return {"state": "unknown", "game": None, "since_utc": None, "ended_utc": None, "reason": "PC Watch has no state yet"}
    age = (now - updated).total_seconds()
    if raw.get("watcher") != "up" or age > STALE_SECONDS:
        return {
            "state": "unknown",
            "game": None,
            "since_utc": None,
            "ended_utc": None,
            "reason": f"PC Watch has stopped reporting (last report {round(age)} s ago)",
        }
    if raw.get("playing") is True:
        from .ids import owner_name
        game = raw.get("game") or "a game"
        return {
            "state": "busy",
            "game": game,
            "since_utc": raw.get("since_utc"),
            "ended_utc": None,
            "reason": f"{owner_name()} is playing {game}",
        }
    if raw.get("playing") is False:
        from .ids import owner_name
        return {
            "state": "free",
            "game": None,
            "since_utc": None,
            "ended_utc": raw.get("ended_utc"),
            "reason": f"{owner_name()} is not playing",
        }
    return {"state": "unknown", "game": None, "since_utc": None, "ended_utc": None, "reason": "PC Watch state is unreadable"}


class PcGuardWake:
    def __init__(self, manager, state_file: Path | str | None = None, clock=None):
        self.manager = manager
        self.state_file = Path(state_file) if state_file is not None else default_state_file()
        self.state_dir = str(self.state_file.parent)
        self.state_name = self.state_file.name
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self.waiters_path = os.path.join(manager.dir, "pc-guard-waiters.json")
        self.waiters: dict[str, dict] = self._load_waiters()
        self.wd = None

    def _load_waiters(self) -> dict[str, dict]:
        data = store.read_json(self.waiters_path, {})
        if isinstance(data, dict) and isinstance(data.get("waiters"), dict):
            return {str(k): dict(v) for k, v in data["waiters"].items() if isinstance(v, dict)}
        return {}

    def _save_waiters(self) -> None:
        store.atomic_write_json(self.waiters_path, {"version": 1, "waiters": self.waiters})

    def start(self, ino=None) -> bool:
        """Attach to the manager's inotify watcher and run one startup check for persisted waiters."""
        watched = False
        if ino is not None and os.path.isdir(self.state_dir):
            try:
                self.wd = ino.watch(self.state_dir)
                watched = True
            except OSError as e:
                print(f"agentd: pc_guard_wake inotify watch not started for {self.state_dir}: {e!r}", file=sys.stderr, flush=True)
        if self.waiters:
            self.check_and_wake("startup")
        return watched

    def owns(self, watched_dir: str, name: str = "") -> bool:
        if watched_dir != self.state_dir:
            return False
        return not name or name == self.state_name

    def has_waiters(self) -> bool:
        return bool(self.waiters)

    def on_change(self) -> list[str]:
        return self.check_and_wake("inotify")

    def register(self, seat, reason: str = "", cancel: bool = False) -> dict:
        if cancel:
            existed = seat.id in self.waiters
            if existed:
                del self.waiters[seat.id]
                self._save_waiters()
            return {"waiting": False, "cancelled": existed}

        clean_reason = " ".join(str(reason or "").split())[:200]
        st = read_pc_state(self.state_file, now=self._clock())
        if st["state"] == "free":
            if seat.id in self.waiters:
                del self.waiters[seat.id]
                self._save_waiters()
            return {"waiting": False, "state": "free", "message": "PC is already free."}

        self.waiters[seat.id] = {
            "seat_id": seat.id,
            "agent": seat.rec.get("agent") or "",
            "reason": clean_reason,
            "registered_utc": self._clock().isoformat(),
            "registered_state": st["state"],
            "registered_game": st.get("game"),
            "registered_since_utc": st.get("since_utc"),
        }
        self._save_waiters()
        return {
            "waiting": True,
            "state": st["state"],
            "game": st.get("game"),
            "reason": clean_reason,
            "message": f"Registered wake-up for when the PC is free ({st['reason']}).",
        }

    def _can_deliver(self, seat) -> bool:
        if seat.rec.get("state") == "ended":
            return False
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            return True
        if seat.channels or seat.rec.get("route") == "typing":
            return True
        return False

    def check_and_wake(self, trigger: str = "inotify") -> list[str]:
        if not self.waiters:
            return []
        st = read_pc_state(self.state_file, now=self._clock())
        if st["state"] != "free":
            return []

        woken: list[str] = []
        changed = False
        for seat_id, entry in list(self.waiters.items()):
            seat = self.manager.seats.get(seat_id)
            if seat is None or seat.rec.get("state") == "ended":
                del self.waiters[seat_id]
                changed = True
                continue
            if not self._can_deliver(seat):
                # Seat is still re-attaching its channel stream after a restart: keep the waiter for the safety-net sweep.
                continue
            reason = str(entry.get("reason") or "").strip()
            reason_part = f" ({reason})" if reason else ""
            from .ids import owner_name
            text = (
                f"PC Guard: {owner_name()} has finished playing and the PC is free now. "
                f"You asked to be woken when the game stopped{reason_part}. "
                f"You can run your PC work now."
            )
            env = {
                "id": ulid(),
                "from": "PC Guard",
                "channel": "",
                "thread_id": "",
                "visiting": False,
                "kind": "system",
                "expects_reply": False,
                "text": text,
            }
            self.manager._push(seat, env)
            del self.waiters[seat_id]
            changed = True
            woken.append(seat_id)
            self.manager.publish({
                "event_id": ulid(),
                "seat_id": seat.id,
                "kind": "pc_guard.seat_woken",
                "ts": now_ms(),
                "host": self.manager.host,
                "trigger": trigger,
                "reason": reason,
            })

        if changed:
            self._save_waiters()
        return woken
