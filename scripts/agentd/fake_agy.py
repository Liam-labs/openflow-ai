#!/usr/bin/env python3
"""A stand-in for `agy acp` (ACP over stdio) for the manager's tests. Same messages as the real one (recorded on agy 1.5.3, 9 Nov 2026): no
authenticate step, the user's text is echoed as user_message_chunk, a turn ends only with the prompt's stopReason, and a quota failure arrives as
ordinary agent text. QUOTA in the prompt gives that text (QUOTASPLIT gives it in three chunks), SLEEP waits for session/cancel, TOOL runs a command first,
RECALL answers with the first earlier prompt. STREAM answers in six chunks 0.15 s apart, STREAMSLOW sends one chunk each 0.2 s until it is cancelled, PERM <name> <kind>
asks the client for permission to call that tool and answers with what it said, MCP answers with the servers the session was opened with, ARGV with the program's
own arguments."""
import json
import os
import sys
import threading
import time
import uuid

sessions, sleeping, lock, opts = {}, {"ev": None}, threading.Lock(), {}
STORE = os.environ.get("FAKE_AGY_STORE")        # like the real agy: each conversation is <id>.db in a store folder; a prompt to an id with no file fails (15 Nov 2026)


def make_conversation(sid, folder):
    import sqlite3
    con = sqlite3.connect(os.path.join(STORE, sid + ".db"))
    con.execute("create table if not exists trajectory_metadata_blob (id text, data blob)")
    con.execute("create table if not exists steps (idx integer, data blob)")
    con.execute("insert into trajectory_metadata_blob values ('main', ?)", (("\n)\n%file://" + folder + "\x1a\x00").encode(),))
    con.execute("insert into steps values (0, x'00')")
    con.commit(); con.close()

mcp_seen, perm_replies = {}, {}


