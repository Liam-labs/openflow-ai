"""Tests for agentd.ws RFC 6455 client/server framing and MAX_FRAME limits (ENGI-GLDHK-0074)."""
import asyncio
import struct
import unittest
from unittest import mock

from agentd import ws


class _MemoryWriter:
    def __init__(self):
        self.data = bytearray()

    def write(self, chunk):
        self.data.extend(chunk)

    async def drain(self):
        return None


class WebSocketTest(unittest.TestCase):
    def test_max_frame_is_512_mib(self):
        self.assertEqual(ws.MAX_FRAME, 512 * 1024 * 1024)

    def test_client_server_roundtrip_short_medium_and_64bit_lengths(self):
        async def scenario():
            received_on_server = []
            server_paths = []

            async def handle(reader, writer):
                conn = await ws.WsServerConn.accept(reader, writer)
                server_paths.append(conn.path)
                try:
                    for _ in range(3):
                        msg = await conn.recv()
                        received_on_server.append(msg)
                        await conn.send(f"echo:{len(msg)}:{msg[:16]}")
                finally:
                    conn.close()

            server = await asyncio.start_server(handle, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            try:
                client = await ws.WsClient.connect("127.0.0.1", port, path="/ws?token=abc", timeout=2.0)
                try:
                    for payload in ("hello", "m" * 300, "L" * 70_000):
                        await client.send(payload)
                        reply = await client.recv()
                        self.assertEqual(reply, f"echo:{len(payload)}:{payload[:16]}")
                finally:
                    client.close()
            finally:
                server.close()
                await server.wait_closed()

            self.assertEqual(server_paths, ["/ws?token=abc"])
            self.assertEqual([len(m) for m in received_on_server], [5, 300, 70_000])

        asyncio.run(scenario())

    def test_fragmented_frames_ping_pong_and_close(self):
        async def scenario():
            reader = asyncio.StreamReader()
            writer = _MemoryWriter()
            reader.feed_data(bytes([0x01, 5]) + b"hello")          # text frame, FIN=0
            reader.feed_data(bytes([0x89, 2]) + b"ok")             # interleaved ping
            reader.feed_data(bytes([0x8A, 2]) + b"no")             # pong (ignored)
            reader.feed_data(bytes([0x80, 0x80 | 6]) + b"\x00\x00\x00\x00 world")  # masked final continuation (FIN=1)
            reader.feed_data(bytes([0x88, 0]))                     # close frame
            reader.feed_eof()

            msg = await ws._read_frame(reader, writer, masked_reply=True)
            self.assertEqual(msg, "hello world")
            self.assertEqual(bytes(writer.data), bytes([0x8A, 0x82]) + b"\0\0\0\0ok")
            with self.assertRaises(ws.WsClosed):
                await ws._read_frame(reader, writer, masked_reply=True)

        asyncio.run(scenario())

    def test_max_frame_512_mib_boundary_in_read_frame(self):
        async def scenario():
            # Exactly MAX_FRAME passes the limit check and proceeds to read payload.
            reader_exact = asyncio.StreamReader()
            reader_exact.feed_data(bytes([0x81, 127]) + struct.pack(">Q", ws.MAX_FRAME))
            reader_exact.feed_eof()
            with self.assertRaises(asyncio.IncompleteReadError) as exact_ctx:
                await ws._read_frame(reader_exact, _MemoryWriter(), masked_reply=False)
            self.assertEqual(exact_ctx.exception.expected, ws.MAX_FRAME)

            # MAX_FRAME + 1 is rejected immediately with a diagnostic limit message.
            over = ws.MAX_FRAME + 1
            reader_over = asyncio.StreamReader()
            reader_over.feed_data(bytes([0x81, 127]) + struct.pack(">Q", over))
            reader_over.feed_eof()
            with self.assertRaises(ws.WsClosed) as over_ctx:
                await ws._read_frame(reader_over, _MemoryWriter(), masked_reply=False)
            self.assertEqual(str(over_ctx.exception), f"WebSocket frame {over} bytes exceeds limit {ws.MAX_FRAME}")

        asyncio.run(scenario())

    def test_max_frame_boundary_roundtrip_with_patched_limit(self):
        async def scenario():
            with mock.patch.object(ws, "MAX_FRAME", 128):
                ok_reader = asyncio.StreamReader()
                ok_reader.feed_data(ws._encode("a" * 128, mask=True))
                ok_reader.feed_eof()
                self.assertEqual(await ws._read_frame(ok_reader, _MemoryWriter(), masked_reply=False), "a" * 128)

                bad_reader = asyncio.StreamReader()
                bad_reader.feed_data(ws._encode("b" * 129, mask=True))
                bad_reader.feed_eof()
                with self.assertRaises(ws.WsClosed) as ctx:
                    await ws._read_frame(bad_reader, _MemoryWriter(), masked_reply=False)
                self.assertEqual(str(ctx.exception), "WebSocket frame 129 bytes exceeds limit 128")

        asyncio.run(scenario())

    def test_client_connect_uses_max_frame_stream_limit(self):
        async def scenario():
            async def handle(reader, writer):
                conn = await ws.WsServerConn.accept(reader, writer)
                conn.close()

            server = await asyncio.start_server(handle, "127.0.0.1", 0)
            port = server.sockets[0].getsockname()[1]
            real_open = asyncio.open_connection
            seen_limits = []

            async def spy_open(*args, **kwargs):
                seen_limits.append(kwargs.get("limit"))
                return await real_open(*args, **kwargs)

            try:
                with mock.patch("agentd.ws.asyncio.open_connection", side_effect=spy_open):
                    client = await ws.WsClient.connect("127.0.0.1", port, timeout=2.0)
                    client.close()
            finally:
                server.close()
                await server.wait_closed()

            self.assertEqual(seen_limits, [ws.MAX_FRAME])

        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
