"""A live terminal of one seat for the Sessions window (phase 18, slice 18.1).

The window shows each seat as a browser terminal. This module holds the other end: a stream is a `tmux attach` of the seat's own session, run in a
pty of its own, with its output kept in a short buffer that a caller reads from an offset (long poll, so it works through DevFlow's one-call-at-a-time
route to a manager on either machine, no websocket and no new library).

Rules it keeps (Sessions-window.md "Rules it keeps"):
- A stream is bound at open to one seat and one mode. `view` is read-only: tmux itself drops every key, and this module refuses input as well.
  `control` takes keys. Taking control is a new stream, so it is a new, deliberate ask.
- A viewer never changes the agent's screen. The attach is `-f ignore-size,read-only` and the seat's session is `window-size manual`, so the
  fixed size the manager gave it (200x50) stays whatever the viewer is. (Found 10 Nov on tmux 3.6: ignore-size alone still shrank a headless session.)
- A stream nobody reads for IDLE_SECONDS is closed, and there are at most MAX_STREAMS, so a closed browser tab never leaves a tmux client behind.
"""
import asyncio
import base64
import fcntl
import os
import pty
import signal
import struct
import termios
import time

from .mask import Masker

COLS, ROWS = 200, 50              # the size tmuxhold gives every seat session
MAX_STREAMS = 12
MAX_PER_SEAT = 4
IDLE_SECONDS = 60                 # no read and no input for this long: the stream is closed
BUFFER_BYTES = 512 * 1024         # a reader further behind than this is told to start again
MAX_INPUT_BYTES = 64 * 1024
MAX_WAIT_MS = 25000
HOLD_IDLE_S = 0.4                 # the longest the end of a piece that may start a secret is held back when nothing follows


class TerminalRefused(Exception):
    pass


class Stream:
    def __init__(self, stream_id, seat_id, mode, proc, fd):
        self.id, self.seat_id, self.mode, self.proc, self.fd = stream_id, seat_id, mode, proc, fd
        self.buf = bytearray()
        self.masker = Masker(watching=(mode != "control"))        # nothing a person can read leaves this stream with a secret in it (mask.py)
        self.held_at = None
        self.base = 0                 # the absolute offset of buf[0]
        self.more = asyncio.Event()
        self.closed = False
        self.reason = None
        self.touched = time.monotonic()

    @property
    def end(self):
        return self.base + len(self.buf)


