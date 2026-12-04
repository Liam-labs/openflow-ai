"""The peer link between the managers on two machines (contract section 5, Client: "a client talks only to the manager on its own machine,
which forwards to its peers").

Direction: the PC manager DIALS the server manager over Tailscale and holds one connection. The server never dials the PC (the server has no
key to the PC, by design). Both sides then send requests and events over that one connection, with the same NDJSON as everywhere else:
  request  {"id", "method", "params"}      answer {"id", "ok", "result" | "error": {"reason"}}      event {"event": {...}}
The listener binds to the Tailscale address only, and a shared peer token is checked as well.

Config: `<state dir>/peers.json`
  server:  {"name": "server",  "listen": "192.0.2.10:7090", "token_file": "peer-token"}
  desktop: {"name": "desktop", "token_file": "peer-token", "peers": [{"name": "server", "address": "192.0.2.10:7090"}]}
`token_file` is relative to the state dir (mode 0600, the same value on both machines)."""
import asyncio
import itertools
import json
import os

from . import store


PEER_LINE_LIMIT = 8 * 1024 * 1024   # one frame is one line: a chunk of a conversation (base64) is far over the 64 KB default


class PeerError(Exception):
    pass


def load_config(directory):
    cfg = store.read_json(os.path.join(directory, "peers.json"), None)
    if not isinstance(cfg, dict):
        return None
    try:
        with open(os.path.join(directory, cfg.get("token_file") or "peer-token")) as f:
            token = f.read().strip()
    except OSError:
        return None                                    # no token, no link: never an open listener
    if not token or not cfg.get("name"):
        return None
    peers = [p for p in cfg.get("peers") or [] if isinstance(p, dict) and p.get("name") and ":" in str(p.get("address", ""))]
    listen = cfg.get("listen") if ":" in str(cfg.get("listen", "")) else None
    pm = [m for m in cfg.get("path_map") or [] if isinstance(m, dict) and isinstance(m.get("here"), str) and isinstance(m.get("there"), str)]
    return {"name": str(cfg["name"]), "listen": listen, "token": token, "peers": peers, "path_map": pm}


def split_address(address):
    host, _, port = str(address).rpartition(":")
    return host, int(port)


class PeerSession:
    """One live connection to the other manager. `handler(method, params)` answers the other side's requests, `on_event(ev)` takes its events."""

    def __init__(self, name, reader, writer, handler, on_event, on_close=None):
        self.name, self.reader, self.writer = name, reader, writer
        self.handler, self.on_event, self.on_close = handler, on_event, on_close
        self.pending, self.ids, self.closed = {}, itertools.count(1), False
        self._lock = asyncio.Lock()

    async def send(self, obj):
        async with self._lock:
            self.writer.write((json.dumps(obj, separators=(",", ":")) + "\n").encode())
            await self.writer.drain()

    async def call(self, method, params=None, timeout=8.0):
        """Ask the other manager. A dead link is a PeerError at once. The caller may repeat a call that carries an id."""
        if self.closed:
            raise PeerError("the link to the other machine is down")
        rid = f"c{next(self.ids)}"
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = fut
        try:
            await self.send({"id": rid, "method": method, "params": params or {}})
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            raise PeerError("the other machine's manager did not answer in time")
        except (OSError, ConnectionError) as e:
            raise PeerError(f"the link to the other machine broke ({type(e).__name__})")
        finally:
            self.pending.pop(rid, None)

    async def run(self):
        """Read until the connection ends. Requests are answered in their own tasks so a slow one never blocks the stream."""
        try:
            while True:
                line = await self.reader.readline()
                if not line:
                    break
                try:
                    frame = json.loads(line)
                except ValueError:
                    continue
                if "event" in frame:
                    await self.on_event(frame["event"])
                elif "method" in frame:
                    asyncio.get_running_loop().create_task(self._answer(frame))
                elif frame.get("id") in self.pending:
                    fut = self.pending[frame["id"]]
                    if not fut.done():
                        if frame.get("ok"):
                            fut.set_result(frame.get("result") or {})
                        else:
                            fut.set_exception(PeerError((frame.get("error") or {}).get("reason") or "refused"))
        except (OSError, ConnectionError, asyncio.IncompleteReadError, ValueError):     # ValueError: a line over the limit
            pass
        finally:
            self.closed = True
            for fut in list(self.pending.values()):
                if not fut.done():
                    fut.set_exception(PeerError("the link to the other machine went down"))
            try:
                self.writer.close()
            except OSError:
                pass
            if self.on_close:
                self.on_close(self)

    async def _answer(self, frame):
        try:
            result = await self.handler(frame.get("method"), frame.get("params") or {})
            await self.send({"id": frame.get("id"), "ok": True, "result": result})
        except Exception as e:                                         # a refusal or a bug is an answer, never a dropped link
            reason = str(e) if e.__class__.__name__ == "Refused" else "the other manager hit an internal error"
            try:
                await self.send({"id": frame.get("id"), "ok": False, "error": {"reason": reason}})
            except (OSError, ConnectionError):
                pass

    async def push_event(self, ev):
        if not self.closed:
            await self.send({"event": ev})

    def close(self):
        self.closed = True
        try:
            self.writer.close()
        except OSError:
            pass


async def dial(address, token, me, timeout=5.0):
    """Connect and say hello. Returns (reader, writer) for a PeerSession, or raises PeerError."""
    try:
        host, port = split_address(address)
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port, limit=PEER_LINE_LIMIT), timeout)
        writer.write((json.dumps({"id": "h", "method": "hello", "params": {"peer": me, "token": token}}) + "\n").encode())
        await writer.drain()
        resp = json.loads(await asyncio.wait_for(reader.readline(), timeout))
    except (OSError, asyncio.TimeoutError, ValueError) as e:
        raise PeerError(f"could not reach the other machine's manager ({type(e).__name__})")
    if not resp.get("ok"):
        writer.close()
        raise PeerError((resp.get("error") or {}).get("reason") or "the other manager refused the connection")
    return reader, writer, resp.get("result") or {}
