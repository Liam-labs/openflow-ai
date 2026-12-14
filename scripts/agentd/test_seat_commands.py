"""B8 (270e8bb8): the commands a manager seat is told to type must be on its PATH.

A reminder told seats to run `devflow-tasks claim TASK`, and the command was on no PATH on either machine, so a seat that did what it was told got "command not found" (Thorne,
18 Nov 2026). The manager now keeps a folder of symlinks to the seat commands in its own state folder (never in the pushed scripts/ tree: the release guard takes regular files
only) and puts it first on every seat's PATH. These tests reuse the seat helpers in test_manager.ManagerTests and live in their own file."""
import os
import re
import shutil
import unittest

from agentd import manager as agentd_manager
from agentd import taskwatch
from agentd import test_manager as tm

SCRIPTS = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class SeatCommandTests(tm.ManagerTests):
    async def test_a_started_seat_finds_every_seat_command_by_name_and_the_manager_folder_comes_first(self):
        m = await self.boot()
        env, seat = await self._seat_env_of_a_start(m, "cmd1")
        folder = os.path.join(m.dir, "seat-bin")
        self.assertEqual(env["PATH"].split(os.pathsep)[0], folder)
        for name in agentd_manager.SEAT_COMMANDS:
            found = shutil.which(name, path=env["PATH"])
            self.assertEqual(found, os.path.join(folder, name), name)
            self.assertEqual(os.path.realpath(found), os.path.join(SCRIPTS, name))
            self.assertTrue(os.access(found, os.X_OK), name)

    async def test_every_command_the_reminders_name_is_a_seat_command_and_resolves_on_a_seats_path(self):
        """Extracted from the reminder source itself, so a new reminder that names a new command fails here until the command is made available."""
        with open(taskwatch.__file__, encoding="utf-8") as f:
            named = set(re.findall(r"`(devflow-[a-z]+)\b", f.read()))
        self.assertIn("devflow-tasks", named)                                           # the check is not vacuous
        m = await self.boot()
        env, _ = await self._seat_env_of_a_start(m, "cmd2")
        for name in sorted(named):
            self.assertIn(name, agentd_manager.SEAT_COMMANDS, f"a reminder names `{name}`, which is not a seat command")
            self.assertIsNotNone(shutil.which(name, path=env["PATH"]), f"`{name}` is named in a reminder and is not on a seat's PATH")

    async def test_the_reminder_texts_that_are_built_at_run_time_name_commands_that_resolve(self):
        m = await self.boot()
        env, _ = await self._seat_env_of_a_start(m, "cmd3")
        task = {"id": "t1", "title": "T", "status": "todo", "sprintId": "s", "description": "Done when: x."}
        texts = [taskwatch.idle_text(task, 30), taskwatch.idle_text(dict(task, status="in_progress"), 30)]
        named = {c for text in texts for c in re.findall(r"`(devflow-[a-z]+)\b", text)}
        self.assertEqual(named, {"devflow-tasks"})
        for name in named:
            self.assertIsNotNone(shutil.which(name, path=env["PATH"]), name)

    async def test_the_folder_is_rebuilt_idempotently_and_a_stale_link_is_replaced(self):
        m = await self.boot()
        folder = m._seat_tools_dir()
        link = os.path.join(folder, "devflow-tasks")
        self.assertEqual(os.readlink(link), os.path.join(SCRIPTS, "devflow-tasks"))
        before = os.lstat(link).st_ino
        m._seat_tools_dir()
        self.assertEqual(os.lstat(link).st_ino, before)                                  # an unchanged link is left alone
        os.unlink(link)
        os.symlink("/nonexistent/old-location", link)
        m._seat_tools_dir()
        self.assertEqual(os.readlink(link), os.path.join(SCRIPTS, "devflow-tasks"))      # a stale one is replaced

    async def test_a_seats_git_is_the_guard_and_it_protects_the_devflow_checkout(self):
        m = await self.boot()
        env, _ = await self._seat_env_of_a_start(m, "cmd6")
        found = shutil.which("git", path=env["PATH"])
        self.assertEqual(found, os.path.join(m.dir, "seat-bin", "git"))
        self.assertEqual(os.path.realpath(found), os.path.join(SCRIPTS, "git-guard", "git"))
        self.assertFalse([k for k in env if k.startswith("DEVFLOW_GIT") or k == "DEVFLOW_PROTECTED_GIT_TREES"])

    async def test_a_seats_colab_is_the_shutdown_guard(self):
        m = await self.boot()
        env, _ = await self._seat_env_of_a_start(m, "cmd7")
        self.assertEqual(os.path.realpath(shutil.which("colab", path=env["PATH"])), os.path.join(SCRIPTS, "google-compute", "colab"))

    async def test_a_command_whose_script_is_missing_is_left_out_and_the_others_are_kept(self):
        m = await self.boot()
        original = agentd_manager.SEAT_COMMANDS
        agentd_manager.SEAT_COMMANDS = original + ("devflow-not-built-yet",)
        self.addCleanup(setattr, agentd_manager, "SEAT_COMMANDS", original)
        folder = m._seat_tools_dir()
        self.assertFalse(os.path.lexists(os.path.join(folder, "devflow-not-built-yet")))
        self.assertTrue(os.path.islink(os.path.join(folder, "devflow-tasks")))

    async def test_a_seat_still_starts_when_the_commands_folder_cannot_be_made_and_its_path_is_untouched(self):
        m = await self.boot()

        def refuse():
            raise PermissionError("read-only state folder")
        m._seat_tools_dir = refuse
        env, seat = await self._seat_env_of_a_start(m, "cmd4")
        self.assertEqual(seat.rec["state"] != "ended", True)
        self.assertNotIn("seat-bin", env.get("PATH", ""))

    async def test_a_path_that_devflow_sets_for_the_seat_is_kept_after_the_manager_folder(self):
        m = await self.boot()
        env, _ = await self._seat_env_of_a_start(m, "cmd5", env={"PATH": "/opt/custom/bin:/usr/bin"})
        parts = env["PATH"].split(os.pathsep)
        self.assertEqual(parts[0], os.path.join(m.dir, "seat-bin"))
        self.assertEqual(parts[1:], ["/opt/custom/bin", "/usr/bin"])


    async def test_every_reminder_that_names_devflow_tasks_also_gives_the_full_path_for_a_seat_that_started_before_the_command_was_on_its_path(self):
        """Thorne's note on B8: a seat that started before the manager made the seat-command folder cannot find the bare command until it starts again."""
        ev = taskwatch.TurnEvidence()
        ev.edited = True
        reason, no_task_text = taskwatch.decide_turn(ev, [], {}, 10**13)
        self.assertEqual(reason, "no_task")
        task = {"id": "t1", "title": "T", "status": "todo", "sprintId": "s", "description": "Done when: x."}
        texts = [no_task_text, taskwatch.idle_text(task, 30), taskwatch.idle_text(dict(task, status="in_progress"), 30)]
        for text in texts:
            self.assertIn("`devflow-tasks", text)                                            # the reminder names the command ...
            self.assertIn(taskwatch.NOT_FOUND_HINT, text)                                    # ... and says what to type when it is not found
        self.assertIn("$AGENTD_STATE/seat-bin/devflow-tasks", taskwatch.NOT_FOUND_HINT)

    async def test_the_full_path_in_the_hint_runs_from_a_shell_whose_path_has_no_seat_folder(self):
        """An old seat: AGENTD_STATE is set, the folder exists, the PATH does not know it. The hint's own text must work there."""
        import subprocess
        m = await self.boot()
        m._seat_tools_dir()
        hint = re.search(r"`([^`]+)`", taskwatch.NOT_FOUND_HINT).group(1)
        result = subprocess.run(["bash", "-c", hint + " --help"], env={"PATH": "/usr/bin:/bin", "AGENTD_STATE": m.dir}, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("devflow-tasks", result.stdout)
        self.assertEqual(subprocess.run(["bash", "-c", "command -v devflow-tasks"], env={"PATH": "/usr/bin:/bin"}, capture_output=True, text=True).returncode, 1)      # and the bare name really is not found there


# The inherited manager tests are not this file's: only the tests defined above run here.
for _name in [n for n in dir(tm.ManagerTests) if n.startswith("test_")]:
    setattr(SeatCommandTests, _name, None)

if __name__ == "__main__":
    unittest.main()
