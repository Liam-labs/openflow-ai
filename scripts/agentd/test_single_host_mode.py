import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import devflow_auth
from agentd.manager import Manager, Seat, single_host_mode


class SingleHostModeTests(unittest.TestCase):
    def test_single_host_mode_defaults_true_without_peers_and_respects_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertTrue(single_host_mode(tmp, env={}))
            Path(tmp, "peers.json").write_text(json.dumps({"name": "a", "token": "t", "peers": []}))
            self.assertFalse(single_host_mode(tmp, env={}))
            self.assertTrue(single_host_mode(tmp, env={"AGENTD_HOST_MODE": "single"}))
            self.assertFalse(single_host_mode(tmp, env={"AGENTD_HOST_MODE": "multi"}))

    def test_manager_single_host_disables_peer_and_pc_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "peers.json").write_text(json.dumps({"name": "a", "token": "t", "peers": []}))
            old = os.environ.get("AGENTD_HOST_MODE")
            os.environ["AGENTD_HOST_MODE"] = "single"
            try:
                mgr = Manager(tmp, host="openflow-vps")
                self.assertTrue(mgr.single_host)
                self.assertIsNone(mgr.peer_cfg)
                self.assertIsNone(mgr.pc_guard_wake)
                seat = Seat({"seat_id": "S1", "agent": "Dev", "runtime": "claude", "state": "idle"})
                mgr.seats["S1"] = seat
                res = asyncio.run(mgr.seat_wait_pc_free({"seat_id": "S1", "reason": "test"}))
                self.assertFalse(res["ok"])
                self.assertIsNone(mgr.pc_guard_wake)
            finally:
                if old is None:
                    os.environ.pop("AGENTD_HOST_MODE", None)
                else:
                    os.environ["AGENTD_HOST_MODE"] = old

    def test_devflow_auth_sends_installation_token_when_require_token_is_set(self):
        self.assertEqual(devflow_auth.auth_headers(env={"DEVFLOW_API_TOKEN": "tok-123"}), {})
        self.assertEqual(
            devflow_auth.auth_headers(env={"DEVFLOW_REQUIRE_TOKEN": "1", "DEVFLOW_API_TOKEN": "tok-123"}),
            {"Authorization": "Bearer tok-123"},
        )
        self.assertEqual(
            devflow_auth.auth_headers(env={"DEVFLOW_API_AUTH": "bearer", "DEVFLOW_API_TOKEN": "tok-456"}),
            {"Authorization": "Bearer tok-456"},
        )


if __name__ == "__main__":
    unittest.main()