class Terminals:
    """`holder` is the tmux holder (socket name and binary), `ids` makes stream ids."""

    def __init__(self, holder, ids, now=time.monotonic):
        self.holder, self.ids, self.now = holder, ids, now
        self.streams = {}
        self.reaper = None

    # -- open / close -----------------------------------------------------------------------------------------------------------------------

    def _fix_size(self, session):
        """Keep the session's own size whatever attaches. `window-size manual` alone would JUMP a window that a person's terminal had sized (found live
        14 Nov: a seat at 116x95 became 200x50), so the window is resized to the size it has now, which also makes the size manual."""
        rc, out, _ = self.holder._t("display-message", "-p", "-t", session, "#{window_width} #{window_height}")
        parts = out.split()
        if rc == 0 and len(parts) == 2 and all(x.isdigit() for x in parts):
            self.holder._t("resize-window", "-t", session, "-x", parts[0], "-y", parts[1])
        self.holder._t("set-option", "-w", "-t", session, "window-size", "manual")

    async def open(self, seat_id, session, mode):
        if mode not in ("view", "control"):
            raise TerminalRefused("mode must be view or control")
        if len(self.streams) >= MAX_STREAMS:
            raise TerminalRefused("too many terminals are open; close one first")
        if sum(1 for s in self.streams.values() if s.seat_id == seat_id) >= MAX_PER_SEAT:
            raise TerminalRefused("this seat already has the most terminals open")
        if session not in self.holder.list():
            raise TerminalRefused("the seat's terminal is not running")
        self._fix_size(session)
        flags = "ignore-size" if mode == "control" else "ignore-size,read-only"
        master, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
            env = dict(os.environ, TERM="xterm-256color", LANG=os.environ.get("LANG") or "C.UTF-8")
            for k in ("TMUX", "TMUX_PANE"):
                env.pop(k, None)
            proc = await asyncio.create_subprocess_exec(
                self.holder.tmux, "-L", self.holder.socket, "attach-session", "-f", flags, "-t", "=" + session,
                stdin=slave, stdout=slave, stderr=slave, env=env, start_new_session=True)
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        os.set_blocking(master, False)
        st = Stream(self.ids(), seat_id, mode, proc, master)
        self.streams[st.id] = st
        loop = asyncio.get_running_loop()
        loop.add_reader(master, self._on_readable, st)
        asyncio.ensure_future(self._watch_exit(st))
        if self.reaper is None or self.reaper.done():
            self.reaper = asyncio.ensure_future(self._reap())
        return {"stream_id": st.id, "mode": mode, "cols": COLS, "rows": ROWS}

    def _on_readable(self, st):
        try:
            data = os.read(st.fd, 65536)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:                       # the other end is gone: tmux exited (the session ended, or a detach)
            self._finish(st, "the terminal ended")
            return
        self._take(st, st.masker.feed(data))
        st.held_at = self.now() if st.masker.held else None
        return

    def _take(self, st, data):
        if not data:
            return
        st.buf += data
        if len(st.buf) > BUFFER_BYTES:
            cut = len(st.buf) - BUFFER_BYTES
            del st.buf[:cut]
            st.base += cut
        st.more.set()

    async def _watch_exit(self, st):
        try:
            await st.proc.wait()
        finally:
            self._finish(st, st.reason or "the terminal ended")

    def _finish(self, st, reason):
        if st.closed:
            return
        self._take(st, st.masker.flush())
        st.closed, st.reason = True, reason
        try:
            asyncio.get_running_loop().remove_reader(st.fd)
        except (ValueError, RuntimeError):
            pass
        try:
            os.close(st.fd)
        except OSError:
            pass
        if st.proc.returncode is None:
            try:
                os.killpg(st.proc.pid, signal.SIGTERM)       # the attach client only: its own process group, never the seat's
            except (ProcessLookupError, PermissionError):
                pass
        st.more.set()

    async def close(self, stream_id, seat_id=None):
        st = self.streams.get(stream_id)
        if st is None:
            return {"closed": False}
        if seat_id is not None and st.seat_id != seat_id:
            raise TerminalRefused("that terminal belongs to another seat")
        self._finish(st, "closed")
        self.streams.pop(stream_id, None)
        return {"closed": True}

    async def close_all(self):
        for sid in list(self.streams):
            await self.close(sid)

    def close_seat(self, seat_id):
        for sid, st in list(self.streams.items()):
            if st.seat_id == seat_id:
                self._finish(st, "the seat ended")

    async def _reap(self):
        while self.streams:
            await asyncio.sleep(5)
            t = self.now()
            for sid, st in list(self.streams.items()):
                if st.closed and t - st.touched > 10:
                    self.streams.pop(sid, None)                   # a closed stream stays long enough for the reader to see why
                elif not st.closed and t - st.touched > IDLE_SECONDS:
                    self._finish(st, "nobody was reading it")

    # -- read / input -----------------------------------------------------------------------------------------------------------------------

    def _stream(self, stream_id, seat_id=None):
        st = self.streams.get(stream_id)
        if st is None:
            raise TerminalRefused("no such terminal (it may have timed out: open it again)")
        if seat_id is not None and st.seat_id != seat_id:
            raise TerminalRefused("that terminal belongs to another seat")
        return st

    async def read(self, stream_id, after, wait_ms=0, seat_id=None):
        st = self._stream(stream_id, seat_id)
        if not isinstance(after, int) or after < 0:
            raise TerminalRefused("after must be 0 or the next offset the last read gave")
        wait = max(0, min(int(wait_ms or 0), MAX_WAIT_MS)) / 1000.0
        st.touched = self.now()
        if after >= st.end and not st.closed and wait:
            st.more.clear()
            try:
                await asyncio.wait_for(st.more.wait(), wait)
            except asyncio.TimeoutError:
                pass
            st.touched = self.now()
        if st.masker.held and st.held_at is not None and self.now() - st.held_at >= HOLD_IDLE_S:       # nothing more came: what was held back is not the start of a value
            self._take(st, st.masker.flush())
            st.held_at = None
        if after < st.base:
            return {"data": "", "next": st.end, "reset": True, "closed": st.closed, "reason": st.reason}
        chunk = bytes(st.buf[after - st.base:])
        return {"data": base64.b64encode(chunk).decode("ascii"), "next": st.end, "reset": False, "closed": st.closed and after + len(chunk) >= st.end,
                "reason": st.reason if st.closed else None}

    async def write(self, stream_id, data_b64, seat_id=None):
        st = self._stream(stream_id, seat_id)
        if st.mode != "control":
            raise TerminalRefused("this terminal is view-only: take control first")
        if st.closed:
            raise TerminalRefused("the terminal has ended")
        try:
            data = base64.b64decode(str(data_b64 or ""), validate=True)
        except Exception:
            raise TerminalRefused("data must be base64")
        if not data or len(data) > MAX_INPUT_BYTES:
            raise TerminalRefused(f"send between 1 and {MAX_INPUT_BYTES} bytes")
        st.touched = self.now()
        try:
            os.write(st.fd, data)
        except (BlockingIOError, OSError):
            raise TerminalRefused("the terminal did not take the keys")
        return {"sent": len(data)}
