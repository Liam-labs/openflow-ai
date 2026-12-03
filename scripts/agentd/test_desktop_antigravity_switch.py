import os
import tempfile
import unittest
from types import SimpleNamespace

from agentd.manager import Manager, Refused


class DesktopAntigravityLocalRoleSwitchTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state_dir = os.path.join(self.tmp.name, "state")
        os.makedirs(self.state_dir, exist_ok=True)
        self.role_dir = os.path.join(self.tmp.name, "roles")
        os.makedirs(self.role_dir, mode=0o700, exist_ok=True)
        self.cwd = os.path.realpath(os.path.join(self.tmp.name, "agent-cwd"))
        os.makedirs(self.cwd, exist_ok=True)
        self.mgr = Manager(self.state_dir)
        self.mgr.LOCAL_ROLE_DIRECTORY = self.role_dir

    def tearDown(self):
        self.tmp.cleanup()

    def _make_role_file(self, filename, mode=0o600):
        path = os.path.join(self.role_dir, filename)
        with open(path, "w", encoding="utf-8") as f:
            f.write("# Role prompt\n")
        os.chmod(path, mode)
        return path

    def _make_seat(self, role_path, participant_id="roster-55beea23"):
        return SimpleNamespace(
            id="01M8NN87CYPTY1HA54990NVKSM",
            rec={
                "seat_id": "01M8NN87CYPTY1HA54990NVKSM",
                "agent": "Jack",
                "runtime": "antigravity",
                "model": "gemini-4-neon-medium",
                "effort": "medium",
                "home_channel": "f24b07f7-ae70-4c70-a81e-f25cbd503350",
                "cwd": self.cwd,
                "inbox_dir": None,
                "start": None,
                "route": "adapter",
                "trust_folder": True,
                "manager_posts": True,
                "bridge": {
                    "joined": True,
                    "channel_id": "f24b07f7-ae70-4c70-a81e-f25cbd503350",
                    "name": "Jack",
                    "participant_id": participant_id,
                },
                "antigravity": {
                    "bound": True,
                    "bypass": True,
                    "port": 35081,
                    "system_prompt_file": role_path,
                    "thread_id": "945dd49d-2fa8-493a-bb7f-a3c424f2dd5b",
                },
            },
        )

    def test_desktop_antigravity_seat_with_verified_role_file_reconstructs_switch_start(self):
        role = self._make_role_file("manager-55beea23-2ac6-4ff9-a51e-fd2c2c64594e-role.md")
        seat = self._make_seat(role)
        start = self.mgr._switch_start(seat, workspace=None, source_env=None)
        self.assertIsNotNone(start)
        self.assertEqual(start["runtime"], "antigravity")
        self.assertEqual(start["cwd"], self.cwd)
        self.assertEqual(start["system_prompt_file"], role)
        self.assertTrue(start["bypass_permissions"])

    def test_desktop_antigravity_seat_rejects_mismatched_participant_role_file(self):
        role = self._make_role_file("manager-aaaaaaaa-2ac6-4ff9-a51e-fd2c2c64594e-role.md")
        seat = self._make_seat(role, participant_id="roster-55beea23")
        with self.assertRaises(Refused):
            self.mgr._switch_start(seat, workspace=None, source_env=None)

    def test_desktop_antigravity_seat_rejects_world_readable_role_file(self):
        role = self._make_role_file("manager-55beea23-2ac6-4ff9-a51e-fd2c2c64594e-role.md", mode=0o644)
        seat = self._make_seat(role)
        with self.assertRaises(Refused):
            self.mgr._switch_start(seat, workspace=None, source_env=None)

    def test_desktop_antigravity_seat_without_role_file_returns_none(self):
        seat = self._make_seat(None)
        self.assertIsNone(self.mgr._switch_start(seat, workspace=None, source_env=None))


if __name__ == "__main__":
    unittest.main()
