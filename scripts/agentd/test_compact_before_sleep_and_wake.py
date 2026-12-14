"""Unit tests for SG-1-PSS7M-0320: compact right before sleep and wake from summary only across every harness."""
import asyncio
import json
import os
import tempfile
import unittest

from agentd.antigravity_adapter import AntigravityAdapter
from agentd.compaction_dispatch import CompactionCoordinator
from agentd.context_archive import first_prompt_history, read_context_archive
from agentd.context_capture import ContextCapture, binding_id
from agentd.context_records import _record
from agentd.manager import Manager, Refused, Seat


class _FakeHolder:
    def __init__(self):
        self.alive = {"t1"}
        self.killed = []
        self.keys = []

    def has(self, name):
        return name in self.alive

    def kill(self, name):
        self.alive.discard(name)
        self.killed.append(name)

    def send_keys(self, name, key):
        self.keys.append((name, key))


class _FakeAgyAdapter:
    def __init__(self, *, settle_delay=0.02, on_compact=None):
        self.closed = False
        self.running = 0
        self.turn_id = None
        self.compact_calls = 0
        self.settle_delay = settle_delay
        self.on_compact = on_compact

    async def compact(self, on_settled=None):
        self.compact_calls += 1
        if self.on_compact:
            self.on_compact()
        if on_settled is not None:
            loop = asyncio.get_running_loop()
            loop.call_later(self.settle_delay, on_settled)


class _StubManager:
    """Minimal Manager stub backed by real Manager methods for compaction/sleep/wake testing."""

    def __init__(self, state_dir):
        self.dir = state_dir
        self.host = "testhost"
        self.seats = {}
        self.adapters = {}
        self.holder = _FakeHolder()
        self.events = []
        self.saved = 0
        self.flushed = []
        self.compaction = CompactionCoordinator(self, reconcile_deadline_s=5.0)

    def _save(self):
        self.saved += 1

    def publish(self, ev):
        self.events.append(ev)

    def _unavailable(self, seat):
        return False

    def _flush_hold(self, seat):
        self.flushed.append(seat.id)

    def _bg(self, fn, *args):
        pass

    def _composer_state(self, seat):
        return "empty"

    def _put_text(self, tmux, text):
        return True

    def _seat(self, p):
        return self.seats[p["seat_id"]]

    async def _owns_open_task(self, seat):
        return None

    def _not_quiet(self, seat):
        return Manager._not_quiet(self, seat)

    def _end(self, seat, reason, **cause):
        seat.rec["state"] = "ended"
        seat.rec["end_reason"] = reason

    def _synthesize_sleep_checkpoint(self, seat):
        return Manager._synthesize_sleep_checkpoint(self, seat)

    def _capture_antigravity_checkpoint(self, seat):
        cap = getattr(seat, "context", None)
        if cap is None:
            return None, False
        cap.append([_record(
            cap.binding, "checkpoint", f"agy:{seat.rec['session_ref']}:step:1",
            content=[{"type": "text", "text": "Compacted Antigravity summary for wake."}],
            source="antigravity-compact",
        )])
        return cap.store.sequence, True

    async def seat_stop(self, p):
        return await Manager.seat_stop(self, p)


