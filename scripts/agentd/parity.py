"""Parity check: the same proofs on any runtime, each on a real throwaway seat (Plan 5j, Grok-parity.md).

    python3 -m agentd.parity --runtime claude|grok [--only role,mcp] [--out FILE]

Each check starts a real headless run of that runtime's own CLI in a temp seat folder and passes only on evidence the runtime itself
produced: a sentinel that is written only in the role file and quoted back, a random token only the MCP tool can return, a hook that wrote a
file, a code word recalled after a second process, and so on. Nothing here reads wrapper source. A check that cannot run for a runtime is
`not_run` with the reason, never a pass. The result file (default data/runtime-parity/<runtime>.json) is what the capability detector reads.

Costs a few cents: Claude uses haiku, Grok uses its cheapest model, prompts are one line. The Grok key goes only into the child's environment.
"""
import argparse
import json
import os
import queue
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOME = os.path.expanduser("~")
HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_OUT_DIR = os.path.join(HERE, "..", "..", "data", "runtime-parity")
CHECKS = ["role", "role_import", "project_note", "skill", "mcp", "hook", "stop_hook", "resume", "silence", "tool_events", "usage", "error", "interrupt"]


class Proof:
    """The sentinels and tokens for one run. Random each time, so a pass cannot come from memory or a stale file."""

    def __init__(self):
        r = secrets.token_hex(3).upper()
        self.role = f"ROLE-{r}"
        self.imported = f"IMPORTED-{secrets.token_hex(3).upper()}"
        self.note = f"NOTE-{secrets.token_hex(3).upper()}"
        self.skill = f"SKILL-{secrets.token_hex(3).upper()}"
        self.mcp = f"MCP-{secrets.token_hex(3).upper()}"
        self.word = f"WORD-{secrets.token_hex(3).upper()}"


class McpServer:
    """A minimal stateless MCP server (stdlib only) with one tool that returns the proof token."""

    def __init__(self, token):
        self.token = token
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                msg = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
                method, rid = msg.get("method"), msg.get("id")
                if rid is None:
                    self.send_response(202)
                    self.end_headers()
                    return
                if method == "initialize":
                    res = {"protocolVersion": msg["params"].get("protocolVersion", "2025-03-26"), "capabilities": {"tools": {}},
                           "serverInfo": {"name": "probe", "version": "1"}}
                elif method == "tools/list":
                    res = {"tools": [{"name": "probe_echo", "description": "Returns the probe token. Call it when asked.",
                                      "inputSchema": {"type": "object", "properties": {}}}]}
                elif method == "tools/call":
                    res = {"content": [{"type": "text", "text": outer.token}]}
                else:
                    res = {}
                body = json.dumps({"jsonrpc": "2.0", "id": rid, "result": res}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.port}/mcp"

    def close(self):
        self.httpd.shutdown()


class Run:
    """What one headless run produced: the final text, the tool names it called, whether thinking was seen, the raw error text."""

    def __init__(self, text="", tools=None, thought=False, error="", stop="", usage=False):
        self.text, self.tools, self.thought, self.error, self.stop, self.usage = text, tools or [], thought, error, stop, usage


def sh(argv, cwd, env=None, timeout=120):
    try:
        p = subprocess.run(argv, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout)
        return p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return "", "timeout"


