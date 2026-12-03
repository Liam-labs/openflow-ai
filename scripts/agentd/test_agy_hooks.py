"""The Antigravity hooks check (R26+): finds agy's `Failed to parse hooks file` line for a seat's folder, and nothing else."""
import os
import shutil
import tempfile
import time
import unittest

from agentd import agy_hooks

MSG = "invalid hook \"proof-log\": command hook must specify 'command'"


class HooksProblemTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="agyhooks-")
        self.logs = os.path.join(self.tmp, "log")
        os.makedirs(self.logs)
        self.cwd = os.path.join(self.tmp, "Team", "Seat")
        os.makedirs(os.path.join(self.cwd, ".agents"))
        self.hooks = os.path.join(self.cwd, ".agents", "hooks.json")
        with open(self.hooks, "w") as f:
            f.write("{}")
        self.t0 = time.time()
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def log(self, hooks_file=None, message=MSG, at=None, name="acp-server-20261113_000000-1.log", kind="W"):
        t = time.localtime(at if at is not None else time.time())
        with open(os.path.join(self.logs, name), "a") as f:
            f.write(time.strftime(kind + "%m%d %H:%M:%S.123456", t) + "     648 hooks.go:114] Failed to parse hooks file %s: %s\n" % (hooks_file or self.hooks, message))

    def check(self, cwd=None, since=None):
        return agy_hooks.hooks_problem(cwd or self.cwd, self.t0 - 1 if since is None else since, log_dir=self.logs)

    def test_a_complaint_about_the_folders_hooks_file_is_returned_with_agys_own_words(self):
        self.log(at=self.t0 + 1)
        self.assertEqual(self.check(), MSG)

    def test_no_log_no_complaint_or_an_unrelated_line_means_no_known_failure(self):
        self.assertEqual(self.check(), "")
        with open(os.path.join(self.logs, "acp-server-x.log"), "w") as f:
            f.write("I1113 08:44:02.190707       1 hooks_manager.go:54] loaded 2 named hooks from 1 hooks.json file(s)\n")
        self.assertEqual(self.check(), "")
        self.assertEqual(agy_hooks.hooks_problem(self.cwd, 0, log_dir=os.path.join(self.tmp, "missing")), "")

    def test_another_seats_folder_does_not_count_but_a_folder_above_does(self):
        other = os.path.join(self.tmp, "Team", "Other")
        os.makedirs(os.path.join(other, ".agents"))
        with open(os.path.join(other, ".agents", "hooks.json"), "w") as f:
            f.write("{}")
        self.log(hooks_file=os.path.join(other, ".agents", "hooks.json"), at=self.t0 + 1)
        self.assertEqual(self.check(), "")
        parent_hooks = os.path.join(self.tmp, "Team", ".agents", "hooks.json")
        os.makedirs(os.path.dirname(parent_hooks))
        with open(parent_hooks, "w") as f:
            f.write("{}")
        self.log(hooks_file=parent_hooks, message="parent broken", at=self.t0 + 1)
        self.assertEqual(self.check(), "parent broken")

    def test_a_folder_whose_name_only_starts_like_the_hooks_folder_is_not_inside_it(self):
        sibling = self.cwd + "-two"
        os.makedirs(os.path.join(sibling, ".agents"))
        with open(os.path.join(sibling, ".agents", "hooks.json"), "w") as f:
            f.write("{}")
        self.log(hooks_file=os.path.join(sibling, ".agents", "hooks.json"), at=self.t0 + 1)
        self.assertEqual(self.check(), "")
        for n in os.listdir(self.logs):
            os.remove(os.path.join(self.logs, n))
        self.log(at=self.t0 + 2)                                   # and the other way round: the complaint is about Seat, this seat is Seat-two
        self.assertEqual(self.check(cwd=sibling), "")

    def test_a_complaint_from_before_the_seat_started_does_not_count(self):
        os.utime(self.hooks, (self.t0 - 1000, self.t0 - 1000))     # the file itself is old, so only the seat's start time can tell
        self.log(at=self.t0 - 600)
        self.assertEqual(self.check(), "")
        self.log(at=self.t0 + 1)
        self.assertEqual(self.check(), MSG)

    def test_a_complaint_older_than_the_last_change_to_the_file_is_about_content_that_is_gone(self):
        self.log(at=self.t0 + 1)
        os.utime(self.hooks, (self.t0 + 30, self.t0 + 30))
        self.assertEqual(self.check(), "")
        os.utime(self.hooks, (self.t0 + 0.5, self.t0 + 0.5))      # changed before the complaint: it still stands
        self.assertEqual(self.check(), MSG)

    def test_a_missing_hooks_file_is_nothing_to_fail_to_load(self):
        self.log(at=self.t0 + 1)
        os.remove(self.hooks)
        self.assertEqual(self.check(), "")

    def test_the_newest_complaint_wins_and_a_long_message_is_cut(self):
        self.log(message="first", at=self.t0 + 1)
        self.log(message="x" * 400, at=self.t0 + 3, name="acp-server-20261113_000001-2.log")
        self.assertEqual(self.check(), "x" * 200)

    def test_only_acp_server_logs_are_read_and_an_idle_old_log_file_is_skipped(self):
        self.log(at=self.t0 + 1, name="cli-20261113_000000.log")
        self.assertEqual(self.check(), "")
        self.log(at=self.t0 + 1, name="acp-server-old.log")
        old = self.t0 - 3600
        os.utime(os.path.join(self.logs, "acp-server-old.log"), (old, old))
        self.assertEqual(self.check(), "")


class HeldSeatTests(unittest.TestCase):
    def test_a_seat_held_for_its_hooks_stays_held_when_a_turn_finishes_but_can_still_end(self):
        from agentd.transcript import SeatTracker
        t = SeatTracker("s1", "h")
        t.mark_ready()
        evs = t.mark_hooks_blocked("its safety hooks did not load: x", "Fix it")
        self.assertEqual([e["kind"] for e in evs], ["blocked", "seat.state"])
        self.assertEqual((t.state, evs[0]["why"]), ("blocked", "its safety hooks did not load: x"))
        self.assertEqual(t.mark_ready(), [])
        self.assertEqual(t._set_state("idle"), [])
        self.assertEqual(t._set_state("working"), [])
        self.assertEqual(t.mark_hooks_blocked("again"), [])           # said once
        self.assertEqual(t.state, "blocked")
        t.mark_ended("stopped")
        self.assertEqual(t.state, "ended")


if __name__ == "__main__":
    unittest.main()
