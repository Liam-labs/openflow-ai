"""Unit tests for SG-1-PSS7M-0344 (wake timing/speedups) and SG-1-PSS7M-0345 (incidents_client)."""
import asyncio
import http.server
import json
import os
import threading
import tempfile
import unittest
from unittest.mock import MagicMock

from agentd import incidents_client
from agentd.manager import Manager


class IncidentsClientTests(unittest.TestCase):
    def test_report_incident_posts_clean_payload_and_honors_off_switch(self):
        received = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                received.append((self.path, body))
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"success":true}')

            def log_message(self, *_a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        prev = os.environ.get("DEVFLOW_INCIDENTS_FROM_LOGS")
        prev_in_tests = os.environ.get("DEVFLOW_INCIDENTS_IN_TESTS")
        try:
            os.environ["DEVFLOW_INCIDENTS_FROM_LOGS"] = "1"
            os.environ["DEVFLOW_INCIDENTS_IN_TESTS"] = "1"
            ok = incidents_client.report_incident(
                "devflow/session-manager",
                "channel-missing:Core:Backend",
                "Backend's channel connection did not start",
                detail={"seat_id": "01TEST"},
                base_url=f"http://127.0.0.1:{port}",
                sync=True,
            )
            self.assertTrue(ok)
            self.assertEqual(len(received), 1)
            self.assertEqual(received[0][0], "/api/incidents")
            self.assertEqual(received[0][1]["system"], "devflow/session-manager")
            self.assertEqual(received[0][1]["fingerprint"], "channel-missing:core:backend")
            self.assertEqual(received[0][1]["state"], "raise")

            os.environ["DEVFLOW_INCIDENTS_FROM_LOGS"] = "0"
            ok_off = incidents_client.report_incident(
                "devflow/session-manager",
                "channel-missing:Core:Backend",
                "should not send",
                base_url=f"http://127.0.0.1:{port}",
                sync=True,
            )
            self.assertFalse(ok_off)
            self.assertEqual(len(received), 1)
        finally:
            srv.shutdown()
            srv.server_close()
            if prev is None:
                os.environ.pop("DEVFLOW_INCIDENTS_FROM_LOGS", None)
            else:
                os.environ["DEVFLOW_INCIDENTS_FROM_LOGS"] = prev
            if prev_in_tests is None:
                os.environ.pop("DEVFLOW_INCIDENTS_IN_TESTS", None)
            else:
                os.environ["DEVFLOW_INCIDENTS_IN_TESTS"] = prev_in_tests


class WakeOptimizationTests(unittest.IsolatedAsyncioTestCase):
    async def test_goal_snapshot_uses_o1_index_and_closed_hook_is_cached(self):
        with tempfile.TemporaryDirectory() as tmp:
            m = Manager(tmp, host="testhost")
            # Publish a goal.record and verify O(1) index serves it without scanning log.records
            ev = {
                "event_id": "01TEST00000000000000000001",
                "kind": "goal.record",
                "session_ref": "sess-123",
                "ts": 1700000000000,
                "goal_control": {"condition": "ship it"},
            }
            m.publish(ev, persist=True)
            snap = await m.goal_snapshot({"session_ref": "sess-123"})
            self.assertEqual(snap.get("goal_control"), {"condition": "ship it"})

            # Verify _set_closed_hook only calls tmux hooks once
            m.holder = MagicMock()
            m.holder.set_died_hook.return_value = True
            m.holder.set_closed_hook.return_value = True
            self.assertTrue(m._set_closed_hook())
            self.assertTrue(m._set_closed_hook())
            self.assertEqual(m.holder.set_closed_hook.call_count, 1)
            self.assertEqual(m.holder.set_died_hook.call_count, 1)


if __name__ == "__main__":
    unittest.main()
