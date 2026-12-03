"""The transcript reader behind /goal (agentd/goal.py): bounded memory, lines cut at block edges, the last goal_status wins."""
import json
import os
import tempfile
import tracemalloc
import unittest
from unittest import mock

from agentd import goal


def status(met, condition="make it so", sentinel=False):
    a = {"type": "goal_status", "met": met, "condition": condition}
    if sentinel:
        a["sentinel"] = True
    return {"type": "attachment", "attachment": a}


def said(text):
    return {"type": "user", "message": {"role": "user", "content": "<local-command-stdout>" + text + "</local-command-stdout>"}}


def write(path, records, tail=b""):
    with open(path, "wb") as f:
        for r in records:
            f.write(json.dumps(r).encode() + b"\n")
        f.write(tail)


class GoalTranscriptTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "t.jsonl")

    def tearDown(self):
        self.dir.cleanup()

    def test_the_last_goal_status_says_whether_a_goal_is_active(self):
        write(self.path, [status(False, "first", True), status(True, "first", True), status(False, "second", True)])
        st = goal.goal_state(self.path)
        self.assertEqual((st["active"], st["condition"]), (True, "second"))
        write(self.path, [status(False, "first", True), status(True, "first")])
        st = goal.goal_state(self.path)
        self.assertEqual((st["active"], st["condition"]), (False, None))

    def test_no_goal_record_means_active_is_none_and_an_unreadable_file_is_empty(self):
        write(self.path, [{"type": "user", "message": {"content": "hello goal"}}])
        self.assertIsNone(goal.goal_state(self.path)["active"])
        self.assertIsNone(goal.goal_state(os.path.join(self.dir.name, "missing.jsonl"))["active"])

    def test_claudes_local_replies_are_collected_in_order(self):
        write(self.path, [said("Goal set: a"), said("Goal cleared: a")])
        self.assertEqual(goal.goal_state(self.path)["said"], ["Goal set: a", "Goal cleared: a"])

    def test_since_reads_only_what_came_after(self):
        write(self.path, [status(False, "old", True)])
        size = goal.transcript_size(self.path)
        with open(self.path, "ab") as f:
            f.write(json.dumps(status(False, "new", True)).encode() + b"\n")
        st = goal.goal_state(self.path, size)
        self.assertEqual((st["active"], st["condition"]), (True, "new"))

    def test_a_record_cut_by_a_block_edge_is_still_read_whole(self):
        records = [said("Goal set: " + "x" * n) for n in (5, 40, 3, 90)] + [status(False, "across the edge", True)]
        write(self.path, records)
        for block in (1, 2, 7, 16, 33, 64, 1000):
            with mock.patch.object(goal, "CHUNK_BYTES", block):
                st = goal.goal_state(self.path)
            self.assertEqual((st["active"], st["condition"], len(st["said"])), (True, "across the edge", 4), f"block {block}")

    def test_the_last_line_without_a_newline_is_read_when_complete_and_skipped_when_cut(self):
        write(self.path, [], tail=json.dumps(status(False, "no newline", True)).encode())
        self.assertEqual(goal.goal_state(self.path)["condition"], "no newline")
        write(self.path, [status(False, "kept", True)], tail=b'{"type": "attachment", "attach')
        self.assertEqual(goal.goal_state(self.path)["condition"], "kept")

    def test_reading_a_big_transcript_never_holds_it_whole(self):
        filler = {"type": "user", "message": {"content": "y" * 200_000}}
        records = [filler] * 60 + [status(False, "late", True)]       # about 12 MB of lines that do not mention goal
        write(self.path, records)
        size = os.path.getsize(self.path)
        with mock.patch.object(goal, "CHUNK_BYTES", 1 * 1024 * 1024):
            tracemalloc.start()
            st = goal.goal_state(self.path)
            peak = tracemalloc.get_traced_memory()[1]
            tracemalloc.stop()
        self.assertEqual(st["condition"], "late")
        self.assertLess(peak, size // 2, f"peak {peak} bytes for a {size} byte file")   # the old whole-file read peaks at about twice the size


class GoalScreenTests(unittest.TestCase):
    def test_a_clear_answered_on_the_screen_is_read_from_under_the_last_command_line(self):
        scr = "old\n\u276f /goal clear\n  \u23bf  Goal cleared: a\n\u276f /goal clear\n  \u23bf  No goal set\n\u2500\u2500\u2500\n\u276f \n"
        self.assertEqual(goal.screen_answer(scr, "/goal clear"), "No goal set")
        self.assertEqual(goal.screen_answer("\u276f  /goal   clear\n   \u23bf Goal cleared: x", "/goal clear"), "Goal cleared: x")

    def test_no_answer_yet_or_no_command_on_screen_is_none(self):
        self.assertIsNone(goal.screen_answer("\u276f /goal clear\n\u2500\u2500\u2500\n\u276f \n", "/goal clear"))
        self.assertIsNone(goal.screen_answer("\u276f /goal clear", "/goal clear"))
        self.assertIsNone(goal.screen_answer("just text", "/goal clear"))
        self.assertIsNone(goal.screen_answer("", "/goal clear"))
        self.assertIsNone(goal.screen_answer("\u276f /goal clear\n\u276f \n", "/goal clear"))

    def test_the_newest_goal_line_on_screen_decides(self):
        self.assertEqual(goal.screen_goal_state("\u25cf Goal not yet met\n\u25cf Goal paused \u00b7 send a message to continue\n\u273b Crunched for 24s\n\u276f \n"), "paused")
        self.assertEqual(goal.screen_goal_state("\u25cf Goal paused \u00b7 send a message\n\u25cb Goal not yet met\u2026 continuing\n"), "active")
        self.assertEqual(goal.screen_goal_state("\u2718 Goal could not be achieved (3s \u00b7 1 turn)\n\u276f \n"), "ended")
        self.assertEqual(goal.screen_goal_state("\u2714 Goal achieved\n"), "ended")
        self.assertEqual(goal.screen_goal_state("\u25cf Goal paused\n\u276f /goal clear\n  \u23bf  No goal set\n\u276f \n"), "ended")
        self.assertEqual(goal.screen_goal_state("\u276f /goal x\n  \u23bf  Goal set: x\n"), "active")
        # the footer "/goal active" stays on screen under a paused goal and must not hide the pause (Thorne's third run)
        self.assertEqual(goal.screen_goal_state("\u25cf Goal paused \u00b7 send a message to continue\n\u273b Saut\u00e9ed for 18s\n\u276f \n  \u25ce /goal active\n"), "paused")
        self.assertIsNone(goal.screen_goal_state("working\n\u276f \n  \u25ce /goal active\n"))
        self.assertIsNone(goal.screen_goal_state("working\n\u276f \n"))
        self.assertIsNone(goal.screen_goal_state(""))


class GoalTextTests(unittest.TestCase):
    def test_conditions_that_would_misfire_are_refused(self):
        for bad in ("", "   ", "line one\nline two", "ends with ;", "x" * 1001, "clear", "STOP", " off "):
            with self.assertRaises(ValueError, msg=repr(bad)):
                goal.check_condition(bad)
        self.assertEqual(goal.check_condition("  all tasks done  "), "all tasks done")
        self.assertEqual(goal.check_condition("x" * 1000), "x" * 1000)

    def test_only_a_bare_goal_and_goal_clear_are_local_commands(self):
        self.assertTrue(goal.is_local_goal_command("/goal"))
        self.assertTrue(goal.is_local_goal_command("  /goal clear "))
        self.assertTrue(goal.is_local_goal_command("/goal STOP"))
        self.assertFalse(goal.is_local_goal_command("/goal finish the report"))
        self.assertFalse(goal.is_local_goal_command("/goals"))
        self.assertFalse(goal.is_local_goal_command("please /goal"))
        self.assertFalse(goal.is_local_goal_command(None))

    def test_the_prompt_line_is_empty_when_it_holds_nothing_or_only_the_suggestion(self):
        self.assertEqual(goal.composer("done\n❯ \n? for shortcuts"), "empty")
        self.assertEqual(goal.composer('❯ Try "fix the build"'), "empty")
        self.assertEqual(goal.composer("❯ half typed"), "text")
        self.assertIsNone(goal.composer("a dialog with no prompt"))


if __name__ == "__main__":
    unittest.main()


class GoalGuardTests(unittest.TestCase):
    """The set-time guard (14 Nov 2026): a goal that waits on another party gets the standard 'Blocked on:' escape appended. The cases are shared
    with the TypeScript copy in lib/agent-goal.ts (tests/unit/agent-goal.test.ts reads the same file)."""
    CASES = json.load(open(os.path.join(os.path.dirname(__file__), "fixtures", "goal-guard-cases.json")))

    def test_every_shared_case(self):
        for c in self.CASES:
            with self.subTest(c["name"]):
                g = goal.guard_condition(c["input"])
                self.assertEqual(g["condition"], c["condition"])
                self.assertEqual(g["added"], c["added"])
                self.assertEqual(bool(g["warning"]), c["added"])

    def test_jacks_original_goal_gets_the_escape_and_a_plain_warning(self):
        g = goal.guard_condition(self.CASES[0]["input"])
        self.assertTrue(g["condition"].endswith("written as a 'Blocked on:' line in its task"))
        self.assertIn("depends on someone else", g["warning"])
        self.assertNotIn(".,", g["condition"])             # the trailing full stop is removed before the clause is added

    def test_the_guard_is_idempotent_and_command_for_types_the_guarded_goal(self):
        once = goal.guard_condition(self.CASES[1]["input"])["condition"]
        self.assertEqual(goal.guard_condition(once)["condition"], once)
        self.assertEqual(goal.command_for("set", self.CASES[1]["input"]), "/goal " + once)
        self.assertEqual(goal.command_for("set", "all tests pass"), "/goal all tests pass")

    def test_a_goal_too_long_for_the_clause_is_not_changed_but_warns(self):
        long = "the client has confirmed " + "x" * (goal.GOAL_MAX - 40)
        g = goal.guard_condition(long)
        self.assertEqual((g["condition"], g["added"]), (long, False))
        self.assertIn("NOT changed", g["warning"])

    def test_the_guard_still_refuses_what_check_condition_refuses(self):
        for bad in ("", "clear", "one\ntwo", "ends with;"):
            with self.assertRaises(ValueError):
                goal.guard_condition(bad)
