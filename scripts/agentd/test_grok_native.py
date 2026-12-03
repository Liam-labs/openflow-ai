import asyncio,json,os,socket,struct,tempfile,unittest,uuid
from types import SimpleNamespace
from unittest import mock
from agentd.grok_leader import LeaderClient
from agentd.manager import Manager,Refused
from agentd.ws import MAX_FRAME,WsClosed

class LeaderTests(unittest.IsolatedAsyncioTestCase):
 async def asyncSetUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
 async def serve(self,callback):
  path=os.path.join(self.tmp.name,'leader.sock');server=await asyncio.start_unix_server(callback,path);self.addAsyncCleanup(server.wait_closed);self.addCleanup(server.close);return path
 async def read(self,r):return json.loads(await r.readexactly(struct.unpack('>I',await r.readexactly(4))[0]))
 async def write(self,w,v):
  b=json.dumps(v).encode();w.write(struct.pack('>I',len(b))+b);await w.drain()
 async def test_waits_for_ready_and_transports_acp_without_changing_payload(self):
  observed=[]
  async def serve(r,w):
   try:
    observed.append(await self.read(r));await self.write(w,{'type':'registered','client_id':7,'ready':False});await asyncio.sleep(.03);await self.write(w,{'type':'leader_ready'})
    observed.append(await self.read(r));await self.write(w,{'type':'pong'});await self.write(w,{'type':'acp','payload':'{"original": true}'});await r.read()
   finally:w.close()
  c=await LeaderClient.connect(await self.serve(serve),bypass=True,model='test');await c.send('payload');self.assertEqual(await c.recv(),'{"original": true}');c.close();await asyncio.sleep(.02)
  self.assertEqual(observed[0]['mode'],'stdio');self.assertTrue(observed[0]['capabilities']['yolo_mode']);self.assertTrue(observed[0]['capabilities']['user_message_echo'])  # Grok's own ACP client (xai-grok-pager) sends True; the leader then streams the user's message back
  self.assertEqual(observed[1],{'type':'acp','payload':'payload'})
 async def test_registration_timeout_closes_the_connection(self):
  closed=asyncio.Event()
  async def serve(r,w):
   await self.read(r);await self.write(w,{'type':'registered','ready':False});await r.read();closed.set();w.close()
  with self.assertRaises(TimeoutError):await LeaderClient.connect(await self.serve(serve),timeout=.05)
  await asyncio.wait_for(closed.wait(),1)
 async def test_rejects_oversized_frames_before_reading_payload(self):
  async def serve(r,w):
   await self.read(r);await self.write(w,{'type':'registered'});w.write(struct.pack('>I',MAX_FRAME+1));await w.drain();await r.read();w.close()
  c=await LeaderClient.connect(await self.serve(serve))
  try:
   with self.assertRaises(WsClosed):await c.recv()
  finally:c.close()

class NativeTargetTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.m=Manager.__new__(Manager);self.m.dir=self.tmp.name;self.m.grok='/bin/grok';self.m.holder=mock.Mock();self.m.holder.socket='isolated';self.m.holder.list.return_value=[]
  self.seat=SimpleNamespace(id='TESTSEAT',rec={'runtime':'grok','cwd':self.tmp.name,'grok':{'thread_id':str(uuid.uuid4()),'bypass':True}})
  os.mkdir(os.path.join(self.tmp.name,'grok'));self.path=os.path.join(self.tmp.name,'grok','TESTSEAT.sock');self.sock=socket.socket(socket.AF_UNIX);self.sock.bind(self.path);self.addCleanup(self.sock.close);self.seat.rec['grok']['leader_socket']=self.path
 def test_native_target_uses_the_exact_existing_leader_and_conversation(self):
  name=self.m._ensure_viewer(self.seat);argv=self.m.holder.new_session.call_args.args[2]
  self.assertTrue(name.startswith('agentd-native-'));self.assertEqual(argv[:4],['/bin/grok','--leader','--leader-socket',self.path]);self.assertEqual(argv[argv.index('--resume')+1],self.seat.rec['grok']['thread_id']);self.assertIn('--always-approve',argv);self.assertNotIn('watch',argv);self.assertNotIn('--fork-session',argv)
 def test_attended_native_target_does_not_add_approval_bypass(self):
  self.seat.rec['grok']['bypass']=False;self.m._ensure_viewer(self.seat);self.assertNotIn('--always-approve',self.m.holder.new_session.call_args.args[2])
 def test_unknown_conversation_or_socket_is_refused_before_launch(self):
  for config in ({'leader_socket':self.path,'thread_id':'bad'}, {'leader_socket':'/tmp/foreign.sock','thread_id':str(uuid.uuid4())}):
   self.seat.rec['grok']=config
   with self.assertRaises(Refused):self.m._ensure_viewer(self.seat)
  self.m.holder.new_session.assert_not_called()
 def test_long_socket_path_is_refused_before_launch(self):
  with self.assertRaises(Refused):self.m._grok_leader_argv("/tmp/"+"x"*110)

 def test_leader_launch_stays_local_persistent_and_does_not_expose_authentication(self):
  argv=self.m._grok_leader_argv(self.path);self.assertIn('--relay-on-demand',argv);self.assertIn('--no-exit-on-disconnect',argv);self.assertIn('--no-auto-update',argv);self.assertNotIn('--secret',argv)

class UpgradeGuards(unittest.IsolatedAsyncioTestCase):
 async def test_upgrade_refuses_busy_or_unconfirmed_seats_without_stopping_anything(self):
  m=Manager.__new__(Manager);s=SimpleNamespace(rec={'runtime':'grok','grok':{}},id='seat');m._seat=lambda p:s;m._owned=lambda s:None;m.holder=mock.Mock()
  for why in ('it is working','a message was just delivered to it','messages are waiting for a decision'):
   m._not_quiet=lambda s:why
   with self.assertRaises(Refused):await m.seat_upgrade_terminal({})
  m.holder.new_session.assert_not_called();m.holder.kill.assert_not_called()
 async def test_upgrade_is_idempotent_for_a_shared_native_backend(self):
  m=Manager.__new__(Manager);s=SimpleNamespace(rec={'runtime':'grok','grok':{'leader_socket':'existing'}},id='seat');m._seat=lambda p:s;m._owned=lambda s:None;m.holder=mock.Mock()
  self.assertEqual(await m.seat_upgrade_terminal({}),{'seat_id':'seat','unchanged':True});m.holder.kill.assert_not_called()

class ExactPaneTests(unittest.TestCase):
 def test_process_lookup_requires_the_exact_session_name(self):
  from agentd.tmuxhold import Holder
  h=Holder(socket="private");h._t=mock.Mock(return_value=(0,"123\n",""))
  self.assertEqual(h.pane_pid("old"),123)
  h._t.assert_called_once_with("list-panes","-t","=old","-F","#{pane_pid}")
