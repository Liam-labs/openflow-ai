"""The native Claude channel's task tool: discovery, dispatch and failures."""
import json
import pathlib
import re
import unittest
from unittest.mock import Mock, patch

from agentd import channel_server as channel
from agentd import manager


class ChannelTaskToolTests(unittest.TestCase):
    def test_create_takes_a_title_and_only_the_card_fields_and_no_task_id(self):
        ok = channel.task_request({"action": "create", "title": "T", "description": "d", "priority": "high", "tags": ["a"], "sprintId": "S"})
        self.assertEqual(ok["action"], "tasks.create")
        self.assertEqual(ok["title"], "T")
        for bad in ({"action": "create"}, {"action": "create", "title": "  "}, {"action": "create", "title": "T", "assigneeId": "x"},
                    {"action": "create", "title": "T", "status": "todo"}, {"action": "create", "title": "T", "taskId": "x"}):
            with self.assertRaises(ValueError, msg=str(bad)):
                channel.task_request(bad)
        self.assertIn("create", channel.TASK_TOOL["inputSchema"]["properties"]["action"]["enum"])
        for k in ("title", "description", "priority", "tags", "sprintId"):
            self.assertIn(k, channel.TASK_TOOL["inputSchema"]["properties"])

    def setUp(self):
        self.link = Mock(spec=channel.ManagerLink)
        self.link.task_available.return_value = True
        self.link.call.return_value = {"success": True, "data": {"task": {"status": "in_progress"}, "tasks": []}}

    def request(self, method, tasks_only=False, **params):
        with patch.object(channel, "send") as send:
            channel.handle({"id": 1, "method": method, "params": params}, self.link, "test-seat", tasks_only=tasks_only)
        send.assert_called_once()
        return send.call_args.args[0]["result"]

    def invoke(self, **args):
        return self.request("tools/call", name="task", arguments=args)

    def test_create_dispatches_without_a_task_id(self):
        # A create names no existing card. task_call used to demand a task id for every action but list, so the
        # documented create action was unreachable through the tool even though task_request accepted it
        # (found by the Team Lead on 24 Nov 2026 while splitting a finished card).
        reply = self.invoke(action="create", title="New card", description="d", priority="normal")
        self.assertFalse(reply["isError"])
        self.link.call.assert_called_once_with("seat.api", {"body": {
            "action": "tasks.create", "title": "New card", "description": "d", "priority": "normal"}})

    def test_create_still_needs_a_title_and_the_other_actions_still_need_an_id(self):
        self.assertTrue(self.invoke(action="create", description="no title")["isError"])
        for args in ({"action": "claim"}, {"action": "update", "notes": "x"}, {"action": "complete"}):
            with self.subTest(args=args):
                self.assertTrue(self.invoke(**args)["isError"])
        self.link.call.assert_not_called()

    def test_sprint_actions_reach_the_api_without_a_task_id(self):
        # The API has always handled create-sprint and create-phase, but no tool action exposed them, so a Team Lead
        # could not open a sprint from an agent session (found 24 Nov 2026 while boarding one).
        reply = self.invoke(action="create-sprint", name="Excel November Selects", description="d")
        self.assertFalse(reply["isError"])
        self.link.call.assert_called_once_with("seat.api", {"body": {
            "action": "sprints.create", "name": "Excel November Selects", "description": "d"}})

        self.link.call.reset_mock()
        reply = self.invoke(action="create-phase", sprintId="S1", name="Phase A")
        self.assertFalse(reply["isError"])
        self.link.call.assert_called_once_with("seat.api", {"body": {
            "action": "phases.create", "sprintId": "S1", "name": "Phase A"}})

    def test_sprint_actions_need_their_own_required_fields(self):
        for args in ({"action": "create-sprint"}, {"action": "create-sprint", "name": "  "},
                     {"action": "create-phase", "name": "P"}, {"action": "create-phase", "sprintId": "S1"},
                     {"action": "assign", "taskId": "aaaaaaaa-1111-4000-8000-000000000001"},
                     {"action": "assign", "taskId": "aaaaaaaa-1111-4000-8000-000000000001", "assigneeId": "  "},
                     {"action": "assign", "assigneeId": "roster-12345678"}):
            with self.subTest(args=args):
                self.assertTrue(self.invoke(**args)["isError"])
        self.link.call.assert_not_called()

    def test_assign_and_description_update_reach_the_api(self):
        tid = "aaaaaaaa-1111-4000-8000-000000000001"
        reply = self.invoke(action="assign", taskId=tid, assigneeId="roster-12345678")
        self.assertFalse(reply["isError"])
        self.link.call.assert_called_once_with("seat.api", {"body": {
            "action": "tasks.assign", "taskId": tid, "assigneeId": "roster-12345678"}})

        self.link.call.reset_mock()
        reply = self.invoke(action="update", taskId=tid, description="Updated text\n\nDone when: verified", title="New title")
        self.assertFalse(reply["isError"])
        self.link.call.assert_called_once_with("seat.api", {"body": {
            "action": "tasks.update", "taskId": tid, "description": "Updated text\n\nDone when: verified", "title": "New title"}})

    def test_the_schema_offers_every_field_and_every_action_sent_is_one_the_api_and_the_manager_know(self):
        # SG-2-AB9VN-0076: create-sprint required a name the schema did not offer, and sent an action the API does not have.
        offered = set(channel.TASK_TOOL["inputSchema"]["properties"])
        root = pathlib.Path(__file__).resolve().parents[2]
        known = set(re.findall(r"^  '([a-z]+\.[A-Za-z_]+)': \{", (root / "app/api/agent/actions/index.ts").read_text(), re.M))
        self.assertIn("tasks.list", known)
        for action, fields in channel.TASK_FIELDS.items():
            with self.subTest(action=action):
                self.assertEqual(set(), fields - offered)
                sent = channel.TASK_API_ACTIONS.get(action, "tasks." + action)
                if action != "get":                          # get is answered from tasks.list and never sent
                    self.assertIn(sent, known)
                    self.assertIn(sent, manager.SEAT_API_ACTIONS)
                    allowed = manager.SEAT_LEAD_FIELDS.get(sent)
                    if allowed:
                        self.assertEqual(set(allowed), fields)

    def test_discovery_and_supported_actions(self):
        self.assertEqual(["message", "reply", "who", "task", "roster"], [t["name"] for t in self.request("tools/list")["tools"]])
        for args in ({"action": "list", "status": "in_progress"}, {"action": "claim", "taskId": "aaaaaaaa-1111-4000-8000-000000000001"},
                     {"action": "update", "taskId": "aaaaaaaa-1111-4000-8000-000000000001", "notes": "Verified on a fixture"},
                     {"action": "complete", "taskId": "aaaaaaaa-1111-4000-8000-000000000001", "howItWorks": "Recorded test passed"}):
            with self.subTest(args=args):
                reply = self.invoke(**args)
                self.assertFalse(reply["isError"])
                self.assertTrue(json.loads(reply["content"][0]["text"])["success"])
                self.link.call.assert_called_with("seat.api", {"body": dict(args, action="tasks." + args["action"])})

    def test_notes_description_and_rollover_receipt_reach_the_seat(self):
        tool = next(t for t in self.request("tools/list")["tools"] if t["name"] == "task")
        self.assertIn("appends notes", tool["description"])
        self.assertIn("20,000", tool["description"])
        self.assertIn("notesUpdate", tool["description"])
        self.link.call.return_value["data"]["notesUpdate"] = {"outcome": "appended", "discardedCodeUnits": 6}
        result = self.invoke(action="update", taskId="aaaaaaaa-1111-4000-8000-000000000001", notes="fixture")
        self.assertFalse(result["isError"])
        receipt = json.loads(result["content"][0]["text"])["data"]["notesUpdate"]
        self.assertEqual(receipt, {"outcome": "appended", "discardedCodeUnits": 6})

    def test_plain_task_server_does_not_advertise_or_dispatch_channel_tools(self):
        self.assertEqual(self.request("initialize", tasks_only=True)["capabilities"], {"tools": {}})
        offered = self.request("tools/list", tasks_only=True)["tools"]
        self.assertEqual([tool["name"] for tool in offered], ["task", "roster"])
        self.assertTrue(self.request("tools/call", name="message", tasks_only=True)["isError"])
        self.link.call.assert_not_called()
        self.link.task_available.return_value = False
        self.assertEqual(self.request("tools/list", tasks_only=True)["tools"], [])

    def test_requires_both_scoped_identity_and_capability(self):
        for scoped, caps, offered in [(False, ["seat.tasks.v1"], False), (True, [], False), (True, ["seat.tasks.v1"], True)]:
            link = channel.ManagerLink.__new__(channel.ManagerLink)
            link.seat_scoped, link.capabilities = scoped, caps
            self.assertEqual(link.task_available(), offered)
        self.link.task_available.return_value = False
        self.assertNotIn("task", [t["name"] for t in self.request("tools/list")["tools"]])
        self.assertTrue(self.invoke(action="claim", taskId="t")["isError"])
        self.link.call.assert_not_called()

    def test_refuses_unrecognised_actions_and_fields(self):
        for args in ({"action": "cancel"}, {"action": "claim"}, {"action": "claim", "taskId": "t", "channelId": "elsewhere"},
                     {"action": "update", "taskId": "t", "participantId": "other"}, {"action": "update", "taskId": "t", "status": "done"}):
            self.assertTrue(self.invoke(**args)["isError"])
        self.link.call.assert_not_called()

    def test_api_denial_is_a_tool_error(self):
        self.link.call.return_value = {"success": False, "error": "Task belongs to someone else"}
        self.assertTrue(self.invoke(action="claim", taskId="aaaaaaaa-1111-4000-8000-000000000001")["isError"])

    def test_compact_list_details_pagination_and_safe_prefix(self):
        rows = [{"id": f"abcde123-0000-4000-8000-{i:012d}", "title": "Review", "status": "todo",
                 "assigneeId": "riley", "notes": "x" * 2400} for i in range(26)]
        rows.append(dict(rows[0], id="abcdef45-0000-4000-8000-000000000001", assigneeId="jack"))
        self.link.call.return_value = {"success": True, "data": {"tasks": rows}}
        def data(**kw):
            return json.loads(self.invoke(**kw)["content"][0]["text"])["data"]
        first = data(action="list", owner="riley")
        self.assertEqual((len(first["tasks"]), first["count"], first["nextOffset"]), (25, 26, 25))
        self.assertNotIn("notes", first["tasks"][0])
        self.assertEqual(len(data(action="list", owner="riley", offset=25)["tasks"]), 1)
        self.assertEqual(data(action="get", taskId="abcdef45")["task"], rows[-1])
        for prefix in ("abcde123", "missing0", "a"):
            self.assertTrue(self.invoke(action="update", taskId=prefix, notes="test")["isError"])
        self.assertTrue(all(c.args[1]["body"]["action"] == "tasks.list" for c in self.link.call_args_list))
        self.invoke(action="update", taskId="abcdef45", notes="test")
        self.link.call.assert_called_with("seat.api", {"body": {"action": "tasks.update", "taskId": rows[-1]["id"], "notes": "test"}})

    def test_lost_write_ack_does_not_replay(self):
        link = channel.ManagerLink.__new__(channel.ManagerLink)
        link.reconnect = Mock()
        link.token = "fixture"
        link._call = Mock(side_effect=[ConnectionError("EOF"), {"capabilities": ["seat.tasks.v1"]}])
        with self.assertRaisesRegex(RuntimeError, "acknowledgement was lost"):
            link.call("seat.api", {"body": {"action": "tasks.claim", "taskId": "test"}})
        self.assertEqual([c.args[0] for c in link._call.call_args_list], ["seat.api", "hello"])
