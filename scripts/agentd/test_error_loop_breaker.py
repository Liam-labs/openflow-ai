"""Unit tests for native Session Manager repeated tool-error loop detection and recovery."""
import asyncio
import tempfile
import unittest

from agentd.manager import Manager, Refused, Seat, now_ms


class DummyBridge:
    def __init__(self, channel_name="SG-1"):
        self.joined = True
        self.channel_name = channel_name
        self.channel_id = "ch-sg1"
        self.posts = []

    def post(self, text):
        self.posts.append(text)
        return {"ok": True}


class ErrorLoopBreakerTests(unittest.IsolatedAsyncioTestCase):
    def _make(self, td):
        class DummyHolder:
            def new_session(self, *a, **kw): pass
            def ensure_server(self): pass
            def list_sessions(self): return []
            def _t(self, *a, **kw): return ""

        mgr = Manager(td, holder=DummyHolder())
        mgr.ERROR_LOOP_COOLDOWN_MS = 600_000
        events = []
        mgr.publish = lambda ev: events.append(ev)
        mgr._bg = lambda fn, *a, **kw: fn(*a, **kw)
        seat = Seat({
            "seat_id": "01LOOPSEAT01", "agent": "Dixon", "runtime": "claude",
            "state": "working", "home_channel": "SG-1",
            "bridge": {"joined": True, "channel_id": "ch-sg1", "team_lead": "Jack"},
        })
        seat.bridge = DummyBridge("SG-1")
        mgr.seats[seat.id] = seat
        return mgr, seat, events

    async def test_fatal_cwd_error_loop_interrupts_parks_restarts_and_alerts_team_lead(self):
        with tempfile.TemporaryDirectory() as td:
            mgr, seat, events = self._make(td)
            calls = []

            async def fake_interrupt(p):
                calls.append(("interrupt", p["seat_id"]))
                return {"ok": True}

            async def fake_goal(p):
                calls.append(("goal", p["op"], p["seat_id"]))
                return {"ok": True}

            async def fake_restart(p):
                calls.append(("restart", p["seat_id"]))
                return {"outcome": "restarted", "seat_id": p["seat_id"]}

            mgr.seat_interrupt = fake_interrupt
            mgr.seat_goal = fake_goal
            mgr.seat_restart = fake_restart

            ts = now_ms()
            for i in range(mgr.ERROR_LOOP_FATAL_LIMIT):
                mgr._watch_error_loop(seat, {
                    "kind": "tool.result", "ok": False, "ts": ts, "source_ts": ts,
                    "summary": "The working directory no longer leads where it did when this call was permission-checked",
                })
            await asyncio.sleep(1.2)

            self.assertIn(("interrupt", seat.id), calls)
            self.assertIn(("goal", "park", seat.id), calls)
            self.assertIn(("restart", seat.id), calls)
            kinds = [e["kind"] for e in events]
            self.assertIn("seat.error_loop_detected", kinds)
            self.assertIn("seat.error_loop_broken", kinds)
            self.assertEqual(len(seat.bridge.posts), 1)
            self.assertTrue(seat.bridge.posts[0].startswith("@Jack Dixon hit a repeated tool-error loop"))
            self.assertIn("restarted the seat", seat.bridge.posts[0])

    async def test_successful_tool_result_resets_error_counter(self):
        with tempfile.TemporaryDirectory() as td:
            mgr, seat, events = self._make(td)
            ts = now_ms()
            for _ in range(mgr.ERROR_LOOP_FATAL_LIMIT - 1):
                mgr._watch_error_loop(seat, {
                    "kind": "tool.result", "ok": False, "ts": ts, "source_ts": ts,
                    "summary": "Transport endpoint is not connected",
                })
            mgr._watch_error_loop(seat, {"kind": "tool.result", "ok": True, "ts": ts, "source_ts": ts, "summary": "ok"})
            self.assertEqual(seat.error_loop_count, 0)
            self.assertEqual(seat.error_loop_fatal, 0)
            await asyncio.sleep(0.05)
            self.assertEqual(events, [])

    async def test_cooldown_prevents_restart_storm_but_still_interrupts_and_escalates(self):
        with tempfile.TemporaryDirectory() as td:
            mgr, seat, events = self._make(td)
            seat.rec["last_error_loop_restart_at"] = now_ms()
            calls = []

            async def fake_interrupt(p):
                calls.append("interrupt")
                return {"ok": True}

            async def fake_goal(p):
                calls.append("goal_park")
                return {"ok": True}

            async def fake_restart(p):
                calls.append("restart")
                return {"outcome": "restarted"}

            mgr.seat_interrupt = fake_interrupt
            mgr.seat_goal = fake_goal
            mgr.seat_restart = fake_restart

            ts = now_ms()
            for _ in range(mgr.ERROR_LOOP_FATAL_LIMIT):
                mgr._watch_error_loop(seat, {
                    "kind": "tool.result", "ok": False, "ts": ts, "source_ts": ts,
                    "summary": "The working directory no longer leads where it did",
                })
            await asyncio.sleep(0.2)

            self.assertIn("interrupt", calls)
            self.assertIn("goal_park", calls)
            self.assertNotIn("restart", calls)
            self.assertEqual(len(seat.bridge.posts), 1)
            self.assertIn("within the last 10 minutes", seat.bridge.posts[0])


if __name__ == "__main__":
    unittest.main()