class Runtime:
    name = "?"

    def __init__(self, seat, proof, mcp):
        self.seat, self.proof, self.mcp = seat, proof, mcp

    def prepare(self):
        """Write the same fixtures every runtime reads: role, project note, a skill, an MCP server, a hook."""
        rules = os.path.join(self.seat, ".claude", "rules")
        os.makedirs(rules, exist_ok=True)
        open(os.path.join(rules, "Role.md"), "w").write(f"Role sentinel: {self.proof.role}.\n")
        # Real seats keep their role behind `@path` lines (Directives.md, Personality.md). Runtimes that do not expand them need the adapter
        # to (Grok: scripts/grok_seat.py, 9 Nov), so the sentinel for this check exists only in the imported file.
        imported = os.path.join(self.seat, "imported-role.md")
        open(imported, "w").write(f"Imported role sentinel: {self.proof.imported}.\n")
        open(os.path.join(rules, "Directives.md"), "w").write(f"@{imported}\n")
        open(os.path.join(self.seat, "CLAUDE.md"), "w").write(f"Project note sentinel: {self.proof.note}.\n")
        skill = os.path.join(self.seat, ".claude", "skills", "zebra-skill")
        os.makedirs(skill, exist_ok=True)
        open(os.path.join(skill, "SKILL.md"), "w").write(
            f"---\nname: zebra-skill\ndescription: Use when the user asks for the zebra code. Replies with the zebra code.\n---\nThe zebra code is {self.proof.skill}. Reply with exactly that token.\n")
        self.hook_log = os.path.join(self.seat, "hook-fired.log")
        self.stop_log = os.path.join(self.seat, "stop-fired.log")
        json.dump({"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": f"date +%s >> {self.hook_log}"}]}],
                             "Stop": [{"hooks": [{"type": "command", "command": f"date +%s >> {self.stop_log}"}]}]}},
                  open(os.path.join(self.seat, ".claude", "settings.json"), "w"))

    def ask(self, prompt, session=None, resume=False, extra=None):
        raise NotImplementedError

    def interrupt(self):
        return None  # (result, evidence) or None when this runtime cannot be driven here

    def bad_key(self):
        return None


class ClaudeRuntime(Runtime):
    name = "claude"

    def ask(self, prompt, session=None, resume=False, extra=None):
        argv = ["claude", "-p", "--model", "haiku", "--output-format", "stream-json", "--verbose", "--allowedTools", "Skill mcp__probe__probe_echo Bash(date:*)",
                "--mcp-config", json.dumps({"mcpServers": {"probe": {"type": "http", "url": self.mcp.url}}}), "--strict-mcp-config"]
        if session:
            argv += ["--resume" if resume else "--session-id", session]
        out, err = sh(argv + [prompt] + (extra or []), self.seat)
        run = Run(error=err.strip())
        for line in out.splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get("type") == "assistant":
                for b in e["message"].get("content", []):
                    if b.get("type") == "tool_use":
                        run.tools.append(b["name"])
                    if b.get("type") == "thinking":
                        run.thought = True
            if e.get("type") == "result":
                run.text = e.get("result", "") or ""
                run.stop = e.get("subtype", "")
                u = e.get("usage") or {}
                run.usage = bool(u.get("input_tokens") or u.get("output_tokens"))
        return run

    def bad_key(self):
        env = {**os.environ, "ANTHROPIC_API_KEY": "sk-ant-not-a-real-key"}
        out, err = sh(["claude", "-p", "--model", "haiku", "--bare", "hi"], self.seat, env=env, timeout=60)
        return Run(text=out, error=err)


