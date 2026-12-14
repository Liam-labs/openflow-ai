"""The live capture and initial native export form one durable ordered file."""
import copy
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from agentd.context_capture import CAPTURE_VERSION, ContextCapture, binding_id
from agentd.context_file import ContextFile, ContextCorrupt


def event(item):
    return {'method': 'item/completed', 'params': {'threadId': 'native', 'item': item}}


def acp(kind, n=None, **body):
    p = {'sessionId': 'native', 'update': dict(sessionUpdate=kind, **body)}
    if n is not None: p['_meta'] = {'eventId': 'native-'+str(n)}
    return {'method': 'session/update', 'params': p}


class CaptureFile(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.marker = {}
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)

    def test_provider_and_account_route_are_part_of_binding_identity(self):
        a = binding_id('claude', 'anthropic-subscription', 'same-native-id')
        b = binding_id('claude', 'deepseek-account-ref', 'same-native-id')
        self.assertNotEqual(a, b)
        self.assertNotEqual(a, binding_id('codex', 'anthropic-subscription', 'same-native-id'))
        with self.assertRaises(ValueError): binding_id('codex', '', 'thread')

    def test_new_codex_native_thread_has_an_empty_canonical_file_then_live_history(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        self.c.event(event({'id': 'u1', 'type': 'userMessage', 'content': [{'type': 'text', 'text': 'new task'}]}))
        self.assertEqual(next(self.c.store.records())['content'][0]['text'], 'new task')
        self.assertTrue(self.marker['complete'])
        self.assertEqual(self.marker['offset'], self.c.store.offset)

    def test_codex_live_completion_overlapping_export_is_not_duplicated_or_reordered(self):
        self.c.bind('codex', 'account-ref', 'native')
        one = {'id': 'a1', 'type': 'agentMessage', 'text': 'first'}
        two = {'id': 'a2', 'type': 'agentMessage', 'text': 'second'}
        self.c.event(event(one))
        self.c.event(event(two))
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [one]}]})
        self.assertEqual([r['content'] for r in self.c.store.records()], ['first', 'second'])

    def test_codex_compaction_receipt_deduplicates_live_replay_and_late_duplicates_after_restart(self):
        self.c.bind('codex', 'account-ref', 'native')
        early = {'id': 'manual', 'type': 'contextCompaction', 'completedAtMs': 100}
        late = {'id': 'auto', 'type': 'contextCompaction', 'completedAtMs': 200}
        self.c.event(event(early))
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [early]}]})
        self.c.event({'method': 'thread/compacted', 'params': {'threadId': 'native', 'turnId': 'deprecated'}})
        self.c.event(event(late))
        before = list(self.c.store.records())
        self.assertEqual([(r['id'], r['context_sequence']) for r in before], [('manual', 1), ('auto', 2)])
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [early, late]}]})
        self.assertEqual(list(self.c.store.records()), before)
        self.c.store.recent.clear()
        self.c.event(event({'id': 'manual', 'type': 'contextCompaction'}))
        self.c.event({'method': 'turn/completed', 'params': {'threadId': 'native', 'turn': {'items': [late]}}})
        self.assertEqual(list(self.c.store.records()), before)

    def test_startup_spool_bounds_memory_and_still_keeps_complete_results(self):
        self.c.bind('codex', 'account-ref', 'native')
        full = 'visible '*50000 + 'END'
        self.c.event(event({'id': 'tool', 'type': 'commandExecution', 'command': 'fixture', 'aggregatedOutput': full, 'status': 'completed'}))
        self.assertTrue(self.c.pending._rolled)
        self.c.finish_codex({'id': 'native', 'turns': []})
        rows = list(self.c.store.records())
        self.assertEqual(rows[-1]['content']['aggregatedOutput'], full)

    def test_codex_replay_retains_the_live_output_when_persistence_only_has_a_preview(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        head, body, tail = 'start '*6000, 'middle '*7000, 'end '*9000
        full = head + body + tail
        command = {'id': 'tool', 'type': 'commandExecution', 'command': 'fixture',
                   'aggregatedOutput': full, 'status': 'completed', 'exitCode': 0}
        self.c.event(event(command))
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')

        preview = dict(command, aggregatedOutput=head + '\n... command output truncated for persistence ...\n' + tail)
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [preview]}]})
        self.assertTrue(self.marker['complete'])
        rows = list(self.c.store.records())
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[-1]['content']['aggregatedOutput'], full)

        wrong = dict(preview, exitCode=1)
        with self.assertRaisesRegex(ContextCorrupt, 'native history conflicts'):
            self.c.finish_codex({'id': 'native', 'turns': [{'items': [wrong]}]})

    def test_codex_replay_preserves_durable_view_image_when_temp_file_vanishes_or_reappears(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        temp_img = self.root/'temp-shot.png'
        # 1) Captured when the temp file was already gone -> durable record has missing='the file is gone'
        item_gone = {'id': 'img-1', 'type': 'imageView', 'path': str(temp_img)}
        self.c.event(event(item_gone))
        # Later, a new file appears at the same temp path before replay
        temp_img.write_bytes(b'\x89PNG\r\n\x1a\nrecreated')
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        followup = {'id': 'a-after', 'type': 'agentMessage', 'text': 'backfilled after image'}
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [item_gone, followup]}]})
        self.assertTrue(self.marker['complete'])
        rows = list(self.c.store.records())
        tc = next(r for r in rows if r['kind'] == 'tool_call' and r['id'] == 'img-1')
        self.assertEqual(tc['input']['asset']['missing'], 'the file is gone')
        self.assertEqual(rows[-1]['content'], 'backfilled after image')

        # 2) Captured with a durable digest, then file vanishes and attachment index lacks the receipt
        temp_img2 = self.root/'temp-shot-2.png'
        temp_img2.write_bytes(b'\x89PNG\r\n\x1a\noriginal')
        item_ok = {'id': 'img-2', 'type': 'imageView', 'path': str(temp_img2)}
        self.c.event(event(item_ok))
        orig_tc = next(r for r in self.c.store.records() if r['kind'] == 'tool_call' and r['id'] == 'img-2')
        temp_img2.unlink()
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        self.c._assets.pop((self.c.binding, 'img-2:image'), None)  # force re-stat of vanished file
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [item_gone, followup, item_ok]}]})
        self.assertTrue(self.marker['complete'])
        after_tc = next(r for r in self.c.store.records() if r['kind'] == 'tool_call' and r['id'] == 'img-2')
        self.assertEqual(after_tc['input']['asset'], orig_tc['input']['asset'])

        # 3) A genuine path conflict on the same view_image receipt must still be rejected
        wrong_path = {'id': 'img-1', 'type': 'imageView', 'path': str(self.root/'other.png')}
        with self.assertRaisesRegex(ContextCorrupt, 'native history conflicts'):
            self.c.finish_codex({'id': 'native', 'turns': [{'items': [wrong_path]}]})

    def test_foreign_codex_thread_is_not_saved_in_this_logical_session(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        bad = event({'id': 'wrong', 'type': 'agentMessage', 'text': 'OTHER'})
        bad['params']['threadId'] = 'someone-else'
        self.c.event(bad)
        self.assertEqual(list(self.c.store.records()), [])

    def test_local_attachment_bytes_survive_deletion_and_replayed_original_path(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        image = self.root/'temporary.png'
        data = bytes(range(256))*40
        image.write_bytes(data)
        item = {'id': 'image-message', 'type': 'userMessage', 'content': [{'type': 'localImage', 'path': str(image)}]}
        self.c.event(event(item))
        image.unlink()
        # Re-open the collector as a manager restart, then export the same native
        # attachment path. Its durable bytes, rather than the vanished path, win.
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [item]}]})
        rows = list(self.c.store.records())
        self.assertEqual([r['kind'] for r in rows], ['attachment', 'user'])
        self.assertEqual(self.c.store.read_blob(rows[1]['content'][0]['digest']), data)

    def test_arbitrary_tool_result_json_is_data_not_a_local_file_read(self):
        self.c.bind('claude', 'account-ref', 'native')
        self.c.finish_claude([])
        content = [{'type': 'file', 'path': '/untrusted/result/must-not-open'}]
        self.c.claude({'type': 'user', 'uuid': 'r1', 'message': {'content': [
            {'type': 'tool_result', 'tool_use_id': 'call', 'content': content}]}})
        self.assertEqual(next(self.c.store.records())['content'], content)

    def test_missing_attachment_is_recorded_as_missing_and_capture_continues(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        self.c.event(event({'id': 'image', 'type': 'userMessage', 'content': [{'type': 'localImage', 'path': str(self.root/'gone')}]}))
        self.c.event(event({'id': 'after', 'type': 'agentMessage', 'text': 'kept'}))
        rows = list(self.c.store.records())
        self.assertEqual([r['kind'] for r in rows], ['user', 'assistant'])
        self.assertEqual(rows[0]['content'][0]['missing'], 'the file is gone')
        self.assertEqual(self.marker.get('missing_attachments'), 1)
        self.assertTrue(self.marker['complete'])

    def test_a_file_over_the_size_limit_is_recorded_as_too_large_and_never_read_whole(self):
        big = self.root/'video.bin'
        big.write_bytes(b'x'*5000)
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        with mock.patch.object(self.c.store, 'put_file', wraps=lambda path: self.c.store.__class__.put_file(self.c.store, path, 1000)):
            self.c.event(event({'id': 'v', 'type': 'userMessage', 'content': [{'type': 'localImage', 'path': str(big)}]}))
        row = next(self.c.store.records())
        self.assertIn('larger than', row['content'][0]['missing'])
        self.assertIsNone(row['content'][0]['digest'])
        self.assertEqual([n for n in os.listdir(self.c.store.assets) if not n.startswith('.')], [])      # nothing of it was stored

    def test_an_attachment_is_streamed_into_the_store_with_its_own_hash(self):
        import hashlib
        data = bytes(range(256)) * 9000                      # 2.3 MB: several blocks
        f = self.root/'shot.png'
        f.write_bytes(data)
        digest, size = self.c.store.put_file(str(f))
        self.assertEqual((digest, size), (hashlib.sha256(data).hexdigest(), len(data)))
        self.assertEqual(self.c.store.read_blob(digest), data)

    def test_a_file_captured_by_an_older_version_is_archived_and_rebuilt_not_patched_out_of_order(self):
        """18 Nov 2026: capture used to drop channel messages. Files captured before the fix are moved aside (kept) and rebuilt from the native history."""
        d = self.root/'old-version'
        marker = {}
        c = ContextCapture(d, marker)
        c.bind('claude', 'account-ref', 'native')
        c.finish_claude([{'type': 'assistant', 'uuid': 'a1', 'message': {'content': [{'type': 'text', 'text': 'only the answer was kept'}]}}])
        self.assertEqual(len(list(c.store.records())), 1)
        c.close()
        (d/'capture.version').unlink()                                                   # as written before versions existed: no version file
        c2 = ContextCapture(d, marker)
        self.addCleanup(c2.close)
        self.assertEqual(list(c2.store.records()), [])                                   # a new, empty file
        self.assertTrue((d/'conversation.v1.jsonl').is_file())                           # the old one is kept
        self.assertEqual(marker['archived_older_capture'], 'conversation.v1.jsonl')
        self.assertNotIn('offset', marker)
        self.assertEqual((d/'capture.version').read_text(), str(CAPTURE_VERSION))
        c2.bind('claude', 'account-ref', 'native')
        c2.finish_claude([{'type': 'user', 'isMeta': True, 'origin': {'kind': 'channel'}, 'uuid': 'u0', 'message': {'content': 'the request'}},
                          {'type': 'assistant', 'uuid': 'a1', 'message': {'content': [{'type': 'text', 'text': 'only the answer was kept'}]}}])
        self.assertEqual([r['kind'] for r in c2.store.records()], ['user', 'assistant'])  # the request first, in order
        c2.close()
        c3 = ContextCapture(d, marker)                                                   # same version again: nothing is archived
        self.addCleanup(c3.close)
        self.assertEqual(len(list(c3.store.records())), 2)
        self.assertEqual(sorted(p.name for p in d.glob('conversation.v*')), ['conversation.v1.jsonl'])

    def test_acp_raw_event_watermark_deduplicates_export_overlap(self):
        self.c.bind('grok', 'account-ref', 'native')
        user = acp('user_message_chunk', 1, content={'type': 'text', 'text': 'input'})
        answer = acp('agent_message_chunk', 2, content={'type': 'text', 'text': 'answer'})
        self.c.event(user)
        self.c.event(answer)
        end = {'method': '_x.ai/session/update', 'params': {'sessionId': 'native', '_meta': {'eventId': 'native-3'}, 'update': {'sessionUpdate': 'turn_completed'}}}
        self.c.finish_acp([user, answer, end])
        self.assertEqual([r['kind'] for r in self.c.store.records()], ['user', 'assistant'])
        self.assertTrue(self.c.quiescent)

    def test_acp_overlap_without_native_cursor_is_not_claimed_complete(self):
        self.c.bind('antigravity', 'account-ref', 'native')
        user = acp('user_message_chunk', content={'type': 'text', 'text': 'input'})
        self.c.event(user)
        with self.assertRaisesRegex(RuntimeError, 'without a replay cursor'):
            self.c.finish_acp([user], idle=True)
        self.assertFalse(self.marker['complete'])
        self.assertFalse(self.c.quiescent)

    def test_antigravity_replay_tail_after_the_window_is_kept_on_an_idle_refresh_SG_1_PSS7M_0428(self):
        self.c.bind('antigravity', 'account-ref', 'native')
        self.c.replay_begin()
        self.c.event(acp('user_message_chunk', content={'type': 'text', 'text': 'input'}))
        self.c.replaying = False                                                          # the adapter's quiet window closed
        self.c.event(acp('agent_message_chunk', content={'type': 'text', 'text': 'late answer'}))   # the tail of the same replay
        with self.assertRaisesRegex(RuntimeError, 'without a replay cursor'):
            self.c.finish_acp(list(self.c.replay_records()), idle=True)                    # not an idle refresh: still refused
        self.c.replay_begin()
        self.c.event(acp('user_message_chunk', content={'type': 'text', 'text': 'input'}))
        self.c.replaying = False
        self.c.discard_pending_at_idle()
        self.c.event(acp('agent_message_chunk', content={'type': 'text', 'text': 'late answer'}))
        self.c.finish_acp(self.c.replay_records(), idle=True, recover_conflict=True, late_replay=True)
        self.assertTrue(self.marker['complete'])
        self.assertEqual([r['kind'] for r in self.c.store.records()], ['user', 'assistant'])
        self.assertIn('late answer', json.dumps(list(self.c.store.records())))

    def test_acp_replay_mid_turn_retains_the_partial_message_until_real_completion(self):
        self.c.bind('antigravity', 'account-ref', 'native')
        self.c.finish_acp([acp('agent_message_chunk', content={'type': 'text', 'text': 'first half '})])
        self.assertFalse(self.c.quiescent)
        self.assertEqual(list(self.c.store.records()), [])
        self.c.event(acp('agent_message_chunk', content={'type': 'text', 'text': 'second half'}))
        self.c.event({'method': '_devflow/context_turn_end', 'params': {'sessionId': 'native'}})
        self.assertTrue(self.c.quiescent)
        self.assertEqual(next(self.c.store.records())['content'][0]['text'], 'first half second half')

    def test_a_failed_asset_scan_releases_the_writer_for_repair(self):
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        self.c.event(event({'id': 'big', 'type': 'agentMessage', 'text': 'x'*40000}))
        blob = next((self.root/'live/assets').iterdir())
        self.c.close()
        blob.unlink()
        with self.assertRaises(ContextCorrupt): ContextCapture(self.root/'live', self.marker)
        # Repair must be possible in this manager process. A leaked descriptor
        # would keep the exclusive writer lock until a whole-manager restart.
        repair = ContextFile(self.root/'live')
        self.addCleanup(repair.close)

    def test_conflict_recovery_keeps_durable_copy_and_quarantines_altered_native_export(self):
        """ENGI-GLDHK-0071: a deliberately altered native export raises ContextCorrupt by default, and with recover_conflict=True restores on the durable copy while quarantining the conflicting native export."""
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': []})
        original = {'id': 'msg-1', 'type': 'agentMessage', 'text': 'durable original truth'}
        self.c.event(event(original))
        self.c.close()

        # Reopen and verify unchanged native export syncs cleanly with zero quarantine.
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        self.c.finish_codex({'id': 'native', 'turns': [{'items': [original]}]}, recover_conflict=True)
        self.assertTrue(self.marker['complete'])
        self.assertIsNone(self.c.conflict_quarantine)
        self.assertFalse((self.root/'live/quarantine').exists())

        # Now reopen with a deliberately altered native export for the same record id.
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('codex', 'account-ref', 'native')
        altered = {'id': 'native', 'turns': [{'items': [{'id': 'msg-1', 'type': 'agentMessage', 'text': 'altered conflicting native text'}]}]}

        # Strict mode still raises ContextCorrupt('native history conflicts with its durable copy').
        with self.assertRaisesRegex(ContextCorrupt, 'native history conflicts'):
            self.c.finish_codex(altered)

        # Recoverable restore mode keeps the durable copy intact, quarantines the altered native export, and finishes cleanly.
        self.c.finish_codex(altered, recover_conflict=True)
        self.assertTrue(self.marker['complete'])
        self.assertNotIn('problem', self.marker)
        rows = list(self.c.store.records())
        self.assertEqual([r['content'] for r in rows], ['durable original truth'])
        self.assertIsNotNone(self.c.conflict_quarantine)
        qpath = Path(self.c.conflict_quarantine['path'])
        self.assertTrue(qpath.is_file())
        saved = json.loads(qpath.read_text(encoding='utf-8'))
        self.assertEqual(saved['export'], altered)
        self.assertIn('native history conflicts', saved['reason'])

    def test_antigravity_replay_tool_result_enrichment_does_not_conflict(self):
        # Live Antigravity ACP streaming omits rawOutput/content on read_file completions,
        # whereas session/load native replay populates both.
        self.c.bind('antigravity', 'account-ref', 'agy-sess')
        self.c.finish_acp([], idle=True)
        self.c.event({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
            'sessionId': 'agy-sess',
            'update': {
                'sessionUpdate': 'tool_call', 'toolCallId': 'call_read_1', 'name': 'read_file',
                'status': 'in_progress', 'kind': 'read', 'title': 'File a.png',
                'locations': [{'path': '/tmp/a.png'}], 'rawInput': {'Path': '/tmp/a.png'},
            },
        }})
        self.c.event({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
            'sessionId': 'agy-sess',
            'update': {
                'sessionUpdate': 'tool_call_update', 'toolCallId': 'call_read_1',
                'status': 'completed', 'locations': [{'path': '/tmp/a.png'}],
            },
        }})
        self.c.close()

        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('antigravity', 'account-ref', 'agy-sess')
        enriched_replay = [{'jsonrpc': '2.0', 'method': 'session/update', 'params': {
            'sessionId': 'agy-sess',
            'update': {
                'sessionUpdate': 'tool_call', 'toolCallId': 'call_read_1', 'name': 'read_file',
                'status': 'completed', 'kind': 'read', 'title': 'File a.png',
                'locations': [{'path': '/tmp/a.png'}], 'rawInput': {'Path': '/tmp/a.png'},
                'rawOutput': 'Showing binary file of type image/png',
                'content': [{'type': 'content', 'content': {'type': 'text', 'text': 'Showing binary file of type image/png'}}],
            },
        }}]
        self.c.finish_acp(enriched_replay, idle=True, recover_conflict=True)
        self.assertIsNone(self.c.conflict_quarantine)
        self.assertTrue(self.marker['complete'])

        # Genuine mismatch (different location) must still conflict.
        self.c.close()
        self.c = ContextCapture(self.root/'live', self.marker)
        self.addCleanup(self.c.close)
        self.c.bind('antigravity', 'account-ref', 'agy-sess')
        bad_replay = [{'jsonrpc': '2.0', 'method': 'session/update', 'params': {
            'sessionId': 'agy-sess',
            'update': {
                'sessionUpdate': 'tool_call', 'toolCallId': 'call_read_1', 'name': 'read_file',
                'status': 'completed', 'kind': 'read', 'title': 'File a.png',
                'locations': [{'path': '/tmp/different.png'}], 'rawInput': {'Path': '/tmp/a.png'},
                'rawOutput': 'Showing binary file of type image/png',
                'content': [{'type': 'content', 'content': {'type': 'text', 'text': 'Showing binary file of type image/png'}}],
            },
        }}]
        with self.assertRaisesRegex(ContextCorrupt, 'native history conflicts'):
            self.c.finish_acp(bad_replay, idle=True)


if __name__ == '__main__': unittest.main()
