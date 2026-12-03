"""Durable Drive action receipts, stored with the manager's seat record.

This module projects confirmed facts. It has no dispatch or replay path.
Callers save the seat record before publishing the resulting transition.
"""

from collections.abc import Iterable
from copy import deepcopy
from dataclasses import dataclass
from typing import Literal


@dataclass(frozen=True)
class DriveAction:
    action_id: str
    sprint_id: str
    participant_id: str


@dataclass(frozen=True)
class DriveEvidence:
    event_id: str
    at: int
    operation_id: str
    seat_id: str
    session_ref: str
    kind: Literal["applied", "superseded", "delivered", "failed", "unconfirmed"]
    action_id: str | None = None
    turn_id: str | None = None
    replaced_by: str | None = None
    failure_stage: Literal["dispatch", "application", "delivery"] | None = None
    reason: str | None = None


def queue_actions(seat, actions: Iterable[DriveAction], operation_id, at):
    """Associate any number of sprint actions with one manager operation."""
    current = seat.get("drive_receipts", {})
    rows = dict(current)
    added = []
    for action in actions:
        scope = {
            "sprint_id": action.sprint_id,
            "participant_id": action.participant_id,
            "operation_id": operation_id,
            "seat_id": seat["seat_id"],
            "session_ref": seat["session_ref"],
        }
        if action.action_id in rows:
            if any(rows[action.action_id][key] != value for key, value in scope.items()):
                raise ValueError("Drive action ID was reused for a different operation")
            continue
        rows[action.action_id] = {
            **scope,
            "action_id": action.action_id,
            "state": "queued",
            "history": [{"state": "queued", "at": at}],
        }
        added.append(action.action_id)
    if added:
        seat["drive_receipts"] = rows
    return added


def record_evidence(seat, evidence: DriveEvidence):
    """Move exactly the actions covered by this native operation and session."""
    if evidence.kind == "delivered" and not (evidence.action_id and evidence.turn_id):
        return []
    if evidence.kind == "superseded" and (
        not evidence.replaced_by or evidence.replaced_by == evidence.operation_id
    ):
        return []
    if evidence.kind in ("failed", "unconfirmed") and not (
        evidence.action_id and evidence.reason and evidence.reason.strip()
        and evidence.failure_stage in {"dispatch", "application", "delivery"}
    ):
        return []
    changed = []
    for action_id, row in seat.get("drive_receipts", {}).items():
        if evidence.action_id is not None and evidence.action_id != action_id:
            continue
        if (row["operation_id"], row["seat_id"], row["session_ref"]) != (
            evidence.operation_id, evidence.seat_id, evidence.session_ref
        ):
            continue
        prior = row["history"][-1]
        if evidence.at < prior["at"] or not _can_advance(prior, evidence):
            continue
        transition = {
            "state": evidence.kind,
            "at": evidence.at,
            "event_id": evidence.event_id,
            "action_id": action_id,
        }
        if evidence.turn_id:
            transition["turn_id"] = evidence.turn_id
        if evidence.replaced_by:
            transition["replaced_by"] = evidence.replaced_by
        if evidence.kind in ("failed", "unconfirmed"):
            transition["failure_stage"] = evidence.failure_stage
            transition["reason"] = evidence.reason
        row["state"] = evidence.kind
        row["history"].append(transition)
        changed.append(action_id)
    return changed


def _can_advance(prior, evidence):
    state = prior["state"]
    if evidence.kind == "delivered":
        return state == "applied" or (state == "failed" and prior["failure_stage"] == "delivery")
    if evidence.kind == "failed" and evidence.failure_stage == "delivery":
        return state == "applied"
    return state == "queued" or (state == "unconfirmed" and evidence.kind in ("applied", "failed"))


def read_receipts(seat, now):
    """Return a read-only snapshot with the age of each unconsumed application."""
    rows = deepcopy(seat.get("drive_receipts", {}))
    for row in rows.values():
        if row["state"] == "applied":
            row["awaiting_delivery_ms"] = max(0, now - row["history"][-1]["at"])
    return rows
