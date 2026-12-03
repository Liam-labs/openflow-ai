"""A tiny stdio MCP server for tools_check.py: tool `r39_old` always, tool `r39_new` once the flag file exists (and a list_changed notice is sent the
moment it appears), so a running seat can be shown a new tool with no restart. Not for any other use."""
import json
import os
import sys
import threading
import time

FLAG = sys.argv[1]
NONCE = sys.argv[2] if len(sys.argv) > 2 else "none"
lock = threading.Lock()


def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()


def tools():
    out = [{"name": "r39_old", "description": "Returns ok.", "inputSchema": {"type": "object", "properties": {}}}]
    if os.path.exists(FLAG):
        out.append({"name": "r39_new", "description": "Returns the check word. Call it when asked.", "inputSchema": {"type": "object", "properties": {}}})
    return out


def watch():
    while not os.path.exists(FLAG):
        time.sleep(0.05)
    send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})


threading.Thread(target=watch, daemon=True).start()
for line in sys.stdin:
    try:
        m = json.loads(line)
    except ValueError:
        continue
    if "id" not in m:
        continue
    method = m.get("method")
    if method == "initialize":
        result = {"protocolVersion": m.get("params", {}).get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {"listChanged": True}},
                  "serverInfo": {"name": "r39-live", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": tools()}
    elif method == "tools/call":
        name = m["params"]["name"]
        result = {"content": [{"type": "text", "text": f"r39-check-word-{NONCE}" if name == "r39_new" else "ok"}]}
    elif method == "ping":
        result = {}
    else:
        send({"jsonrpc": "2.0", "id": m["id"], "error": {"code": -32601, "message": "unsupported"}})
        continue
    send({"jsonrpc": "2.0", "id": m["id"], "result": result})
