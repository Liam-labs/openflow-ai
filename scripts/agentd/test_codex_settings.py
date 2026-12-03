"""Next-turn Codex settings are confirmed only by the program's readback."""
import unittest
from unittest.mock import AsyncMock
from agentd.codex_adapter import CodexAdapter

class SettingsTests(unittest.IsolatedAsyncioTestCase):
    def adapter(self, report):
        ad = CodexAdapter(0, '/tmp', '/tmp/unused', model='old', effort='low')
        ad.thread_id = 'thread-test'
        ad.request = AsyncMock(return_value={'thread': report})
        return ad

    async def test_pending_model_is_sent_on_next_turn_without_false_confirmation(self):
        ad = self.adapter({'model': 'old', 'reasoningEffort': 'low'})
        out = await ad.set_model('new')
        self.assertFalse(out['confirmed'])
        self.assertEqual(out['readback']['model'], 'old')
        await ad.deliver('hello')
        self.assertEqual(ad.request.call_args.args[1]['model'], 'new')

    async def test_confirmed_model_and_effort_come_from_thread_read(self):
        ad = self.adapter({'model': 'new', 'reasoningEffort': 'high'})
        self.assertTrue((await ad.set_model('new'))['confirmed'])
        self.assertTrue((await ad.set_effort('high'))['confirmed'])
        ad.request.assert_awaited_with('thread/read', {'threadId': 'thread-test', 'includeTurns': False}, timeout=10)

    async def test_missing_readback_is_pending(self):
        ad = self.adapter({})
        self.assertFalse((await ad.set_model('new'))['confirmed'])
        ad.request.side_effect = RuntimeError('no rollout yet')
        self.assertFalse((await ad.set_effort('high'))['confirmed'])
        self.assertEqual(ad.effort, 'high')

    def test_start_and_resume_pass_effort_as_a_configuration_override(self):
        ad = self.adapter({})
        self.assertEqual(ad._thread_params()['config'], {'model_reasoning_effort': 'low'})
        self.assertNotIn('reasoningEffort', ad._thread_params())

    async def test_set_effort_clears_stale_live_config_and_turn_start_updates_it(self):
        ad = self.adapter({'model': 'gpt-6.2-astra', 'reasoningEffort': 'medium'})
        ad.live_config = {'model': 'gpt-6.2-astra', 'effort': 'medium'}
        out = await ad.set_effort('xhigh')
        self.assertFalse(out['confirmed'])
        self.assertNotIn('effort', ad.live_config)
        # Simulated manager._record_setting + _record_live_config does not revert status.effort to 'medium'.
        from types import SimpleNamespace
        from agentd import manager as mgr_mod
        mgr = mgr_mod.Manager.__new__(mgr_mod.Manager)
        mgr.host = 'test'
        mgr.adapters = {'seat-1': ad}
        mgr._save = lambda: None
        mgr.publish = lambda ev: None
        seat = SimpleNamespace(id='seat-1', rec={'runtime': 'codex', 'model': 'gpt-6.2-astra', 'effort': 'medium', 'status': {'model': 'gpt-6.2-astra', 'effort': 'medium'}})
        mgr._record_setting(seat, 'effort', 'xhigh')
        self.assertEqual(seat.rec['effort'], 'xhigh')
        self.assertEqual(seat.rec['status']['effort'], 'xhigh')
        # Next turn/start updates live_config to xhigh so post-turn status agrees.
        ad.request = AsyncMock(return_value={'turn': {'id': 'turn-1'}})
        await ad.deliver('hello')
        self.assertEqual(ad.live_config.get('effort'), 'xhigh')
        mgr._record_live_config(seat, ad)
        self.assertEqual(seat.rec['status']['effort'], 'xhigh')
