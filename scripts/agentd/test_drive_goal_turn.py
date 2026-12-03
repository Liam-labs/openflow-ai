"""Native goal application and consuming-turn evidence are separate."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from agentd.goal import drive_consuming_turn


def transcript(condition="finish sprint", session="session"):
    def record(kind, uid, parent, **extra):
        return {"type": kind, "uuid": uid, "parentUuid": parent, "sessionId": session, **extra}

    def user(uid, parent, text, **extra):
        return record("user", uid, parent, message={"role": "user", "content": text}, **extra)

    return [
        record("attachment", "sentinel", None, attachment={"type": "goal_status", "sentinel": True,
                                                          "met": False, "condition": condition}),
        user("command", "sentinel", f"<command-name>/goal</command-name><command-args>{condition}</command-args>"),
        user("reply", "command", f"<local-command-stdout>Goal set: {condition}</local-command-stdout>"),
        user("native-turn", "reply", f"Continue until the current goal {condition}"),
        record("attachment", "context", "native-turn", attachment={"type": "date"}),
        record("assistant", "response", "context", message={"role": "assistant", "id": "response-id", "model": "fixture",
                                                                "content": [{"type": "thinking", "thinking": "working"}]}),
    ]


class DriveGoalTurnTests(unittest.TestCase):
    def proof(self, rows, **kwargs):
        with TemporaryDirectory() as scratch:
            path = Path(scratch) / "claude.jsonl"
            path.write_text("".join(json.dumps(row) + "\n" for row in rows))
            return drive_consuming_turn(path, kwargs.get("offset", 0), "finish sprint", kwargs.get("session", "session"))

    def test_requires_the_assistant_to_follow_the_exact_native_goal_turn(self):
        rows = transcript()
        self.assertIsNone(self.proof(rows[:-1]))
        self.assertEqual(self.proof(rows), {"turn_id": "native-turn", "event_id": "response"})
        rows[-1]["message"]["content"] = []
        self.assertIsNone(self.proof(rows))

    def test_ignores_different_turns_sessions_and_prompt_arriving_over_chat(self):
        rows = transcript()
        self.assertIsNone(self.proof(rows, session="another"))
        rows[-1]["parentUuid"] = "ordinary-chat"
        self.assertIsNone(self.proof(rows))
        rows = transcript()
        rows[3]["origin"] = {"kind": "channel"}
        self.assertIsNone(self.proof(rows))

    def test_cannot_borrow_evidence_before_issue_or_after_replacement(self):
        rows = transcript()
        self.assertIsNone(self.proof(rows, offset=len(json.dumps(rows[0])) + 1))
        rows.insert(-1, {"type": "attachment", "sessionId": "session", "uuid": "other-goal",
                        "attachment": {"type": "goal_status", "sentinel": True, "met": True}})
        self.assertIsNone(self.proof(rows))
