"""Codex delivery must follow acknowledged turn IDs and never replay uncertain work."""
import asyncio
import tempfile
import unittest
from pathlib import Path
from . import codex_adapter as mod

class TurnDelivery(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.ad=mod.CodexAdapter(0,self.tmp.name,str(Path(self.tmp.name)/'transcript.jsonl'))
        self.ad.thread_id='thread-ours'
        self.calls=[]

    async def test_start_response_is_the_turn_used_by_the_next_message(self):
        async def request(method,params,timeout=60):
            self.calls.append((method,params))
            return {'turn':{'id':'turn-start','status':'inProgress'}} if method=='turn/start' else {'turnId':'turn-steered'}
        self.ad.request=request
        await self.ad.deliver('first');await self.ad.deliver('second')
        self.assertEqual([x[0] for x in self.calls],['turn/start','turn/steer'])
        self.assertEqual(self.calls[1][1]['expectedTurnId'],'turn-start')
        self.assertEqual(self.ad.turn_id,'turn-steered')

    async def test_each_steer_acknowledgement_updates_the_next_expected_id(self):
        self.ad.turn_id='old'
        async def request(method,params,timeout=60):
            self.calls.append(params['expectedTurnId'])
            return {'turnId':'new-'+str(len(self.calls))}
        self.ad.request=request
        await self.ad.deliver('one');await self.ad.deliver('two')
        self.assertEqual(self.calls,['old','new-1'])
        self.assertEqual(self.ad.turn_id,'new-2')

    async def test_only_an_explicit_rpc_stale_turn_refusal_can_be_retargeted_once(self):
        self.ad.turn_id='old'
        async def request(method,params,timeout=60):
            self.calls.append(params['expectedTurnId'])
            if len(self.calls)==1:raise mod.CodexRequestError({'code':-32602,'message':'expected active turn id `actual` but found `old`'})
            return {'turnId':'actual'}
        self.ad.request=request
        await self.ad.deliver('one')
        self.assertEqual(self.calls,['old','actual'])

    async def test_a_timeout_with_a_similar_message_is_not_replayed(self):
        self.ad.turn_id='old'
        async def request(method,params,timeout=60):
            self.calls.append(method)
            raise TimeoutError('expected active turn id `actual` but found `old`')
        self.ad.request=request
        with self.assertRaises(TimeoutError):await self.ad.deliver('one')
        self.assertEqual(self.calls,['turn/steer'])

    async def test_a_second_explicit_refusal_is_not_an_unbounded_retry_loop(self):
        self.ad.turn_id='old'
        async def request(method,params,timeout=60):
            old=params['expectedTurnId'];self.calls.append(old)
            raise mod.CodexRequestError({'code':-32602,'message':f'expected active turn id `new-{len(self.calls)}` but found `{old}`'})
        self.ad.request=request
        with self.assertRaises(Exception):await self.ad.deliver('one')
        self.assertEqual(self.calls,['old','new-1'])

    async def test_overlapping_messages_wait_for_the_first_acknowledgement(self):
        gate=asyncio.Event()
        async def request(method,params,timeout=60):
            self.calls.append(method)
            if method=='turn/start':await gate.wait();return {'turn':{'id':'first'}}
            return {'turnId':'second'}
        self.ad.request=request
        first=asyncio.create_task(self.ad.deliver('first'));await asyncio.sleep(0)
        second=asyncio.create_task(self.ad.deliver('second'));await asyncio.sleep(0)
        self.assertEqual(self.calls,['turn/start'])
        gate.set();await asyncio.gather(first,second)
        self.assertEqual(self.calls,['turn/start','turn/steer'])

    def notify(self,method,turn,thread='thread-ours'):
        self.ad._notify({'method':method,'params':{'threadId':thread,'turn':{'id':turn}}})

    def test_another_threads_notifications_do_not_change_or_end_our_turn(self):
        self.notify('turn/started','ours')
        self.notify('turn/started','theirs','another-thread')
        self.assertEqual(self.ad.turn_id,'ours')
        self.notify('turn/completed','theirs','another-thread')
        self.assertEqual(self.ad.turn_id,'ours')
        self.assertFalse(Path(self.ad.transcript).exists())

    def test_a_late_completion_of_an_older_turn_does_not_end_the_current_one(self):
        self.notify('turn/started','old');self.notify('turn/started','new')
        self.notify('turn/completed','old')
        self.assertEqual(self.ad.turn_id,'new')
        self.assertFalse(Path(self.ad.transcript).exists())

    async def test_root_turn_completion_clears_the_acknowledged_steered_id(self):
        self.notify('turn/started','root')
        async def request(method,params,timeout=60):return {'turnId':'steered'}
        self.ad.request=request;await self.ad.deliver('next')
        self.assertEqual(self.ad.turn_id,'steered')
        self.notify('turn/completed','root')
        self.assertIsNone(self.ad.turn_id)

    async def test_a_late_start_reply_does_not_resurrect_an_already_completed_turn(self):
        async def request(method,params,timeout=60):
            self.notify('turn/started','first');self.notify('turn/completed','first')
            return {'turn':{'id':'first'}}
        self.ad.request=request;await self.ad.deliver('one')
        self.assertIsNone(self.ad.turn_id)

    async def test_an_explicit_refusal_after_completion_can_start_once_without_replaying_an_accepted_message(self):
        self.notify('turn/started','old')
        async def request(method,params,timeout=60):
            self.calls.append(method)
            if len(self.calls)==1:
                self.notify('turn/completed','old')
                raise mod.CodexRequestError({'code':-32602,'message':'expected active turn id `actual` but found `old`'})
            return {'turn':{'id':'fresh'}}
        self.ad.request=request;await self.ad.deliver('one')
        self.assertEqual(self.calls,['turn/steer','turn/start'])
        self.assertEqual(self.ad.turn_id,'fresh')

    async def test_manager_reattachment_recovers_the_current_turn_before_any_delivery(self):
        async def request(method,params,timeout=60):
            self.calls.append(method)
            if method=='thread/resume':return {'thread':{'id':'thread-ours','turns':[{'id':'historic','status':'completed'},{'id':'active','status':'inProgress'}]}}
            return {'turnId':'active'}
        self.ad.request=request
        await self.ad.reattach('thread-ours');await self.ad.deliver('next')
        self.assertEqual(self.calls,['thread/resume','turn/steer'])
        self.assertEqual(self.ad.turn_id,'active')

    async def test_a_completion_during_resume_prevents_old_snapshot_resurrection(self):
        async def request(method,params,timeout=60):
            self.notify('turn/completed','old')
            return {'thread':{'id':'thread-ours','turns':[{'id':'old','status':'inProgress'}]}}
        self.ad.request=request
        await self.ad.reattach('thread-ours')
        self.assertIsNone(self.ad.turn_id)

if __name__=='__main__':unittest.main()