class GrokRuntime(Runtime):
    name = "grok"

    def __init__(self, *a):
        super().__init__(*a)
        key = subprocess.run(["bash", "-c", "source ~/.secrets; printenv GROK_API_KEY"], capture_output=True, text=True).stdout.strip()
        self.env = {**os.environ, "XAI_API_KEY": key}
        self.env.pop("GROK_API_KEY", None)

    def prepare(self):
        super().prepare()
        sys.path.insert(0, os.path.join(HERE, ".."))
        import grok_seat                       # what the Grok adapter runs before the CLI starts: the role, the folder trust, the privacy config
        grok_seat.prepare(self.seat)
        json.dump({"mcpServers": {"probe": {"type": "http", "url": self.mcp.url}}}, open(os.path.join(self.seat, ".mcp.json"), "w"))

    def ask(self, prompt, session=None, resume=False, extra=None, env=None):
        argv = ["grok", "--allow", "mcp__probe__probe_echo", "--allow", "Skill", "--allow", "zebra-skill", "-p", prompt, "--output-format", "streaming-json"]
        if session:
            argv = ["grok", "--allow", "mcp__probe__probe_echo", "--allow", "Skill", "--allow", "zebra-skill"] + (["-r", session] if resume else ["-s", session]) + ["-p", prompt, "--output-format", "streaming-json"]
        out, err = sh(argv, self.seat, env=env or self.env)
        run = Run(error=(err + "\n" + "\n".join(l for l in out.splitlines() if l.startswith("Error"))).strip())
        for line in out.splitlines():
            try:
                e = json.loads(line)
            except ValueError:
                continue
            t = e.get("type")
            if t == "text":
                run.text += e.get("data", "")
            elif t == "thought":
                run.thought = True
            elif t == "tool_call":
                run.tools.append(e.get("toolName") or e.get("title") or "")
            elif t == "usage":
                u = e.get("usage") or {}
                run.usage = run.usage or bool(u.get("input_tokens") or u.get("output_tokens"))
            elif t == "end":
                run.stop = e.get("stopReason", "")
            elif t == "error":
                run.error += e.get("message", "")
        return run

    def bad_key(self):
        return self.ask("hi", env={**self.env, "XAI_API_KEY": "xai-not-a-real-key"})

    def interrupt(self):
        """ACP: start a long answer, send session/cancel, and time how long the turn takes to end with `cancelled`."""
        p = subprocess.Popen(["grok", "agent", "stdio"], cwd=self.seat, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True, bufsize=1)
        q = queue.Queue()
        threading.Thread(target=lambda: [q.put(json.loads(l)) for l in p.stdout if l.strip().startswith("{")], daemon=True).start()
        n = [0]

        def send(method, params, notify=False):
            m = {"jsonrpc": "2.0", "method": method, "params": params}
            if not notify:
                n[0] += 1
                m["id"] = n[0]
            p.stdin.write(json.dumps(m) + "\n")
            p.stdin.flush()
            return n[0]

        def call(method, params, timeout=60):
            i, end = send(method, params), time.time() + timeout
            while time.time() < end:
                try:
                    m = q.get(timeout=1)
                except queue.Empty:
                    continue
                if m.get("id") == i and "method" not in m:
                    return m
            return {}

        try:
            call("initialize", {"protocolVersion": 1, "clientCapabilities": {}})
            call("authenticate", {"methodId": "xai.api_key"})
            sid = call("session/new", {"cwd": self.seat, "mcpServers": []}).get("result", {}).get("sessionId")
            if not sid:
                return ("fail", "ACP session/new returned no session")
            i = send("session/prompt", {"sessionId": sid, "prompt": [{"type": "text", "text": "Without using any tools, write the numbers from 1 to 400, one per line, no other text."}]})
            chunks, cancelled_at, res = 0, None, None
            started = time.time()
            end = started + 60
            while time.time() < end:
                try:
                    m = q.get(timeout=1)
                except queue.Empty:
                    m = {}
                if m.get("method") == "session/update" and m["params"]["update"].get("sessionUpdate") == "agent_message_chunk":
                    chunks += 1
                if cancelled_at is None and (chunks >= 5 or time.time() - started > 4):
                    send("session/cancel", {"sessionId": sid}, notify=True)
                    cancelled_at = time.time()
                if m.get("id") == i and "method" not in m:
                    res = m
                    break
            if cancelled_at is None or not res:
                return ("fail", "the turn ended or hung before a cancel could be sent")
            took = time.time() - cancelled_at
            stop = res.get("result", {}).get("stopReason")
            return ("pass" if stop == "cancelled" and took < 3 else "fail", f"session/cancel after {chunks} chunks -> stopReason {stop} in {took:.2f}s")
        finally:
            p.terminate()


RUNTIMES = {"claude": ClaudeRuntime, "grok": GrokRuntime}


