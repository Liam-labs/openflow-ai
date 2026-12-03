#!/usr/bin/env python3
"""A stand-in for `grok agent serve --bind 127.0.0.1:PORT` for the manager's tests. Same ACP messages and update order as the real one (recorded on
grok 1.0.46, 9 Nov 2026). The secret comes from GROK_AGENT_SECRET and must be in the address. The prompt text chooses the behaviour: SLEEP keeps the
turn open until `session/cancel`, BADKEY fails the prompt like a wrong API key, TOOL runs one command first, RECALL answers with the first earlier prompt,
anything else is answered. Without XAI_API_KEY in its environment only `grok.com` is offered (as the real one does)."""
import asyncio
import json
import os
import sys
import time
import uuid

sys.path.insert(0, __file__.rsplit("/agentd/", 1)[0])
from agentd.ws import WsServerConn, WsClosed  # noqa: E402

argv = sys.argv[1:]
bind = argv[argv.index("--bind") + 1] if "--bind" in argv else "127.0.0.1:2419"
host, port = bind.rsplit(":", 1)
secret = os.environ.get("GROK_AGENT_SECRET", "")
state = {"sessions": {}, "sleeping": None}


async def serve(reader, writer):
    try:
        conn = await WsServerConn.accept(reader, writer)
    except (WsClosed, asyncio.IncompleteReadError, ConnectionError):
        return
    if f"server-key={secret}" not in getattr(conn, "path", ""):
        conn.close()
        return
    authed = {"ok": False}

    async def push(method, params):
        await conn.send(json.dumps({"jsonrpc": "2.0", "method": method, "params": params}))

    async def prompt(rid, sid, text):
        hist = state["sessions"][sid]
        earlier = list(hist)
        hist.append(text)
        pid = str(uuid.uuid4())
        t0 = time.time()
        if "BADKEY" in text:
            await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "API error (status 400 Bad Request): invalid-argument: Incorrect API key provided"}}))
            return
        await push("_x.ai/queue/changed", {"sessionId": sid, "entries": [], "runningPromptId": pid, "runningText": text, "runningKind": "prompt"})
        if "SLEEP" in text:
            state["sleeping"] = asyncio.get_running_loop().create_future()
            await state["sleeping"]
            await push("_x.ai/session_notification", {"sessionId": sid, "update": {"sessionUpdate": "turn_completed", "prompt_id": pid, "stop_reason": "cancelled", "usage": {}}})
            await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "cancelled"}}))
            return
        if "TOOL" in text:
            cid = "call-" + pid[:8]
            await push("session/update", {"sessionId": sid, "update": {"sessionUpdate": "tool_call", "toolCallId": cid, "title": "run_terminal_command", "rawInput": {"command": "echo HELLO42"},
                                                                       "_meta": {"x.ai/tool": {"name": "run_terminal_command", "kind": "execute"}}}})
            await push("session/update", {"sessionId": sid, "update": {"sessionUpdate": "tool_call_update", "toolCallId": cid, "status": "completed", "content": [{"type": "content", "content": {"type": "text", "text": "HELLO42\n"}}],
                                                                       "rawOutput": {"type": "Bash", "exit_code": 0, "output_for_prompt": "exit: 0\nHELLO42\n"}}})
        answer = "RECALLED " + (earlier[0] if earlier else "nothing") if "RECALL" in text else ("OPTS " + json.dumps(state.get("opts") or {}, sort_keys=True) if "PARAMS" in text else "ANSWER " + text)
        half = len(answer) // 2
        for part in (answer[:half], answer[half:]):
            await push("session/update", {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": part}}})
        await push("_x.ai/session_notification", {"sessionId": sid, "update": {"sessionUpdate": "turn_completed", "prompt_id": pid, "stop_reason": "end_turn",
                                                                                "usage": {"inputTokens": 9, "outputTokens": 3, "cachedReadTokens": 0, "apiDurationMs": int((time.time() - t0) * 1000)}}})
        await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}}))

    try:
        while True:
            msg = json.loads(await conn.recv())
            method, rid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
            reply = lambda result: conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "result": result}))
            if method == "initialize":
                # FAKE_GROK_ONLY_GROK_COM=1 behaves like grok 1.0.77: only "grok.com" is offered, yet "xai.api_key" is accepted when the key is set
                methods = ([{"id": "xai.api_key", "name": "API key"}] if os.environ.get("XAI_API_KEY") and not os.environ.get("FAKE_GROK_ONLY_GROK_COM") else []) + [{"id": "grok.com", "name": "Grok"}]
                await reply({"protocolVersion": 1, "agentCapabilities": {"loadSession": True}, "authMethods": methods})
            elif method == "authenticate":
                if params.get("methodId") == "grok.com" and ((not os.environ.get("XAI_API_KEY") and not os.environ.get("FAKE_GROK_SIGNED_IN")) or os.environ.get("FAKE_GROK_ONLY_GROK_COM")):
                    continue                                                       # the real one hangs with no stored login (and, in 1.0.77, for the grok.com method)
                if params.get("methodId") == "xai.api_key" and not os.environ.get("XAI_API_KEY"):
                    await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "no API key"}}))
                    continue
                authed["ok"] = True
                await reply({})
            elif method in ("session/new", "session/load"):
                if not authed["ok"]:
                    await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "Authentication required", "data": "no auth method id provided"}}))
                    continue
                sid = params.get("sessionId") or str(uuid.uuid4())
                if method == "session/load" and str(sid).startswith("unknown-"):          # what the real Grok says for a session it has no file for
                    await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32603, "message": "Path not found.", "data": {"detail": "No such file or directory (os error 2)", "code": "FS_NOT_FOUND"}}}))
                    continue
                state["sessions"].setdefault(sid, [])
                if method == "session/load":                                       # the real one replays its history while it loads
                    for old in state["sessions"][sid]:
                        await push("session/update", {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "REPLAY " + old}}})
                    await reply({})
                else:
                    await reply({"sessionId": sid, "models": {"currentModelId": "grok-4.6"}})
            elif method == "session/prompt":
                asyncio.get_running_loop().create_task(prompt(rid, params["sessionId"], params["prompt"][0]["text"]))
            elif method == "session/set_config_option":
                opts = state.setdefault("opts", {"model": "grok-4.6", "reasoning_effort": "high"})
                allowed = {"model": ("grok-4.6", "grok-4.5"), "reasoning_effort": ("low", "medium", "high", "xhigh")}
                if params.get("configId") in allowed and params.get("value") in allowed[params["configId"]]:
                    opts[params["configId"]] = params["value"]
                await reply({"configOptions": [{"id": k, "currentValue": v, "options": [{"value": x} for x in allowed[k]]} for k, v in opts.items()]})
            elif method == "session/cancel":
                if state["sleeping"] and not state["sleeping"].done():
                    state["sleeping"].set_result(True)
            elif rid is not None:
                await conn.send(json.dumps({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "unknown method " + str(method)}}))
    except (WsClosed, asyncio.IncompleteReadError, ConnectionError):
        pass


async def main():
    server = await asyncio.start_server(serve, host, int(port), limit=64 * 1024 * 1024)
    print(f"Grok agent server (fake)\n   WebSocket URL: ws://{host}:{port}/ws?server-key=<secret>", flush=True)
    await server.serve_forever()

asyncio.run(main())
