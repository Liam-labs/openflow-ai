"""Tests for SG-1-PSS7M-0185: structured waitingOn precedence over prose Unblocked: notes in Drive goal checks."""
import asyncio
import unittest
from types import SimpleNamespace

from scripts.agentd import taskwatch
from scripts.agentd.manager import Manager


def _card(cid, code, title, *, waiting_on=None, notes="", status="todo", sprint_id="sp-1", assignee="p-sam"):
    return {
        "id": cid,
        "code": code,
        "channelId": "ch-throwaway",
        "sprintId": sprint_id,
        "assigneeId": assignee,
        "status": status,
        "title": title,
        "description": "Done when: test passes.",
        "notes": notes,
        **({"waitingOn": waiting_on} if waiting_on is not None else {}),
    }


def _sprint(sid="sp-1"):
    return {
        "id": sid,
        "status": "planned",
        "backlog": True,
        "drive": {"on": True, "since": "2026-11-24T00:00:00Z"},
    }


class GoalBoardCheckTests(unittest.TestCase):
    def test_three_structured_waits_with_unblocked_note_stay_blocked_and_clearing_one_makes_it_actionable(self):
        cards = [
            _card("t-1", "TH-0001", "Card 1",
                  waiting_on={"who": "Jack", "why": "live proof", "targetKind": "participant"},
                  notes="Blocked on: Jack\n---\nUnblocked: Jack posted an earlier note"),
            _card("t-2", "TH-0002", "Card 2",
                  waiting_on={"who": "Jack", "why": "step 2", "targetKind": "participant"},
                  notes="Unblocked: stale note"),
            _card("t-3", "TH-0003", "Card 3",
                  waiting_on={"who": "Jack", "why": "step 3", "targetKind": "participant"},
                  notes="Blocked on: Jack: same person agreement"),
        ]
        verdict = taskwatch.evaluate_drive_goal_board(cards, [_sprint()], "p-sam")
        self.assertTrue(verdict["satisfied"])
        self.assertEqual(verdict["actionable"], [])
        self.assertEqual(len(verdict["blocked"]), 3)
        for item in verdict["blocked"]:
            self.assertEqual(item["who"], "Jack")
            self.assertEqual(item["source"], "structured")
            self.assertIsNone(item["disagreement"])  # same person is agreement, not a conflict
        self.assertIn("TH-0001 waits on Jack", verdict["reason"])
        self.assertIn("TH-0002 waits on Jack", verdict["reason"])
        self.assertIn("TH-0003 waits on Jack", verdict["reason"])

        # Clear one card's structured wait -> that card becomes actionable!
        cards[1].pop("waitingOn", None)
        verdict2 = taskwatch.evaluate_drive_goal_board(cards, [_sprint()], "p-sam")
        self.assertFalse(verdict2["satisfied"])
        self.assertEqual([c["code"] for c in verdict2["actionable"]], ["TH-0002"])
        self.assertEqual([c["code"] for c in verdict2["blocked"]], ["TH-0001", "TH-0003"])
        self.assertIn("TH-0002", verdict2["reason"])

    def test_structured_wait_wins_over_conflicting_prose_and_records_disagreement(self):
        card = _card(
            "t-diff", "TH-0010", "Different person",
            waiting_on={"who": "Jack", "why": "needs Jack", "targetKind": "participant"},
            notes="Blocked on: Thorne: stale prose wait",
        )
        res = taskwatch.resolve_task_blocker(card)
        self.assertTrue(res["blocked"])
        self.assertEqual(res["source"], "structured")
        self.assertEqual(res["who"], "Jack")
        self.assertIn("structured waitingOn (Jack) overrides prose Blocked on (Thorne", res["disagreement"])

    def test_prose_unblocked_still_clears_prose_only_blocker(self):
        card = _card(
            "t-prose", "TH-0011", "Prose only",
            notes="Blocked on: Jack\n---\nUnblocked: Jack finished",
        )
        res = taskwatch.resolve_task_blocker(card)
        self.assertFalse(res["blocked"])

    def test_drive_stop_gate_does_not_block_when_all_cards_carry_structured_waits(self):
        cards = [
            _card("t-1", "TH-0001", "Card 1",
                  waiting_on={"who": "Jack", "why": "live proof", "targetKind": "participant"},
                  notes="Unblocked: prose note must not clear structured wait"),
        ]
        mgr = object.__new__(Manager)
        mgr.host = "test"
        published = []
        mgr.publish = published.append
        bridge = SimpleNamespace(joined=True, paused=False, participant_id="p-sam", my_board=lambda: (cards, [_sprint()], []))
        seat = SimpleNamespace(
            id="seat-1",
            bridge=bridge,
            rec={"goal_control": {"status": "active", "condition": "every task assigned to you in sprint Backlog is done"}},
        )
        reason = asyncio.run(mgr._drive_stop_gate(seat, {}))
        self.assertIsNone(reason)

        # Clear structured wait -> Stop gate blocks with board-level reason naming TH-0001
        cards[0].pop("waitingOn", None)
        reason2 = asyncio.run(mgr._drive_stop_gate(seat, {}))
        self.assertIsNotNone(reason2)
        self.assertIn("TH-0001", reason2)


if __name__ == "__main__":
    unittest.main()
