"""The manager's own credential for /api/agent (11 Nov 2026): read from an owner-only file, never from the environment."""
import os
import shutil
import stat
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import devflow_auth


class AgentdTokenFile(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.d, True)
        self.path = os.path.join(self.d, "agentd-api-token")

    def write(self, text="tok-123\n", mode=0o600):
        with open(self.path, "w") as f:
            f.write(text)
        os.chmod(self.path, mode)

    def test_an_owner_only_file_gives_the_bearer_header(self):
        self.write()
        self.assertEqual(devflow_auth.agentd_token_headers({"AGENTD_DEVFLOW_TOKEN_FILE": self.path}), {"Authorization": "Bearer tok-123"})

    def test_the_default_path_is_under_the_home_config_folder(self):
        os.makedirs(os.path.join(self.d, ".config", "devflow"))
        self.path = os.path.join(self.d, ".config", "devflow", "agentd-api-token")
        self.write("from-home")
        self.assertEqual(devflow_auth.agentd_token_headers({}, home=self.d), {"Authorization": "Bearer from-home"})

    def test_a_file_that_group_or_others_can_touch_is_refused(self):
        for mode in (0o640, 0o604, 0o660, 0o606, 0o644, 0o666):
            self.write(mode=mode)
            self.assertEqual(devflow_auth.agentd_token_headers({"AGENTD_DEVFLOW_TOKEN_FILE": self.path}), {}, oct(mode))

    def test_a_missing_empty_or_unreadable_file_gives_no_header(self):
        self.assertEqual(devflow_auth.agentd_token_headers({"AGENTD_DEVFLOW_TOKEN_FILE": self.path}), {})
        self.write("  \n")
        self.assertEqual(devflow_auth.agentd_token_headers({"AGENTD_DEVFLOW_TOKEN_FILE": self.path}), {})
        os.unlink(self.path)
        os.mkdir(self.path)                                           # a folder where the file should be
        self.assertEqual(devflow_auth.agentd_token_headers({"AGENTD_DEVFLOW_TOKEN_FILE": self.path}), {})

    def test_the_environment_token_is_never_used_by_this_route(self):
        env = {"DEVFLOW_API_TOKEN": "env-token", "DEVFLOW_API_AUTH": "bearer", "AGENTD_DEVFLOW_TOKEN_FILE": self.path}
        self.assertEqual(devflow_auth.agentd_token_headers(env), {})


if __name__ == "__main__":
    unittest.main()
