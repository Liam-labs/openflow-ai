"""Lossless capture is independent of previews, replay suppression and UI turns."""
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from agentd.codex_adapter import CodexAdapter
from agentd.grok_adapter import GrokAdapter
from agentd.antigravity_adapter import AntigravityAdapter
from agentd.ws import WsClosed


class NativeCapture(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = str(Path(self.tmp.name)/'preview.jsonl')

    def codex(self):
        a = CodexAdapter(0, self.tmp.name, self.path)
        a.thread_id = 'native'
        return a

    def acp(self, cls=GrokAdapter):
        a = cls(0, '', self.tmp.name, self.path)
        a.thread_id = 'native'
        return a

    def test_codex_receives_complete_result_before_short_display_preview(self):
        a, seen = self.codex(), []
        full = 'x'*12000 + 'FINAL_TAIL'
        a.on_context = seen.append
        a.turn_id = 'turn-1'
        a._notify({'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn-1', 'item': {
            'id': 'tool', 'type': 'commandExecution', 'aggregatedOutput': full, 'status': 'completed'}}})
        self.assertEqual(seen[0]['params']['item']['aggregatedOutput'], full)
        preview = json.loads(Path(self.path).read_text())['message']['content'][0]['content']
        self.assertEqual(len(preview), 2000)

    def test_codex_filters_another_threads_events_before_capture(self):
        a, seen = self.codex(), []
        a.on_context = seen.append
        a._notify({'method': 'item/completed', 'params': {'threadId': 'other', 'item': {'type': 'agentMessage', 'text': 'wrong'}}})
        self.assertEqual(seen, [])

    async def test_codex_export_reads_full_history_from_exact_native_thread(self):
        a = self.codex()
        thread = {'id': 'native', 'turns': [{'items': [{'id': 'tool', 'type': 'commandExecution', 'aggregatedOutput': 'FULL'*9000}]}]}
        a.request = AsyncMock(return_value={'thread': thread})
        self.assertEqual(await a.export_history(), thread)
        a.request.assert_awaited_once_with('thread/read', {'threadId': 'native', 'includeTurns': True})

    async def test_codex_missing_or_wrong_history_is_refused(self):
        a = self.codex()
        for response in ({}, {'thread': {'id': 'other', 'turns': []}}, {'thread': {'id': 'native'}}):
            a.request = AsyncMock(return_value=response)
            with self.assertRaisesRegex(RuntimeError, 'requested conversation'):
                await a.export_history()

    async def test_acp_replay_is_captured_without_reposting_to_activity_transcript(self):
        a, seen = self.acp(), []
        a.quiet = True
        a.on_context = seen.append
        event = {'method': 'session/update', 'params': {'sessionId': 'native', 'update': {
            'sessionUpdate': 'tool_call_update', 'toolCallId': 'tool', 'status': 'completed', 'rawOutput': {'output': 'FULL'*9000}}}}
        a.ws = type('Wire', (), {'recv': AsyncMock(side_effect=[json.dumps(event), WsClosed()])})()
        await a._read()
        self.assertEqual(seen, [event])
        self.assertFalse(Path(self.path).exists())

    async def test_acp_replay_success_and_failure_have_distinct_boundaries(self):
        a, phases = self.acp(), []
        a.on_context_phase = lambda phase, sid: phases.append((phase, sid))
        a.request = AsyncMock(return_value={})
        await a.reattach('native')
        self.assertEqual(phases, [('replay.begin', 'native'), ('replay.end', 'native')])
        phases.clear()
        a.request = AsyncMock(side_effect=RuntimeError('failed native load'))
        with self.assertRaises(RuntimeError): await a.reattach('native')
        self.assertEqual(phases, [('replay.begin', 'native'), ('replay.failed', 'native')])
        self.assertFalse(a.quiet)

    async def test_acp_capture_flushes_once_when_an_actual_prompt_response_ends_the_turn(self):
        for cls in (GrokAdapter, AntigravityAdapter):
            with self.subTest(runtime=cls.__name__):
                a, seen = self.acp(cls), []
                a.on_context = seen.append
                a.request = AsyncMock(return_value={'stopReason': 'end_turn'})
                await a._prompt('one')
                self.assertEqual([r['method'] for r in seen], ['_devflow/context_turn_end'])

    async def test_a_mid_turn_agy_prompt_acknowledgement_does_not_flush_the_active_response(self):
        a, seen, gate = self.acp(AntigravityAdapter), [], asyncio.Event()
        a.on_context = seen.append
        async def request(method, params, timeout=60):
            if params['prompt'][0]['text'] == 'first': await gate.wait()
            return {'stopReason': 'end_turn'}
        a.request = request
        first = asyncio.create_task(a._prompt('first'))
        await asyncio.sleep(0)
        await a._prompt('second')
        self.assertEqual(seen, [])
        gate.set()
        await first
        self.assertEqual(len(seen), 1)

    async def test_history_replay_holds_new_prompts_until_loading_has_finished(self):
        for cls in (GrokAdapter, AntigravityAdapter):
            with self.subTest(runtime=cls.__name__):
                a = self.acp(cls)
                loading, release, sent = asyncio.Event(), asyncio.Event(), []
                async def request(method, params, timeout=60):
                    if method == 'session/load':
                        loading.set()
                        await release.wait()
                    if method == 'session/prompt': sent.append(params['prompt'][0]['text'])
                    return {'stopReason': 'end_turn'}
                a.request = request
                a.conversation_store_dir = self.tmp.name
                # Keep this test about the real shared load gate, independently
                # of agy's separate trajectory lookup/configuration.
                load = asyncio.create_task(GrokAdapter.reattach(a, 'native'))
                await loading.wait()
                prompt = asyncio.create_task(a._prompt('held until history loads'))
                await asyncio.sleep(0)
                self.assertEqual(sent, [])
                release.set()
                await load
                await prompt
                self.assertEqual(sent, ['held until history loads'])

    async def test_grok_live_native_events_during_replay_are_still_activity(self):
        a = self.acp()
        a.quiet = True
        event = {'method': 'session/update', 'params': {'sessionId': 'native', '_meta': {'eventId': 'native-42'}, 'update': {
            'sessionUpdate': 'tool_call', 'toolCallId': 'live-tool', 'title': 'Read', 'rawInput': {'path': 'fixture'}}}}
        a.ws = type('Wire', (), {'recv': AsyncMock(side_effect=[json.dumps(event), WsClosed()])})()
        await a._read()
        self.assertIn('live-tool', Path(self.path).read_text())

    async def test_candidate_codex_identity_uses_native_start_reply_not_requested_model(self):
        a = self.codex()
        a.model = 'requested-model'
        a.request = AsyncMock(return_value={'thread': {'id': 'native'}, 'model': 'actual-model',
                                           'modelProvider': 'fixture-route', 'cwd': self.tmp.name, 'reasoningEffort': 'low'})
        await a.start_thread()
        self.assertEqual(a.live_config, {'model': 'actual-model', 'effort': 'low'})
        self.assertEqual(a.native_identity['modelProvider'], 'fixture-route')

    async def test_candidate_grok_identity_uses_native_model_and_config_values(self):
        a = self.acp()
        a.model = 'requested-model'
        a.request = AsyncMock(return_value={'sessionId': 'native', 'models': {'currentModelId': 'actual-model'},
                                           'configOptions': [{'id': 'reasoning_effort', 'currentValue': 'high'}]})
        await a.start_thread()
        self.assertEqual(a.live_config, {'model': 'actual-model', 'reasoning_effort': 'high'})


if __name__ == '__main__': unittest.main()
