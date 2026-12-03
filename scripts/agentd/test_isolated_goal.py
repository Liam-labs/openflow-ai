"""Regression test: isolated_user Claude seats (e.g. ZZ test seats) must not fail /goal preflight
against the host user's ~/.claude.json, because user_isolation.py seeds trust in devflow-agent's
own ~/.claude.json before launch."""
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from scripts.agentd import manager as mgr_mod


class IsolatedGoalPreflightTests(unittest.IsolatedAsyncioTestCase):
    def _make_manager_and_seat(self, isolated_user: bool, cwd: str):
        mgr = object.__new__(mgr_mod.Manager)
        mgr.host = "testhost"
        mgr.seats = {}
        mgr._save = lambda: None
        mgr._save_goal = lambda seat: None
        mgr.publish = lambda ev: None
        mgr._composer_state = lambda seat: "empty"
        seat = SimpleNamespace(
            id="seat-zz",
            rec={
                "seat_id": "seat-zz",
                "agent": "ZZDrvA",
                "runtime": "claude",
                "state": "idle",
                "cwd": cwd,
                "tmux": "agentd-zz",
                "session_ref": "sess-1",
                "transcript": os.path.join(os.path.expanduser("~"), ".claude", "projects", "zz", "sess-1.jsonl"),
                "isolated_user": isolated_user,
            },
        )
        mgr.seats[seat.id] = seat
        mgr._seat = lambda p: seat
        mgr._owned = lambda s: None
        mgr.holder = SimpleNamespace(capture=lambda *a, **k: "")
        return mgr, seat

    async def test_isolated_user_seat_skips_host_home_trust_preflight(self):
        with tempfile.TemporaryDirectory(prefix="devflow-test-seat-zz-") as cwd:
            mgr, _seat = self._make_manager_and_seat(isolated_user=True, cwd=cwd)
            called = []

            async def fake_goal_type(seat, op, command, wait_s):
                called.append((op, command))
                return {"ok": True, "op": op, "active": True, "condition": "done", "readback": "Goal set"}

            mgr._goal_type = fake_goal_type
            with mock.patch.object(mgr_mod.goal, "facts", return_value={"trusted": False, "hooks_blocked": False, "why": "not trusted in host home"}) as m_facts:
                ans = await mgr.seat_goal({"seat_id": "seat-zz", "op": "set", "condition": "finish card A"})
            self.assertTrue(ans["ok"])
            self.assertEqual(len(called), 1)
            m_facts.assert_not_called()

    async def test_non_isolated_seat_still_refuses_untrusted_host_folder(self):
        with tempfile.TemporaryDirectory(prefix="devflow-untrusted-") as cwd:
            mgr, _seat = self._make_manager_and_seat(isolated_user=False, cwd=cwd)
            with mock.patch.object(mgr_mod.goal, "facts", return_value={"trusted": False, "hooks_blocked": False, "why": "the agent's folder is not trusted by Claude Code"}):
                with self.assertRaises(mgr_mod.Refused) as ctx:
                    await mgr.seat_goal({"seat_id": "seat-zz", "op": "set", "condition": "finish card A"})
            self.assertIn("not trusted", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
