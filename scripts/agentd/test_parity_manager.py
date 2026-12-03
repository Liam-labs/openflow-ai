"""A runtime that refuses the seat itself is one honest not_run, not a column of fails.

17 Nov 2026: the Antigravity column read 2 pass / 6 fail twice on two machines, which looks exactly like a broken adapter.
It was an exhausted agy quota - the manager publishes seat.unavailable with the reason and the reset time. These tests keep
the rig reading that, so the next out-of-quota column cannot be mistaken for a defect.
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import parity_manager as pm


class FakeSeat:
    def __init__(self, events):
        self._events = events

    def call(self, method, params=None):
        if method == "seat.start":
            return {"seat": {"seat_id": "S1"}}
        if method == "seat.list":
            return {"seats": []}
        return {}


class FakeRig:
    def __init__(self, events):
        self._events = events
        self.c = FakeSeat(events)
        self.work = "/tmp/parity-fake-work"

    def ev(self, seat, kind=None, since=0):
        return [dict(e, _at=1.0) for e in self._events if kind is None or e.get("kind") == kind]

    def wait(self, fn, timeout=0):
        return fn()


QUOTA = {"kind": "seat.unavailable", "reason": "usage_limit",
         "text": "Individual quota reached. Resets in 81h4m6s.", "resets_at": "2026-11-21T05:57:37Z"}
IDLE = {"kind": "seat.state", "state": "idle"}


class UnavailableTests(unittest.TestCase):
    def test_an_out_of_quota_seat_is_recorded_as_not_run_with_its_reset_time(self):
        res = pm.run_seat(FakeRig([IDLE, QUOTA]), "claude")
        self.assertEqual(res["start"]["result"], "pass")      # the seat did start: that point is real
        for point in ("tool_calls", "thinking", "context", "model_live", "effort_live", "interrupt"):
            self.assertEqual(res[point]["result"], "not_run", point)
            self.assertIn("usage_limit", res[point]["evidence"])
            self.assertIn("2026-11-21T05:57:37Z", res[point]["evidence"])

    def test_the_two_manual_points_keep_their_own_reason(self):
        res = pm.run_seat(FakeRig([IDLE, QUOTA]), "claude")
        for point in ("slash_list", "edit_last_prompt"):
            self.assertEqual(res[point]["result"], "not_run")
            self.assertIn("needs a person", res[point]["evidence"])

    def test_no_notice_means_ordinary_scoring(self):
        # No seat.unavailable event: the rig must still be able to fail a point rather than excuse everything.
        res = pm.run_seat(FakeRig([IDLE]), "claude")
        self.assertEqual(res["last_prompt"]["result"], "fail")

    def test_a_seat_that_never_starts_reports_the_notice_instead_of_a_90s_timeout(self):
        rig = FakeRig([QUOTA])
        rig.wait = lambda fn, timeout=0: None                      # never idle
        res = pm.run_seat(rig, "claude")
        self.assertEqual(res["start"]["result"], "not_run")
        self.assertIn("usage_limit", res["start"]["evidence"])


class ThinkingPointTests(unittest.TestCase):
    """21 Nov 2026: Codex failed the thinking point in 2 of 3 runs. It writes a reasoning summary only when it really reasons, and one can land just after the turn ends."""
    SUMMARY = [{"kind": "thinking", "text": "Working out the ball price"}]

    def test_a_summary_passes_with_its_length(self):
        r = pm.thinking_result(self.SUMMARY, optional=True, retried=False)
        self.assertEqual(r["result"], "pass")
        self.assertIn("1 nonempty", r["evidence"])

    def test_codex_with_no_summary_after_a_second_question_is_not_run_with_the_reason_not_a_fail(self):
        r = pm.thinking_result([], optional=True, retried=True)
        self.assertEqual(r["result"], "not_run")
        self.assertIn("two reasoning questions", r["evidence"])
        self.assertIn("only when it really reasons", r["evidence"])

    def test_any_other_runtime_with_no_summary_still_fails(self):
        self.assertEqual(pm.thinking_result([], optional=False, retried=False)["result"], "fail")

    def test_only_codex_is_marked_optional(self):
        self.assertTrue(pm.RUNTIMES["codex"].get("thinking_optional"))
        for name in ("claude", "grok", "antigravity"):
            if name in pm.RUNTIMES:
                self.assertFalse(pm.RUNTIMES[name].get("thinking_optional"), name)


if __name__ == "__main__":
    unittest.main()