class CompactBeforeSleepAndWakeTests(unittest.IsolatedAsyncioTestCase):
    async def test_compact_before_sleep_runs_automatic_compaction_and_sleeps(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            ctx_dir = os.path.join(td, "context", "log-agy-1")
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            self.addCleanup(cap.close)
            cap.bind("antigravity", "default", "conv-agy-1")
            cap.append([
                _record(cap.binding, "user", "u1", content=[{"type": "text", "text": "PRE_COMPACT_CANARY_AGY"}]),
                _record(cap.binding, "assistant", "a1", content=[{"type": "text", "text": "Working on it."}]),
            ])

            seat = Seat({
                "seat_id": "S-AGY-1", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-agy-1",
                "logical_session_id": "log-agy-1", "context": marker,
                "status": {"context_pct": 60.0},
            })
            seat.context = cap
            seat.worked_since_auto_compact = True
            ad = _FakeAgyAdapter(settle_delay=0.02)
            m.seats[seat.id] = seat
            m.adapters[seat.id] = ad

            await m.seat_stop({"seat_id": seat.id, "only_if_idle": True})

            self.assertEqual(ad.compact_calls, 1)
            self.assertEqual(seat.rec["state"], "ended")
            self.assertEqual(seat.rec["end_reason"], "sleep")
            self.assertEqual(seat.rec["last_compaction"]["state"], "completed")
            self.assertTrue(seat.rec["last_compaction"]["summary_available"])
            kinds = [r["kind"] for r in cap.store.records()]
            self.assertIn("checkpoint", kinds)

    async def test_compact_before_sleep_waits_for_in_flight_compaction_without_double_dispatch(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            seat = Seat({
                "seat_id": "S-AGY-2", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-agy-2",
            })
            seat.worked_since_auto_compact = True
            ad = _FakeAgyAdapter(settle_delay=0.05)
            m.seats[seat.id] = seat
            m.adapters[seat.id] = ad

            # Simulate the 5-min idle auto-compaction already in flight.
            await m.compaction.dispatch(seat, origin="automatic", refused_cls=Refused)
            self.assertTrue(m.compaction.is_compacting(seat))
            self.assertEqual(ad.compact_calls, 1)

            await m.seat_stop({"seat_id": seat.id, "only_if_idle": True})

            self.assertEqual(ad.compact_calls, 1)  # reused in-flight compaction, no double dispatch
            self.assertEqual(seat.rec["end_reason"], "sleep")

    async def test_compact_before_sleep_skips_when_already_compacted_with_no_new_work(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            seat = Seat({
                "seat_id": "S-AGY-3", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-agy-3",
                "last_compaction": {"state": "completed", "binding": "conv-agy-3"},
            })
            seat.worked_since_auto_compact = False
            ad = _FakeAgyAdapter()
            m.seats[seat.id] = seat
            m.adapters[seat.id] = ad

            await m.seat_stop({"seat_id": seat.id, "only_if_idle": True})

            self.assertEqual(ad.compact_calls, 0)
            self.assertEqual(seat.rec["end_reason"], "sleep")

    async def test_seat_stop_aborts_sleep_if_message_arrives_during_compaction(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            seat = Seat({
                "seat_id": "S-AGY-4", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-agy-4",
                "status": {"context_pct": 60.0},
            })
            seat.worked_since_auto_compact = True

            def wake_mid_compact():
                # A new message arrives while compacting and flips seat to working once settled.
                seat.rec["state"] = "working"

            ad = _FakeAgyAdapter(settle_delay=0.02, on_compact=wake_mid_compact)
            m.seats[seat.id] = seat
            m.adapters[seat.id] = ad

            with self.assertRaisesRegex(Refused, "busy: it is working"):
                await m.seat_stop({"seat_id": seat.id, "only_if_idle": True})
            self.assertEqual(seat.rec["state"], "working")
            self.assertIn("t1", m.holder.alive)

    async def test_compact_before_sleep_skips_at_or_below_quarter_and_resumes_same_session(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            ctx_dir = os.path.join(td, "context", "log-agy-small")
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            self.addCleanup(cap.close)
            cap.bind("antigravity", "default", "conv-agy-small")
            cap.append([
                _record(cap.binding, "user", "u1", content=[{"type": "text", "text": "Short question."}]),
                _record(cap.binding, "assistant", "a1", content=[{"type": "text", "text": "Short answer."}]),
            ])

            seat = Seat({
                "seat_id": "S-AGY-SMALL", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-agy-small",
                "logical_session_id": "log-agy-small", "context": marker,
                "status": {"context_pct": 50.0},
            })
            seat.context = cap
            seat.worked_since_auto_compact = True
            ad = _FakeAgyAdapter(settle_delay=0.02)
            m.seats[seat.id] = seat
            m.adapters[seat.id] = ad

            await m.seat_stop({"seat_id": seat.id, "only_if_idle": True})

            self.assertEqual(ad.compact_calls, 0)
            self.assertEqual(seat.rec["state"], "ended")
            self.assertEqual(seat.rec["end_reason"], "sleep")
            kinds = [r["kind"] for r in cap.store.records()]
            self.assertNotIn("checkpoint", kinds)

            # Without a compaction checkpoint, wake resumes the exact same session.
            real_mgr = Manager(td)
            orig_store = AntigravityAdapter.conversation_store_dir
            AntigravityAdapter.conversation_store_dir = os.path.join(td, "empty-store")
            try:
                res = real_mgr._prepare_compacted_wake(
                    {"runtime": "antigravity", "resume": "conv-agy-small", "logical_session_id": "log-agy-small"},
                    td,
                )
            finally:
                AntigravityAdapter.conversation_store_dir = orig_store
            self.assertIsNone(res)

    async def test_compact_before_sleep_threshold_setting_is_respected(self):
        with tempfile.TemporaryDirectory() as td:
            m = _StubManager(td)
            m.compaction.sleep_compact_min_pct = 40.0

            seat_below = Seat({
                "seat_id": "S-AGY-BELOW", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t1", "session_ref": "conv-below",
                "status": {"context_pct": 35.0},
            })
            seat_below.worked_since_auto_compact = True
            ad_below = _FakeAgyAdapter(settle_delay=0.02)
            m.seats[seat_below.id] = seat_below
            m.adapters[seat_below.id] = ad_below

            await m.seat_stop({"seat_id": seat_below.id, "only_if_idle": True})
            self.assertEqual(ad_below.compact_calls, 0)
            self.assertEqual(seat_below.rec["end_reason"], "sleep")

            m.holder.alive.add("t2")
            seat_above = Seat({
                "seat_id": "S-AGY-ABOVE", "owner": "manager", "runtime": "antigravity",
                "state": "idle", "tmux": "t2", "session_ref": "conv-above",
                "status": {"context_pct": 41.0},
            })
            seat_above.worked_since_auto_compact = True
            ad_above = _FakeAgyAdapter(settle_delay=0.02)
            m.seats[seat_above.id] = seat_above
            m.adapters[seat_above.id] = ad_above

            await m.seat_stop({"seat_id": seat_above.id, "only_if_idle": True})
            self.assertEqual(ad_above.compact_calls, 1)
            self.assertEqual(seat_above.rec["end_reason"], "sleep")

    def test_claude_compacted_wake_materializes_summary_only_jsonl(self):
        with tempfile.TemporaryDirectory() as td:
            m = Manager(td)
            conv_id = "11111111-2222-3333-4444-555555555555"
            transcript_dir = os.path.join(td, "claude-proj")
            os.makedirs(transcript_dir)
            old_path = os.path.join(transcript_dir, conv_id + ".jsonl")
            with open(old_path, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "type": "user", "uuid": "u-old",
                    "message": {"role": "user", "content": "PRE_COMPACT_CLAUDE_SECRET"},
                }) + "\n")
                f.write(json.dumps({
                    "type": "user", "uuid": "u-ck", "isCompactSummary": True,
                    "message": {"role": "user", "content": "CLAUDE_SUMMARY_ONLY: task 0320 ready."},
                }) + "\n")

            logical = "log-claude-1"
            ctx_dir = os.path.join(td, "context", logical)
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            b = binding_id("claude", m._start_account("claude", None), conv_id)
            cap.bind("claude", m._start_account("claude", None), conv_id)
            cap.append([
                _record(b, "user", "u-old:part:0", content=[{"type": "text", "text": "PRE_COMPACT_CLAUDE_SECRET"}]),
                _record(b, "checkpoint", "u-ck:checkpoint", content=[{"type": "text", "text": "CLAUDE_SUMMARY_ONLY: task 0320 ready."}], source="claude-compact"),
            ])
            cap.close()

            p = {
                "runtime": "claude", "resume": conv_id, "logical_session_id": logical,
                "transcript_dir": transcript_dir, "model": "claude-sonnet-4-6",
            }
            res = m._prepare_compacted_wake(p, td)
            self.assertIsNotNone(res)
            self.assertEqual(res["from_session_ref"], conv_id)
            new_sid = res["new_resume"]
            self.assertNotEqual(new_sid, conv_id)
            new_path = os.path.join(transcript_dir, new_sid + ".jsonl")
            self.assertTrue(os.path.isfile(new_path))
            content = open(new_path, encoding="utf-8").read()
            self.assertIn("CLAUDE_SUMMARY_ONLY: task 0320 ready.", content)
            self.assertNotIn("PRE_COMPACT_CLAUDE_SECRET", content)
            self.assertEqual(len(content.strip().splitlines()), 1)

            # Full pre-compaction history stays archived in ContextFile.
            snap_dir = os.path.join(td, "context", logical, res["history_origin"])
            snap_size = os.path.getsize(os.path.join(snap_dir, "conversation.jsonl"))
            arch = read_context_archive(snap_dir, snap_size, {"action": "search", "query": "PRE_COMPACT_CLAUDE_SECRET"})
            self.assertEqual(len(arch["matches"]), 1)

    def test_antigravity_bind_conversation_compacted_wake_rotates_to_summary_only(self):
        with tempfile.TemporaryDirectory() as td:
            m = Manager(td)
            conv_id = "22222222-3333-4444-5555-666666666666"
            logical = "log-agy-bind"
            ctx_dir = os.path.join(td, "context", logical)
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            acct = m._start_account("antigravity", None)
            b = binding_id("antigravity", acct, conv_id)
            cap.bind("antigravity", acct, conv_id)
            cap.append([
                _record(b, "user", "u1", content=[{"type": "text", "text": "PRE_COMPACT_AGY_BIND_SECRET"}]),
                _record(b, "checkpoint", f"agy:{conv_id}:step:9", content=[{"type": "text", "text": "AGY_BIND_SUMMARY_ONLY"}], source="antigravity-compact"),
            ])
            cap.close()

            orig_store = AntigravityAdapter.conversation_store_dir
            AntigravityAdapter.conversation_store_dir = os.path.join(td, "empty-store")
            try:
                p = {"runtime": "antigravity", "resume": conv_id, "bind_conversation": conv_id, "logical_session_id": logical}
                res = m._prepare_compacted_wake(p, td)
            finally:
                AntigravityAdapter.conversation_store_dir = orig_store

            self.assertIsNotNone(res)
            self.assertTrue(res["drop_resume"])
            self.assertTrue(res["portable_history_tool"])
            snap_dir = os.path.join(td, "context", logical, res["history_origin"])
            snap_size = os.path.getsize(os.path.join(snap_dir, "conversation.jsonl"))
            prompt_hist, _ = first_prompt_history(snap_dir, snap_size, 32_000)
            self.assertIn("AGY_BIND_SUMMARY_ONLY", prompt_hist)
            self.assertNotIn("PRE_COMPACT_AGY_BIND_SECRET", prompt_hist)

    def test_codex_sleep_checkpoint_and_wake_injects_summary_only_items(self):
        with tempfile.TemporaryDirectory() as td:
            m = Manager(td)
            conv_id = "33333333-4444-5555-6666-777777777777"
            logical = "log-codex-1"
            ctx_dir = os.path.join(td, "context", logical)
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            acct = m._start_account("codex", None)
            b = binding_id("codex", acct, conv_id)
            cap.bind("codex", acct, conv_id)
            cap.append([
                _record(b, "user", "u1", content=[{"type": "text", "text": "Check the Codex DB."}]),
                _record(b, "tool_call", "tc1", name="Bash", input={"command": "cat huge_log.txt"}),
                _record(b, "tool_result", "tc1", content="HUGE_RAW_TOOL_DUMP_SHOULD_NOT_WAKE", failed=False),
                _record(b, "assistant", "a1", content=[{"type": "text", "text": "Codex DB check finished cleanly."}]),
                _record(b, "compaction", "cmp-1", source="codex-compact", summary_available=False),
            ])

            seat = Seat({"seat_id": "S-CDX-1", "runtime": "codex", "session_ref": conv_id})
            seat.context = cap
            self.assertTrue(m._synthesize_sleep_checkpoint(seat))
            cap.close()

            p = {"runtime": "codex", "resume": conv_id, "logical_session_id": logical, "model": "gpt-5.4"}
            res = m._prepare_compacted_wake(p, td)
            self.assertIsNotNone(res)
            self.assertTrue(res["drop_resume"])
            items = res["inject_items"]
            self.assertEqual(len(items), 1)
            injected_text = json.dumps(items)
            self.assertIn("Codex DB check finished cleanly.", injected_text)
            self.assertNotIn("HUGE_RAW_TOOL_DUMP_SHOULD_NOT_WAKE", injected_text)

    def test_grok_sleep_checkpoint_and_wake_rotates_to_summary_only(self):
        with tempfile.TemporaryDirectory() as td:
            m = Manager(td)
            conv_id = "44444444-5555-6666-7777-888888888888"
            logical = "log-grok-1"
            ctx_dir = os.path.join(td, "context", logical)
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
            acct = m._start_account("grok", None)
            b = binding_id("grok", acct, conv_id)
            cap.bind("grok", acct, conv_id)
            cap.append([
                _record(b, "user", "u1", content=[{"type": "text", "text": "Summarize Grok sprint status."}]),
                _record(b, "tool_call", "tc1", name="Bash", input={"command": "ls"}),
                _record(b, "tool_result", "tc1", content="GROK_RAW_TOOL_NOISE_99999", failed=False),
                _record(b, "assistant", "a1", content=[{"type": "text", "text": "Grok sprint status is green."}]),
            ])

            seat = Seat({"seat_id": "S-GRK-1", "runtime": "grok", "session_ref": conv_id})
            seat.context = cap
            self.assertTrue(m._synthesize_sleep_checkpoint(seat))
            cap.close()

            p = {"runtime": "grok", "resume": conv_id, "logical_session_id": logical}
            res = m._prepare_compacted_wake(p, td)
            self.assertIsNotNone(res)
            self.assertTrue(res["drop_resume"])
            self.assertTrue(res["portable_history_tool"])
            snap_dir = os.path.join(td, "context", logical, res["history_origin"])
            snap_size = os.path.getsize(os.path.join(snap_dir, "conversation.jsonl"))
            prompt_hist, _ = first_prompt_history(snap_dir, snap_size, 32_000)
            self.assertIn("Grok sprint status is green.", prompt_hist)
            self.assertNotIn("GROK_RAW_TOOL_NOISE_99999", prompt_hist)


if __name__ == "__main__":
    unittest.main()
