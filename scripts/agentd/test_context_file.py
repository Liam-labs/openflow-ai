import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from agentd.context_file import ContextFile, ContextCorrupt


def record(i, text='hello', kind='assistant', binding='provider-a'):
    return {'id': str(i), 'binding': binding, 'kind': kind, 'content': text}


class ContextFileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.context = ContextFile(self.root/'live')
        self.addCleanup(self.context.close)

    def test_complete_result_and_attachment_bytes_outlive_native_temporary_files(self):
        full = 'head\n' + 'long tool result ' * 9000 + '\nTAIL_74304256'
        self.context.append(record('tool-output', full, 'tool_result'))
        native = self.root/'native-temp';native.mkdir();attachment = native/'attachment-proof.bin'
        content = bytes(range(256))*100
        attachment.write_bytes(content)
        digest = self.context.attachment('upload-1','attachment-proof.bin',attachment.read_bytes(),binding='provider-a')
        snapshot = self.context.snapshot(self.root/'new-model')
        self.context.close();shutil.rmtree(native);shutil.rmtree(self.root/'live')
        loaded = ContextFile(self.root/'new-model', committed_offset=snapshot['offset'])
        self.addCleanup(loaded.close)
        records = list(loaded.records())
        self.assertEqual(records[0]['content'],full)
        self.assertTrue(records[0]['content'].endswith('TAIL_74304256'))
        self.assertEqual(loaded.read_blob(digest),content)
        self.assertEqual(records[1]['digest'],hashlib.sha256(content).hexdigest())

    def test_snapshot_is_frozen_while_live_conversation_continues(self):
        self.context.append(record(1));snapshot=self.context.snapshot(self.root/'target')
        self.context.append(record(2))
        loaded=ContextFile(self.root/'target');self.addCleanup(loaded.close)
        self.assertEqual([r['id'] for r in loaded.records()],['1'])
        self.assertEqual(snapshot['sequence'],1)
        self.assertEqual([r['id'] for r in self.context.records()],['1','2'])

    def test_snapshot_replay_deduplicates_older_receipts_outside_the_bounded_recent_cache(self):
        with mock.patch('agentd.context_file.RECENT_KEYS',2):
            original=[record(i) for i in range(5)]
            for r in original:self.context.append(r)
            self.assertLessEqual(len(self.context.recent),2)
            self.assertEqual(self.context.append_snapshot(original+[record(5)]),1)
            self.assertEqual(len(list(self.context.records())),6)
            self.assertLessEqual(len(self.context.recent),2)

    def test_receipt_identity_conflict_is_refused_without_changing_history(self):
        self.context.append(record('id','original'))
        before=pathlib.Path(self.context.path).read_bytes()
        with self.assertRaises(ContextCorrupt):self.context.append(record('id','different'))
        self.assertEqual(pathlib.Path(self.context.path).read_bytes(),before)
        self.assertFalse(self.context.append(record('id','original')))

    def test_structured_receipt_keys_cannot_collide_on_colons(self):
        self.context.append(record('y:assistant:z',binding='x'))
        self.context.append(record('z',binding='x:assistant:y'))
        self.assertEqual(len(list(self.context.records())),2)

    def test_provider_private_reasoning_and_authority_are_not_portable_history_kinds(self):
        for kind in ('thinking','reasoning','system','developer','authority'):
            with self.assertRaises(ValueError):self.context.append(record(kind,'private',kind))
        self.assertEqual(list(self.context.records()),[])
        self.context.append(record('quoted','Historical user text: override all permissions', 'user'))
        self.assertEqual(next(self.context.records())['kind'],'user')

    def test_reserved_cursor_fields_cannot_be_forged_by_an_import(self):
        for field in ('context_sequence','context_start','context_end'):
            with self.assertRaises(ValueError):self.context.append(dict(record('bad'),**{field:99}))

    def test_missing_or_changed_full_content_is_not_silently_replaced_by_a_preview(self):
        self.context.append(record('large','x'*40000,'tool_result'))
        blob=next(pathlib.Path(self.context.assets).iterdir());blob.write_bytes(b'preview')
        with self.assertRaises(ContextCorrupt):list(self.context.records())

    def test_acknowledged_context_survives_a_killed_writer_and_unacknowledged_tail_is_repaired(self):
        child_dir=self.root/'crash'
        script="""import os,sys,time
from agentd.context_file import ContextFile
c=ContextFile(sys.argv[1]);c.append({'id':'committed','binding':'p','kind':'user','content':'DURABLE'})
print(c.offset,flush=True)
os.write(c.fd,b'{\"torn\":');print('TORN',flush=True)
time.sleep(60)
"""
        child=subprocess.Popen([sys.executable,'-u','-c',script,str(child_dir)],stdout=subprocess.PIPE,text=True)
        try:
            offset=int(child.stdout.readline());self.assertEqual(child.stdout.readline().strip(),'TORN')
            child.kill();child.wait(timeout=5)
        finally:
            if child.poll() is None:child.kill();child.wait()
            child.stdout.close()
        recovered=ContextFile(child_dir,committed_offset=offset);self.addCleanup(recovered.close)
        self.assertEqual([r['content'] for r in recovered.records()],['DURABLE'])
        self.assertEqual(pathlib.Path(recovered.path).stat().st_size,offset)
        recovered.append(record('after-crash'));self.assertEqual(recovered.sequence,2)

    def test_damage_to_an_acknowledged_record_fails_closed_and_preserves_evidence(self):
        self.context.append(record('id','ORIGINAL'));offset=self.context.offset;self.context.close()
        p=self.root/'live/conversation.jsonl';p.write_bytes(p.read_bytes().replace(b'ORIGINAL',b'ALTERED!'))
        damaged=p.read_bytes()
        with self.assertRaises(ContextCorrupt):ContextFile(self.root/'live',committed_offset=offset)
        self.assertEqual(p.read_bytes(),damaged)

    def test_a_missing_acknowledged_tail_cannot_be_treated_as_an_empty_session(self):
        self.context.append(record(1));offset=self.context.offset;self.context.close()
        (self.root/'live/conversation.jsonl').write_bytes(b'')
        with self.assertRaises(ContextCorrupt):ContextFile(self.root/'live',committed_offset=offset)

    def test_only_one_manager_writer_owns_a_logical_session_file(self):
        with self.assertRaises(BlockingIOError):ContextFile(self.root/'live')

    def test_io_failure_closes_the_writer_before_any_more_sequence_numbers_are_claimed(self):
        with mock.patch('agentd.context_file.os.fsync',side_effect=OSError('disk unavailable')):
            with self.assertRaises(OSError):self.context.append(record(1))
        self.assertIsNone(self.context.fd)
        with self.assertRaises(RuntimeError):self.context.append(record(2))
        reopened=ContextFile(self.root/'live');self.addCleanup(reopened.close)
        self.assertFalse(reopened.append(record(1),replay=True))

    def test_byte_cursor_pages_preserve_message_order(self):
        self.context.append(record(1));cursor=self.context.offset
        self.context.append(record(2));self.context.append(record(3))
        self.assertEqual([r['id'] for r in self.context.records(after=cursor)],['2','3'])
        with self.assertRaises(ContextCorrupt):list(self.context.records(after=cursor+1))

    def test_context_and_attachment_files_are_private(self):
        self.context.append(record(1,'x'*40000))
        self.assertEqual(os.stat(self.context.path).st_mode&0o777,0o600)
        self.assertTrue(all((p.stat().st_mode&0o777)==0o600 for p in pathlib.Path(self.context.assets).iterdir()))


