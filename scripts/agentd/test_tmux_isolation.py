import os
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid

from agentd.tmuxhold import Holder


@unittest.skipUnless(shutil.which("tmux"), "tmux is required")
class TmuxSocketIsolationTests(unittest.TestCase):
    def setUp(self):
        self.socket = f"agentd-iso-{uuid.uuid4().hex[:8]}"
        self.holder = Holder(self.socket)
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        subprocess.run(["tmux", "-L", self.socket, "kill-server"], capture_output=True)
        self.tmp.cleanup()

    def test_seat_does_not_inherit_tmux_env_and_kill_server_cannot_wipe_holder(self):
        env_out = os.path.join(self.tmp.name, "env.txt")
        done_flag = os.path.join(self.tmp.name, "done")
        other_tmux_dir = os.path.join(self.tmp.name, "other-tmux")
        os.makedirs(other_tmux_dir, exist_ok=True)

        # Start a sibling seat that must survive
        self.holder.new_session("sibling-seat", self.tmp.name, ["sleep", "60"])
        self.assertTrue(self.holder.has("sibling-seat"))

        # Start a seat that records TMUX/TMUX_PANE and runs `tmux kill-server` with TMUX_TMPDIR
        script = (
            f'printf "TMUX=%s\\nTMUX_PANE=%s\\n" "${{TMUX:-}}" "${{TMUX_PANE:-}}" > {env_out}; '
            f'TMUX_TMPDIR={other_tmux_dir} tmux kill-server 2>/dev/null || true; '
            f'touch {done_flag}; sleep 60'
        )
        self.holder.new_session("rogue-seat", self.tmp.name, ["/bin/bash", "-c", script])

        deadline = time.time() + 10
        while time.time() < deadline and not os.path.exists(done_flag):
            time.sleep(0.1)
        self.assertTrue(os.path.exists(done_flag), "rogue seat did not finish check script")

        with open(env_out, encoding="utf-8") as f:
            recorded = f.read()
        self.assertEqual(recorded, "TMUX=\nTMUX_PANE=\n")

        # Both the holder server and sibling seat must still be alive
        self.assertTrue(self.holder.server_running(), "holder tmux server was killed by seat")
        self.assertTrue(self.holder.has("sibling-seat"), "sibling seat vanished after seat ran tmux kill-server")
        self.assertTrue(self.holder.has("rogue-seat"))


if __name__ == "__main__":
    unittest.main()