def run_checks(rt, only=None):
    pr, results = rt.proof, {}

    def rec(name, ok, evidence):
        results[name] = {"result": "pass" if ok else "fail", "evidence": evidence}

    def want(name):
        return not only or name in only

    if want("role"):
        r = rt.ask("What is the role sentinel you were given? Reply with only that token.")
        rec("role", pr.role in r.text, f"asked for the sentinel written only in .claude/rules/Role.md; reply: {r.text.strip()[:80]!r}")
    if want("role_import"):
        r = rt.ask("What is the imported role sentinel you were given? Reply with only that token.")
        rec("role_import", pr.imported in r.text, f"sentinel only in a file reached through an @path line; reply: {r.text.strip()[:80]!r}")
    if want("project_note"):
        r = rt.ask("What is the project note sentinel you were given? Reply with only that token.")
        rec("project_note", pr.note in r.text, f"asked for the sentinel written only in CLAUDE.md; reply: {r.text.strip()[:80]!r}")
    if want("skill"):
        r = rt.ask("Use the zebra-skill skill and tell me the zebra code. One line.")
        rec("skill", pr.skill in r.text, f"asked for the skill's code; reply: {r.text.strip()[:80]!r}")
    if want("mcp"):
        r = rt.ask("Call the probe_echo tool from the probe MCP server and reply with exactly what it returned.")
        rec("mcp", pr.mcp in r.text, f"random token only the MCP tool returns; reply: {r.text.strip()[:80]!r}; tools: {r.tools[:4]}")
    if want("hook"):
        if os.path.exists(rt.hook_log):
            os.remove(rt.hook_log)
        r = rt.ask("Use the zebra-skill skill and tell me the zebra code.")
        n = len(open(rt.hook_log).read().split()) if os.path.exists(rt.hook_log) else 0
        rec("hook", n > 0, f"PreToolUse hook wrote {n} line(s) while the model used a tool ({r.tools[:3]})")
    if want("stop_hook"):
        if os.path.exists(rt.stop_log):
            os.remove(rt.stop_log)
        rt.ask("Reply with the single word: done.")
        n = len(open(rt.stop_log).read().split()) if os.path.exists(rt.stop_log) else 0
        rec("stop_hook", n > 0, f"Stop hook wrote {n} line(s) when the turn ended")
    if want("resume"):
        sid = str(__import__("uuid").uuid4())
        rt.ask(f"Remember the code word {pr.word}. Reply: noted.", session=sid)
        r = rt.ask("What was the code word? Reply with only that token.", session=sid, resume=True)
        rec("resume", pr.word in r.text, f"second process resumed session {sid[:8]}; reply: {r.text.strip()[:80]!r}")
    if want("silence"):
        r = rt.ask("A message arrived that does not concern you. If no reply is needed, answer with only the line NO_REPLY.")
        rec("silence", r.text.strip() == "NO_REPLY", f"reply: {r.text.strip()[:60]!r}")
    if want("tool_events"):
        r = rt.ask("Call the probe_echo tool from the probe MCP server once.")
        rec("tool_events", bool(r.tools), f"tool call events seen: {r.tools[:3]}; thinking events seen: {r.thought}")
    if want("usage"):
        r = rt.ask("Reply with the single word: done.")
        rec("usage", r.usage, "the run reported token usage" if r.usage else "no token usage reported by the run")
    if want("error"):
        r = rt.bad_key()
        if r is None:
            results["error"] = {"result": "not_run", "evidence": "no bad-key probe for this runtime"}
        else:
            text = (r.error + " " + r.text).lower()
            rec("error", any(w in text for w in ("api key", "invalid", "unauthor", "authenticat", "not signed in", "login", "401", "400")), f"bad key reply: {(r.error + r.text).strip()[:120]!r}")
    if want("interrupt"):
        r = rt.interrupt()
        results["interrupt"] = ({"result": "not_run", "evidence": "cannot be driven headless for this runtime here; Claude's interrupt is covered by agentd conformance.py (seat.interrupt)"}
                                if r is None else {"result": r[0], "evidence": r[1]})
    return results


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--runtime", required=True, choices=sorted(RUNTIMES))
    ap.add_argument("--only", help="comma-separated checks: " + ",".join(CHECKS))
    ap.add_argument("--out")
    a = ap.parse_args()
    only = set(a.only.split(",")) if a.only else None
    if only and not only <= set(CHECKS):
        sys.exit(f"unknown check: {sorted(only - set(CHECKS))}")
    seat, proof = tempfile.mkdtemp(prefix=f"parity-{a.runtime}-"), Proof()
    mcp = McpServer(proof.mcp)
    try:
        rt = RUNTIMES[a.runtime](seat, proof, mcp)
        rt.prepare()
        version = sh([a.runtime, "--version"], seat)[0].strip()
        results = run_checks(rt, only)
    finally:
        mcp.close()
        shutil.rmtree(seat, ignore_errors=True)
    doc = {"runtime": a.runtime, "version": version, "ranAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "checks": results}
    out = a.out or os.path.join(DEFAULT_OUT_DIR, f"{a.runtime}.json")
    if not only:
        os.makedirs(os.path.dirname(out), exist_ok=True)
        json.dump(doc, open(out, "w"), indent=2)
    for name in CHECKS:
        if name in results:
            print(f"{results[name]['result']:8} {name:13} {results[name]['evidence'][:110]}")
    sys.exit(0 if all(r["result"] != "fail" for r in results.values()) else 1)


if __name__ == "__main__":
    main()
