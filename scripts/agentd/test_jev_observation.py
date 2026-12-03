import asyncio
import json
from dataclasses import replace
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock

from agentd.jev_observation import Evidence, Snapshot
from agentd.manager import CAPABILITIES, Manager, Seat


ANSWER = {"type": "choice", "choice": "candidate", "confidence": 0.98}


class JevObservationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.consult = AsyncMock(return_value=ANSWER)
        self.m = self.manager()
        self.seat = self.register(self.m)
        self.now = self.m.jev_observation.started
        self.m.jev_observation.clock = lambda: self.now
        self.state = Snapshot(1, 300_001, self.now, True, True, 0, 0, 0, 0, 0, Evidence(True, True, True, 0))
        self.ledger = self.root / "context" / "logical-example" / "jev-attempts.jsonl"

    def manager(self, with_observer=True):
        args = {"jev_consultancy": self.consult} if with_observer else {}
        manager = Manager(str(self.root), host="jev-local-fixture", **args)
        manager.seat_compact = AsyncMock(side_effect=AssertionError("compaction was dispatched"))
        manager.holder.send_keys = Mock(side_effect=AssertionError("keys were sent"))
        self.addCleanup(manager.log.close)
        self.addCleanup(manager.deliveries.close)
        return manager

    def register(self, manager, *, seat_id="one-seat", native="one-native"):
        seat = Seat({"seat_id": seat_id, "agent": "Review fixture", "owner": "manager", "state": "idle",
                     "runtime": "codex", "logical_session_id": "logical-example", "session_ref": native,
                     "context": {"complete": True, "offset": 12}, "state_since": 101})
        manager.seats[seat.id] = seat
        return seat

    async def observe(self):
        return await self.m._observe_jev(self.seat, lambda: self.state)

    def test_no_live_rpc_or_service_flag_exposes_observation(self):
        self.assertFalse(any("jev" in method.casefold() for method in CAPABILITIES))
        with self.assertRaisesRegex(ValueError, "own manager state directory"):
            Manager(jev_consultancy=self.consult)

    async def test_default_manager_does_not_evaluate_the_snapshot(self):
        manager = self.manager(with_observer=False)
        read = Mock(side_effect=AssertionError("read was called"))
        self.assertIsNone(await manager._observe_jev(self.register(manager), read))
        self.assertFalse(self.ledger.exists())
        self.consult.assert_not_called()

    async def test_strict_token_and_idle_boundaries_and_durable_record_before_call(self):
        self.now += 299.999
        self.assertIsNone(await self.observe())
        self.now += 1
        self.state = replace(self.state, context_tokens=300_000)
        self.assertIsNone(await self.observe())
        self.state = replace(self.state, context_tokens=300_001)
        seat_state = dict(self.seat.rec)

        async def check_reserve(evidence):
            self.assertEqual(json.loads(self.ledger.read_text())["milestone"], 300_000)
            self.assertEqual(evidence, Evidence(True, True, True, 0))
            return ANSWER

        self.consult.side_effect = check_reserve
        result = await self.observe()
        self.assertEqual(result["outcome"], "candidate")
        self.assertEqual(result["journal_offset"], 12)
        self.assertEqual(self.m.log.records[-1], result)
        self.assertEqual(self.seat.rec, seat_state)
        self.m.seat_compact.assert_not_called()
        self.m.holder.send_keys.assert_not_called()

    async def test_unknown_or_pending_work_and_activity_reset_refuse_without_spending(self):
        self.now += 300
        ready = self.state
        for override in ({"coverage_complete": False}, {"normal_turn_end": None}, {"context_tokens": None},
                         {"active_tools": 1}, {"background_jobs": 1}, {"delegated_work": 1},
                         {"queued_messages": 1}, {"approvals": 1},
                         {"evidence": Evidence(True, False, True, 0)},
                         {"evidence": Evidence(True, True, True, 1)},
                         {"idle_since": self.now - 1}):
            with self.subTest(override=override):
                self.state = replace(ready, **override)
                self.assertIsNone(await self.observe())
        self.state = ready
        self.seat.hold.append({"id": "queued"})
        self.assertIsNone(await self.observe())
        self.consult.assert_not_called()
        self.assertFalse(self.ledger.exists())

    async def test_refusal_error_and_skip_consume_milestones_through_restart_and_switch(self):
        self.now += 300
        self.consult.side_effect = [{"type": "choice", "choice": "retain", "confidence": 1}, RuntimeError("fixture"), ANSWER]
        self.assertEqual((await self.observe())["outcome"], "retain")
        self.state = replace(self.state, context_tokens=400_000)
        self.assertIsNone(await self.observe())
        self.state = replace(self.state, context_tokens=400_001)
        self.assertEqual((await self.observe())["outcome"], "error")
        self.assertIsNone(await self.observe())

        self.m = self.manager()
        self.seat = self.register(self.m, seat_id="switched-seat", native="other-native")
        self.now = self.m.jev_observation.started
        self.m.jev_observation.clock = lambda: self.now
        self.state = replace(self.state, context_tokens=650_000)
        self.assertIsNone(await self.observe())
        self.now += 300
        result = await self.observe()
        self.assertEqual(result["milestone"], 600_000)
        self.assertEqual(result["native_session_id"], "other-native")
        self.state = replace(self.state, context_tokens=510_000)
        self.assertIsNone(await self.observe())
        self.assertEqual([json.loads(line)["milestone"] for line in self.ledger.read_text().splitlines()],
                         [300_000, 400_000, 600_000])
        self.assertEqual(self.consult.await_count, 3)

    async def test_concurrent_attempts_reserve_once_before_observation_returns(self):
        self.now += 300
        entered, finish = asyncio.Event(), asyncio.Event()

        async def hold_answer(_):
            entered.set()
            await finish.wait()
            return ANSWER

        self.consult.side_effect = hold_answer
        pending = asyncio.create_task(self.observe())
        await entered.wait()
        self.assertIsNone(await self.observe())
        finish.set()
        self.assertEqual((await pending)["outcome"], "candidate")
        self.assertEqual(self.consult.await_count, 1)
        self.m.seat_compact.assert_not_called()

    async def test_stale_activity_native_change_and_journal_movement_are_recorded_without_dispatch(self):
        self.now += 300
        for n, mutation in enumerate(("revision", "native", "offset", "state_since"), 3):
            with self.subTest(mutation=mutation):
                self.state = replace(self.state, context_tokens=n * 100_000 + 1)

                async def move(_):
                    if mutation == "revision":
                        self.state = replace(self.state, revision=self.state.revision + 1)
                    elif mutation == "native":
                        self.seat.rec["session_ref"] = "replacement-native"
                    elif mutation == "offset":
                        self.seat.rec["context"]["offset"] += 1
                    else:
                        self.seat.rec["state_since"] += 1
                    return ANSWER

                self.consult.side_effect = move
                event = await self.observe()
                self.assertEqual((event["outcome"], event["confidence"]), ("stale", None))
                self.assertIsNone(await self.observe())
        self.m.seat_compact.assert_not_called()
        self.m.holder.send_keys.assert_not_called()

    async def test_changed_work_during_durable_reservation_skips_the_call(self):
        self.now += 300
        changed = replace(self.state, revision=self.state.revision + 1)
        read = Mock(side_effect=[self.state, changed])
        result = await self.m._observe_jev(self.seat, read)
        self.assertEqual(result["outcome"], "stale")
        self.consult.assert_not_called()
        self.assertIsNone(await self.observe())

    async def test_cancellation_keeps_an_auditable_spent_attempt(self):
        self.now += 300
        self.consult.side_effect = asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await self.observe()
        self.assertEqual(self.m.log.records[-1]["outcome"], "cancelled")
        self.assertIsNone(await self.observe())
        self.m.seat_compact.assert_not_called()

    async def test_cold_manager_recovers_observation_without_model_response_text(self):
        self.now += 300
        self.consult.return_value = {**ANSWER, "private_reasoning": "fixture-private-text", "other": "fixture-private-field"}
        event = await self.observe()
        self.m.log.close()
        reopened = self.manager(with_observer=False)
        self.assertEqual(reopened.log.records[-1], event)
        self.assertNotIn("fixture-private", (self.root / "events.log").read_text())
        self.assertIsNone(await reopened._observe_jev(self.register(reopened), lambda: self.state))
        reopened.seat_compact.assert_not_called()
        reopened.holder.send_keys.assert_not_called()

    async def test_corrupt_attempt_ledger_fails_closed(self):
        self.now += 300
        self.ledger.parent.mkdir(parents=True)
        self.ledger.write_text('{"milestone":')
        self.assertIsNone(await self.observe())
        self.consult.assert_not_called()
        self.assertEqual(self.ledger.read_text(), '{"milestone":')
