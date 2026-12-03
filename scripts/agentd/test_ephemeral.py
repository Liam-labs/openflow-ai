"""AGENTD_EPHEMERAL=1: a manager started by a test kit ends with its parent and takes its own tmux server along. A real manager does neither."""
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def until(cond, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.1)
    return cond()


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:                                                  # a zombie counts as gone
        return open(f"/proc/{pid}/stat").read().split(")")[-1].split()[0] != "Z"
    except OSError:
        return False


class Kit:
    def __init__(self, ephemeral):
        self.tmp = tempfile.mkdtemp(prefix="agq")
        self.sock = "agentd-eph-" + uuid.uuid4().hex[:8]
        self.env = dict(os.environ, HOME=self.tmp, AGENTD_STATE=os.path.join(self.tmp, "s"), AGENTD_TMUX_SOCKET=self.sock, PYTHONPATH=SCRIPTS)
        for k in [k for k in self.env if k.startswith("AGENTD_") and k not in ("AGENTD_STATE", "AGENTD_TMUX_SOCKET")]:
            del self.env[k]
        if ephemeral:
            self.env["AGENTD_EPHEMERAL"] = "1"
        self.agentd_sock = os.path.join(self.env["AGENTD_STATE"], "agentd.sock")

    def tmux_alive(self):
        return subprocess.run(["tmux", "-L", self.sock, "list-sessions"], capture_output=True).returncode == 0

    def ready(self):
        return os.path.exists(self.agentd_sock) and self.tmux_alive()

    def cleanup(self):
        subprocess.run(["tmux", "-L", self.sock, "kill-server"], capture_output=True)
        shutil.rmtree(self.tmp, ignore_errors=True)


class Ephemeral(unittest.TestCase):
    def kit(self, ephemeral=True):
        k = Kit(ephemeral)
        self.addCleanup(k.cleanup)
        return k

    def start(self, k):
        p = subprocess.Popen([sys.executable, "-m", "agentd", "serve"], env=k.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(lambda: p.poll() is None and p.kill())
        self.assertTrue(until(k.ready), "the manager and its tmux server did not start")
        return p

    def test_sigterm_ends_an_ephemeral_manager_and_its_tmux_server(self):
        k = self.kit()
        p = self.start(k)
        p.send_signal(signal.SIGTERM)
        self.assertEqual(p.wait(timeout=15), 0)
        self.assertTrue(until(lambda: not k.tmux_alive()), "the tmux server was left behind")

    def test_a_real_manager_leaves_its_tmux_server_and_seats_alone_when_it_ends(self):
        k = self.kit(ephemeral=False)
        p = self.start(k)
        p.send_signal(signal.SIGTERM)
        p.wait(timeout=15)
        time.sleep(0.5)
        self.assertTrue(k.tmux_alive(), "a real manager must not end the terminals its seats live in")

    def test_an_ephemeral_manager_dies_with_a_parent_that_is_killed(self):
        k = self.kit()
        code = ("import os,signal,subprocess,sys;"
                "p=subprocess.Popen([sys.executable,'-m','agentd','serve'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);"
                "print(p.pid,flush=True);"
                "import time;time.sleep(60)")
        parent = subprocess.Popen([sys.executable, "-c", code], env=k.env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: parent.poll() is None and parent.kill())
        mgr_pid = int(parent.stdout.readline())
        self.addCleanup(lambda: alive(mgr_pid) and os.kill(mgr_pid, signal.SIGKILL))   # a failing run must not leave the manager behind either
        self.assertTrue(until(k.ready), "the manager and its tmux server did not start")
        parent.kill()                                                    # a timed-out or killed test run
        parent.wait()
        self.assertTrue(until(lambda: not alive(mgr_pid)), "the manager outlived its parent")
        self.assertTrue(until(lambda: not k.tmux_alive()), "the tmux server outlived the manager")

    def test_a_real_manager_does_not_die_with_its_parent(self):
        k = self.kit(ephemeral=False)
        code = ("import subprocess,sys;"
                "p=subprocess.Popen([sys.executable,'-m','agentd','serve'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);"
                "print(p.pid,flush=True);"
                "import time;time.sleep(60)")
        parent = subprocess.Popen([sys.executable, "-c", code], env=k.env, stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: parent.poll() is None and parent.kill())
        mgr_pid = int(parent.stdout.readline())
        self.addCleanup(lambda: alive(mgr_pid) and os.kill(mgr_pid, signal.SIGKILL))
        self.assertTrue(until(k.ready))
        parent.kill()
        parent.wait()
        time.sleep(1.5)
        self.assertTrue(alive(mgr_pid))


if __name__ == "__main__":
    unittest.main()
