"""The session manager's hold on the trip PA's airline window (SG-2-JNYRC-0010). The window itself, its address filter, refusals, masking and locks are in
trip_window.js. This starts that program when the walled seat first opens the window, passes it the seat's few actions over a private pipe, and remembers on
disk that a window exists.

A window belongs to the manager that opened it. If the manager restarts, or the window was handed over, nothing can connect to it again: it stays locked until
the person closes it, and no second window is opened while it is still there."""
import asyncio
import json
import logging
import os
import shutil
import signal

from . import store

ACTIONS = {"open": ("url", "job", "airline"), "read": (), "click": ("ref",), "type": ("ref", "text"), "your_turn": (), "hand_over": (), "close": ()}
OPTIONAL = {("open", "url"), ("open", "job"), ("open", "airline")}
JOBS = ("bag", "check_in")
AIRLINES = ("easyjet", "wizzair")                        # trip_window.js holds each one's host and form
READY_S, ANSWER_S, CLOSE_S = 60, 90, 15


class WindowRefused(Exception):
    """A plain reason for the seat."""


def checked(args):
    """The seat's request, with nothing in it but the action and that action's own values."""
    if not isinstance(args, dict) or args.get("action") not in ACTIONS:
        raise WindowRefused(f"airline_window needs action: one of {', '.join(ACTIONS)}")
    action = args["action"]
    allowed = ACTIONS[action]
    extra = sorted(set(args) - {"action", *allowed})
    if extra:
        raise WindowRefused(f"{action} does not take {', '.join(extra)}")
    out = {"action": action}
    for key in allowed:
        if key not in args and (action, key) in OPTIONAL:
            continue
        value = args.get(key)
        if not isinstance(value, str) or len(value) > 2000:
            raise WindowRefused(f"{action} needs {key} as text")
        if key == "job" and value not in JOBS:
            raise WindowRefused(f"job is one of {', '.join(JOBS)}")
        if key == "airline" and value not in AIRLINES:
            raise WindowRefused(f"airline is one of {', '.join(AIRLINES)}")
        out[key] = value
    return out


def _started(pid):
    """The kernel's start time of a process, or None: with the pid it names one process, also after the pid is reused."""
    try:
        with open(f"/proc/{int(pid)}/stat", encoding="ascii", errors="replace") as f:
            stat = f.read()
        fields = stat[stat.rindex(")") + 2:].split()
        return None if fields[0] == "Z" else fields[19]
    except (OSError, ValueError, IndexError):
        return None


def default_command():
    node = shutil.which("node")
    if not node:
        versions = os.path.join(os.path.expanduser("~"), ".nvm", "versions", "node")
        found = [os.path.join(versions, v, "bin", "node") for v in os.listdir(versions)] if os.path.isdir(versions) else []
        found = [p for p in found if os.path.isfile(p) and os.access(p, os.X_OK)]      # a version folder can be there with no node in it
        node = max(found, key=os.path.getmtime) if found else None
    if not node:
        raise WindowRefused("the window program cannot start: node was not found")
    return [node, os.path.join(os.path.dirname(os.path.abspath(__file__)), "trip_window.js")]


GAME_GUARD = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "game-guard")


async def game_clear(guard=GAME_GUARD):
    """True only when the game guard answers that no game is running. Any doubt is False."""
    try:
        proc = await asyncio.create_subprocess_exec(guard, "status", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), 30)
        except asyncio.TimeoutError:
            proc.kill()
            return False
        return proc.returncode == 0 and json.loads(out).get("active") is False
    except (OSError, ValueError, AttributeError):
        return False


