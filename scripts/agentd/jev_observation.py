"""Local observation boundary for the Jev study. It has no transport or dispatch."""
import fcntl
import json
import math
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path

from .ids import ulid


@dataclass(frozen=True)
class Evidence:
    """Only bounded public task facts can cross the observation boundary."""
    objective_complete: bool
    acceptance_verified: bool
    decisions_recorded: bool
    open_commitments: int

    def permits_observation(self):
        return (self.objective_complete is True and self.acceptance_verified is True
                and self.decisions_recorded is True
                and type(self.open_commitments) is int and self.open_commitments == 0)


@dataclass(frozen=True)
class Snapshot:
    """An authoritative snapshot must account for every source of work."""
    revision: int
    context_tokens: int | None
    idle_since: float | None
    normal_turn_end: bool
    coverage_complete: bool
    active_tools: int
    background_jobs: int
    delegated_work: int
    queued_messages: int
    approvals: int
    evidence: Evidence


class Observation:
    def __init__(self, directory, consultancy, clock=time.monotonic):
        self.directory = Path(directory)
        self.consultancy = consultancy
        self.clock = clock
        self.started = clock()

    def reserve(self, logical, snapshot):
        if not (isinstance(logical, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical)):
            return None
        if not isinstance(snapshot, Snapshot):
            return None
        if type(snapshot.revision) is not int or snapshot.revision < 0:
            return None
        tokens, idle_since = snapshot.context_tokens, snapshot.idle_since
        if type(tokens) is not int or tokens <= 300_000:
            return None
        if type(idle_since) not in (float, int) or not math.isfinite(idle_since) or idle_since < 0:
            return None
        if self.clock() - max(idle_since, self.started) < 300:
            return None
        counts = (snapshot.active_tools, snapshot.background_jobs, snapshot.delegated_work,
                  snapshot.queued_messages, snapshot.approvals)
        if any(type(count) is not int or count != 0 for count in counts):
            return None
        if (snapshot.normal_turn_end is not True or snapshot.coverage_complete is not True
                or not isinstance(snapshot.evidence, Evidence) or not snapshot.evidence.permits_observation()):
            return None

        milestone = (tokens - 1) // 100_000 * 100_000
        folder = self.directory / "context" / logical
        folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        path = folder / "jev-attempts.jsonl"
        # A malformed ledger is uncertainty about what has already been spent.
        # Keep it for diagnosis and refuse instead of reconstructing a lower cap.
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
        with os.fdopen(fd, "r+", encoding="utf-8") as ledger:
            fcntl.flock(ledger, fcntl.LOCK_EX)
            last = 0
            for line in ledger:
                entry = json.loads(line)
                used = entry.get("milestone") if isinstance(entry, dict) else None
                if type(used) is not int or used < 300_000 or used % 100_000:
                    raise ValueError("invalid consumed Jev milestone")
                last = max(last, used)
            if milestone <= last:
                return None
            attempt = {"id": ulid(), "milestone": milestone, "revision": snapshot.revision}
            ledger.write(json.dumps(attempt) + "\n")
            ledger.flush()
            os.fsync(ledger.fileno())
            folder_fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(folder_fd)
            finally:
                os.close(folder_fd)
            return attempt

    async def consult(self, evidence):
        answer = await self.consultancy(evidence)
        if not isinstance(answer, dict) or answer.get("type") != "choice":
            return "error", None
        choice, confidence = answer.get("choice"), answer.get("confidence")
        if choice not in ("candidate", "retain", "uncertain"):
            return "error", None
        if type(confidence) not in (int, float) or not math.isfinite(confidence) or not 0 <= confidence <= 1:
            return "error", None
        return choice, confidence
