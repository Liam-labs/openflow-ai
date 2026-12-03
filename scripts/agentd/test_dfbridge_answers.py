import io
import json
import unittest
from unittest.mock import patch

from agentd.dfbridge import Bridge


class AnswerClassificationTests(unittest.TestCase):
    def setUp(self):
        self.bridge = Bridge("http://127.0.0.1:1")
        self.bridge.channel_id = "proof"
        self.bridge.participant_id = "seat"
        self.owed = [
            ("fixture-L07", "Dixon", "proof", "2026-11-18T14:00:00Z"),
            ("fixture-L08", "Dixon", "proof", "2026-11-18T14:00:04Z"),
        ]

    def answer(self, id, ts="2026-11-18T14:00:06Z", link=None, text="@Dixon acknowledgement"):
        row = {"id": id, "timestamp": ts, "from": {"id": "seat"}, "content": text}
        if link:
            row["replyTo"] = {"id": link}
        return row

    def classify(self, *pages):
        side_effect = [io.BytesIO(json.dumps(page).encode()) for page in pages]
        with patch("agentd.dfbridge.urllib.request.urlopen", side_effect=side_effect):
            return self.bridge.answered_messages(self.owed)

    def test_unlinked_reply_confirms_only_the_nearest_pending_input(self):
        self.assertEqual(self.classify({"messages": [self.answer("reply")]}), {"fixture-L08"})

    def test_explicit_reply_can_confirm_an_older_input(self):
        row = self.answer("linked", link="fixture-L07")
        self.assertEqual(self.classify({"messages": [row]}), {"fixture-L07"})

    def test_exact_link_wins_across_pages_and_fallback_confirms_one_other_input(self):
        linked = self.answer("reply-with-link", link="fixture-L08")
        first = self.answer("first", "2026-11-18T14:00:05Z", text="an unaddressed reply")
        self.assertEqual(self.classify({"messages": [linked], "hasMore": True}, {"messages": [first]}),
                         {"fixture-L07", "fixture-L08"})

    def test_one_archived_reply_cannot_confirm_both_inputs(self):
        repeated = self.answer("one-id")
        self.assertEqual(self.classify({"messages": [repeated], "hasMore": True}, {"messages": [repeated]}),
                         {"fixture-L08"})

    def test_api_reply_with_mentions_string_replyto_or_missing_timestamp_closes_debt(self):
        # String replyTo + missing incoming timestamp still closes the exact linked message.
        owed_no_ts = [("msg-direct", "Jack", "proof", None)]
        page = {"messages": [{"id": "r1", "timestamp": "2026-11-20T16:00:05Z", "from": {"id": "seat"}, "content": "Done.", "replyTo": "msg-direct"}]}
        with patch("agentd.dfbridge.urllib.request.urlopen", return_value=io.BytesIO(json.dumps(page).encode())):
            self.assertEqual(self.bridge.answered_messages(owed_no_ts), {"msg-direct"})

        # API reply using mentions list without @Name in content closes the nearest owed message.
        page_mentions = {"messages": [{"id": "r2", "timestamp": "2026-11-18T14:00:06Z", "from": {"id": "seat"}, "content": "Dixon, confirmed.", "mentions": ["Dixon"]}]}
        self.assertEqual(self.classify(page_mentions), {"fixture-L08"})

        # API reply linked to an older non-owed message still matches by @Name.
        page_other_link = {"messages": [self.answer("r3", link="older-thread-id", text="@Dixon confirmed")]}
        self.assertEqual(self.classify(page_other_link), {"fixture-L08"})

    def test_typed_channel_envelope_emits_message_seen(self):
        from agentd.transcript import SeatTracker
        tracker = SeatTracker("seat-1", "test")
        events = tracker.feed({
            "type": "user",
            "message": {"content": '<channel source="devflow" id="msg-typed-1" from="Thorne">check</channel>'},
        })
        seen = [e for e in events if e.get("kind") == "message.seen" and e.get("id") == "msg-typed-1"]
        self.assertEqual(len(seen), 1)


class DeliveryReceiptAndApiReplyDebtTests(unittest.IsolatedAsyncioTestCase):
    async def test_api_reply_closes_debt_without_held_notice_or_redelivery(self):
        import asyncio
        from types import SimpleNamespace
        from agentd import manager as mgr_mod

        mgr = mgr_mod.Manager.__new__(mgr_mod.Manager)
        mgr.host = "test"
        mgr.seats = {}
        mgr.confirm_ms = 10
        mgr.confirm_tick = 0.01
        published = []
        pushed = []
        mgr.publish = lambda ev: published.append(ev)
        mgr._push = lambda seat, env: pushed.append(env)
        mgr._save = lambda: None
        mgr._routed = lambda seat: True
        mgr._wake_queued_model = lambda seat: None
        mgr._escalate = lambda seat, mid, u: published.append({"kind": "escalated", "id": mid})

        bridge = SimpleNamespace(
            channel_id="sg1",
            participant_id="roster-thorne",
            joined=True,
            answered_messages=lambda items: {mid for mid, *_ in items if mid == "msg-answered"},
        )
        seat = SimpleNamespace(
            id="seat-thorne",
            rec={"agent": "Thorne", "state": "idle", "runtime": "claude", "manager_posts": True},
            bridge=bridge,
            tracker=None,
            turn=mgr_mod.new_turn(),
            unconfirmed={
                "msg-answered": {"env": {"id": "msg-answered", "from": "Jack", "text": "status?", "message_timestamp": "2026-11-20T16:00:00Z"}, "idle_ms": 10, "stage": 0},
                "msg-lost": {"env": {"id": "msg-lost", "from": "Jack", "text": "ping?", "message_timestamp": "2026-11-20T16:00:01Z"}, "idle_ms": 10, "stage": 2},
            },
            thread_of={},
            pending_replies={},
            pending_reply_times={},
            reply_channel={},
            pending_reply_participants={},
            hold=[],
        )
        mgr.seats[seat.id] = seat

        # 1) Turn ends after an API reply already answered msg-answered: debt closes with NO held-reply notice.
        seat.turn["expects"] = [("msg-answered", "Jack")]
        seat.turn["channels"] = {"msg-answered": "sg1"}
        seat.turn["timestamps"] = {"msg-answered": "2026-11-20T16:00:00Z"}
        seat.turn["last_text"] = "Done."
        mgr._watch_reply(seat, {"kind": "turn.ended"})
        await seat.reply_finish
        self.assertNotIn("msg-answered", seat.unconfirmed)
        self.assertFalse(any(e.get("kind") == "reply.routing_held" for e in published))
        self.assertTrue(any(e.get("kind") == "reply.confirmed" and "msg-answered" in e.get("ids", []) for e in published))

        # 2) Confirm watch confirms answered message without redelivery, and escalates ONLY genuine non-delivery.
        seat.unconfirmed["msg-answered"] = {"env": {"id": "msg-answered", "from": "Jack", "text": "status?", "message_timestamp": "2026-11-20T16:00:00Z"}, "idle_ms": 10, "stage": 0}
        task = asyncio.create_task(mgr._confirm_watch())
        await asyncio.sleep(0.05)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        self.assertNotIn("msg-answered", seat.unconfirmed)
        self.assertTrue(any(e.get("kind") == "message.seen" and e.get("id") == "msg-answered" and e.get("via") == "reply_confirmed" for e in published))
        self.assertFalse(any(e.get("kind") == "escalated" and e.get("id") == "msg-answered" for e in published))
        self.assertTrue(any(e.get("kind") == "escalated" and e.get("id") == "msg-lost" for e in published))
