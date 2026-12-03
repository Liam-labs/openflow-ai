"""Scope a continuation to one committed approval and one owner."""

from hashlib import sha256
import json
import re

from .drive_receipts import DriveAction, DriveEvidence, queue_actions, record_evidence


_TASK_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")


def linked_task_ids(approval, tasks, participant_id):
    saved = approval.get("continuationApproval") or {}
    if saved.get("completedAt") != approval.get("completedAt"):
        return set()
    revisions = saved.get("tasks") or {}
    return {
        task["id"] for task in tasks
        if _TASK_ID.fullmatch(task["id"]) and task["id"] in revisions
        and task.get("assigneeId") == participant_id
        and revisions[task["id"]] == {
            "participantId": participant_id,
            "updatedAt": task.get("updatedAt"),
            **({"assignedAt": task["assignedAt"]} if task.get("assignedAt") is not None else {}),
        }
    }


def codex_composer_is_empty(screen):
    """Check the live Codex viewer, never the headless app-server pane."""
    lines = [line.strip() for line in str(screen or "").splitlines() if line.strip()]
    for line in reversed(lines[-8:]):
        if line.startswith("›"):
            return line[1:].strip() in {"", "Ask Codex to do anything"}
    return False


def intent_id(channel_id, participant_id, approval_id, completed_at):
    key = json.dumps([channel_id, participant_id, approval_id, completed_at], separators=(",", ":"))
    return "sprint-continuation:" + sha256(key.encode()).hexdigest()


def queue_intent(seat, approval, tasks, participant_id, at):
    """Persist this with the seat record before attempting native dispatch."""
    tasks = list(tasks)
    if not tasks:
        return None
    channel_id = tasks[0]["channelId"]
    if any(task["channelId"] != channel_id or task["assigneeId"] != participant_id for task in tasks):
        raise ValueError("Continuation tasks must have the same channel and owner")
    action_id = intent_id(channel_id, participant_id, approval["id"], approval["completedAt"])
    intents = seat.setdefault("approved_continuations", {})
    if action_id in intents:
        return None
    action = DriveAction(action_id, tasks[0]["sprintId"], participant_id)
    queue_actions(seat, [action], action_id, at)
    intents[action_id] = {
        "approval_id": approval["id"],
        "completed_at": approval["completedAt"],
        "channel_id": channel_id,
        "logical_session_id": seat.get("logical_session_id"),
        "tasks": {
            task["id"]: {"sprint_id": task["sprintId"], "assigned_at": task.get("assignedAt"),
                         "updated_at": task.get("updatedAt")}
            for task in tasks
        },
    }
    return action_id


def pending_tasks(intent, tasks, participant_id):
    """Retain only work that has not moved since the approval was recorded."""
    selected = []
    for task in tasks:
        revision = intent["tasks"].get(task["id"])
        if revision and task["channelId"] == intent["channel_id"] and task["assigneeId"] == participant_id:
            if (task["sprintId"], task.get("assignedAt"), task.get("updatedAt")) == (
                revision["sprint_id"], revision["assigned_at"], revision["updated_at"]
            ):
                selected.append(task)
    return selected


def remember_turn_evidence(seat, event):
    """Combine ingestion and turn start for the same original message ID."""
    kind = event.get("kind")
    if kind not in {"message.seen", "turn.started"} or event.get("seat_id") != seat["seat_id"]:
        return False
    action_id = event.get("id") if kind == "message.seen" else event.get("message_id")
    intent = seat.get("approved_continuations", {}).get(action_id)
    receipt = seat.get("drive_receipts", {}).get(action_id)
    if not intent or not receipt or receipt["session_ref"] != seat["session_ref"]:
        return False
    if receipt["state"] not in {"queued", "applied", "failed"} or (
        receipt["state"] == "failed" and receipt["history"][-1].get("failure_stage") != "delivery"
    ):
        return False
    if event["ts"] < receipt["history"][0]["at"]:
        return False
    changed = False
    if kind == "message.seen" and "seen_at" not in intent:
        intent["seen_at"] = event["ts"]
        changed = True
    if kind == "turn.started" and "turn" not in intent:
        intent["turn"] = {"id": event.get("turn_id") or event["event_id"], "at": event["ts"],
                          "event_id": event["event_id"]}
        changed = True
    return settle_if_consumed(seat, action_id) or changed


def settle_if_consumed(seat, action_id):
    """Settle evidence that arrived before the native acceptance was recorded."""
    intent = seat["approved_continuations"][action_id]
    if "seen_at" not in intent or "turn" not in intent:
        return False
    receipt = seat["drive_receipts"][action_id]
    turn = intent["turn"]
    at = max(intent["seen_at"], turn["at"], receipt["history"][-1]["at"])
    return bool(record_evidence(seat, DriveEvidence(
        turn["event_id"], at, action_id, seat["seat_id"], seat["session_ref"],
        "delivered", action_id=action_id, turn_id=turn["id"],
    )))
