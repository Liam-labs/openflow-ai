#!/usr/bin/env python3
"""Keeps a program that speaks JSON lines on stdin and stdout (an ACP server such as `agy acp`) alive in the manager's terminal holder and
offers it on a loopback WebSocket, so the manager can connect, go away and connect again without ending the program. One client at a time (a new connection replaces the old one).
Usage: stdio_bridge.py --port N -- PROGRAM ARGS...   (the secret is read from the environment variable AGENTD_BRIDGE_SECRET)
The address must carry `?server-key=SECRET`. Output produced while nobody is connected is kept (the newest 2000 lines) and handed over first."""
import asyncio
import json
import os
import sys
from collections import deque

sys.path.insert(0, __file__.rsplit("/agentd/", 1)[0])
from agentd.ws import WsServerConn, WsClosed  # noqa: E402


async def main():
    argv = sys.argv[1:]
    port = int(argv[argv.index("--port") + 1])
    cmd = argv[argv.index("--") + 1:]
    secret = os.environ.pop("AGENTD_BRIDGE_SECRET", "")
    if not secret or not cmd:
        print("stdio_bridge: a secret and a program are required", file=sys.stderr)
        sys.exit(2)
    child = await asyncio.create_subprocess_exec(*cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, limit=64 * 1024 * 1024)
    kept, client = deque(maxlen=2000), {"conn": None}
    prompts = {}  # survives agentd restarts along with the ACP process
    pending_text = {}  # sessionId -> list[str] of unflushed agent_message_chunk text for the current assistant block
    pending_bytes = {}  # sessionId -> int byte/char budget cap (2 MiB)
    MAX_PENDING_CHARS = 2 * 1024 * 1024

    def _clear_pending(sid):
        if sid:
            pending_text.pop(sid, None)
            pending_bytes.pop(sid, None)

    def _track_update(response):
        if response.get("method") != "session/update":
            return
        params = response.get("params") or {}
        sid = params.get("sessionId")
        up = params.get("update") or {}
        if not sid or not isinstance(up, dict):
            return
        kind = up.get("sessionUpdate")
        if kind == "tool_call":
            # Translator flushes assistant text on tool_call, so prior text is already committed to transcript.
            _clear_pending(sid)
        elif kind == "agent_message_chunk":
            c = up.get("content") or {}
            piece = c.get("text") if isinstance(c, dict) and c.get("type") == "text" else ""
            if piece:
                used = pending_bytes.get(sid, 0)
                if used < MAX_PENDING_CHARS:
                    take = piece[: MAX_PENDING_CHARS - used]
                    pending_text.setdefault(sid, []).append(take)
                    pending_bytes[sid] = used + len(take)

    async def publish(text):
        conn = client["conn"]
        if conn is None:
            kept.append(text)
            return
        try:
            await conn.send(text)
        except (OSError, WsClosed, ConnectionError):
            client["conn"] = None
            kept.append(text)

    async def pump_out():
        while True:
            line = await child.stdout.readline()
            if not line:
                break
            text = line.decode("utf-8", "replace").rstrip("\n")
            try:
                response = json.loads(text)
            except ValueError:
                response = {}
            if not isinstance(response, dict):
                response = {}
            _track_update(response)
            session = prompts.pop(response.get("id"), None) if ("result" in response or "error" in response) and not response.get("method") else None
            await publish(text)
            if session:
                full_text = "".join(pending_text.pop(session, []))
                pending_bytes.pop(session, None)
                await publish(json.dumps({"jsonrpc": "2.0", "method": "_devflow/prompt_ended", "params": {
                    "sessionId": session, "requestId": response["id"], "result": response.get("result"),
                    "error": response.get("error"), "turnText": full_text}}))
        code = child.returncode
        os._exit(128 - code if code is not None and code < 0 else code or 0)  # preserve a signal for the holder's crash receipt

    async def serve(reader, writer):
        try:
            conn = await WsServerConn.accept(reader, writer)
        except (WsClosed, asyncio.IncompleteReadError, ConnectionError):
            return
        if f"server-key={secret}" not in getattr(conn, "path", ""):
            conn.close()
            return
        if client["conn"] is not None:          # the newest client wins: a manager that restarted must not be locked out by its dead predecessor's socket
            client["conn"].close()
        client["conn"] = conn
        try:
            while kept:
                await conn.send(kept.popleft())
            while True:
                msg = await conn.recv()
                try:
                    request = json.loads(msg)
                except ValueError:
                    request = {}
                if not isinstance(request, dict):
                    request = {}
                if request.get("method") == "_devflow/session_state":
                    session = (request.get("params") or {}).get("sessionId")
                    await conn.send(json.dumps({"jsonrpc": "2.0", "id": request.get("id"), "result": {
                        "protocol": 1,
                        "activePromptIds": [rid for rid, sid in prompts.items() if sid == session],
                        "turnText": "".join(pending_text.get(session, [])),
                    }}))
                    continue
                if request.get("method") == "session/prompt" and request.get("id") is not None:
                    sid = (request.get("params") or {}).get("sessionId")
                    if sid and sid not in prompts.values():
                        _clear_pending(sid)
                    prompts[request["id"]] = sid
                child.stdin.write(msg.encode() + b"\n")
                await child.stdin.drain()
        except (WsClosed, asyncio.IncompleteReadError, ConnectionError, OSError):
            pass
        finally:
            if client["conn"] is conn:
                client["conn"] = None
            conn.close()

    server = await asyncio.start_server(serve, "127.0.0.1", port, limit=64 * 1024 * 1024)
    await asyncio.gather(pump_out(), server.serve_forever())

asyncio.run(main())
