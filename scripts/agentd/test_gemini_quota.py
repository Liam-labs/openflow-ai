import json
import subprocess
import unittest

from agentd import gemini_quota as gq

GOOD = json.dumps({"status": "SUCCESS", "command": {"data": {"groups": [
    {"name": "Gemini Models", "description": "Models within this group: Gemini 4 Carbon, Gemini 3.8 Flash", "buckets": [
        {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9177974462509155, "reset_time": "2026-11-21T05:57:38Z"},
        {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.72674959897995, "reset_time": "2026-11-14T15:57:38Z"}]},
    {"name": "Claude and GPT models", "buckets": [{"window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-21T13:35:05Z"}]}]}}})


class Parse(unittest.TestCase):
    def test_the_real_shape_gives_used_percent_and_reset_per_bucket(self):
        groups = gq.parse_usage(GOOD)
        self.assertEqual([g["name"] for g in groups], ["Gemini Models", "Claude and GPT models"])
        self.assertEqual(groups[0]["models"], "Gemini 4 Carbon, Gemini 3.8 Flash")
        self.assertEqual([(b["window"], b["used_percent"], b["reset_time"]) for b in groups[0]["buckets"]],
                         [("weekly", 8.2, "2026-11-21T05:57:38Z"), ("5h", 27.3, "2026-11-14T15:57:38Z")])
        self.assertEqual(groups[1]["buckets"][0]["used_percent"], 0.0)

    def test_anything_else_is_not_a_reading(self):
        for bad in (None, "", "not json", "[]", json.dumps({"status": "ERROR"}), json.dumps({"status": "SUCCESS", "command": {"data": {"groups": "x"}}})):
            self.assertIsNone(gq.parse_usage(bad), bad)

    def test_a_bucket_without_a_number_is_left_out_and_a_wild_number_is_clamped(self):
        text = json.dumps({"status": "SUCCESS", "command": {"data": {"groups": [{"name": "G", "buckets": [
            {"window": "weekly"}, {"window": "5h", "remaining_fraction": "x"}, {"window": "a", "remaining_fraction": True},
            {"window": "b", "remaining_fraction": 1.7}, {"window": "c", "remaining_fraction": -3}]}]}}})
        self.assertEqual([(b["window"], b["used_percent"]) for b in gq.parse_usage(text)[0]["buckets"]], [("b", 0.0), ("c", 100.0)])


class Reader(unittest.TestCase):
    def reader(self, results, now):
        calls = []

        def run(argv, timeout):
            calls.append(timeout)
            r = results.pop(0)
            if isinstance(r, Exception):
                raise r
            return r
        return gq.QuotaReader("/x/agy", run=run, clock=lambda: now[0]), calls

    def test_fresh_read_does_not_fall_back_to_cached_allowance(self):
        reader, calls = self.reader([(0, GOOD), subprocess.TimeoutExpired("agy", 30)], [0])
        self.assertTrue(reader.read()["ok"])
        self.assertEqual(reader.read_fresh(), {"ok": False, "reason": "agy could not run: TimeoutExpired"})
        self.assertTrue(reader.read()["ok"])
        self.assertEqual(len(calls), 2)

    def test_switch_quota_requires_exact_families_and_current_windows(self):
        reading = {"ok": True, "groups": gq.parse_usage(GOOD)}
        families = ("gemini-4-carbon", "gemini-3-8-flash")
        self.assertEqual(gq.model_quota(reading, families, 0), "available")
        self.assertEqual(gq.model_quota(reading, ("gemini-4-neon",), 0), "unverified")
        self.assertEqual(gq.model_quota(reading, families, 2_000_000_000), "unverified")
        reading["groups"][0]["buckets"][0]["remaining_fraction"] = 0
        self.assertEqual(gq.model_quota(reading, families, 0), "exhausted")
        reading["groups"][0]["buckets"].pop()
        self.assertEqual(gq.model_quota(reading, families, 0), "unverified")

    def test_cached_for_a_minute_then_the_old_answer_is_served_while_a_new_one_is_read(self):
        import threading
        now = [1000.0]
        gate = threading.Event()
        calls = []

        def run(argv, timeout):
            calls.append(1)
            if len(calls) == 2:
                gate.wait(5)                  # the second read is slow
            return (0, GOOD)
        rd = gq.QuotaReader("/x/agy", run=run, clock=lambda: now[0])
        first = rd.read()
        self.assertTrue(first["ok"])
        now[0] += gq.CACHE_S - 1
        rd.read()
        self.assertEqual(len(calls), 1)
        now[0] += 2                            # stale: served at once, refreshed behind it
        self.assertIs(rd.read(), first)
        for _ in range(100):
            if len(calls) == 2:
                break
            threading.Event().wait(0.02)
        self.assertEqual(len(calls), 2)
        self.assertIs(rd.read(), first)       # still the old one while the slow read runs, and no third process
        self.assertEqual(len(calls), 2)
        gate.set()
        for _ in range(100):
            if rd.cached is not first:
                break
            threading.Event().wait(0.02)
        self.assertIsNot(rd.cached, first)

    def test_a_burst_of_first_calls_starts_one_agy(self):
        import threading
        calls = []

        def run(argv, timeout):
            calls.append(1)
            threading.Event().wait(0.2)
            return (0, GOOD)
        rd = gq.QuotaReader("/x/agy", run=run, clock=lambda: 1000.0)
        out = []
        ts = [threading.Thread(target=lambda: out.append(rd.read())) for _ in range(6)]
        [t.start() for t in ts]
        [t.join() for t in ts]
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(out), 6)
        self.assertTrue(all(o["ok"] for o in out))

    def test_a_failed_read_is_a_plain_reason_and_never_replaces_a_good_one(self):
        now = [1000.0]
        rd, _ = self.reader([(1, ""), (0, "garbage"), OSError("no agy")], now)
        for _ in range(3):
            r = rd.read()
            self.assertFalse(r["ok"])
            self.assertTrue(r["reason"])
            now[0] += 100
        self.assertFalse(gq.QuotaReader(None).read()["ok"])
        rd2, _ = self.reader([(0, GOOD), (1, "")], now)
        good = rd2.read()
        now[0] += 100
        self.assertTrue(rd2._refresh()["ok"])          # the failed refresh hands back the good reading
        self.assertIs(rd2.cached, good)


if __name__ == "__main__":
    unittest.main()
