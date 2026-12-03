"""Regression test: S2g long-turn watchdog reconciles orphaned Claude turns at idle prompt instead of firing false stuck alerts (21 Nov 2026)."""
import tempfile
import unittest
from types import SimpleNamespace

from agentd.manager import Manager, Seat
from agentd.transcript import SeatTracker


class LongTurnIdleReconcileTests(unittest.IsolatedAsyncioTestCase):
    async def test_long_turn_fire_reconciles_claude_at_idle_prompt_without_alerting(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = Manager(tmp, host="test")
            rec = {
                "seat_id": "T1", "agent": "Thorne", "runtime": "claude",
                "owner": "manager", "tmux": "agentd-Thorne-test", "state": "working",
                "bridge": {"team_lead": "Jack"},
            }
            seat = Seat(rec)
            seat.tracker = SeatTracker("T1", "test")
            seat.tracker.state = "working"
            seat.long_turn_open = True
            seat.long_turn_noted = False
            seat.long_turn_blocked = False
            seat.long_turn_gen = 1
            posted = []
            seat.bridge = SimpleNamespace(
                joined=True, paused=False,
                my_board=lambda: ([], [], []),
                post=lambda text, **kw: posted.append(text),
            )
            mgr.seats["T1"] = seat
            # Live tmux pane shows Claude cleanly at its idle prompt (no "esc to interrupt")
            mgr.holder = SimpleNamespace(capture=lambda _tmux, _lines=0: "❯ \n? for shortcuts\n")

            await mgr._long_turn_fire(seat, 1)

            self.assertEqual(posted, [], "must not post false stuck alert when Claude is sitting at its idle prompt")
            self.assertEqual(seat.rec["state"], "idle")
            self.assertFalse(seat.long_turn_open)

    async def test_long_turn_fire_still_alerts_when_claude_is_actively_working(self):
        with tempfile.TemporaryDirectory() as tmp:
            mgr = Manager(tmp, host="test")
            rec = {
                "seat_id": "T2", "agent": "Thorne", "runtime": "claude",
                "owner": "manager", "tmux": "agentd-Thorne-busy", "state": "working",
                "bridge": {"team_lead": "Jack"},
            }
            seat = Seat(rec)
            seat.tracker = SeatTracker("T2", "test")
            seat.tracker.state = "working"
            seat.long_turn_open = True
            seat.long_turn_noted = False
            seat.long_turn_blocked = False
            seat.long_turn_gen = 1
            posted = []
            seat.bridge = SimpleNamespace(
                joined=True, paused=False,
                my_board=lambda: ([], [], []),
                post=lambda text, **kw: posted.append(text),
            )
            mgr.seats["T2"] = seat
            # Live pane shows an active turn ("esc to interrupt")
            mgr.holder = SimpleNamespace(capture=lambda _tmux, _lines=0: "Thinking... (esc to interrupt)\n")

            await mgr._long_turn_fire(seat, 1)
            self.assertTrue(seat.long_turn_noted)


if __name__ == "__main__":
    unittest.main()
