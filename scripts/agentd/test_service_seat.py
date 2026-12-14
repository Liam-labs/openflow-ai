"""A service seat (14 Nov 2026): a seat a registered client drives directly (Riley Voice's Gemini Hydrogen route), and Antigravity streaming its reply text.
Against the stand-in `agy acp` behind the stdio bridge (fake_agy.py), so no model is called. The harness is ManagerTests' own (a private state folder, a
private tmux server, HOME in a temp folder)."""
import asyncio
import json
import os
import tempfile
import unittest

import agentd.test_manager as tm
from agentd.antigravity_adapter import AntigravityAdapter, prepare_service_home
from agentd.client import Client

MCP = [{"name": "voice", "url": "http://127.0.0.1:45123/mcp", "headers": {"Authorization": "Bearer secret-token-1"}}]


class ServiceSeatTests(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = tm.ManagerTests.asyncSetUp
    asyncTearDown = tm.ManagerTests.asyncTearDown
    boot, client, call, collect, until = tm.ManagerTests.boot, tm.ManagerTests.client, tm.ManagerTests.call, tm.ManagerTests.collect, tm.ManagerTests.until
    AGY = tm.ManagerTests.AGY

    async def setup_manager(self):
        os.environ["AGENTD_TRUST_HOME"] = os.path.join(self.tmp, "trusthome")
        os.environ["AGENTD_AGY_LOG_DIR"] = os.path.join(self.tmp, "agylog")
        m = await self.boot(**self.AGY)
        self.argvs = []
        real = m.holder.new_session
        m.holder.new_session = lambda name, cwd, argv, env=None: (self.argvs.append(list(argv)), real(name, cwd, argv, env=env))[1]
        return m

    async def register(self, m, cid):
        reg = await self.call(m, "client.register", {"client_id": cid, "name": cid})
        tok = open(reg["token_file"]).read().strip()
        self.tokens = getattr(self, "tokens", {})
        self.tokens[cid] = tok
        return lambda method, params=None: self._as(m, tok, cid, method, params)

    @staticmethod
    def _as(m, tok, cid, method, params):
        c = Client(m.sock_path, tok, client_id=cid)
        try:
            return c.call(method, params or {})
        finally:
            c.close()

    def stream(self, m, cid, seat_id):
        """The owner's event stream for its seat, on a thread of its own."""
        out = []
        tok = self.tokens[cid]

        def go():
            c = Client(m.sock_path, tok, client_id=cid)
            self.clients.append(c)
            try:
                for ev in c.subscribe(seat_id=seat_id):
                    out.append(ev)
            except (OSError, ValueError):
                pass
        self.tasks.append(asyncio.ensure_future(asyncio.to_thread(go)))
        return out

    async def start(self, m, as_client, **extra):
        return await asyncio.to_thread(as_client, "service.start", dict({"name": "voice-hydrogen", "mcp": MCP, "model": "gemini-4-hydrogen-low", "system_prompt": "YOU-ARE-THE-VOICE"}, **extra))

    async def prompt(self, voice, sid, tid, text):
        return await asyncio.to_thread(voice, "service.prompt", {"seat_id": sid, "turn_id": tid, "text": text})

    # ---- start, scope, isolation ---------------------------------------------------------------------------------------------------
    async def test_a_service_seat_starts_in_its_own_settings_folder_with_only_its_tools_and_is_hidden(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        res = await self.start(m, voice)
        sid = res["seat_id"]
        self.assertEqual((res["state"], res["model"], res["config_problem"]), ("idle", "gemini-4-hydrogen-low", None))
        argv = self.argvs[-1]
        self.assertIn("--gemini-dir", argv)
        self.assertIn("--disable-telemetry", argv)
        self.assertNotIn("--dangerously-skip-permissions", argv)                        # a service seat answers each permission request itself
        gem = argv[argv.index("--gemini-dir") + 1]
        self.assertTrue(gem.startswith(os.path.join(m.dir, "service")))
        settings = json.load(open(os.path.join(gem, "antigravity-cli", "settings.json")))
        self.assertEqual(settings["permissions"]["deny"], ["command(*)"])
        rec = m.seats[sid].rec
        self.assertEqual((rec["runtime"], rec["service"], rec.get("bridge"), rec.get("sprint_driver")), ("antigravity", {"client": "voice", "name": "voice-hydrogen"}, None, None))
        self.assertFalse(rec["antigravity"]["bypass"])
        # the seat opened its session with the given tool servers, and the role text
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0001", "MCP")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10), [e["kind"] for e in events])
        said = "".join(e["text"] for e in events if e["kind"] == "text")
        self.assertIn('"url": "http://127.0.0.1:45123/mcp"', said)
        self.assertIn('"name": "Authorization"', said)
        # nobody else sees it
        self.assertNotIn(sid, [s["seat_id"] for s in (await self.call(m, "seat.list", {}))["seats"]])
        self.assertEqual((await self.call(m, "who", {}))["online"], [])
        # the token is in memory only: not in the record, not in the seats file
        self.assertNotIn("secret-token-1", json.dumps(rec))
        self.assertNotIn("secret-token-1", open(os.path.join(m.dir, "seats.json")).read())

    async def test_only_a_registered_client_and_only_local_servers_and_only_its_own_seat(self):
        m = await self.setup_manager()
        voice, other = await self.register(m, "voice"), await self.register(m, "other")
        with self.assertRaises(Exception):
            await self.call(m, "service.start", {"name": "x-seat", "mcp": MCP})                    # an admin call names no client
        for bad in ([{"name": "voice", "url": "http://example.com:80/mcp"}], [{"name": "voice", "url": "http://127.0.0.1:5000/mcp"}] * 9, [{"name": "Bad Name", "url": "http://127.0.0.1:5000/mcp"}], "voice"):
            with self.assertRaises(Exception, msg=str(bad)):
                await asyncio.to_thread(voice, "service.start", {"name": "voice-hydrogen", "mcp": bad})
        with self.assertRaises(Exception):
            await asyncio.to_thread(voice, "service.start", {"name": "A", "mcp": MCP})              # the name
        sid = (await self.start(m, voice))["seat_id"]
        for method, params in (("service.prompt", {"text": "hi", "turn_id": "turn-0002"}), ("service.interrupt", {}), ("service.stop", {})):
            with self.assertRaises(Exception, msg=method):
                await asyncio.to_thread(other, method, dict(params, seat_id=sid))                 # another client's seat is not yours
        for method in ("seat.stop", "seat.interrupt", "seat.message", "seat.set_model"):
            with self.assertRaises(Exception, msg=method):
                await asyncio.to_thread(voice, method, {"seat_id": sid})                          # a client has no way to the seat except through service.*
        self.assertEqual(m.seats[sid].rec["state"], "idle")
        # another client's stream for the seat gets nothing of it
        seen = self.stream(m, "other", sid)
        mine = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0003", "STREAM words")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in mine), 10))
        await asyncio.sleep(0.3)
        self.assertEqual(seen, [])

    # ---- streaming ---------------------------------------------------------------------------------------------------------------------
    async def test_the_reply_streams_as_it_arrives_and_a_service_seat_has_no_delivery_reminders_or_driver(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        admin = self.collect(m)
        await asyncio.sleep(0.3)
        t0 = asyncio.get_running_loop().time()
        stamps = {}

        async def watch():
            seen = 0
            while True:
                for e in events[seen:]:
                    stamps.setdefault(e["kind"], asyncio.get_running_loop().time() - t0)
                seen = len(events)
                await asyncio.sleep(0.02)
        w = asyncio.ensure_future(watch())
        await self.prompt(voice, sid, "turn-0004", "STREAM tell me")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10), [e["kind"] for e in events])
        await asyncio.sleep(0.1)
        w.cancel()
        deltas = [e for e in events if e["kind"] == "text.delta"]
        self.assertGreaterEqual(len(deltas), 4)                                                    # pieces, not one block
        self.assertEqual("".join(e["text"] for e in deltas), "ANSWER STREAM tell me")
        self.assertEqual([e["text"] for e in events if e["kind"] == "text"], ["ANSWER STREAM tell me"])      # the whole block still comes once, as before
        self.assertLess(stamps["text.delta"] + 0.3, stamps["turn.ended"])                           # first words well before the end of the turn
        self.assertEqual({e.get("turn_id") for e in events if e["kind"] in ("text.delta", "text", "turn.started", "turn.ended")}, {"turn-0004"})
        self.assertEqual(sum(1 for e in events if e["kind"] == "turn.ended"), 1)
        # nothing of a channel seat: no message, delivery or reply events, no driver, nothing waiting
        kinds = {e["kind"] for e in events}
        self.assertFalse(kinds & {"message", "message.seen", "message.pushed", "message.queued", "reply.missing", "delivery.alert", "turn.long"}, kinds)
        seat = m.seats[sid]
        self.assertFalse(seat.unconfirmed or seat.hold or getattr(seat, "pending_replies", None))
        self.assertIsNone(seat.bridge)
        # an admin stream sees the seat's events but never the words as they arrive, and the log keeps none of them
        await asyncio.sleep(0.3)
        self.assertTrue(any(e["kind"] == "turn.ended" and e["seat_id"] == sid for e in admin))
        self.assertFalse(any(e["kind"] == "text.delta" for e in admin))
        self.assertFalse([r for r in m.log.records if r.get("seat_id") == sid])
        self.assertFalse([r for r in m.deliveries.records if r.get("seat_id") == sid])

    async def test_a_warning_from_the_program_is_not_streamed_and_holds_the_seat_with_a_plain_reason(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0005", "QUOTASPLIT please")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10), [e["kind"] for e in events])
        self.assertTrue(await self.until(lambda: any(e["kind"] == "seat.unavailable" for e in events), 5), [e["kind"] for e in events])
        self.assertFalse(any(e["kind"] in ("text.delta", "text") for e in events))                  # the warning is never said as an answer
        with self.assertRaises(Exception) as cm:
            await self.prompt(voice, sid, "turn-0006", "again")
        self.assertTrue(str(cm.exception).strip())                                                   # refused, in the manager's plain sentence

    # ---- interrupt ---------------------------------------------------------------------------------------------------------------------
    async def test_a_running_turn_is_cut_off_with_service_interrupt_ends_once_and_the_next_turn_runs(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0007", "STREAMSLOW go")
        self.assertTrue(await self.until(lambda: sum(1 for e in events if e["kind"] == "text.delta") >= 2, 10), [e["kind"] for e in events])
        with self.assertRaises(Exception):
            await self.prompt(voice, sid, "turn-0008", "second")                                      # one turn at a time
        self.assertTrue((await asyncio.to_thread(voice, "service.interrupt", {"seat_id": sid}))["sent"])
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 5), [e["kind"] for e in events])
        await asyncio.sleep(0.5)
        ends = [e for e in events if e["kind"] == "turn.ended"]
        self.assertEqual([(e.get("turn_id"), bool(e.get("interrupted"))) for e in ends], [("turn-0007", True)])      # the program writes two ends of an interrupted turn: one is published
        n = len(events)
        await self.prompt(voice, sid, "turn-0009", "after the cut")
        self.assertTrue(await self.until(lambda: sum(1 for e in events if e["kind"] == "turn.ended") == 2, 10), [e["kind"] for e in events[n:]])
        self.assertEqual("".join(e["text"] for e in events[n:] if e["kind"] == "text"), "ANSWER after the cut")
        self.assertEqual({e.get("turn_id") for e in events[n:] if e["kind"] in ("text", "turn.ended")}, {"turn-0009"})

    # ---- its program's own tools stay closed ---------------------------------------------------------------------------------------------
    async def test_only_the_seats_own_tools_are_allowed_and_a_shell_request_is_refused(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        n = 0
        for name, kind, allowed in (("mcp_voice_note", "other", True), ("run_command", "execute", False), ("mcp_other_note", "other", False), ("mcp_voice_", "other", False),
                                    ("mcp_voice_note", "execute", False), ("write_file", "edit", False)):
            before = len([e for e in events if e["kind"] == "turn.ended"])
            await self.prompt(voice, sid, f"turn-p{n:04d}", f"PERM {name} {kind}")
            n += 1
            self.assertTrue(await self.until(lambda: len([e for e in events if e["kind"] == "turn.ended"]) > before, 10), (name, [e["kind"] for e in events]))
            said = [e["text"] for e in events if e["kind"] == "text"][-1]
            self.assertIn('"optionId": "yes"' if allowed else '"optionId": "no"', said, (name, kind))
        refused = [e["tool"] for e in events if e["kind"] == "service.refused"]
        self.assertEqual(refused, ["run_command", "mcp_other_note", "mcp_voice_", "mcp_voice_note", "write_file"])

    # ---- model, new conversation, tools changed, stop ------------------------------------------------------------------------------------
    async def test_the_same_name_is_the_same_seat_a_new_model_and_a_new_conversation_change_it_and_new_tool_servers_replace_it(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        first = await self.start(m, voice, model="gemini-4-hydrogen-high")
        sid = first["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0010", "remember this")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10))
        again = await self.start(m, voice, model="gemini-4-hydrogen-xhigh")
        self.assertEqual((again["seat_id"], again["model"]), (sid, "gemini-4-hydrogen-xhigh"))     # the program took it (the stand-in offers xhigh on Hydrogen only)
        with self.assertRaises(Exception):
            await self.start(m, voice, model="gemini-9-nothing-low")                                  # a model the program refuses is refused, with its reason
        fresh = await self.start(m, voice, new_conversation=True)
        self.assertEqual(fresh["seat_id"], sid)
        n = len(events)
        await self.prompt(voice, sid, "turn-0011", "RECALL the start")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" and e.get("turn_id") == "turn-0011" for e in events[n:]), 10))
        recalled = "".join(e["text"] for e in events[n:] if e["kind"] == "text")
        self.assertEqual(recalled, "RECALLED ROLE:YOU-ARE-THE-VOICE")                                    # a new session: it remembers nothing of the talk, and it has the role again
        # other tool servers (a restarted voice has a new endpoint and token): the old program would call a dead endpoint, so the seat is replaced
        replaced = await self.start(m, voice, mcp=[dict(MCP[0], url="http://127.0.0.1:45999/mcp")])
        self.assertNotEqual(replaced["seat_id"], sid)
        self.assertTrue(await self.until(lambda: m.seats[sid].rec["state"] == "ended", 5))

    async def test_a_seat_with_no_tools_is_allowed_and_refuses_every_permission_request(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        res = await asyncio.to_thread(voice, "service.start", {"name": "voice-probe", "mcp": [], "model": "gemini-4-hydrogen-low"})
        sid = res["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0020", "PERM mcp_voice_note other")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10))
        self.assertIn('"optionId": "no"', [e["text"] for e in events if e["kind"] == "text"][-1])
        self.assertEqual(m.seats[sid].service["mcp"], [])

    async def test_the_second_end_of_a_cut_off_turn_never_closes_the_next_turn(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        seat, svc = m.seats[sid], m.seats[sid].service
        svc["turn"], svc["started"] = "turn-next", False                    # the next turn was sent; its first record has not been read yet
        self.assertFalse(m._service_event(seat, {"kind": "turn.ended", "seat_id": sid}))       # the old turn's second end: dropped
        self.assertEqual(svc["turn"], "turn-next")
        self.assertTrue(m._service_event(seat, {"kind": "turn.started", "seat_id": sid}))
        ev = {"kind": "turn.ended", "seat_id": sid}
        self.assertTrue(m._service_event(seat, ev))                                            # its own end
        self.assertEqual((ev["turn_id"], svc["turn"]), ("turn-next", None))
        self.assertFalse(m._service_event(seat, {"kind": "turn.ended", "seat_id": sid}))       # and a third end finds no turn

    async def test_a_second_start_while_the_first_is_still_opening_waits_for_the_same_seat(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        one, two = await asyncio.gather(self.start(m, voice), self.start(m, voice))
        self.assertEqual((one["seat_id"], two["seat_id"], one["state"], two["state"]), (one["seat_id"], one["seat_id"], "idle", "idle"))
        self.assertEqual(len([s for s in m.seats.values() if s.rec.get("service")]), 1)

    async def test_a_client_cannot_start_seats_without_limit(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        m.SERVICE_LIMIT = 2
        await self.start(m, voice, name="seat-one")
        await self.start(m, voice, name="seat-two")
        with self.assertRaises(Exception) as cm:
            await self.start(m, voice, name="seat-three")
        self.assertIn("service seats at once", str(cm.exception))

    async def test_a_new_conversation_is_refused_while_a_turn_runs(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0012", "STREAMSLOW go")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "text.delta" for e in events), 10))
        with self.assertRaises(Exception):
            await self.start(m, voice, new_conversation=True)
        await asyncio.to_thread(voice, "service.interrupt", {"seat_id": sid})
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 5))

    async def test_stop_removes_the_seat_its_folder_and_its_conversation(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        events = self.stream(m, "voice", sid)
        await asyncio.sleep(0.3)
        await self.prompt(voice, sid, "turn-0013", "hello")
        self.assertTrue(await self.until(lambda: any(e["kind"] == "turn.ended" for e in events), 10))
        transcript, base = m.seats[sid].rec["transcript"], os.path.join(m.dir, "service", m.seats[sid].rec["start_id"])
        self.assertTrue(os.path.isfile(transcript) and os.path.isdir(base))
        await asyncio.to_thread(voice, "service.stop", {"seat_id": sid})
        self.assertEqual(m.seats[sid].rec["state"], "ended")
        self.assertEqual(m.holder.list(), [])
        self.assertFalse(os.path.exists(base))
        self.assertTrue(await self.until(lambda: not os.path.exists(transcript), 6))
        self.assertEqual(m.seats[sid].service["mcp"], [])                                            # the token goes with the seat
        with self.assertRaises(Exception):
            await self.prompt(voice, sid, "turn-0014", "late")

    async def test_a_service_seat_does_not_survive_a_manager_restart(self):
        m = await self.setup_manager()
        voice = await self.register(m, "voice")
        sid = (await self.start(m, voice))["seat_id"]
        m2 = await self.boot(**self.AGY)
        await self.call(m2, "seat.adopt", {})
        self.assertTrue(await self.until(lambda: m2.seats[sid].rec["state"] == "ended", 10))
        self.assertNotIn(sid, m2.adapters)
        self.assertEqual(m2.holder.list(), [])

    async def test_a_program_that_is_not_there_is_refused_in_words_and_leaves_nothing_behind(self):
        os.environ["AGENTD_TRUST_HOME"] = os.path.join(self.tmp, "trusthome")
        m = await self.boot(agy=os.path.join(self.tmp, "no-such-agy"))
        voice = await self.register(m, "voice")
        with self.assertRaises(Exception) as cm:
            await self.start(m, voice)
        self.assertIn("not installed", str(cm.exception))
        folder = os.path.join(m.dir, "service")
        self.assertFalse(os.path.isdir(folder) and os.listdir(folder))


# ---- the adapter, without a seat -------------------------------------------------------------------------------------------------------
def adapter():
    a = object.__new__(AntigravityAdapter)
    a.pieces = []
    a.on_text = a.pieces.append
    return a


def chunk(text):
    return {"method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}}}


class StreamGate(unittest.TestCase):
    def test_pieces_go_out_as_they_arrive(self):
        a = adapter()
        for t in ("Hel", "lo ", "there"):
            a._on_notification(chunk(t))
        self.assertEqual(a.pieces, ["Hel", "lo ", "there"])
        a._stream_end()
        self.assertEqual(a.pieces, ["Hel", "lo ", "there"])

    def test_a_warning_split_across_pieces_never_goes_out(self):
        a = adapter()
        for t in ("\n", "⚠", " Individual quota reached.\n"):
            a._on_notification(chunk(t))
        a._stream_end()
        self.assertEqual(a.pieces, [])

    def test_a_short_start_is_held_until_two_characters_then_let_out_whole(self):
        a = adapter()
        a._on_notification(chunk("O"))
        self.assertEqual(a.pieces, [])
        a._on_notification(chunk("K."))
        self.assertEqual(a.pieces, ["OK."])

    def test_a_one_character_answer_is_let_out_at_the_turns_end_but_a_lone_warning_sign_is_not(self):
        a = adapter()
        a._on_notification(chunk("A"))
        a._stream_end()
        self.assertEqual(a.pieces, ["A"])
        b = adapter()
        b._on_notification(chunk(" ⚠"))
        b._stream_end()
        self.assertEqual(b.pieces, [])

    def test_a_listener_that_raises_never_costs_the_turn_and_no_listener_streams_nothing(self):
        a = adapter()
        a.on_text = lambda t: 1 / 0
        a._on_notification(chunk("fine words"))
        self.assertEqual(a._gate, True)
        b = object.__new__(AntigravityAdapter)
        b._on_notification(chunk("fine words"))               # on_text unset: nothing to do, nothing raised
        other = adapter()
        other._on_notification({"method": "session/update", "params": {"update": {"sessionUpdate": "tool_call"}}})
        self.assertEqual(other.pieces, [])


class Permission(unittest.IsolatedAsyncioTestCase):
    async def answer(self, prefixes, name, kind="other", args=None, raw_input=None):
        a = object.__new__(AntigravityAdapter)
        sent = []

        class WS:
            async def send(self, text):
                sent.append(json.loads(text))
        a.ws, a.on_refused, a.bypass = WS(), None, True
        a.service_tool_prefix = prefixes
        call = {"name": name, "kind": kind}
        if args is not None:
            call["args"] = args
        if raw_input is not None:
            call["rawInput"] = raw_input
        await a._permission({"id": 7, "params": {"toolCall": call,
                                                  "options": [{"optionId": "y", "kind": "allow_once"}, {"optionId": "n", "kind": "reject_once"}]}})
        return sent[0]["result"]["outcome"].get("optionId")

    async def test_the_seats_own_tools_only(self):
        self.assertEqual(await self.answer(("mcp_voice_",), "mcp_voice_note"), "y")
        self.assertEqual(await self.answer(("mcp_voice_", "mcp_x_"), "mcp_x_y"), "y")
        for name, kind in (("mcp_voice_", "other"), ("mcp_voicex_note", "other"), ("run_command", "execute"), ("mcp_voice_note", "execute"), ("", "other")):
            self.assertEqual(await self.answer(("mcp_voice_",), name, kind), "n", (name, kind))

    async def test_lazy_call_mcp_tool_allowed_only_for_service_servers(self):
        self.assertEqual(await self.answer(("mcp_voice_",), "call_mcp_tool", "execute", args={"ServerName": "voice", "ToolName": "post_message", "Arguments": {}}), "y")
        self.assertEqual(await self.answer(("mcp_voice_",), "call_mcp_tool", "other", raw_input={"ServerName": "voice", "ToolName": "post_message"}), "y")
        self.assertEqual(await self.answer(("mcp_voice_", "mcp_x_"), "call_mcp_tool", "execute", args={}, raw_input={"ServerName": "x", "ToolName": "ping"}), "y")
        for kind, args, raw_input in (
            ("execute", {"ServerName": "voicex", "ToolName": "post_message"}, None),
            ("execute", {"ServerName": "outlook", "ToolName": "send_email"}, None),
            ("execute", {"ServerName": "voice", "ToolName": ""}, None),
            ("execute", {"ServerName": "voice", "ToolName": "   "}, None),
            ("execute", {"ServerName": "", "ToolName": "post_message"}, None),
            ("execute", None, None),
            ("read", {"ServerName": "voice", "ToolName": "post_message"}, None),
        ):
            self.assertEqual(await self.answer(("mcp_voice_",), "call_mcp_tool", kind, args=args, raw_input=raw_input), "n", (kind, args, raw_input))

    async def test_a_seat_that_is_not_a_service_seat_still_takes_the_grok_path(self):
        a = object.__new__(AntigravityAdapter)
        sent = []

        class WS:
            async def send(self, text):
                sent.append(json.loads(text))
        a.ws, a.bypass, a.service_tool_prefix = WS(), True, None
        await a._permission({"id": 1, "params": {"options": [{"optionId": "y", "kind": "allow_once"}]}})
        self.assertEqual(sent[0]["result"]["outcome"]["optionId"], "y")


class PrivateHome(unittest.TestCase):
    def test_settings_allow_nothing_and_the_login_is_a_link_never_a_copy(self):
        tmp = tempfile.mkdtemp()
        home = os.path.join(tmp, "home")
        os.makedirs(os.path.join(home, ".gemini", "antigravity-cli"))
        token = os.path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
        open(token, "w").write("t1")
        root = prepare_service_home(os.path.join(tmp, "gem"), home)
        link = os.path.join(root, "antigravity-cli", "antigravity-oauth-token")
        self.assertTrue(os.path.islink(link) and os.readlink(link) == token)
        self.assertEqual(json.load(open(os.path.join(root, "antigravity-cli", "settings.json")))["permissions"], {"allow": [], "deny": ["command(*)"]})
        self.assertEqual(oct(os.stat(os.path.join(root, "antigravity-cli", "settings.json")).st_mode & 0o777), "0o600")
        prepare_service_home(root, home)                                                              # again: no error, still the link
        self.assertEqual(os.readlink(link), token)


if __name__ == "__main__":
    unittest.main()
