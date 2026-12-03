"""ACP transport for Grok's shared native leader (length-prefixed local IPC)."""
import asyncio
import json
import struct
from .ws import WsClosed, MAX_FRAME

class LeaderClient:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self._lock = asyncio.Lock()

    @classmethod
    async def connect(cls, path, timeout=25, bypass=False, model=None):
        async with asyncio.timeout(timeout):
            reader, writer = await asyncio.open_unix_connection(path)
            client = cls(reader, writer)
            try:
                await client._send({"type": "register", "client_type": "devflow-agentd", "mode": "stdio", "capabilities": {
                    "yolo_mode": bypass, "default_model": model, "user_message_echo": True}})
                registered = False
                while True:
                    msg = await client._recv()
                    if msg.get("type") == "registered":
                        registered = True
                        if msg.get("ready", True):
                            return client
                    elif msg.get("type") == "leader_ready" and registered:
                        return client
                    elif msg.get("type") == "error":
                        raise ConnectionError("Grok's leader refused registration")
            except BaseException:
                client.close()
                raise

    async def _send(self, msg):
        body = json.dumps(msg).encode()
        if len(body) > MAX_FRAME:
            raise WsClosed("Grok IPC frame is too large")
        async with self._lock:
            self.writer.write(struct.pack('>I', len(body)) + body)
            await self.writer.drain()

    async def _recv(self):
        try:
            size = struct.unpack('>I', await self.reader.readexactly(4))[0]
            if size > MAX_FRAME:
                raise WsClosed("Grok IPC frame is too large")
            return json.loads(await self.reader.readexactly(size))
        except (asyncio.IncompleteReadError, ValueError, OSError) as e:
            raise WsClosed() from e

    async def send(self, text):
        await self._send({"type": "acp", "payload": text})

    async def recv(self):
        while True:
            msg = await self._recv()
            if msg.get("type") == "acp":
                return msg["payload"]
            if msg.get("type") in ("error", "shutdown", "shutting_down"):
                raise WsClosed("Grok's leader connection ended")

    def close(self):
        try:
            self.writer.close()
        except (OSError, RuntimeError):
            pass