class TripWindow:
    def __init__(self, folder, command=default_command, clear=game_clear, display="/tmp/.X11-unix/X0", pressed=None):
        self.path = os.path.join(folder, "trip-window.json")
        self.had_path = os.path.join(folder, "trip-window-seats.json")      # the seats that have had their window
        self.stderr_path = os.path.join(folder, "trip-window.stderr.log")
        self.command, self.clear, self.display = command, clear, display
        self.proc, self.reader, self.waiting, self.n, self.handed = None, None, {}, 0, False
        self.airline = AIRLINES[0]                        # the airline the open window is for
        self.owner_seat_id = None
        self.script_path, self.script_mtime = None, None
        self.lock = asyncio.Lock()
        self.pressed, self.waiter = pressed, None      # who to tell when the button is pressed: the seat that asked for the person's turn, once

    def _left_over_record(self):
        """The saved record of a live window program that is not ours to talk to, or None."""
        try:
            with open(self.path, encoding="utf-8") as f:
                saved = json.load(f)
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            raise WindowRefused("the record of the last window cannot be read, so no window is opened") from None
        if isinstance(saved, dict) and saved.get("started") is not None and _started(saved.get("pid")) == saved.get("started"):
            return saved
        return None

    def _left_over(self):
        """A window program that is alive and is not ours to talk to."""
        return self._left_over_record() is not None

    async def _close_orphaned_non_handed(self, saved, seat_id=None):
        """Tear down an orphaned window that was NOT handed over (e.g. after a manager restart during an approval wait, SG-1-PSS7M-0752)."""
        pid, started = saved.get("pid"), saved.get("started")
        if isinstance(pid, int) and pid > 1 and _started(pid) == started:
            try:
                os.kill(pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            for _ in range(30):
                if _started(pid) != started:
                    break
                await asyncio.sleep(0.1)
            if _started(pid) == started:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                for _ in range(20):
                    if _started(pid) != started:
                        break
                    await asyncio.sleep(0.1)
        try:
            os.unlink(self.path)
        except OSError:
            pass
        if seat_id is not None:
            self.release_seat_lock(seat_id)
        return {"closed": True}

    def _had_a_window(self):
        try:
            with open(self.had_path, encoding="utf-8") as f:
                had = json.load(f)
            if isinstance(had, list):
                return had
        except FileNotFoundError:
            return []
        except (OSError, ValueError):
            pass
        raise WindowRefused("the record of earlier windows cannot be read, so no window is opened")

    def active_seat_id(self):
        """Return the seat id currently holding an active (non-handed-over) window lock, or None."""
        if self.proc is not None and not self.handed:
            return self.owner_seat_id
        return None

    def release_seat_lock(self, seat_id=None):
        """Remove `seat_id` (or the current owner seat) from trip-window-seats.json so a later run is not blocked (SG-1-PSS7M-0318)."""
        target = seat_id if seat_id is not None else self.owner_seat_id
        if not target:
            return False
        try:
            had = self._had_a_window()
        except WindowRefused:
            return False
        updated = [s for s in had if s != target]
        if len(updated) == len(had):
            return False
        store.atomic_write_json(self.had_path, updated)
        return True

    async def release_on_forced_shutdown(self):
        """Called when a forced agentd reload cannot wait for the seat to finish: release the seat's lock in trip-window-seats.json
        and clean up a non-handed-over window process + trip-window.json so the seat is not locked out after reload."""
        proc = self.proc
        owner = self.owner_seat_id
        released = self.release_seat_lock(owner)
        if proc is not None and not self.handed:
            if proc.returncode is None:
                try:
                    proc.terminate()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), 3)
                except asyncio.TimeoutError:
                    try:
                        proc.kill()
                    except ProcessLookupError:
                        pass
                    try:
                        await asyncio.wait_for(proc.wait(), 2)
                    except asyncio.TimeoutError:
                        pass
            self._forget(proc)
        return {"seat_id": owner, "lock_released": released, "window_closed": proc is not None and not self.handed}

    def _forget(self, proc):
        if self.proc is proc:
            self.proc, self.handed, self.waiter, self.owner_seat_id = None, False, None, None
            self.script_path, self.script_mtime = None, None
            try:
                os.unlink(self.path)
            except OSError:
                pass

    def _script_is_stale(self):
        if not self.script_path or self.script_mtime is None:
            return False
        try:
            return os.path.getmtime(self.script_path) > self.script_mtime
        except OSError:
            return False

    async def _close_stale_proc(self, seat_id=None):
        proc = self.proc
        if proc is None:
            return
        owner = self.owner_seat_id
        if proc.returncode is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(proc.wait(), 3)
            except asyncio.TimeoutError:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), 2)
                except asyncio.TimeoutError:
                    pass
        self._forget(proc)
        if seat_id is not None and (owner is None or owner == seat_id):
            self.release_seat_lock(seat_id)

    async def call(self, args, seat_id=None, secret=None):
        command = checked(args)
        airline = command.pop("airline", None)           # chosen when the window starts, and fixed for its life
        if secret is not None:                           # only the manager passes this. The seat's own request can never carry it
            if command["action"] != "type":
                raise WindowRefused("only typing can use a booking value")
            command = {"action": "type", "ref": command["ref"], "secret": dict(secret)}
        async with self.lock:
            if self.handed and self.proc is not None:
                if command["action"] == "hand_over":
                    self.release_seat_lock(seat_id or self.owner_seat_id)
                    return {"handed_over": True}
                raise WindowRefused("the window was handed over. It stays locked to you until it is closed")
            if command["action"] == "open" and self.proc is not None and not self.handed and self._script_is_stale():
                await self._close_stale_proc(seat_id)
            if self.proc is not None and airline is not None and airline != self.airline:
                raise WindowRefused(f"this window is for {self.airline}. One window opens one airline: close it before starting a job with another")
            started_now = False
            if self.proc is None:
                left = self._left_over_record()
                if left is not None:
                    if command["action"] == "close" and left.get("handed") is False:
                        return await self._close_orphaned_non_handed(left, seat_id=seat_id)
                    raise WindowRefused("a window from earlier is still open. It stays locked to you. It has to be closed before a new one can open")
                if seat_id is not None and seat_id in self._had_a_window():      # closing the window is how the person stops a run
                    raise WindowRefused("your window was closed, so this run has stopped. No other window can be opened for it. Do nothing more with the airline. "
                                        "Tell the owner what was done and what was not")
                if command["action"] != "open":
                    raise WindowRefused("no window is open. Use open first")
                await self._start(seat_id, airline or AIRLINES[0], job=command.get("job"))
                started_now = True
            if command["action"] == "close":
                return await self._close_for_seat()
            if command["action"] == "your_turn":
                self.waiter = seat_id                    # before asking: a press can arrive ahead of the answer
            elif command["action"] == "hand_over":
                self.waiter = None                       # handed over: nothing wakes the seat to carry on
            try:
                answer = await self._ask(command)
            except WindowRefused:
                if started_now:
                    await self._close_stale_proc(seat_id)
                raise
            if command["action"] == "hand_over":
                self.handed = True
                store.atomic_write_json(self.path, {"pid": self.proc.pid, "started": _started(self.proc.pid), "handed": True})
                # A completed hand-over releases the seat's lock in trip-window-seats.json so the seat can open a new window on a later run (SG-1-PSS7M-0318).
                self.release_seat_lock(seat_id or self.owner_seat_id)
            return answer

    async def _close_for_seat(self):
        """The seat ends a job with nothing for the person to pay, by closing its own window. Before this it could only hand over, which locked the next job out
        until the person closed the window (12 Dec 2026, SG-1-PSS7M-0703). It can never close a window it has handed over, or one whose turn is the person's.
        Closing it is no stop by the person, so the same run may open another."""
        proc, owner = self.proc, self.owner_seat_id
        await self._ask({"action": "close"})               # the window program removes its own profile and tab
        try:
            await asyncio.wait_for(proc.wait(), CLOSE_S)
        except asyncio.TimeoutError:
            await self._close_stale_proc()
        self._forget(proc)
        self.release_seat_lock(owner)
        return {"closed": True}

    def _stderr_summary(self):
        try:
            with open(self.stderr_path, encoding="utf-8", errors="replace") as f:
                text = f.read(8192)
        except OSError:
            return ""
        lines = [line.strip() for line in text.splitlines() if line.strip()]
        for line in lines:
            if "Error:" in line or "Exception:" in line:
                return line[:240]
        for line in reversed(lines):
            if not line.startswith("at ") and not line.startswith("Node.js "):
                return line[:240]
        return lines[0][:240] if lines else ""

    async def _start(self, seat_id=None, airline=AIRLINES[0], job=None):
        if self.display and not os.path.exists(self.display):
            raise WindowRefused("this machine has no screen for a window the person can see. The window runs only on the PC")
        env = {"HOME": os.path.expanduser("~"), "PATH": os.environ.get("PATH") or "/usr/bin:/bin", "LANG": "C.UTF-8", "DISPLAY": ":0", "TRIP_WINDOW_AIRLINE": airline}
        if job == "check_in":
            env["TRIP_WINDOW_ALLOW"] = "check_in"
        elif job == "bag":
            env["TRIP_WINDOW_ALLOW"] = ""
        if not await self.clear():
            env["TRIP_WINDOW_NO_FOCUS"] = "1"
        had = self._had_a_window()                      # read first: if it cannot be read, nothing is started
        stderr_file = None
        try:
            os.makedirs(os.path.dirname(self.stderr_path), exist_ok=True)
            fd = os.open(self.stderr_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            stderr_file = os.fdopen(fd, "wb")
        except OSError:
            stderr_file = None
        argv = list(self.command())
        script_path = next((a for a in argv[1:] if os.path.isfile(a)), None)
        script_mtime = os.path.getmtime(script_path) if script_path else None
        try:
            proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                        stderr=stderr_file if stderr_file is not None else asyncio.subprocess.DEVNULL,
                                                        env=env, start_new_session=True, limit=4 * 1024 * 1024)
        except OSError as e:
            raise WindowRefused(f"the window did not open: the window program could not be run ({type(e).__name__})") from None
        finally:
            if stderr_file is not None:
                stderr_file.close()
        try:
            first = json.loads(await asyncio.wait_for(proc.stdout.readline(), READY_S) or b"{}")
        except (asyncio.TimeoutError, ValueError):
            first = {}
        if first.get("event") != "ready":
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            reason = str(first.get("reason") or self._stderr_summary() or "the program did not answer")[:300]
            logging.getLogger(__name__).warning("trip_window did not open: %s (stderr log: %s)", reason, self.stderr_path)
            raise WindowRefused(f"the window did not open: {reason}")
        self.proc, self.handed, self.owner_seat_id, self.airline = proc, False, seat_id, airline
        self.script_path, self.script_mtime = script_path, script_mtime
        store.atomic_write_json(self.path, {"pid": proc.pid, "started": _started(proc.pid), "handed": False})
        if seat_id is not None:                         # written once the window is there: one that failed to open does not use up the run
            store.atomic_write_json(self.had_path, [*had, seat_id][-200:])
        self.reader = asyncio.get_running_loop().create_task(self._read(proc))

    async def _read(self, proc):
        try:
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if message.get("event") == "owner_done":
                    self._owner_done(proc)
                    continue
                future = self.waiting.pop(message.get("id"), None)
                if future is not None and not future.done():
                    future.set_result(message)
        finally:
            await proc.wait()
            for future in self.waiting.values():
                if not future.done():
                    future.set_result({"ok": False, "reason": "the window was closed"})
            self.waiting.clear()
            self._forget(proc)

    def _owner_done(self, proc):
        """The window program reports an accepted button press. It is passed on once for each turn given to the person. It unlocks nothing here: the window did
        that itself."""
        if self.proc is not proc or self.handed or self.waiter is None:
            return
        seat_id, self.waiter = self.waiter, None
        if self.pressed is None:
            return
        try:
            self.pressed(seat_id)
        except Exception:                                # the reader must live on: it also carries the window's answers
            logging.getLogger(__name__).exception("the button notice could not be passed on")

    async def _ask(self, command):
        proc = self.proc
        if proc is None:
            raise WindowRefused("the window was closed")
        self.n += 1
        future = asyncio.get_running_loop().create_future()
        self.waiting[self.n] = future
        try:
            proc.stdin.write((json.dumps({**command, "id": self.n}) + "\n").encode())
            await proc.stdin.drain()
            message = await asyncio.wait_for(future, ANSWER_S)
        except (OSError, asyncio.TimeoutError):
            self.waiting.pop(self.n, None)
            raise WindowRefused("the window did not answer. Use read to see where it is") from None
        if not message.get("ok"):
            raise WindowRefused(str(message.get("reason") or "the window refused")[:500])
        return message.get("result")
