"""SG-1-PSS7M-0362: Claude Code starts the channel server as a script. A seat run as the isolated user (devflow-agent) gets no PYTHONPATH from the
manager, and its working folder is a throwaway one. The server must still import (it died on `from .ids import owner_name` in wall.py, and every
throwaway seat was ended 120 s after it started)."""
import os
import subprocess
import sys
import unittest

SERVER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "channel_server.py")


class CleanStartTests(unittest.TestCase):
    def test_the_channel_server_starts_with_no_pythonpath_from_another_folder(self):
        env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        r = subprocess.run([sys.executable, SERVER, "--check"], cwd="/", env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr[-800:])


if __name__ == "__main__":
    unittest.main()
