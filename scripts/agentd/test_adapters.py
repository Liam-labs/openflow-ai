"""The adapter seam (plan 5h): the right watcher and service file per system, and the Mac watcher's logic with a stand-in kqueue
(Linux has no kqueue, so the real one is checked by running conformance on a Mac)."""
import os
import plistlib
import sys
import tempfile
import types
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from agentd import adapters                      # noqa: E402
from agentd.inotify import Inotify               # noqa: E402
from agentd.kqwatch import IN_CREATE, IN_MODIFY, KqueueWatcher   # noqa: E402


class FakeKq:
    """Records what is registered and hands back the events a test queues."""
    def __init__(self):
        self.registered, self.pending, self.closed = [], [], False

    def fileno(self):
        return 99

    def control(self, changes, max_events, timeout):
        if changes:
            self.registered += changes
            return []
        out, self.pending = self.pending, []
        return out

    def close(self):
        self.closed = True


FAKE_SELECT = types.SimpleNamespace(
    kevent=lambda ident, filter=None, flags=None, fflags=None: types.SimpleNamespace(ident=ident, filter=filter, flags=flags, fflags=fflags),
    KQ_FILTER_VNODE=-4, KQ_EV_ADD=1, KQ_EV_CLEAR=0x20, KQ_NOTE_WRITE=2, KQ_NOTE_EXTEND=4)


class Platforms(unittest.TestCase):
    def test_wsl_is_linux_whose_kernel_says_microsoft(self):
        self.assertEqual(adapters.detect_platform("linux", "Linux version 5.15.0-microsoft-standard-WSL2"), adapters.WSL)
        self.assertEqual(adapters.detect_platform("linux", "Linux version 7.0.0-generic (buildd)"), adapters.LINUX)
        self.assertEqual(adapters.detect_platform("darwin"), adapters.MAC)
        self.assertEqual(adapters.detect_platform("win32"), adapters.WINDOWS)

    def test_an_unknown_system_gets_a_plain_sentence(self):
        with self.assertRaises(adapters.Unsupported) as c:
            adapters.detect_platform("freebsd14")
        self.assertIn("Linux, WSL and macOS", str(c.exception))

    def test_watcher_is_inotify_on_linux_and_wsl_and_refused_on_windows(self):
        for plat in (adapters.LINUX, adapters.WSL):
            w = adapters.make_watcher(plat)
            self.assertIsInstance(w, Inotify)
            w.close()
        with self.assertRaises(adapters.Unsupported) as c:
            adapters.make_watcher(adapters.WINDOWS)
        self.assertIn("inside WSL", str(c.exception))

    def test_service_file_is_a_systemd_unit_on_linux_and_wsl(self):
        for plat in (adapters.LINUX, adapters.WSL):
            path, text, command = adapters.service_file(plat, "/home/me")
            self.assertEqual(path, "/home/me/.config/systemd/user/devflow-agentd.service")
            self.assertIn("ExecStart=/usr/bin/python3 -m agentd serve", text)
            self.assertIn("KillMode=process", text)
            self.assertIn("RestartPreventExitStatus=2", text)
            self.assertIn("systemctl --user enable --now devflow-agentd", command)

    def test_service_file_is_a_launchd_agent_on_a_mac_that_restarts_after_a_crash_only_and_leaves_agents_alone(self):
        path, text, command = adapters.service_file(adapters.MAC, "/Users/me", python="/opt/homebrew/bin/python3")
        self.assertEqual(path, "/Users/me/Library/LaunchAgents/ai.devflow.agentd.plist")
        plist = plistlib.loads(text.encode())
        self.assertEqual(plist["ProgramArguments"], ["/opt/homebrew/bin/python3", "-m", "agentd", "serve"])
        self.assertEqual(plist["WorkingDirectory"], "/Users/me/DevFlow/scripts")
        self.assertEqual(plist["KeepAlive"], {"SuccessfulExit": False})   # a crash restarts it, a clean stop does not
        self.assertIs(plist["AbandonProcessGroup"], True)                 # the agents' tmux server outlives the manager
        self.assertTrue(plist["RunAtLoad"])
        self.assertIn("launchctl bootstrap", command)
        with self.assertRaises(adapters.Unsupported):
            adapters.service_file(adapters.WINDOWS, "C:/Users/me")


class MacWatcher(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="kqwatch-")
        self.addCleanup(lambda: __import__("shutil").rmtree(self.dir, ignore_errors=True))
        open(os.path.join(self.dir, "a.jsonl"), "w").write("x\n")
        open(os.path.join(self.dir, "notes.txt"), "w").write("x\n")
        self.kq = FakeKq()
        self.w = KqueueWatcher(kq=self.kq, sel=FAKE_SELECT)
        self.addCleanup(self.w.close)

    def test_it_exposes_the_kqueue_fd_and_watches_the_folder_and_only_its_transcript_files(self):
        self.assertEqual(self.w.fd, 99)
        self.w.watch(self.dir)
        self.assertEqual(len(self.kq.registered), 2)                      # the folder and a.jsonl, not notes.txt
        self.assertEqual(sorted(os.path.basename(p) for _fd, (_d, p) in self.w._files.items()), ["a.jsonl"])

    def test_a_write_to_a_watched_file_is_reported_as_a_modify_with_its_folder_and_name(self):
        self.w.watch(self.dir)
        (fd,) = self.w._files
        self.kq.pending = [types.SimpleNamespace(ident=fd)]
        self.assertEqual(self.w.read(), [(self.dir, "a.jsonl", IN_MODIFY)])
        self.assertEqual(self.w.read(), [])

    def test_a_new_file_is_reported_as_created_and_then_watched_for_writes(self):
        dfd = self.w.watch(self.dir)
        open(os.path.join(self.dir, "b.jsonl"), "w").write("y\n")
        self.kq.pending = [types.SimpleNamespace(ident=dfd)]
        self.assertEqual(self.w.read(), [(self.dir, "b.jsonl", IN_CREATE)])
        self.assertEqual(sorted(n for _d, n in self.w._files.values()), ["a.jsonl", "b.jsonl"])
        self.kq.pending = [types.SimpleNamespace(ident=dfd)]
        self.assertEqual(self.w.read(), [])                               # nothing new: the same file is not reported twice

    def test_watching_a_folder_twice_gives_one_watch_and_unwatch_closes_its_files(self):
        a = self.w.watch(self.dir)
        self.assertEqual(self.w.watch(self.dir), a)
        self.w.unwatch(a)
        self.assertEqual((self.w._files, self.w._dirs), ({}, {}))

    def test_the_manager_serves_through_the_seam(self):
        src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "manager.py")).read()
        self.assertIn("self.ino = make_watcher()", src)
        self.assertNotIn("Inotify()", src)


if __name__ == "__main__":
    unittest.main()
