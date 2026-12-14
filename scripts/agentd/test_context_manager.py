"""Manager-owned history uses native data, not the shortened activity feed."""
import asyncio
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock
from unittest.mock import AsyncMock

from agentd.codex_adapter import CodexAdapter
from agentd.manager import Manager, Seat


class ManagerContext(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.m = Manager(str(self.root/'state'), host='context-fixture')
        self.addCleanup(self.m.log.close)
        self.addCleanup(self.m.deliveries.close)
        self.seat = Seat({'seat_id': 'logical-test-seat', 'agent': 'ContextFixture', 'runtime': 'codex', 'state': 'starting',
                          'started_at': 1, 'owner': 'manager', 'observe': False, 'account': 'fixture-account', 'cwd': str(self.root),
                          'session_ref': 'native', 'transcript': str(self.root/'native.jsonl'), 'published_offset': 0})
        self.m.seats[self.seat.id] = self.seat
        self.addCleanup(self.cleanup_context)

    def cleanup_context(self):
        if self.seat.context_refresh: self.seat.context_refresh.cancel()
        if self.seat.context_capture: self.seat.context_capture.close()

    def adapter(self):
        ad = CodexAdapter(0, str(self.root), str(self.root/'preview.jsonl'))
        ad.thread_id = 'native'
        ad.on_context = lambda ev: self.m._context_event(self.seat, ad, ev)
        return ad

    async def test_a_fresh_native_start_needs_no_nonexistent_rollout_read(self):
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        ad.export_history = AsyncMock(side_effect=RuntimeError('no rollout found'))
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        ad.export_history.assert_not_awaited()
        self.assertTrue(self.seat.rec['context']['complete'])
        self.assertEqual(self.seat.rec['logical_session_id'], self.seat.id)

    async def test_a_failed_resume_is_never_silently_replaced_with_empty_history(self):
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        ad.export_history = AsyncMock(side_effect=RuntimeError('no rollout found'))
        await self.m._context_adapter_ready(self.seat, ad, fresh=False)
        self.assertFalse(self.seat.rec['context']['complete'])
        self.assertIn('no rollout found', self.seat.rec['context']['problem'])
        self.assertEqual(self.seat.rec['session_ref'], 'native')

    async def test_grok_capture_can_bind_a_legacy_local_thread_without_a_logins_row(self):
        self.seat.rec.update(runtime='grok', state='idle', account=None)
        ad = self.adapter()
        self.m._context_phase(self.seat, 'replay.begin', ad.thread_id)
        self.m._context_phase(self.seat, 'replay.end', ad.thread_id)
        await self.m._context_adapter_ready(self.seat, ad)
        self.assertTrue(self.seat.rec['context']['complete'])
        self.assertIsNone(self.m._credential_id('grok'))
        self.assertEqual(self.m._context_account(self.seat), 'grok-local@context-fixture')

    def test_grok_key_accounts_use_distinct_non_secret_references(self):
        first_key = 'first-secret-fixture'
        first = self.m._start_account('grok', {'XAI_API_KEY': first_key})
        self.assertNotIn(first_key, first)
        self.assertEqual(first, self.m._start_account('grok', {'XAI_API_KEY': first_key}))
        self.assertNotEqual(first, self.m._start_account('grok', {'XAI_API_KEY': 'other-secret-fixture'}))

    async def test_native_codex_callback_retains_the_tail_lost_by_activity_preview(self):
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        full = 'tool output '*5000 + 'MANAGER_FULL_TAIL'
        ad._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {
            'type': 'commandExecution', 'id': 'tool-1', 'command': 'fixture', 'aggregatedOutput': full, 'status': 'completed'}}})
        rows = list(self.seat.context_capture.store.records())
        self.assertEqual(rows[-1]['content']['aggregatedOutput'], full)
        self.assertNotIn('MANAGER_FULL_TAIL', (self.root/'preview.jsonl').read_text())
        disk = json.loads((self.root/'state/seats.json').read_text())
        self.assertEqual(disk[self.seat.id]['logical_session_id'], self.seat.id)

    async def test_claude_backfill_and_live_follow_keep_full_native_results_without_replaying_old_work(self):
        self.seat.rec['runtime'] = 'claude'
        native = self.root/'native.jsonl'
        user = {'type': 'user', 'uuid': 'user-row', 'message': {'content': 'Keep decision A'}}
        native.write_text(json.dumps(user)+'\n')
        self.m._attach_tracking(self.seat, from_start=False)
        full = 'native result '*5000 + 'CLAUDE_FULL_TAIL'
        result = {'type': 'user', 'uuid': 'result-row', 'message': {'content': [
            {'type': 'tool_result', 'tool_use_id': 'call-1', 'content': full}]}}
        with native.open('a') as out: out.write(json.dumps(result)+'\n')
        self.m._follow_one(self.seat, str(native))          # arrives while the backfill still runs on its worker thread: kept in order, applied after it
        await self.seat.context_backfill
        rows = list(self.seat.context_capture.store.records())
        self.assertEqual([r['kind'] for r in rows], ['user', 'tool_result'])
        self.assertEqual(rows[1]['content'], full)
        self.assertFalse(any(e.get('kind') == 'turn.started' for e in self.m.log.records))

    async def test_a_deleted_attachment_is_recorded_as_missing_and_capture_carries_on(self):
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        ad._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {
            'type': 'userMessage', 'id': 'u-image', 'content': [{'type': 'localImage', 'path': str(self.root/'gone-image')}]}}})
        ad._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {'type': 'agentMessage', 'id': 'a1', 'text': 'later words'}}})
        ctx = self.seat.rec['context']
        self.assertTrue(ctx['complete'])                       # a missing screenshot does not make the whole history incomplete
        self.assertNotIn('problem', ctx)
        self.assertEqual(ctx.get('missing_attachments'), 1)
        rows = list(self.seat.context_capture.store.records())
        self.assertEqual(rows[0]['content'][0]['missing'], 'the file is gone')
        self.assertIsNone(rows[0]['content'][0]['digest'])
        self.assertEqual(rows[-1]['content'], 'later words')   # the next record was kept
        self.assertFalse([e for e in self.m.log.records if e.get('kind') == 'context.capture_failed'])

    async def test_a_real_write_failure_still_marks_context_incomplete_and_preserves_native_session(self):
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        with mock.patch.object(self.seat.context_capture.store, 'append', side_effect=OSError('disk full')):
            ad._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {'type': 'agentMessage', 'id': 'a1', 'text': 'words'}}})
        self.assertFalse(self.seat.rec['context']['complete'])
        self.assertIn('disk full', self.seat.rec['context']['problem'])
        self.assertEqual(self.seat.rec['session_ref'], 'native')
        self.assertFalse(ad.closed)
        self.assertEqual(len([e for e in self.m.log.records if e.get('kind') == 'context.capture_failed']), 1)

    async def test_the_manager_keeps_answering_while_a_large_claude_history_backfills(self):
        self.seat.rec['runtime'] = 'claude'
        native = self.root/'native.jsonl'
        native.write_text('\n'.join(json.dumps({'type': 'user', 'uuid': 'u%d' % i, 'message': {'content': 'record %d' % i}}) for i in range(60)) + '\n')
        real = self.m._context_for
        self.m._context_for(self.seat)
        original = self.seat.context_capture.backfill_claude
        def slow(records):
            for _ in records:
                time.sleep(0.02)                               # a long read on the worker thread
            return original(iter(()))
        ticks = []
        async def ticker():
            while True:
                ticks.append(time.monotonic())
                await asyncio.sleep(0.01)
        self.seat.context_capture.backfill_claude = slow
        task = asyncio.create_task(ticker())
        started = time.monotonic()
        self.m._attach_tracking(self.seat, from_start=False)
        await self.seat.context_backfill
        elapsed = time.monotonic() - started
        task.cancel()
        self.assertGreater(elapsed, 0.8)                       # the backfill really was slow (60 x 20 ms)
        gaps = [b - a for a, b in zip(ticks, ticks[1:])]
        self.assertLess(max(gaps), 0.2)                        # the loop was never stalled for the length of it
        self.assertGreater(len(ticks), 40)
        self.assertTrue(self.seat.rec['context']['complete'])

    async def test_one_seat_at_a_time_and_a_seat_that_ends_mid_backfill_is_closed_by_the_backfill(self):
        self.seat.rec['runtime'] = 'claude'
        native = self.root/'native.jsonl'
        native.write_text(json.dumps({'type': 'user', 'uuid': 'u1', 'message': {'content': 'one'}}) + '\n')
        self.m._context_for(self.seat)
        capture = self.seat.context_capture
        release = threading.Event()
        original = capture.backfill_claude
        def held(records):
            release.wait(5)
            return original(records)
        capture.backfill_claude = held
        self.m._attach_tracking(self.seat, from_start=False)
        await asyncio.sleep(0.05)
        self.m._close_context(self.seat)                       # the seat ends while the worker is still writing
        self.assertIsNotNone(capture.store.fd)                 # not closed under the worker
        self.assertTrue(capture.abort)
        release.set()
        await self.seat.context_backfill
        self.assertIsNone(capture.store.fd)                    # closed by the backfill when it returned

    async def test_restore_conflict_comes_up_on_durable_copy_quarantines_native_and_does_not_fail_or_loop(self):
        """ENGI-GLDHK-0071: a manager restore that hits a native/durable conflict comes up on the durable copy, quarantines the conflicting native export, and does not fail capture or trigger a restart loop."""
        ad = self.adapter()
        ad.turn_id = 'turn-1'
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        ad._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {
            'type': 'agentMessage', 'id': 'a-conflict', 'text': 'durable truth before crash'}}})
        self.m._close_context(self.seat)

        # Simulate a restore where the native export for the same record id has altered text.
        altered = {'id': 'native', 'turns': [{'items': [{'type': 'agentMessage', 'id': 'a-conflict', 'text': 'altered native export'}]}]}
        ad2 = self.adapter()
        ad2.export_history = AsyncMock(return_value=altered)
        await self.m._context_adapter_ready(self.seat, ad2, fresh=False)

        self.assertTrue(self.seat.rec['context']['complete'])
        self.assertNotIn('problem', self.seat.rec['context'])
        rows = list(self.seat.context_capture.store.records())
        self.assertEqual([r['content'] for r in rows], ['durable truth before crash'])
        qinfo = self.seat.rec.get('context_conflict_quarantine')
        self.assertIsNotNone(qinfo)
        qpath = Path(qinfo['path'])
        self.assertTrue(qpath.is_file())
        self.assertEqual(json.loads(qpath.read_text(encoding='utf-8'))['export'], altered)
        q_events = [e for e in self.m.log.records if e.get('kind') == 'context.conflict_quarantined']
        self.assertEqual(len(q_events), 1)
        self.assertEqual(q_events[0]['path'], str(qpath))
        self.assertFalse([e for e in self.m.log.records if e.get('kind') == 'context.capture_failed'])

    async def test_antigravity_startup_folds_late_cursorless_replay_when_idle(self):
        self.seat.rec['runtime'] = 'antigravity'
        self.seat.rec['state'] = 'idle'
        ad = type('Ad', (), {'thread_id': 'ag-native-1', 'running': 0, 'turn_id': None})()
        self.m._context_phase(self.seat, 'replay.begin', 'ag-native-1')
        self.m._context_event(self.seat, ad, {'method': 'session/update', 'params': {'update': {
            'sessionUpdate': 'user_message_chunk', 'content': {'type': 'text', 'text': 'earlier'}}}})
        self.m._context_phase(self.seat, 'replay.end', 'ag-native-1')
        # Antigravity keeps streaming tail replay chunks without _meta.eventId after replay.end while idle
        self.m._context_event(self.seat, ad, {'method': 'session/update', 'params': {'update': {
            'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': 'tail reply'}}}})
        await self.m._context_adapter_ready(self.seat, ad, fresh=False, idle_refresh=False)
        self.assertTrue(self.seat.rec['context']['complete'])
        self.assertNotIn('problem', self.seat.rec['context'])
        self.assertFalse([e for e in self.m.log.records if e.get('kind') == 'context.capture_failed'])

    async def test_late_adapter_callbacks_after_seat_end_do_not_reopen_context_lock(self):
        """SG-1-PSS7M-0544 (incident #198): once a seat ends, late adapter context callbacks must never reopen ContextCapture and leak LOCK_EX onto the logical session."""
        self.seat.rec['runtime'] = 'antigravity'
        self.seat.rec['state'] = 'idle'
        self.seat.rec['logical_session_id'] = 'logical-lock-test'
        ad = type('Ad', (), {
            'thread_id': 'ag-native-lock',
            'running': 0,
            'turn_id': None,
            'on_context': lambda *a: None,
            'on_context_phase': lambda *a: None,
            'close': lambda self: None,
        })()
        self.m.adapters[self.seat.id] = ad
        await self.m._context_adapter_ready(self.seat, ad, fresh=True)
        self.assertTrue(self.seat.rec['context']['complete'])
        self.assertIsNotNone(self.seat.context_capture)

        self.m._end(self.seat, 'sleep')
        self.assertIsNone(ad.on_context)
        self.assertIsNone(ad.on_context_phase)
        self.assertIsNone(self.seat.context_capture)

        # Even if a late callback reaches _context_event / _context_phase after _end, it must be a no-op.
        self.m._context_event(self.seat, ad, {'method': '_devflow/context_turn_end', 'params': {'sessionId': 'ag-native-lock'}})
        self.m._context_phase(self.seat, 'replay.failed', 'ag-native-lock')
        self.assertIsNone(self.seat.context_capture)
        self.assertTrue(self.seat.rec['context']['complete'])

        # A replacement seat sharing the same logical_session_id acquires the lock without Errno 11.
        replacement = Seat({
            'seat_id': 'seat-2', 'runtime': 'antigravity', 'state': 'idle',
            'session_ref': 'ag-native-lock-2', 'logical_session_id': 'logical-lock-test',
            'cwd': str(self.root), 'transcript': str(self.root / 't2.jsonl'),
        })
        self.m.seats[replacement.id] = replacement
        cap2 = self.m._context_for(replacement)
        self.assertIsNotNone(cap2)
        self.m._close_context(replacement)
        self.assertFalse([e for e in self.m.log.records if e.get('kind') == 'context.capture_failed'])

    def test_closed_grok_adapter_suppresses_late_context_callbacks(self):
        from agentd.grok_adapter import GrokAdapter
        ad = GrokAdapter.__new__(GrokAdapter)
        ad.closed = False
        ad.thread_id = 't1'
        seen = []
        ad.on_context = seen.append
        ad._context_event({'method': 'session/update', 'params': {'sessionId': 't1'}})
        self.assertEqual(len(seen), 1)
        ad.closed = True
        ad._context_event({'method': '_devflow/context_turn_end', 'params': {'sessionId': 't1'}})
        self.assertEqual(len(seen), 1)


if __name__ == '__main__': unittest.main()
