"""Focused acceptance tests for Antigravity quota revalidation before blocking a model switch (task 6d824c90)."""
import asyncio
import datetime
import time
import unittest
from unittest import mock

from agentd import gemini_quota, test_manager


def _utc(epoch):
    return datetime.datetime.fromtimestamp(epoch, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def _reading(models="Gemini 4 Hydrogen, Gemini 4 Argon, Gemini 4 Neon", weekly=0.95, five_h=0.90):
    at = time.time()
    return {
        "ok": True,
        "read_at": _utc(at),
        "groups": [{
            "name": "Gemini Models",
            "models": models,
            "buckets": [
                {"window": "weekly", "name": "weekly", "remaining_fraction": weekly, "reset_time": _utc(at + 5 * 86400)},
                {"window": "5h", "name": "5h", "remaining_fraction": five_h, "reset_time": _utc(at + 3600)},
            ],
        }],
    }


class AntigravityQuotaRecheckTests(test_manager.ManagerTests):
    async def _seed_stale_outage(self, manager, name="quota-seat"):
        sid = await self.agy_seat(manager, name, model="gemini-4-hydrogen-high")
        self.assertTrue(await self.until(lambda: sid in manager.adapters and manager.seats[sid].rec["state"] == "idle"))
        seat = manager.seats[sid]
        now = time.time()
        ev = seat.tracker.report_runtime_error("antigravity", "Individual quota reached. Resets in 32h.")[0]
        ev["ts"] = ev["source_ts"] = int((now - 72 * 3600) * 1000)
        manager._apply(seat, [ev])
        self.assertEqual((manager._unavailable(seat) or {}).get("reason"), "usage_limit")
        return sid, seat

    async def test_fresh_exhausted_keeps_queue_without_unverified_flag(self):
        m = await self.boot(**self.AGY)
        sid, seat = await self._seed_stale_outage(m, "exhausted")
        with mock.patch.object(gemini_quota.QuotaReader, "read_fresh", return_value=_reading(weekly=0.0, five_h=0.5)):
            res = await self.call(m, "seat.set_model", {
                "seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog",
            })
        self.assertTrue(res.get("queued"))
        self.assertNotIn("availability_unverified", res)
        self.assertEqual((m._unavailable(seat) or {}).get("reason"), "usage_limit")
        self.assertEqual(seat.rec.get("model"), "gemini-4-hydrogen-high")

    async def test_mismatched_bucket_and_timed_out_verification_report_unverified_without_loop(self):
        m = await self.boot(**self.AGY)
        sid, seat = await self._seed_stale_outage(m, "unverified")
        # Mismatched bucket: target gemini-4-argon not listed
        with mock.patch.object(gemini_quota.QuotaReader, "read_fresh", return_value=_reading(models="Gemini 4 Carbon")) as rd:
            res = await self.call(m, "seat.set_model", {
                "seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog",
            })
            self.assertEqual(rd.call_count, 1)
        self.assertTrue(res.get("queued"))
        self.assertTrue(res.get("availability_unverified"))
        self.assertIn("unverified", res.get("reason", "").lower())
        # Timed-out verification
        with mock.patch.object(gemini_quota.QuotaReader, "read_fresh", return_value={"ok": False, "reason": "agy could not run: TimeoutExpired"}) as rd2:
            res2 = await self.call(m, "seat.set_model", {
                "seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog",
            })
            self.assertEqual(rd2.call_count, 1)
        self.assertTrue(res2.get("queued"))
        self.assertTrue(res2.get("availability_unverified"))
        self.assertIn("TimeoutExpired", res2.get("reason", ""))

    async def test_fresh_refusal_after_one_retry_stays_held_without_looping(self):
        m = await self.boot(**self.AGY)
        sid, seat = await self._seed_stale_outage(m, "one-retry")
        with mock.patch.object(gemini_quota.QuotaReader, "read_fresh", return_value=_reading()) as rd:
            await self.call(m, "seat.set_model", {
                "seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog",
            })
            self.assertTrue(await self.until(lambda: seat.rec.get("model") == "gemini-4-argon-high", 5))
            self.assertEqual(rd.call_count, 1)
            # Same outage key returns after the single guarded retry -> must NOT clear again
            ev2 = seat.tracker.report_runtime_error("antigravity", "Individual quota reached. Resets in 32h.")[0]
            m._apply(seat, [ev2])
            res2 = await self.call(m, "seat.set_model", {
                "seat_id": sid, "model": "gemini-4-hydrogen-high", "effort": "high", "when_idle": True, "by": "cog",
            })
            self.assertEqual(rd.call_count, 1)  # loop guard refused before calling read_fresh again
        self.assertTrue(res2.get("queued"))
        self.assertEqual(seat.rec.get("model"), "gemini-4-argon-high")

    async def test_concurrent_retries_only_invoke_one_fresh_read(self):
        m = await self.boot(**self.AGY)
        sid, seat = await self._seed_stale_outage(m, "concurrent")
        calls = 0

        def slow_read(*_):
            nonlocal calls
            calls += 1
            time.sleep(0.25)
            return _reading()

        with mock.patch.object(gemini_quota.QuotaReader, "read_fresh", side_effect=slow_read):
            r1, r2 = await asyncio.gather(
                self.call(m, "seat.set_model", {"seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog"}),
                self.call(m, "seat.set_model", {"seat_id": sid, "model": "gemini-4-argon-high", "effort": "high", "when_idle": True, "by": "cog"}),
            )
            self.assertTrue(await self.until(lambda: seat.rec.get("model") == "gemini-4-argon-high", 5), (r1, r2))
        self.assertEqual(calls, 1)

    async def test_claude_live_allowance_guard_remains_intact(self):
        """Claude's existing _live_allowance path must remain untouched by Antigravity quota revalidation."""
        m = await self.boot()
        seat = await self.goal_seat(m)
        s = m.seats[seat["seat_id"]]
        s.rec["account"] = "claude-acct-test"
        now = time.time()
        s.outage_at = int(now * 1000)
        s.rate_at = int((now + 10) * 1000)
        s.rate_limits = {"five_hour": {"used_percentage": 12, "resets_at": int(now + 3600)}}
        down = {"reason": "usage_limit", "resets_at": int(now + 1800), "source_ts": int(now * 1000)}
        live = m._live_allowance(s, down)
        self.assertIsNotNone(live)
        self.assertEqual(live[1], 12)


if __name__ == "__main__":
    unittest.main()
