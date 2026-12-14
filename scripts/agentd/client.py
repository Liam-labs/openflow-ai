"""Small blocking client for the manager's socket (used by the CLI and the tests)."""
import json
import socket
import time

from . import PROTOCOL


READ_ONLY = frozenset(("seat.list", "who", "job.get", "job.list", "seat.screen", "seat.tools", "tool.stats", "usage.stats", "usage.quota", "usage.google", "peer.status", "seat.terminal_read"))


class Pending(RuntimeError):
    """The manager did not run the call because it is starting or stopping (be637f69). Nothing happened, so asking again runs it once."""


class Client:
    def __init__(self, sock_path, token, client_id=None, wait_ready=0.0, timeout=None):
        """`wait_ready` seconds: a manager that is restarting has no socket for a moment (or refuses a connection); wait for it, then say hello. 0 = fail at once, as before."""
        self.sock_path, self.token, self.client_id, self.wait_ready, self.timeout, self.n = sock_path, token, client_id, wait_ready, timeout, 0
        self._connect(time.monotonic() + max(0.0, wait_ready))

    def _connect(self, deadline):
        while True:
            self.s = socket.socket(socket.AF_UNIX)
            try:
                self.s.connect(self.sock_path)
            except (FileNotFoundError, ConnectionRefusedError):
                self.s.close()
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.25)
                continue
            if self.timeout:
                self.s.settimeout(self.timeout)
            self.f = self.s.makefile("rb")                         # buffered: unbuffered, readline asks the kernel for one byte at a time, and the PC's 1.8 MB seat list took 2.6 s
            saved, self.wait_ready = self.wait_ready, 0.0      # the hello itself is never held here: it is answered at once
            try:
                self.hello = self.call("hello", dict({"protocol": PROTOCOL, "token": self.token}, **({"client_id": self.client_id} if self.client_id else {})))
                return
            except (ValueError, ConnectionError):                  # a manager that was already stopping closed the connection without answering (a hello runs nothing): try the next one
                self.s.close()
                if time.monotonic() >= deadline:
                    raise ConnectionError("the manager closed the connection")
                time.sleep(0.25)
            finally:
                self.wait_ready = saved

    def _send(self, obj):
        self.s.sendall((json.dumps(obj) + "\n").encode())          # not self.f.write: an unbuffered socket file writes only what the socket takes at once, so a big request lost its tail

    def call(self, method, params=None):
        """One call. A "pending" answer (the manager is starting or restarting, it ran nothing) is asked again until `wait_ready` runs out, then raised as Pending."""
        deadline = time.monotonic() + max(0.0, getattr(self, "wait_ready", 0.0))
        while True:
            self.n += 1
            try:
                self._send({"id": str(self.n), "method": method, "params": params or {}})
                sent = True
            except (BrokenPipeError, ConnectionError):
                sent = False                # the manager had closed this connection before the request left: nothing was delivered
            try:
                if not sent:
                    raise EOFError
                while True:
                    line = self.f.readline()
                    if not line:
                        raise EOFError
                    resp = json.loads(line)
                    if "event" not in resp:
                        break
            except (EOFError, ConnectionError, ValueError):
                # The connection ended. When the request never left, or the call only reads, asking again on the next connection is safe (it cannot run twice). A call that
                # changes something and may have reached the manager is NOT repeated here: the caller is told, in a ConnectionError, that it may have run.
                if getattr(self, "wait_ready", 0.0) and time.monotonic() < deadline and (not sent or method in READ_ONLY):
                    try:
                        self.s.close()
                        self._connect(deadline)
                    except (OSError, ConnectionError):
                        raise Pending("the manager is restarting")
                    continue
                raise ConnectionError(("the manager closed the connection; " if sent else "") + ("the call may have run" if sent and method not in READ_ONLY else "the call did not run"))
            if resp.get("ok"):
                return resp["result"]
            err = resp.get("error", {})
            if err.get("pending"):
                if time.monotonic() < deadline:
                    time.sleep(min(err.get("retry_ms", 500) / 1000.0, 2.0))
                    try:                      # a stopping manager closes the connection after it answers: ask the next one on a new connection
                        self.s.close()
                        self._connect(deadline)
                    except (FileNotFoundError, ConnectionRefusedError, OSError):
                        raise Pending(err.get("reason", "the manager is restarting"))
                    continue
                raise Pending(err.get("reason", "the manager is restarting"))
            raise RuntimeError(err.get("reason", "refused"))

    def subscribe(self, **params):
        """Generator of events. Use a dedicated connection."""
        self.n += 1
        self._send({"id": str(self.n), "method": "events.subscribe", "params": params})
        ack = json.loads(self.f.readline())
        if not ack.get("ok"):
            raise RuntimeError(ack.get("error", {}).get("reason", "refused"))
        for line in self.f:
            yield json.loads(line)["event"]

    def close(self):
        self.s.close()
