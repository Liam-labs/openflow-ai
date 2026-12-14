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

from . import store

ACTIONS = {"open": ("url",), "read": (), "click": ("ref",), "type": ("ref", "text"), "your_turn": (), "hand_over": ()}
OPTIONAL = {("open", "url")}
READY_S, ANSWER_S = 60, 90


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
        self.command, self.clear, self.display = command, clear, display
        self.proc, self.reader, self.waiting, self.n, self.handed = None, None, {}, 0, False
        self.lock = asyncio.Lock()
        self.pressed, self.waiter = pressed, None      # who to tell when the button is pressed: the seat that asked for the person's turn, once

    def _left_over(self):
        """A window program that is alive and is not ours to talk to."""
        try:
            with open(self.path, encoding="utf-8") as f:
                saved = json.load(f)
        except FileNotFoundError:
            return False
        except (OSError, ValueError):
            raise WindowRefused("the record of the last window cannot be read, so no window is opened") from None
        return saved.get("started") is not None and _started(saved.get("pid")) == saved.get("started")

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

    def _forget(self, proc):
        if self.proc is proc:
            self.proc, self.handed, self.waiter = None, False, None
            try:
                os.unlink(self.path)
            except OSError:
                pass

    async def call(self, args, seat_id=None, secret=None):
        command = checked(args)
        if secret is not None:                           # only the manager passes this. The seat's own request can never carry it
            if command["action"] != "type":
                raise WindowRefused("only typing can use a booking value")
            command = {"action": "type", "ref": command["ref"], "secret": dict(secret)}
        async with self.lock:
            if self.handed and self.proc is not None:
                if command["action"] == "hand_over":
                    return {"handed_over": True}
                raise WindowRefused("the window was handed over. It stays locked to you until it is closed")
            if command["action"] != "hand_over" and not await self.clear():      # handing the window back is allowed at any time
                raise WindowRefused("not now: a game may be running on the PC, or the game check did not answer. Nothing was done")
            if self.proc is None:
                if self._left_over():
                    raise WindowRefused("a window from earlier is still open. It stays locked to you. It has to be closed before a new one can open")
                if seat_id is not None and seat_id in self._had_a_window():      # closing the window is how the person stops a run
                    raise WindowRefused("your window was closed, so this run has stopped. No other window can be opened for it. Do nothing more with the airline. "
                                        "Tell the owner what was done and what was not")
                if command["action"] != "open":
                    raise WindowRefused("no window is open. Use open first")
                await self._start(seat_id)
            if command["action"] == "your_turn":
                self.waiter = seat_id                    # before asking: a press can arrive ahead of the answer
            elif command["action"] == "hand_over":
                self.waiter = None                       # handed over: nothing wakes the seat to carry on
            answer = await self._ask(command)
            if command["action"] == "hand_over":
                self.handed = True
            return answer

    async def _start(self, seat_id=None):
        if self.display and not os.path.exists(self.display):
            raise WindowRefused("this machine has no screen for a window the person can see. The window runs only on the PC")
        env = {"HOME": os.path.expanduser("~"), "PATH": os.environ.get("PATH") or "/usr/bin:/bin", "LANG": "C.UTF-8", "DISPLAY": ":0"}
        had = self._had_a_window()                      # read first: if it cannot be read, nothing is started
        try:
            proc = await asyncio.create_subprocess_exec(*self.command(), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                        stderr=asyncio.subprocess.DEVNULL, env=env, start_new_session=True, limit=4 * 1024 * 1024)
        except OSError as e:
            raise WindowRefused(f"the window did not open: the window program could not be run ({type(e).__name__})") from None
        try:
            first = json.loads(await asyncio.wait_for(proc.stdout.readline(), READY_S) or b"{}")
        except (asyncio.TimeoutError, ValueError):
            first = {}
        if first.get("event") != "ready":
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            raise WindowRefused(f"the window did not open: {str(first.get('reason') or 'the program did not answer')[:300]}")
        self.proc, self.handed = proc, False
        store.atomic_write_json(self.path, {"pid": proc.pid, "started": _started(proc.pid)})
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
