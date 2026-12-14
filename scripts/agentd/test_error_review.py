"""SG-1-PSS7M-0373: the Session Manager reviews its own events.log once a day and raises one incident per new or rising cause."""
import os
import tempfile
import unittest
from datetime import datetime, timezone

from agentd import error_review as er

DAY = 86400


def ts(day, hour=12):
    return int(datetime(2026, 12, day, hour, tzinfo=timezone.utc).timestamp() * 1000)


def evs(kind, day, n, reason=None, **extra):
    return [dict({"kind": kind, "ts": ts(day, h % 24), **({"reason": reason} if reason else {})}, **extra) for h in range(n)]


class Clock:
    def __init__(self, day, hour=0, minute=10):
        self.t = datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp()

    def __call__(self):
        return self.t


class CauseTests(unittest.TestCase):
    def test_short_hex_ids_are_one_cause_whatever_their_digits(self):
        a = er.cause_of({"kind": "reply.undelivered", "error": "[collab.cross_channel_message] Target participant not found: roster-e052267e"})
        b = er.cause_of({"kind": "reply.undelivered", "error": "[collab.cross_channel_message] Target participant not found: roster-4b0e809a"})
        self.assertEqual(a, b)
        self.assertIn("roster-#", a)
        self.assertEqual(er.cause_of({"kind": "seat.ended", "reason": "session gone"}), "seat.ended: session gone")

    def test_the_cause_is_kind_plus_reason_without_ids_and_good_events_are_not_failures(self):
        self.assertEqual(er.cause_of({"kind": "seat.ended", "reason": "session gone"}), "seat.ended: session gone")
        self.assertEqual(er.cause_of({"kind": "reply.undelivered", "reason": "seat 01M987Y38K8ES6KPXJK5EVT8PY timed out after 30s"}),
                         "reply.undelivered: seat # timed out after #s")
        self.assertEqual(er.cause_of({"kind": "seat.channel_missing"}), "seat.channel_missing")
        for good in ({"kind": "seat.ended", "reason": "stopped"}, {"kind": "bridge.recovered", "reason": "bridge failed earlier"},
                     {"kind": "message"}, {"kind": "bridge.failed", "peer_origin": "desktop"}):
            self.assertIsNone(er.cause_of(good), good)


class DailyReviewTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.reported = []
        self.log = []
        self.clock = Clock(9)
        self.review = er.ErrorReview(self.dir, lambda: self.log, report=lambda f, burst=False: self.reported.append((f, burst)), now=self.clock)

    def baseline(self):
        for day in range(1, 8):                                   # 1-7 Dec: a steady background
            self.log += evs("bridge.failed", day, 2, "timed out")
            self.log += evs("reply.missing", day, 5)

    def test_one_incident_per_new_or_rising_cause_and_none_for_steady_ones(self):
        self.baseline()
        self.log += evs("bridge.failed", 8, 2, "timed out")      # steady: same as every day
        self.log += evs("reply.missing", 8, 40)                  # rising: 40 against 5
        self.log += evs("seat.channel_missing", 8, 4)            # new: never before
        self.log += evs("question.refused", 8, 1)                # new but a single one: below NEW_MIN
        self.log += evs("seat.ended", 8, 2, "stopped")           # not a failure
        found = self.review.review()
        causes = sorted(f["cause"] for f in found)
        self.assertEqual(causes, ["reply.missing", "seat.channel_missing"])
        self.assertEqual(sorted(f["cause"] for f, burst in self.reported), causes)
        self.assertFalse(any(burst for _, burst in self.reported))
        self.assertTrue(all(f["day"] == "2026-12-08" for f, _ in self.reported))

    def test_a_loop_that_has_run_all_week_is_still_raised_above_the_ceiling(self):
        for day in range(1, 9):
            self.log += [{"kind": "seat.ended", "reason": "session gone", "ts": ts(day)}] * 8000
        found = self.review.review()
        self.assertEqual([f["cause"] for f in found], ["seat.ended: session gone"])
        self.assertIn("ceiling", found[0]["why"])

    def test_a_cause_proven_harmless_never_raises(self):
        self.baseline()
        self.log += evs("seat.channel_missing", 8, 4)
        er.store.atomic_write_json(os.path.join(self.dir, "error-review-known.json"), {"seat.channel_missing": "self-heals within a minute"})
        self.assertEqual(self.review.review(), [])

    def test_a_day_is_reviewed_once_and_the_next_day_reviews_only_itself(self):
        self.baseline()
        self.log += evs("seat.channel_missing", 8, 4)
        self.assertEqual(len(self.review.review()), 1)
        self.assertEqual(self.review.review(), [])                # same day again: nothing new to count
        self.clock.t += DAY
        self.log += evs("seat.channel_missing", 9, 4)             # now part of the baseline (seen on the 8th), not new, not rising
        self.assertEqual(self.review.review(), [])
        self.assertEqual(len(self.reported), 1)

    def test_the_saved_counts_survive_a_restart_after_the_log_has_rolled_over(self):
        self.baseline()
        self.log += evs("reply.missing", 8, 5)
        self.review.review()
        self.log = evs("reply.missing", 9, 40)                    # the 7-day log no longer holds the earlier days
        self.clock.t += DAY
        again = er.ErrorReview(self.dir, lambda: self.log, report=lambda f, burst=False: self.reported.append((f, burst)), now=self.clock)
        self.assertEqual([f["cause"] for f in again.review()], ["reply.missing"])

    def test_today_is_never_counted_before_it_has_finished(self):
        self.baseline()
        self.log += evs("seat.channel_missing", 9, 50)             # today (the clock is 9 Dec 00:10)
        self.review.review()
        self.assertNotIn("2026-12-09", self.review.state["days"])

    def test_with_no_earlier_days_nothing_is_called_new(self):
        self.log += evs("seat.channel_missing", 8, 4)
        self.assertEqual(self.review.review(), [])


class BurstTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.reported = []
        self.clock = Clock(8, 10, 0)
        self.review = er.ErrorReview(self.dir, lambda: [], report=lambda f, burst=False: self.reported.append((f, burst)), now=self.clock)

    def feed(self, n, step=1.0, kind="seat.ended", reason="session gone"):
        for _ in range(n):
            self.review.observe({"kind": kind, "reason": reason})
            self.clock.t += step

    def test_a_burst_raises_at_once_and_only_once_in_the_quiet_window(self):
        self.feed(er.BURST_PER_HOUR - 1)
        self.assertEqual(self.reported, [])
        self.feed(1)
        self.assertEqual(len(self.reported), 1)
        self.assertTrue(self.reported[0][1])
        self.feed(er.BURST_PER_HOUR * 2)
        self.assertEqual(len(self.reported), 1)

    def test_the_same_number_spread_over_more_than_an_hour_is_not_a_burst(self):
        self.feed(er.BURST_PER_HOUR * 2, step=3600 / (er.BURST_PER_HOUR - 50))
        self.assertEqual(self.reported, [])

    def test_good_events_and_known_causes_never_burst(self):
        self.feed(er.BURST_PER_HOUR + 5, reason="stopped")
        er.store.atomic_write_json(os.path.join(self.dir, "error-review-known.json"), {"bridge.failed: timed out": "self-heals"})
        self.feed(er.BURST_PER_HOUR + 5, kind="bridge.failed", reason="timed out")
        self.assertEqual(self.reported, [])


class ManagerWiringTests(unittest.TestCase):
    def test_every_persisted_event_reaches_the_review_and_a_failing_review_never_breaks_publishing(self):
        from agentd.manager import Manager
        with tempfile.TemporaryDirectory() as tmp:
            m = Manager(tmp, host="testhost")
            self.assertIsNone(m.error_review)                      # an isolated manager (a directory given) runs no review of its own
            seen = []
            m.error_review = type("R", (), {"observe": lambda self, ev: seen.append(ev["kind"])})()
            m.publish({"kind": "seat.ended", "reason": "session gone", "seat_id": "s1", "ts": 1, "event_id": "e1"})
            m.publish({"kind": "text.delta", "seat_id": "s1", "ts": 2, "event_id": "e2"}, persist=False)
            self.assertEqual(seen, ["seat.ended"])
            m.error_review = type("R", (), {"observe": lambda self, ev: 1 / 0})()
            m.publish({"kind": "seat.ended", "reason": "session gone", "seat_id": "s1", "ts": 3, "event_id": "e3"})
            self.assertTrue(m.log.has("e3"))

    def test_ignores_disposable_zz_test_seats_and_zz_msg_fixtures(self):
        records = [
            {"kind": "seat.started", "agent": "ZZSwitch", "seat_id": "s-zz", "ts": 1796688890000},
            {"kind": "reply.undelivered", "seat_id": "s-zz", "error": "DevFlow did not confirm the reply for this request", "ids": ["zz-msg-1"], "ts": 1796688910000},
            {"kind": "reply.undelivered", "seat_id": "s-other", "error": "DevFlow did not confirm the reply for this request", "ids": ["zz-msg-2"], "ts": 1796688920000},
            {"kind": "seat.fault", "seat_id": "s-zz", "reason": "PermissionError", "ts": 1796688930000},
            {"kind": "reply.undelivered", "seat_id": "s-real", "error": "DevFlow did not confirm the reply for this request", "ids": ["real-msg-1"], "ts": 1796688940000},
        ]
        counted = er.count_days(records)
        day = er.day_of(1796688940000)
        self.assertEqual(dict(counted[day]), {"reply.undelivered: DevFlow did not confirm the reply for this request": 1})

        with tempfile.TemporaryDirectory() as tmp:
            rev = er.ErrorReview(tmp, lambda: [], now=lambda: 1000.0)
            rev.observe({"kind": "seat.started", "agent": "ZZCodex", "seat_id": "s-zz2", "ts": 1})
            rev.observe({"kind": "reply.undelivered", "seat_id": "s-zz2", "error": "timed out", "ts": 2})
            self.assertEqual(len(rev.hour), 0)


if __name__ == "__main__":
    unittest.main()