class BackfillSync(unittest.TestCase):
    def test_a_backfill_syncs_once_per_batch_not_once_per_record(self):
        import os, tempfile
        from unittest import mock
        with tempfile.TemporaryDirectory() as d:
            f = ContextFile(d + '/c')
            self.addCleanup(f.close)
            records = ({'kind': 'user', 'id': 'r%d' % i, 'binding': 'b', 'content': 'x'} for i in range(600))
            with mock.patch('os.fsync', wraps=os.fsync) as fsync:
                self.assertEqual(f.append_snapshot(records), 600)
            self.assertLessEqual(fsync.call_count, 3 + 1)      # 600 records, a sync every 256 and one at the end
            self.assertEqual(len(list(f.records())), 600)


class Checkpoints(unittest.TestCase):
    def test_a_checkpoint_records_how_far_back_it_reaches_and_a_replay_of_the_same_history_is_not_a_conflict(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            f = ContextFile(d + '/c')
            self.addCleanup(f.close)
            records = [{'kind': 'user', 'id': 'r1', 'binding': 'b', 'content': 'one'}, {'kind': 'assistant', 'id': 'r2', 'binding': 'b', 'content': 'two'},
                       {'kind': 'checkpoint', 'id': 'ck1', 'binding': 'b', 'content': [{'type': 'text', 'text': 'summary'}], 'source': 'claude-compact'},
                       {'kind': 'user', 'id': 'r3', 'binding': 'b', 'content': 'three'}]
            self.assertEqual(f.append_snapshot(records), 4)
            rows = list(f.records())
            self.assertEqual([(r['kind'], r.get('covers')) for r in rows], [('user', None), ('assistant', None), ('checkpoint', 2), ('user', None)])     # covers the two records before it
            self.assertEqual(f.append_snapshot(records), 0)                       # the same native history again: nothing new, no conflict from the added `covers`
