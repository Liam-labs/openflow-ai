"""Board codes (card 16ba97c3): the task CLI and the manager seat's task tool take a task by its code, a code it used to have, or the start of its id."""
import importlib.machinery
import importlib.util
import os
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
_cli_path = os.path.join(os.path.dirname(HERE), "devflow-tasks")
_loader = importlib.machinery.SourceFileLoader("devflow_tasks_cli", _cli_path)
_spec = importlib.util.spec_from_loader("devflow_tasks_cli", _loader)
cli = importlib.util.module_from_spec(_spec)
_loader.exec_module(cli)

from agentd import channel_server  # noqa: E402

T1 = {"id": "34181f7e-1111-4111-8111-111111111111", "code": "SG-1-K7M4P-0014", "formerCodes": ["SG-1-AAAAA-0003"], "title": "One", "status": "todo"}
T2 = {"id": "34181f7e-2222-4222-8222-222222222222", "code": "SG-1-K7M4P-0015", "title": "Two", "status": "todo"}
LEGACY = {"id": "9f9f9f9f-3333-4333-8333-333333333333", "title": "Older card with no code", "status": "todo"}
ROWS = [T1, T2, LEGACY]


class CliResolveTests(unittest.TestCase):
    def test_finds_a_task_by_id_code_former_code_or_id_prefix(self):
        self.assertIs(cli.resolve_task(T1["id"], ROWS), T1)
        self.assertIs(cli.resolve_task("sg-1-k7m4p-0014", ROWS), T1)
        self.assertIs(cli.resolve_task(" SG-1-AAAAA-0003 ", ROWS), T1)                 # the code it had before it was carried
        self.assertIs(cli.resolve_task("34181f7e-1", ROWS), T1)
        self.assertIs(cli.resolve_task("9f9f9f9f", ROWS), LEGACY)

    def test_refuses_what_is_ambiguous_short_or_unknown_with_a_plain_reason(self):
        for ref, words in (("34181f7e", "matches 2 tasks"), ("34181f7", "at least the first 8"), ("SG-1-ZZZZZ-0001", "no task in your channel"), ("", "give a task code")):
            with self.assertRaises(cli.TasksCliError) as caught:
                cli.resolve_task(ref, ROWS)
            self.assertIn(words, str(caught.exception))

    def test_a_list_line_shows_the_code_and_falls_back_to_eight_characters_of_the_id(self):
        self.assertTrue(cli.line(T1).startswith("SG-1-K7M4P-0014  todo"))
        self.assertTrue(cli.line(LEGACY).startswith("9f9f9f9f  todo"))


class SeatToolResolveTests(unittest.TestCase):
    def test_the_seat_tool_finds_rows_the_same_way(self):
        find = channel_server.find_task_rows
        self.assertEqual(find(ROWS, "SG-1-K7M4P-0014"), [T1])
        self.assertEqual(find(ROWS, "sg-1-aaaaa-0003"), [T1])
        self.assertEqual(find(ROWS, T2["id"]), [T2])
        self.assertEqual(find(ROWS, "34181f7e"), [T1, T2])             # two: the caller is told to say more
        self.assertEqual(find(ROWS, "34181f7"), [])
        self.assertEqual(find(ROWS, "no-such-code"), [])


if __name__ == "__main__":
    unittest.main()
