#!/usr/bin/env python3
"""A stand-in for `codex app-server --listen ws://127.0.0.1:PORT` for the manager's tests. Same JSON-RPC and the same notification order as the
real one (recorded on codex-cli 0.160.0, 9 Nov 2026). The prompt text chooses the behaviour: SLEEP keeps the turn open until it is interrupted,
LIMIT ends it with a usage-limit error, APPROVE asks for an approval first, RECALL answers with the first earlier prompt, anything else is answered."""
import asyncio
import json
import os
import sys
import time
import uuid

if sys.argv[1:] == ["--version"]:        # what the manager asks at seat start (R25+); a test sets FAKE_CODEX_VERSION to pretend the program was updated
    print(os.environ.get("FAKE_CODEX_VERSION", "codex-cli 0.160.0"))
    sys.exit(0)

sys.path.insert(0, __file__.rsplit("/agentd/", 1)[0])
from agentd.ws import WsServerConn, WsClosed  # noqa: E402

argv = sys.argv[1:]
port = int(argv[argv.index("--listen") + 1].rsplit(":", 1)[1]) if "--listen" in argv else 0
state = {"thread": None, "turn": None, "history": [], "sleeping": None, "approval": None}


async def serve(reader, writer):
    try:
        conn = await WsServerConn.accept(reader, writer)
    except (WsClosed, asyncio.IncompleteReadError, ConnectionError):
        return

    async def push(method, params):
        await conn.send(json.dumps({"method": method, "params": params}))

    async def turn(text, turn_id):
        t0 = time.time()
        item = lambda i, kind, **kw: dict({"type": kind, "id": i}, **kw)
        await push("thread/status/changed", {"threadId": state["thread"], "status": {"type": "active"}})
        await push("turn/started", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "inProgress", "items": []}})
        user = item("u-" + turn_id, "userMessage", content=[{"type": "text", "text": text, "text_elements": []}])
        await push("item/started", {"item": user, "threadId": state["thread"], "turnId": turn_id})
        await push("item/completed", {"item": user, "threadId": state["thread"], "turnId": turn_id})
        earlier = list(state["history"])
        state["history"].append(text)
        if "APPROVE" in text:
            fut = asyncio.get_running_loop().create_future()
            state["approval"] = fut
            await conn.send(json.dumps({"id": 9001, "method": "item/commandExecution/requestApproval", "params": {"threadId": state["thread"], "turnId": turn_id, "command": "rm -rf /tmp/x"}}))
            await fut
        if "SLEEP" in text:
            state["sleeping"] = asyncio.get_running_loop().create_future()
            await state["sleeping"]
            await push("turn/completed", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "interrupted", "items": [], "durationMs": 5}})
            state["turn"] = None
            return
        if "LIMIT" in text:
            await push("error", {"threadId": state["thread"], "turnId": turn_id, "willRetry": False, "error": {"message": "You have hit your usage limit.", "codexErrorInfo": "usageLimitExceeded", "resetsAt": int(time.time()) + 3600}})
            await push("turn/completed", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "failed", "items": [], "durationMs": 5, "error": {"message": "You have hit your usage limit.", "codexErrorInfo": "usageLimitExceeded"}}})
            state["turn"] = None
            return
        answer = "RECALLED " + (earlier[0] if earlier else "nothing") if "RECALL" in text else ("PARAMS " + json.dumps(state.get("params") or {}, sort_keys=True) if "PARAMS" in text else "ANSWER " + text)
        agent = item("m-" + turn_id, "agentMessage", text=answer, phase="final_answer")
        await push("item/started", {"item": agent, "threadId": state["thread"], "turnId": turn_id})
        await push("item/agentMessage/delta", {"itemId": agent["id"], "delta": answer, "threadId": state["thread"], "turnId": turn_id})
        await push("item/completed", {"item": agent, "threadId": state["thread"], "turnId": turn_id})
        await push("thread/tokenUsage/updated", {"threadId": state["thread"], "turnId": turn_id, "tokenUsage": {"total": {"totalTokens": 12}, "last": {"totalTokens": 12, "inputTokens": 9, "outputTokens": 3, "cachedInputTokens": 0}}})
        await push("thread/status/changed", {"threadId": state["thread"], "status": {"type": "idle"}})
        await push("turn/completed", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "completed", "items": [], "durationMs": int((time.time() - t0) * 1000)}})
        state["turn"] = None

    async def compaction(turn_id):
        await push("turn/started", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "inProgress", "items": []}})
        await asyncio.sleep(float(os.environ.get("FAKE_CODEX_COMPACT_S", "0.6")))
        await push("item/completed", {"item": {"type": "contextCompaction", "id": "cc-" + turn_id}, "threadId": state["thread"], "turnId": turn_id})
        await push("turn/completed", {"threadId": state["thread"], "turn": {"id": turn_id, "status": "completed", "items": [], "durationMs": 600}})
        state["turn"] = None

    try:
        while True:
            msg = json.loads(await conn.recv())
            method, rid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
            if method is None and rid == 9001:                      # the answer to our approval request
                if state["approval"] and not state["approval"].done():
                    state["approval"].set_result(msg.get("result"))
                continue
            if method == "initialize":
                await conn.send(json.dumps({"id": rid, "result": {"userAgent": "fake-codex/0.160.0", "codexHome": "/tmp/fake-codex", "platformFamily": "unix", "platformOs": "linux"}}))
            elif method == "thread/resume" and str(params.get("threadId") or "").startswith("ulid-"):         # an id that is not even a UUID, as the real program words it
                await conn.send(json.dumps({"id": rid, "error": {"code": -32600, "message": "invalid session id: invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-], found `u` at 1"}}))
            elif method == "thread/resume" and str(params.get("threadId") or "").startswith("made-up-"):     # a thread Codex never wrote
                await conn.send(json.dumps({"id": rid, "error": {"code": -32600, "message": "no rollout found for thread id " + params["threadId"]}}))
            elif method in ("thread/start", "thread/resume"):
                state["thread"] = params.get("threadId") or state["thread"] or str(uuid.uuid4())
                await conn.send(json.dumps({"id": rid, "result": {"thread": {"id": state["thread"], "sessionId": state["thread"], "environments": [{"cwd": params.get("cwd")}]}}}))
            elif method == "model/list":                         # the models this account can use (the real program answers per account)
                await conn.send(json.dumps({"id": rid, "result": {"data": [{"id": "gpt-x", "model": "gpt-x"}, {"id": "gpt-y", "model": "gpt-y-api"}], "nextCursor": None}}))
            elif method == "thread/inject_items":                  # raw Responses API items appended to the history, no turn
                for it in params.get("items") or []:
                    if it.get("type") == "message" and it.get("role") == "user":
                        state["history"].append("".join(c.get("text", "") for c in it.get("content") or []))
                state["injected"] = state.get("injected", 0) + len(params.get("items") or [])
                await conn.send(json.dumps({"id": rid, "result": {}}))
            elif method == "turn/start":
                state["turn"] = str(uuid.uuid4())
                await conn.send(json.dumps({"id": rid, "result": {"turn": {"id": state["turn"], "status": "inProgress", "items": []}}}))
                state["params"] = {k: params[k] for k in ("model", "effort") if k in params}
                asyncio.get_running_loop().create_task(turn(params["input"][0]["text"], state["turn"]))
            elif method == "thread/compact/start":              # native manual compaction. FAKE_CODEX_COMPACT: ok (default) | reject | unsupported
                mode = os.environ.get("FAKE_CODEX_COMPACT", "ok")
                state.setdefault("compacts", []).append(params)
                if mode == "unsupported":
                    await conn.send(json.dumps({"id": rid, "error": {"code": -32600, "message": "Invalid request: unknown variant `thread/compact/start`, expected one of `initialize`"}}))
                elif mode == "reject":
                    await conn.send(json.dumps({"id": rid, "error": {"code": -32603, "message": "compaction refused: sk-proj-ABCDEF0123456789abcdef0123 context is empty"}}))
                elif params.get("threadId") != state["thread"]:     # only the seat's own running thread is accepted
                    await conn.send(json.dumps({"id": rid, "error": {"code": -32600, "message": "thread not found: " + str(params.get("threadId"))}}))
                else:
                    state["turn"] = str(uuid.uuid4())
                    await conn.send(json.dumps({"id": rid, "result": {}}))
                    asyncio.get_running_loop().create_task(compaction(state["turn"]))
            elif method == "turn/steer":
                await conn.send(json.dumps({"id": rid, "result": {"turnId": state["turn"]}}))
                state["history"].append(params["input"][0]["text"])
            elif method == "turn/interrupt":
                await conn.send(json.dumps({"id": rid, "result": {}}))
                if state["sleeping"] and not state["sleeping"].done():
                    state["sleeping"].set_result(True)
            elif rid is not None:
                await conn.send(json.dumps({"id": rid, "error": {"code": -32601, "message": "unknown method " + str(method)}}))
    except (WsClosed, asyncio.IncompleteReadError, ConnectionError):
        pass


async def main():
    server = await asyncio.start_server(serve, "127.0.0.1", port, limit=64 * 1024 * 1024)
    print(f"codex app-server (WebSockets)\n  listening on: ws://127.0.0.1:{port}", flush=True)
    await server.serve_forever()

asyncio.run(main())
