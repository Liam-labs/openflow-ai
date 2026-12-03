import json
import unittest

from agentd.approved_continuation import pending_tasks, queue_intent, remember_turn_evidence, settle_if_consumed
from agentd.drive_receipts import DriveEvidence, record_evidence


class ContinuationReceiptTests(unittest.TestCase):
    def setUp(self):
        self.seat = {"seat_id": "seat", "session_ref": "thread"}
        self.task = {"id": "task", "sprintId": "sprint", "channelId": "channel", "assigneeId": "owner"}
        self.approval = {"id": "plan", "completedAt": "2026-11-19T11:21:59Z"}
        self.action_id = queue_intent(self.seat, self.approval, [self.task], "owner", 10)

    def restore(self):
        self.seat = json.loads(json.dumps(self.seat))

    def test_busy_wait_and_restart_keep_one_intent(self):
        self.restore()
        self.assertIsNone(queue_intent(self.seat, self.approval, [self.task], "owner", 11))
        self.assertEqual(list(self.seat["drive_receipts"]), [self.action_id])
        self.assertEqual(self.seat["drive_receipts"][self.action_id]["state"], "queued")

    def test_progress_and_reassignment_invalidate_the_waiting_intent(self):
        intent = self.seat["approved_continuations"][self.action_id]
        self.assertEqual(pending_tasks(intent, [self.task], "owner"), [self.task])
        self.assertEqual(pending_tasks(intent, [dict(self.task, updatedAt="later")], "owner"), [])
        self.assertEqual(pending_tasks(intent, [dict(self.task, assigneeId="different")], "owner"), [])

    def test_exact_ingestion_and_turn_start_are_both_required(self):
        record_evidence(self.seat, DriveEvidence(
            "accepted", 11, self.action_id, "seat", "thread", "applied"
        ))
        seen = {"kind": "message.seen", "id": self.action_id, "seat_id": "seat",
                "event_id": "seen", "ts": 12}
        turn = {"kind": "turn.started", "message_id": self.action_id, "seat_id": "seat",
                "event_id": "start", "turn_id": "turn", "ts": 13}
        self.assertTrue(remember_turn_evidence(self.seat, seen))
        self.restore()
        self.assertFalse(remember_turn_evidence(self.seat, dict(turn, message_id="other")))
        self.assertFalse(remember_turn_evidence(self.seat, dict(turn, seat_id="other")))
        self.assertEqual(self.seat["drive_receipts"][self.action_id]["state"], "applied")
        self.assertTrue(remember_turn_evidence(self.seat, turn))
        self.assertFalse(remember_turn_evidence(self.seat, turn))
        self.assertEqual(self.seat["drive_receipts"][self.action_id]["history"][-1]["turn_id"], "turn")

    def test_matching_evidence_before_async_acceptance_is_retained_without_early_delivery(self):
        seen = {"kind": "message.seen", "id": self.action_id, "seat_id": "seat",
                "event_id": "seen", "ts": 11}
        turn = {"kind": "turn.started", "message_id": self.action_id, "seat_id": "seat",
                "event_id": "start", "turn_id": "turn", "ts": 12}
        self.assertTrue(remember_turn_evidence(self.seat, turn))
        self.assertTrue(remember_turn_evidence(self.seat, seen))
        self.assertEqual(self.seat["drive_receipts"][self.action_id]["state"], "queued")
        self.restore()
        record_evidence(self.seat, DriveEvidence(
            "accepted", 13, self.action_id, "seat", "thread", "applied"
        ))
        self.assertTrue(settle_if_consumed(self.seat, self.action_id))
        self.assertFalse(settle_if_consumed(self.seat, self.action_id))