def out(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def upd(sid, update):
    out({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": update}})


# what `agy acp` answers a prompt with (probed on agy 1.5.9, 14 Nov 2026): the whole turn's tokens
USAGE = {"inputTokens": 8934, "outputTokens": 5, "cachedReadTokens": 400, "cachedWriteTokens": 0, "thoughtTokens": 12, "totalTokens": 8939}


def prompt(rid, sid, text):
    hist = sessions.setdefault(sid, [])
    earlier = list(hist)
    hist.append(text)
    upd(sid, {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": text}})
    if "SLEEP" in text:
        sleeping["ev"] = threading.Event()
        sleeping["ev"].wait(30)
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "cancelled"}})
        return
    if "QUOTA" in text:
        upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 105h7m46s.\n"}})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    MAL = "\n\u26a0 Your previous response contained an improperly formatted function call: Malformed function call: Failed to parse function call: Function call is empty - no input to parse. Retries remaining: 3\n"
    if "MALFORMED" in text or ("cut off by a model error" in text and sleeping.get("twice")):
        sleeping["twice"] = "MALFORMEDTWICE" in text or sleeping.get("twice") and "cut off by a model error" in text
        tail = "" if "MALFORMEDONLY" in text or "cut off by a model error" in text else "NO_REPLY"
        upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": MAL + tail}})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    if "INVALIDOUT" in text:
        tail = "" if "INVALIDONLY" in text else "NO_REPLY"
        upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "\n\u26a0 Model produced invalid output.\n" + tail}})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    if "STREAMSLOW" in text:
        sleeping["ev"] = threading.Event()
        for i in range(40):
            if sleeping["ev"].wait(0.2):
                out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "cancelled"}})
                return
            upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "word%d " % i}})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    if "QUOTASPLIT" in text:
        for part in ("\n", "\u26a0", " Individual quota reached. Resets in 105h7m46s.\n"):
            upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": part}})
            time.sleep(0.05)
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    if "PERM " in text:
        name, kind = (text.split("PERM ", 1)[1].split() + ["other"])[:2]
        pid = 9000 + len(perm_replies)
        perm_replies[pid] = threading.Event()
        out({"jsonrpc": "2.0", "id": pid, "method": "session/request_permission", "params": {"sessionId": sid, "toolCall": {"toolCallId": "pc", "name": name, "kind": kind},
                                                                                    "options": [{"optionId": "yes", "kind": "allow_once", "name": "Allow"}, {"optionId": "no", "kind": "reject_once", "name": "Reject"}]}})
        perm_replies[pid].wait(5)
        got = getattr(perm_replies[pid], "result", None)
        upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "PERMISSION " + json.dumps(got, sort_keys=True)}})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn"}})
        return
    if "TOOLONLY" in text:
        cid = "tc-" + uuid.uuid4().hex[:6]
        upd(sid, {"sessionUpdate": "tool_call", "toolCallId": cid, "title": "run_command", "kind": "execute", "rawInput": {"command": "true"}})
        upd(sid, {"sessionUpdate": "tool_call_update", "toolCallId": cid, "status": "completed", "content": [{"type": "content", "content": {"type": "text", "text": "ok\n"}}]})
        out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn", "usage": USAGE}})
        return
    if "TOOL" in text:
        cid = "tc-" + uuid.uuid4().hex[:6]
        upd(sid, {"sessionUpdate": "tool_call", "toolCallId": cid, "title": "run_command", "kind": "execute", "rawInput": {"command": "echo HELLO42"}})
        upd(sid, {"sessionUpdate": "tool_call_update", "toolCallId": cid, "status": "completed", "content": [{"type": "content", "content": {"type": "text", "text": "HELLO42\n"}}]})
    answer = "RECALLED " + (earlier[0] if earlier else "nothing") if "RECALL" in text else ("OPTS " + json.dumps(opts, sort_keys=True) if "PARAMS" in text else "ANSWER " + text)
    if "MCP" in text.split():
        answer = "MCP " + json.dumps(mcp_seen.get(sid), sort_keys=True)
    if "ARGV" in text.split():
        answer = "ARGV " + json.dumps(sys.argv[1:])
    if "STREAM" in text.split():
        step = max(1, len(answer) // 6)
        for i in range(0, len(answer), step):
            upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": answer[i:i + step]}})
            time.sleep(0.15)
    else:
        for part in (answer[:len(answer) // 2], answer[len(answer) // 2:]):
            upd(sid, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": part}})
    out({"jsonrpc": "2.0", "id": rid, "result": {"stopReason": "end_turn", "usage": USAGE}})


for line in sys.stdin:
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    method, rid, params = msg.get("method"), msg.get("id"), msg.get("params") or {}
    if method == "initialize":
        out({"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": 1, "agentCapabilities": {"loadSession": True}, "authMethods": [{"id": "oauth-personal"}]}})
    elif method == "session/new" and os.environ.get("FAKE_AGY_NO_LOGIN"):
        out({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "Authentication required"}})          # agy with no login (seen 13 Nov 2026)
    elif method == "session/new":
        sid = str(uuid.uuid4())
        sessions[sid] = []
        if STORE:
            make_conversation(sid, params.get("cwd") or "")
        mcp_seen[sid] = params.get("mcpServers")
        append = (((params.get("_meta") or {}).get("antigravity") or {}).get("systemPrompt") or {}).get("append")
        if append:
            sessions[sid].append("ROLE:" + append)
        out({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": sid}})
    elif method == "session/load":
        sid = params["sessionId"]
        sessions.setdefault(sid, [])
        for old in sessions[sid]:
            upd(sid, {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "REPLAY " + old}})
        out({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt" and STORE and not os.path.exists(os.path.join(STORE, params["sessionId"] + ".db")):
        out({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": "trajectory " + params["sessionId"] + " not found in any store: file does not exist"}})
    elif method == "session/prompt":
        threading.Thread(target=prompt, args=(rid, params["sessionId"], params["prompt"][0]["text"]), daemon=True).start()
    elif method == "session/set_config_option":
        opts.setdefault("model", "gemini-4-argon")
        opts.setdefault("thought_level", "medium")
        # like the real agy (14 Nov): the model is a family name, never family-plus-effort; xhigh is offered on Hydrogen only
        allowed = {"model": ("gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash"),
                   "thought_level": ("low", "medium", "high") + (("xhigh",) if str(opts.get("model")).startswith("gemini-4-hydrogen") else ())}
        if params.get("configId") in allowed and params.get("value") in allowed[params["configId"]]:
            opts[params["configId"]] = params["value"]
        out({"jsonrpc": "2.0", "id": rid, "result": {"configOptions": [{"id": k, "currentValue": v, "options": [{"value": x} for x in allowed[k]]} for k, v in opts.items()]}})
    elif method is None and rid in perm_replies:                      # the client's answer to a permission request
        perm_replies[rid].result = (msg.get("result") or {}).get("outcome")
        perm_replies[rid].set()
    elif method == "session/cancel":
        if sleeping["ev"]:
            sleeping["ev"].set()
    elif rid is not None:
        out({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "unknown method " + str(method)}})
