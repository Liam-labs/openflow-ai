"""The manager's memory early warning is driven by the kernel's memory.events file through inotify (task ee71a888)."""
import os
import tempfile
import time
import unittest

from .inotify import Inotify
from .memwatch import MemoryWatch, cgroup_events_path, read_counts


class Watch(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.path = os.path.join(self.dir, "memory.events")
        self.write(high=0, oom_kill=0)
        self.ino = Inotify()
        self.addCleanup(self.ino.close)
        self.alerts = []
        self.now = [100000.0]
        self.anon_mb = [2000]
        self.w = MemoryWatch(self.ino, lambda k, s: self.alerts.append((k, s)), path=self.path, clock=lambda: self.now[0], rss=lambda: 987, anon=lambda: self.anon_mb[0])
        self.assertTrue(self.w.start())

    def write(self, **counts):
        with open(self.path, "w") as f:
            f.write("low 0\n" + "".join(f"{k} {v}\n" for k, v in counts.items()) + "max 0\n")

    def pump(self):
        for d, _name, _mask in self.ino.read():
            if self.w.owns(d):
                self.w.on_change()

    def test_crossing_the_early_line_sends_one_sentence_with_the_memory_in_use(self):
        self.write(high=3, oom_kill=0)
        time.sleep(0.05)
        self.pump()
        self.assertEqual(len(self.alerts), 1)
        key, text = self.alerts[0]
        self.assertEqual(key, "high")
        self.assertIn("early memory line", text)
        self.assertIn("2000 MB of process memory", text)

    def test_staying_over_the_line_does_not_repeat_until_the_repeat_window_passes(self):
        self.write(high=1); time.sleep(0.05); self.pump()
        self.write(high=9); time.sleep(0.05); self.pump()
        self.assertEqual(len(self.alerts), 1)
        self.now[0] += 1801
        self.write(high=12); time.sleep(0.05); self.pump()
        self.assertEqual(len(self.alerts), 2)

    def test_a_later_change_that_leaves_high_where_it_was_is_not_a_new_crossing(self):
        self.write(high=3); time.sleep(0.05); self.pump()
        self.now[0] += 5000
        self.write(high=3, oom_kill=0); time.sleep(0.05); self.pump()
        self.assertEqual(len(self.alerts), 1)

    def test_high_that_is_only_page_cache_says_nothing(self):
        self.anon_mb[0] = 400
        self.write(high=5); time.sleep(0.05); self.pump()
        self.assertEqual(self.alerts, [])
        self.anon_mb[0] = 2000
        self.write(high=9); time.sleep(0.05); self.pump()
        self.assertEqual(len(self.alerts), 1)

    def test_a_kernel_kill_is_its_own_message(self):
        self.write(high=0, oom_kill=1); time.sleep(0.05); self.pump()
        self.assertEqual([k for k, _ in self.alerts], ["oom_kill"])
        self.assertIn("killed by the kernel", self.alerts[0][1])

    def test_a_change_that_is_not_a_rise_says_nothing(self):
        self.write(high=0, oom_kill=0); time.sleep(0.05); self.pump()
        self.assertEqual(self.alerts, [])

    def test_with_no_cgroup_file_it_does_not_start(self):
        w = MemoryWatch(self.ino, lambda *a: None, path="")
        self.assertFalse(w.start())
        self.assertFalse(w.owns("/anything"))

    def test_the_real_cgroup_file_is_found_and_readable_on_this_machine_or_cleanly_absent(self):
        p = cgroup_events_path()
        if p:
            self.assertIn("high", read_counts(p))
        else:
            self.assertIsNone(p)


if __name__ == "__main__":
    unittest.main()
