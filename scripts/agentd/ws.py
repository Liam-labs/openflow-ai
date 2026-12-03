"""A small WebSocket (RFC 6455) client and server side, standard library only. The client is what the Codex adapter uses to talk to
`codex app-server --listen ws://127.0.0.1:PORT`; the server side exists for the test double. Text frames only, no extensions."""
import asyncio
import base64
import hashlib
import os
import struct

_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_FRAME = 512 * 1024 * 1024


class WsClosed(Exception):
    pass


def _accept(key):
    return base64.b64encode(hashlib.sha1((key + _GUID).encode()).digest()).decode()


def _encode(text, mask):
    data = text.encode() if isinstance(text, str) else text
    n = len(data)
    head = bytes([0x81])
    flag = 0x80 if mask else 0
    if n < 126:
        head += bytes([flag | n])
    elif n < 65536:
        head += bytes([flag | 126]) + struct.pack(">H", n)
    else:
        head += bytes([flag | 127]) + struct.pack(">Q", n)
    if not mask:
        return head + data
    m = os.urandom(4)
    return head + m + bytes(b ^ m[i % 4] for i, b in enumerate(data))


async def _read_frame(reader, writer, masked_reply):
    """One complete message (text), or raises WsClosed. Answers pings, ignores pongs, joins fragments."""
    parts = []
    while True:
        try:
            b1, b2 = await reader.readexactly(2)
        except (asyncio.IncompleteReadError, ConnectionError):
            raise WsClosed()
        op, fin, ln = b1 & 0x0F, bool(b1 & 0x80), b2 & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", await reader.readexactly(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", await reader.readexactly(8))[0]
        if ln > MAX_FRAME:
            raise WsClosed(f"WebSocket frame {ln} bytes exceeds limit {MAX_FRAME}")
        key = await reader.readexactly(4) if b2 & 0x80 else None
        payload = await reader.readexactly(ln)
        if key:
            payload = bytes(b ^ key[i % 4] for i, b in enumerate(payload))
        if op == 0x8:
            raise WsClosed()
        if op == 0x9:                                            # ping: answer with the same payload
            writer.write(bytes([0x8A, len(payload)]) + payload if not masked_reply else bytes([0x8A, 0x80 | len(payload)]) + b"\0\0\0\0" + payload)
            continue
        if op == 0xA:
            continue
        parts.append(payload)
        if fin:
            return b"".join(parts).decode(errors="replace")


class WsClient:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self._lock = asyncio.Lock()

    @classmethod
    async def connect(cls, host, port, path="/", timeout=5.0):
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port, limit=MAX_FRAME), timeout)
        key = base64.b64encode(os.urandom(16)).decode()
        writer.write((f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                      f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
        text = head.decode(errors="replace")
        if " 101 " not in text.split("\r\n", 1)[0] or _accept(key).lower() not in text.lower():
            writer.close()
            raise WsClosed()
        return cls(reader, writer)

    async def send(self, text):
        async with self._lock:
            self.writer.write(_encode(text, mask=True))
            await self.writer.drain()

    async def recv(self):
        return await _read_frame(self.reader, self.writer, masked_reply=True)

    def close(self):
        try:
            self.writer.write(bytes([0x88, 0x80]) + b"\0\0\0\0")
            self.writer.close()
        except (OSError, RuntimeError):
            pass


class WsServerConn:
    """The server side of one accepted connection (for the test double)."""

    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self._lock = asyncio.Lock()

    @classmethod
    async def accept(cls, reader, writer):
        head = (await reader.readuntil(b"\r\n\r\n")).decode(errors="replace")
        path = (head.split("\r\n", 1)[0].split(" ") + ["", "/"])[1]
        key = next((l.split(":", 1)[1].strip() for l in head.split("\r\n") if l.lower().startswith("sec-websocket-key")), None)
        if not key:
            writer.close()
            raise WsClosed()
        writer.write(("HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: websocket\r\nsec-websocket-accept: %s\r\n\r\n" % _accept(key)).encode())
        await writer.drain()
        conn = cls(reader, writer)
        conn.path = path
        return conn

    async def send(self, text):
        async with self._lock:
            self.writer.write(_encode(text, mask=False))
            await self.writer.drain()

    async def recv(self):
        return await _read_frame(self.reader, self.writer, masked_reply=False)

    def close(self):
        try:
            self.writer.close()
        except (OSError, RuntimeError):
            pass
