"""SG-2-JNYRC-0010: the session manager's hold on the airline window. The window program here is a stand-in; the real one is tested by test_trip_window.js."""
import asyncio
import json
import os
import signal
import sys
import tempfile
import unittest
from unittest import mock

from agentd import trip_window

FAKE = r'''
import json, os, sys, time
log = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else ""
if mode == "fail":
    print(json.dumps({"event": "failed", "reason": "no sandbox"}), flush=True); sys.exit(1)
print(json.dumps({"event": "ready"}), flush=True)
for line in sys.stdin:
    command = json.loads(line)
    with open(log, "a") as f:
        f.write(json.dumps({k: v for k, v in command.items() if k != "id"}) + "\n")
    if command["action"] == "click" and command["ref"] == "bad":
        print(json.dumps({"id": command["id"], "ok": False, "reason": "not clicked: no"}), flush=True)
    elif command["action"] == "click" and command["ref"] == "close":
        sys.exit(0)
    else:
        if command["action"] == "your_turn" and mode == "press-first":
            print(json.dumps({"event": "owner_done"}), flush=True)
        print(json.dumps({"id": command["id"], "ok": True, "result": {"did": command["action"], "env": sorted(os.environ)}}), flush=True)
    if command["action"] == "close" and mode != "stays":
        sys.exit(0)
    if command["action"] == "your_turn" and mode == "press":
        print(json.dumps({"event": "owner_done"}), flush=True)
        print(json.dumps({"event": "owner_done"}), flush=True)
    if mode == "unasked":
        print(json.dumps({"event": "owner_done"}), flush=True)
time.sleep(60)                       # like the real one: it stays while the window is open, also with the pipe gone
'''


class TripWindowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.log = os.path.join(self.folder, "commands.log")
        self.fake = os.path.join(self.folder, "fake_window.py")
        with open(self.fake, "w") as f:
            f.write(FAKE)
        self.game_free, self.windows = True, []

    async def asyncTearDown(self):
        for w in self.windows:
            proc = w.proc
            if proc is not None and proc.returncode is None:
                proc.kill()
                await w.reader

    def window(self, mode="", display=None):
        async def clear():
            return self.game_free
        w = trip_window.TripWindow(self.folder, command=lambda: [sys.executable, self.fake, self.log, mode], clear=clear, display=display)
        self.windows.append(w)
        return w

    def sent(self):
        try:
            with open(self.log) as f:
                return [json.loads(line) for line in f]
        except FileNotFoundError:
            return []

    async def test_only_the_six_actions_and_their_own_values_reach_the_window(self):
        w = self.window()
        for args in (None, [], {}, {"action": "screenshot"}, {"action": "run", "code": "x"}, {"action": "read", "profile": "mine"}, {"action": "open", "url": "https://a", "hosts": ["evil"]},
                     {"action": "open", "headless": True}, {"action": "open", "job": "pay"}, {"action": "open", "airline": "other"}, {"action": "read", "airline": "wizzair"}, {"action": "close", "job": "bag"}, {"action": "click"}, {"action": "type", "ref": "e1"}, {"action": "type", "ref": "e1", "text": 5}, {"action": "open", "url": "x" * 3000}):
            with self.assertRaises(trip_window.WindowRefused, msg=args):
                await w.call(args)
        self.assertIsNone(w.proc)
        await w.call({"action": "open"})
        await w.call({"action": "type", "ref": "e1", "text": "hi"})
        self.assertEqual(self.sent(), [{"action": "open"}, {"action": "type", "ref": "e1", "text": "hi"}])

    async def test_the_window_program_gets_a_bare_environment(self):
        os.environ["MADE_UP_SECRET"] = "x"
        self.addCleanup(os.environ.pop, "MADE_UP_SECRET", None)
        got = await self.window().call({"action": "open"})
        self.assertLessEqual(set(got["env"]) - {"LC_CTYPE"}, {"HOME", "PATH", "LANG", "DISPLAY", "TRIP_WINDOW_AIRLINE"})

    async def test_a_window_is_for_the_airline_it_was_opened_with(self):
        w = self.window()
        await w.call({"action": "open", "job": "check_in", "airline": "wizzair"}, "seat-1")
        self.assertEqual(w.airline, "wizzair")
        await w.call({"action": "open"}, "seat-1")                                        # the same window again: no airline needed
        with self.assertRaisesRegex(trip_window.WindowRefused, "this window is for wizzair"):
            await w.call({"action": "open", "airline": "easyjet"}, "seat-1")
        self.assertEqual(self.sent(), [{"action": "open", "job": "check_in"}, {"action": "open"}])
        await w.call({"action": "close"}, "seat-1")
        await w.call({"action": "open"}, "seat-1")
        self.assertEqual(w.airline, "easyjet")

    async def test_game_running_opens_with_no_focus_instead_of_refusing(self):
        w = self.window()
        self.game_free = False
        got = await w.call({"action": "open"})
        self.assertIn("TRIP_WINDOW_NO_FOCUS", got["env"])
        await w.call({"action": "click", "ref": "e1"})
        await w.call({"action": "hand_over"})
        self.assertEqual([c["action"] for c in self.sent()], ["open", "click", "hand_over"])

    async def test_only_open_starts_a_window_and_a_program_that_cannot_start_leaves_none(self):
        with self.assertRaisesRegex(trip_window.WindowRefused, "no window is open"):
            await self.window().call({"action": "read"})
        w = self.window("fail")
        with self.assertRaisesRegex(trip_window.WindowRefused, "no sandbox"):
            await w.call({"action": "open"})
        self.assertIsNone(w.proc)
        self.assertFalse(os.path.exists(w.path))
        with self.assertRaisesRegex(trip_window.WindowRefused, "no screen"):
            await self.window(display=os.path.join(self.folder, "no-display")).call({"action": "open"})

    async def pressed_by(self, mode, *actions, seat="seat-1"):
        told = []
        w = self.window(mode)
        w.pressed = told.append
        for action in actions:
            await w.call({"action": action}, seat)
        await w.call({"action": "read"}, seat)             # its answer comes after anything the program said before it
        return told, w

    async def test_a_button_press_is_passed_on_once_to_the_seat_that_gave_the_turn(self):
        for mode in ("press", "press-first"):
            told, w = await self.pressed_by(mode, "open", "your_turn", seat=f"seat-{mode}")      # a seat has one window, so each mode is its own run
            self.assertEqual(told, [f"seat-{mode}"], mode)
            w.proc.kill()
            await w.reader

    async def test_a_press_report_without_a_turn_or_after_hand_over_wakes_nobody(self):
        told, w = await self.pressed_by("unasked", "open")      # the stand-in reports a press after every command, with no turn given
        self.assertEqual(told, [])
        w.proc.kill()
        await w.reader
        w = self.window()
        w.pressed = told.append
        await w.call({"action": "open"}, "seat-2")
        await w.call({"action": "your_turn"}, "seat-2")
        self.assertEqual(w.waiter, "seat-2")
        await w.call({"action": "hand_over"}, "seat-2")
        self.assertIsNone(w.waiter)
        w.waiter = "seat-1"                                    # even with a waiter left behind, a handed-over window wakes nobody
        w._owner_done(w.proc)
        self.assertEqual(told, [])

    async def test_a_failing_notice_does_not_stop_the_window_answering(self):
        w = self.window("press")

        def boom(seat_id):
            raise RuntimeError("made-up failure")
        w.pressed = boom
        await w.call({"action": "open"}, "seat-1")
        with self.assertLogs("agentd.trip_window", "ERROR"):
            await w.call({"action": "your_turn"}, "seat-1")
            self.assertEqual((await w.call({"action": "read"}, "seat-1"))["did"], "read")

    async def test_a_job_that_stops_can_close_its_own_window_and_the_same_run_can_open_another(self):
        w = self.window()
        await w.call({"action": "open", "job": "bag"}, "seat-1")
        self.assertEqual(await w.call({"action": "close"}, "seat-1"), {"closed": True})
        self.assertIsNone(w.proc)
        self.assertFalse(os.path.exists(w.path))
        await w.call({"action": "open", "job": "check_in"}, "seat-1")
        self.assertIsNotNone(w.proc)
        self.assertEqual(self.sent(), [{"action": "open", "job": "bag"}, {"action": "close"}, {"action": "open", "job": "check_in"}])

    async def test_a_window_that_does_not_go_when_asked_is_ended(self):
        w = self.window("stays")
        await w.call({"action": "open"}, "seat-1")
        proc = w.proc
        with mock.patch.object(trip_window, "CLOSE_S", 0.2):
            await w.call({"action": "close"}, "seat-1")
        self.assertIsNotNone(proc.returncode)
        self.assertIsNone(w.proc)

    async def test_a_window_that_was_handed_over_cannot_be_closed_by_the_seat(self):
        w = self.window()
        await w.call({"action": "open"}, "seat-1")
        await w.call({"action": "hand_over"}, "seat-1")
        with self.assertRaisesRegex(trip_window.WindowRefused, "handed over"):
            await w.call({"action": "close"}, "seat-1")
        self.assertIsNone(w.proc.returncode)

    async def test_after_hand_over_nothing_more_is_sent_while_the_window_is_there(self):
        w = self.window()
        await w.call({"action": "open"})
        await w.call({"action": "hand_over"})
        for args in ({"action": "open"}, {"action": "read"}, {"action": "click", "ref": "e1"}, {"action": "type", "ref": "e1", "text": "x"}, {"action": "your_turn"}):
            with self.assertRaisesRegex(trip_window.WindowRefused, "handed over"):
                await w.call(args)
        self.assertEqual(await w.call({"action": "hand_over"}), {"handed_over": True})
        self.assertEqual([c["action"] for c in self.sent()], ["open", "hand_over"])

    async def test_a_restarted_manager_opens_no_second_window_until_the_old_one_is_closed(self):
        first = self.window()
        await first.call({"action": "open"})
        pid = first.proc.pid
        restarted = self.window()                      # a new manager: it has the record on disk and no pipe
        for args in ({"action": "open"}, {"action": "read"}, {"action": "hand_over"}):
            with self.assertRaisesRegex(trip_window.WindowRefused, "from earlier is still open"):
                await restarted.call(args)
        self.assertIsNone(restarted.proc)
        os.kill(pid, signal.SIGKILL)                   # the person closes it
        await first.reader
        await restarted.call({"action": "open"})
        self.assertNotEqual(restarted.proc.pid, pid)

    async def test_a_window_the_person_closes_is_forgotten_and_a_reused_pid_does_not_count(self):
        w = self.window()
        await w.call({"action": "open"})
        with self.assertRaisesRegex(trip_window.WindowRefused, "not clicked"):
            await w.call({"action": "click", "ref": "bad"})
        with self.assertRaisesRegex(trip_window.WindowRefused, "closed"):
            await w.call({"action": "click", "ref": "close"})
        w.proc.kill() if w.proc else None
        for _ in range(100):
            if w.proc is None:
                break
            await asyncio.sleep(0.05)
        self.assertIsNone(w.proc)
        self.assertFalse(os.path.exists(w.path))
        with open(w.path, "w") as f:
            json.dump({"pid": os.getpid(), "started": "1"}, f)      # a live pid that started at another time
        await w.call({"action": "open"})
        with open(os.path.join(self.folder, "trip-window.json"), "w") as f:
            f.write("not json")
        other = self.window()
        with self.assertRaisesRegex(trip_window.WindowRefused, "cannot be read"):
            await other.call({"action": "open"})

    def versions(self, **have):
        """A home with nvm version folders: True has a node program, False has none, "plain" has a node that cannot run. Later ones are newer."""
        home = os.path.join(self.folder, "home")
        for n, (name, kind) in enumerate(have.items()):
            folder = os.path.join(home, ".nvm", "versions", "node", name, "bin")
            os.makedirs(folder)
            if kind:
                node = os.path.join(folder, "node")
                with open(node, "w") as f:
                    f.write("#!/bin/sh\n")
                os.chmod(node, 0o644 if kind == "plain" else 0o755)
                os.utime(node, (1000 + n, 1000 + n))
        return home

    def find_node(self, home):
        with mock.patch.dict(os.environ, {"HOME": home}), mock.patch.object(trip_window.shutil, "which", lambda name: None):
            return trip_window.default_command()[0]

    async def test_the_node_search_passes_over_a_version_folder_with_no_usable_node(self):
        home = self.versions(v20=True, v24=True, v22=False, v26="plain")
        self.assertEqual(self.find_node(home), os.path.join(home, ".nvm", "versions", "node", "v24", "bin", "node"))

    async def test_with_no_usable_node_anywhere_the_seat_gets_a_plain_reason(self):
        with self.assertRaisesRegex(trip_window.WindowRefused, "node was not found"):
            self.find_node(self.versions(v22=False))

    async def test_a_window_program_that_cannot_be_run_gives_a_plain_reason(self):
        w = self.window()
        w.command = lambda: [os.path.join(self.folder, "no-such-program")]
        with self.assertRaisesRegex(trip_window.WindowRefused, "the window did not open"):
            await w.call({"action": "open"})
        self.assertIsNone(w.proc)

    async def closed_by_the_person(self, w, seat_id):
        await w.call({"action": "open"}, seat_id)
        reader = w.reader
        with self.assertRaises(trip_window.WindowRefused):
            await w.call({"action": "click", "ref": "close"}, seat_id)          # the stand-in ends, as the real one does when its window is closed
        await reader

    async def test_closing_the_window_stops_that_run_and_it_cannot_open_another(self):
        w = self.window()
        await self.closed_by_the_person(w, "seat-1")
        for again in (w, self.window()):                                         # also after a manager restart
            with self.assertRaisesRegex(trip_window.WindowRefused, "this run has stopped"):
                await again.call({"action": "open"}, "seat-1")
            self.assertIsNone(again.proc)
        self.assertEqual([c["action"] for c in self.sent()], ["open", "click"])

    async def test_a_new_run_can_open_after_another_run_was_stopped(self):
        w = self.window()
        await self.closed_by_the_person(w, "seat-1")
        await w.call({"action": "open"}, "seat-2")
        self.assertIsNotNone(w.proc)
        with self.assertRaises(trip_window.WindowRefused):
            await w.call({"action": "click", "ref": "close"}, "seat-2")
        await w.reader if w.reader and not w.reader.done() else None
        with self.assertRaisesRegex(trip_window.WindowRefused, "this run has stopped"):
            await w.call({"action": "open"}, "seat-1")                           # a later run does not give the first one a window back

    async def test_when_the_record_of_earlier_windows_cannot_be_read_none_is_opened(self):
        w = self.window()
        for body in ("not json", '{"seat-1": true}'):
            with open(w.had_path, "w") as f:
                f.write(body)
            with self.assertRaisesRegex(trip_window.WindowRefused, "cannot be read"):
                await w.call({"action": "open"}, "seat-1")
            self.assertIsNone(w.proc)
        self.assertEqual(self.sent(), [])

    async def test_the_game_check_passes_only_on_a_clear_answer(self):
        guard = os.path.join(self.folder, "guard")
        for body, want in (('echo \'{"active": false}\'', True), ('echo \'{"active": true}\'', False), ('echo \'{}\'', False), ('echo not-json', False), ('echo \'[]\'', False),
                           ('echo \'{"active": false}\'; exit 76', False), ('echo \'{"active": "false"}\'', False)):
            with open(guard, "w") as f:
                f.write("#!/bin/sh\n" + body + "\n")
            os.chmod(guard, 0o755)
            self.assertIs(await trip_window.game_clear(guard), want, body)
        self.assertIs(await trip_window.game_clear(guard + ".missing"), False)

    async def test_stderr_is_logged_and_surfaced_when_program_crashes_before_ready(self):
        script = os.path.join(self.folder, "crash.py")
        with open(script, "w") as f:
            f.write("import sys\nsys.stderr.write('Error: chrome extension service_worker missing browserContextId\\n')\nsys.exit(1)\n")
        async def always_clear():
            return True
        w = trip_window.TripWindow(self.folder, command=lambda: [sys.executable, script], clear=always_clear, display=None)
        with self.assertRaisesRegex(trip_window.WindowRefused, "chrome extension service_worker missing browserContextId"):
            await w.call({"action": "open"}, "seat-crash")
        self.assertTrue(os.path.isfile(w.stderr_path))
        self.assertEqual(os.stat(w.stderr_path).st_mode & 0o777, 0o600)
        with open(w.stderr_path, encoding="utf-8") as f:
            self.assertIn("chrome extension service_worker missing browserContextId", f.read())

    async def test_open_restarts_stale_window_when_script_mtime_advances(self):
        w = self.window()
        await w.call({"action": "open"}, "seat-stale")
        first_pid = w.proc.pid
        script_path = w.script_path
        self.assertIsNotNone(script_path)
        st = os.stat(script_path)
        os.utime(script_path, (st.st_atime + 10, st.st_mtime + 10))
        await w.call({"action": "open"}, "seat-stale")
        self.assertIsNotNone(w.proc)
        self.assertNotEqual(w.proc.pid, first_pid)


    async def test_restarted_manager_can_close_orphaned_non_handed_over_window_SG_1_PSS7M_0752(self):
        w1 = self.window()
        await w1.call({"action": "open", "job": "check_in", "airline": "easyjet"}, "seat-orph")
        proc = w1.proc
        with open(w1.path, encoding="utf-8") as f:
            self.assertIs(json.load(f)["handed"], False)
        w2 = self.window()                                                       # restarted manager: no handle on proc
        with self.assertRaisesRegex(trip_window.WindowRefused, "still open"):
            await w2.call({"action": "open", "job": "check_in", "airline": "easyjet"}, "seat-orph")
        res = await w2.call({"action": "close"}, "seat-orph")
        self.assertEqual(res, {"closed": True})
        await proc.wait()
        self.assertFalse(os.path.exists(w2.path))
        await w2.call({"action": "open", "job": "bag", "airline": "easyjet"}, "seat-orph")
        self.assertIsNotNone(w2.proc)
        await w2.call({"action": "close"}, "seat-orph")

    async def test_restarted_manager_still_locks_handed_over_window_on_close_SG_1_PSS7M_0752(self):
        w1 = self.window()
        await w1.call({"action": "open", "job": "bag", "airline": "easyjet"}, "seat-ho")
        await w1.call({"action": "hand_over"}, "seat-ho")
        proc = w1.proc
        try:
            with open(w1.path, encoding="utf-8") as f:
                self.assertIs(json.load(f)["handed"], True)
            w2 = self.window()
            with self.assertRaisesRegex(trip_window.WindowRefused, "still open"):
                await w2.call({"action": "close"}, "seat-ho")
            self.assertIsNone(proc.returncode)
        finally:
            if proc.returncode is None:
                proc.terminate()
                await proc.wait()

    async def test_start_passes_trip_window_allow_per_job_SG_1_PSS7M_0752(self):
        seen = []
        real = asyncio.create_subprocess_exec
        async def spy(*args, **kwargs):
            seen.append(dict(kwargs.get("env") or {}))
            return await real(*args, **kwargs)
        with mock.patch.object(trip_window.asyncio, "create_subprocess_exec", spy):
            w = self.window()
            await w.call({"action": "open", "job": "check_in", "airline": "wizzair"}, "seat-j1")
            await w.call({"action": "close"}, "seat-j1")
            await w.call({"action": "open", "job": "bag", "airline": "easyjet"}, "seat-j1")
            await w.call({"action": "close"}, "seat-j1")
        self.assertEqual(seen[0].get("TRIP_WINDOW_ALLOW"), "check_in")
        self.assertEqual(seen[1].get("TRIP_WINDOW_ALLOW"), "")


if __name__ == "__main__":
    unittest.main()
