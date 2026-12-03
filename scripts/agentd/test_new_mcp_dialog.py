"""Tests for start-up 'New MCP server found in this project' dialog handling (task 8aaee43c)."""
import json
import os
import unittest
from types import SimpleNamespace
from unittest import mock

from agentd import test_manager


def _mcp_screen(server, selected=1):
    opts = [
        "1. Use this MCP server",
        "2. Use this and all future MCP servers in this project",
        "3. Continue without using this MCP server",
    ]
    rendered = []
    for idx, text in enumerate(opts, 1):
        prefix = " ❯ " if idx == selected else "   "
        rendered.append(prefix + text)
    return (
        f"New MCP server found in this project: {server}\n\n"
        + "\n".join(rendered)
        + "\n\nEnter to confirm · Esc to cancel\n"
    )


class NewMcpServerDialogTests(test_manager.ManagerTests):
    async def test_unrecorded_mcp_server_is_skipped_and_recorded_server_is_approved_without_input(self):
        """8aaee43c: (a) seat reaches idle without human keypress, (b) unrecorded server gets
        'Continue without using this MCP server', (c) recorded server gets 'Use this MCP server'."""
        m = await self.boot()
        fleet_path = os.path.join(self.tmp, "tools.json")
        with open(fleet_path, "w", encoding="utf-8") as f:
            json.dump({
                "servers": {
                    "qdrant": {"type": "sse", "url": "http://127.0.0.1:6901/sse"},
                    "paper": {"command": "/x/paper", "args": ["mcp"], "roleOnly": True},
                }
            }, f)
        m.fleet_tools_file = fleet_path

        # --- Case A: Unrecorded server (pdfcraft) -> Continue without using this MCP server -> idle ---
        seat_dir = os.path.join(self.tmp, "seat-unrecorded")
        os.makedirs(seat_dir, exist_ok=True)
        selected = [1]
        answered_choice = [None]

        def capture_unrec(*_a, **_k):
            if answered_choice[0] is not None:
                return "? for shortcuts\n❯ "
            return _mcp_screen("pdfcraft", selected[0])

        def send_unrec(_name, key):
            if key == "Down":
                selected[0] = min(3, selected[0] + 1)
            elif key == "Up":
                selected[0] = max(1, selected[0] - 1)
            elif key == "Enter":
                answered_choice[0] = selected[0]
            return True

        events = []
        seat = SimpleNamespace(
            id="seat-unrec",
            rec={"tmux": "t-unrec", "state": "starting", "agent": "Zelenka", "cwd": seat_dir, "runtime": "claude"},
            trusted_now=False,
        )
        seat.tracker = SimpleNamespace(mark_ready=lambda: [{"kind": "seat.state", "state": "idle"}])
        m.ready_timeout = 1.5
        with mock.patch.object(m.holder, "has", return_value=True), \
             mock.patch.object(m.holder, "capture", side_effect=capture_unrec), \
             mock.patch.object(m.holder, "send_keys", side_effect=send_unrec), \
             mock.patch.object(m, "publish", side_effect=events.append), \
             mock.patch.object(m, "_apply", side_effect=lambda s, evs: s.rec.update(state="idle") if evs else None):
            await m._await_ready_inner(seat)

        self.assertEqual(seat.rec["state"], "idle")
        self.assertEqual(answered_choice[0], 3, "unrecorded server must select option 3 (Continue without using this MCP server)")
        self.assertTrue(any(e.get("kind") == "seat.mcp_skipped" and e.get("server") == "pdfcraft" for e in events), events)
        self.assertFalse(any(e.get("kind") == "blocked" for e in events), events)

        # --- Case B: Recorded server (qdrant) -> Use this MCP server -> idle ---
        selected[0] = 3  # even if cursor starts elsewhere, manager moves to option 1
        answered_choice[0] = None
        events.clear()

        def capture_rec(*_a, **_k):
            if answered_choice[0] is not None:
                return "? for shortcuts\n❯ "
            return _mcp_screen("qdrant", selected[0])

        seat2 = SimpleNamespace(
            id="seat-rec",
            rec={"tmux": "t-rec", "state": "starting", "agent": "Zelenka", "cwd": seat_dir, "runtime": "claude"},
            trusted_now=False,
        )
        seat2.tracker = SimpleNamespace(mark_ready=lambda: [{"kind": "seat.state", "state": "idle"}])
        with mock.patch.object(m.holder, "has", return_value=True), \
             mock.patch.object(m.holder, "capture", side_effect=capture_rec), \
             mock.patch.object(m.holder, "send_keys", side_effect=send_unrec), \
             mock.patch.object(m, "publish", side_effect=events.append), \
             mock.patch.object(m, "_apply", side_effect=lambda s, evs: s.rec.update(state="idle") if evs else None):
            await m._await_ready_inner(seat2)

        self.assertEqual(seat2.rec["state"], "idle")
        self.assertEqual(answered_choice[0], 1, "recorded server must select option 1 (Use this MCP server)")
        self.assertFalse(any(e.get("kind") == "blocked" for e in events), events)


if __name__ == "__main__":
    unittest.main()
