"""Exact binding and durable admission for managed Sprint Drive goals."""
import re

from .drive_receipts import DriveAction
from .taskwatch import blocked_on, is_driven_sprint


ID = re.compile(r"[0-9a-f]{64}")


def parse_operation(value, bridge):
    if not isinstance(value, dict) or not bridge or not bridge.joined:
        raise ValueError("the Drive operation needs a joined channel seat")
    operation_id, actions = value.get("operation_id"), value.get("actions")
    if not isinstance(operation_id, str) or not ID.fullmatch(operation_id):
        raise ValueError("the Drive operation ID is invalid")
    if not isinstance(actions, list) or not actions:
        raise ValueError("the Drive operation has no sprint actions")

    seen_actions, seen_sprints = set(), set()
    for action in actions:
        if not isinstance(action, dict):
            raise ValueError("invalid Drive sprint action")
        action_id, sprint_id, since = action.get("action_id"), action.get("sprint_id"), action.get("since")
        if not isinstance(action_id, str) or not ID.fullmatch(action_id) or action_id in seen_actions:
            raise ValueError("a Drive action ID is invalid or repeated")
        if not isinstance(sprint_id, str) or not sprint_id or sprint_id in seen_sprints or not isinstance(since, str) or not since:
            raise ValueError("a Drive sprint revision is invalid or repeated")
        if action.get("participant_id") != bridge.participant_id:
            raise ValueError("the Drive action belongs to another owner")
        seen_actions.add(action_id)
        seen_sprints.add(sprint_id)
    return {"operation_id": operation_id, "actions": [dict(action) for action in actions],
            "channel_id": bridge.channel_id, "participant_id": bridge.participant_id}


def receipt_actions(operation):
    return [DriveAction(action["action_id"], action["sprint_id"], action["participant_id"])
            for action in operation["actions"]]


def is_eligible(operation, bridge, board):
    if board is None or bridge.paused or (bridge.channel_id, bridge.participant_id) != (
            operation["channel_id"], operation["participant_id"]):
        return False
    tasks, sprints, _ = board
    driven = {sprint["id"]: sprint for sprint in sprints if is_driven_sprint(sprint)}
    return all(action["sprint_id"] in driven
               and driven[action["sprint_id"]]["drive"].get("since") == action["since"]
               and any(task.get("sprintId") == action["sprint_id"]
                       and task.get("assigneeId") == bridge.participant_id
                       and task.get("status") in ("todo", "in_progress") and not blocked_on(task)
                       for task in tasks)
               for action in operation["actions"])
