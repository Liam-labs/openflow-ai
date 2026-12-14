"""No heartbeat reaches DevFlow after the seat's leave (SG-1-PSS7M-0384).

7 Dec 2026, 14:19: Jack's seat slept (leave at :03), a heartbeat that had already decided to go out landed at :04 and DevFlow set the roster back
to "running", so its roster check recorded "session gone" at :05."""
import tempfile
import threading
import time
import unittest

from agentd.dfbridge import Bridge


class LeaveOrderTests(unittest.TestCase):
    def bridge(self):
        b = Bridge("http://127.0.0.1:1", session_dir=tempfile.mkdtemp())
        b.channel_id, b.participant_id, b.joined, b.pid = "CH", "P", True, 4242
        b.sent = []
        b.gate = threading.Event()

        def post(payload, **_):
            if payload["action"] == "heartbeat":
                b.gate.wait(2)                   # the beat's post is slow: DevFlow is busy
            b.sent.append(payload["action"])
            return {"success": True}
        b._post = post
        return b

    def test_a_heartbeat_in_flight_lands_before_the_leave_never_after(self):
        b = self.bridge()
        beat = threading.Thread(target=b.heartbeat, args=("working",), kwargs={"force": True})
        beat.start()
        time.sleep(0.1)                          # the beat holds its decision and is posting
        leave = threading.Thread(target=b.leave, kwargs={"exit": {"reason": "sleep", "sleeping": True}})
        leave.start()
        time.sleep(0.1)
        b.gate.set()
        beat.join(3); leave.join(3)
        self.assertEqual(b.sent, ["heartbeat", "leave"])

    def test_no_heartbeat_is_sent_after_leave(self):
        b = self.bridge()
        b.gate.set()
        b.leave(exit={"reason": "sleep"})
        self.assertFalse(b.heartbeat("working", force=True))
        self.assertEqual(b.sent, ["leave"])

    def test_leave_without_notify_still_stops_heartbeats(self):
        b = self.bridge()
        b.leave(notify=False)
        self.assertFalse(b.joined)
        self.assertFalse(b.heartbeat("idle", force=True))
        self.assertEqual(b.sent, [])


if __name__ == "__main__":
    unittest.main()
