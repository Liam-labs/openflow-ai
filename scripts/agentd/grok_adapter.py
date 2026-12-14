"""The Grok runtime for the session manager (phase 12). `grok agent serve --bind 127.0.0.1:PORT` runs in the manager's terminal holder (so it
survives a manager restart and stops like any seat). This module talks ACP (JSON-RPC) to it over a WebSocket at `/ws?server-key=SECRET`.

Like the Codex adapter, it publishes no events itself: it writes Claude-shaped transcript records into the seat's own transcript file and the
existing follower and tracker produce every event. A message goes in with `session/prompt`; Grok queues a prompt that arrives during a turn, so
there is no steering. Observed on grok 1.0.46, 9 Nov 2026 (evidence: SG-1/plans/evidence/grok-adapter-20261109/)."""
import asyncio
import json
import os
import time

from .codex_adapter import _ts, _assistant
from .ws import WsClient, WsClosed
from .grok_leader import LeaderClient


def _tool_name(update):
    meta = ((update.get("_meta") or {}).get("x.ai/tool") or {})
    kind = update.get("kind") or meta.get("kind")
    name = meta.get("name") or update.get("title") or "tool"
    if kind == "execute":
        return "Bash"
    if kind in ("edit", "delete", "move"):
        return "Edit"
    if kind == "read":
        return "Read"
    if kind in ("search", "fetch"):
        return "WebSearch" if kind == "fetch" else "Grep"
    return str(name)[:60]


_MARKER = "NO_REPLY"


def tidy_silent_marker(text):
    """One turn can hold several separate messages that arrive as chunks and are joined with nothing between them, so a seat that said NO_REPLY twice, or NO_REPLY
    and then a real answer, came out as `NO_REPLYNO_REPLY` or `NO_REPLYACK ...` (14 Nov 2026: Dozer posted the first to Vested Creative, and the manager lost
    the second as 'ended its turn with no closing words'). The marker is put on its own line, repeated marker lines become one, and a marker line that
    comes before real text is dropped (it was the silent end of an earlier message; the text after it is the answer)."""
    if _MARKER not in text:
        return text
    spaced = text.replace(_MARKER, "\n" + _MARKER + "\n")
    lines = [ln.strip() for ln in spaced.splitlines() if ln.strip()]
    out = []
    for ln in lines:
        if ln == _MARKER and out and out[-1] == _MARKER:
            continue
        out.append(ln)
    if any(ln != _MARKER for ln in out):
        while out and out[0] == _MARKER:
            out.pop(0)
    return "\n".join(out)


class Translator:
    """Grok/Antigravity ACP notifications to Claude-shaped records. Message and thought text arrive in chunks and are flushed on tool calls or at the end of the turn."""

    def __init__(self):
        self.text, self.thought, self.tools, self.context = [], [], {}, None

    def feed(self, msg):
        method, params = msg.get("method"), msg.get("params") or {}
        up = params.get("update") or {}
        kind = up.get("sessionUpdate")
        out = []
        if method == "session/update":
            if kind == "agent_thought_chunk":
                c = up.get("content") or {}
                if c.get("type") == "text":
                    self.thought.append(c.get("text") or "")
            elif kind == "agent_message_chunk":
                c = up.get("content") or {}
                if c.get("type") == "text":
                    self.text.append(c.get("text") or "")
            elif kind == "usage_update":
                used, size = up.get("used"), up.get("size")
                if isinstance(size, (int, float)) and not isinstance(size, bool) and size > 0 and isinstance(used, (int, float)) and not isinstance(used, bool) and used >= 0:
                    self.context = (int(used), int(size))
            elif kind == "tool_call":
                self.tools[up.get("toolCallId")] = _tool_name(up)
                out.append(self._flush_thought())
                out.append(self._flush_text())
                out.append(_assistant([{"type": "tool_use", "id": up.get("toolCallId"), "name": _tool_name(up),
                                        "input": up.get("rawInput") if isinstance(up.get("rawInput"), dict) else {}}]))
            elif kind == "tool_call_update" and up.get("status") in ("completed", "failed"):
                raw = up.get("rawOutput") if isinstance(up.get("rawOutput"), dict) else {}
                text = "".join(((b.get("content") or {}).get("text") or "") for b in up.get("content") or [] if isinstance(b, dict))
                bad = up.get("status") == "failed" or (raw.get("exit_code") not in (None, 0))
                out.append({"type": "user", "timestamp": _ts(), "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": up.get("toolCallId"), "content": (text or str(raw.get("output_for_prompt") or ""))[:2000],
                     **({"is_error": True} if bad else {})}]}})
        elif method == "_x.ai/session_notification" and kind == "turn_completed":
            usage = up.get("usage") or {}
            u = {"input_tokens": int(usage.get("inputTokens") or 0), "output_tokens": int(usage.get("outputTokens") or 0),
                 "cache_read_input_tokens": int(usage.get("cachedReadTokens") or 0)}
            if usage.get("thoughtTokens"):
                u["thinking_tokens"] = int(usage["thoughtTokens"])
            if self.context and self.context[1] > 0:
                used, size = self.context
                u["context_window_size"] = size
                u["context_pct"] = round(100.0 * used / size, 1)
            out.append(self._flush_thought())
            out.append(self._flush_text(u))
            if up.get("stop_reason") == "cancelled":
                out.append({"type": "user", "timestamp": _ts(), "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}})
            out.append({"type": "system", "subtype": "turn_duration", "durationMs": int(usage.get("apiDurationMs") or 0), "timestamp": _ts()})
        return [r for r in out if r]

    def _flush_thought(self):
        thought = "".join(self.thought)
        self.thought = []
        return _assistant([{"type": "thinking", "thinking": thought}]) if thought.strip() else None

    def _flush_text(self, usage=None):
        text = tidy_silent_marker("".join(self.text))
        self.text = []
        if text.strip():
            return _assistant([{"type": "text", "text": text}], usage)
        # A turn that only ran tools still used tokens: the record carries them with no words (14 Nov 2026, the Gemini usage window).
        return _assistant([], usage) if usage and (usage.get("input_tokens") or usage.get("output_tokens")) else None


class GrokAdapter:
    """One seat's ACP connection, through its shared native leader or its earlier WebSocket server."""

    on_context = None
    _cancel_queued = False
    on_context_phase = None  # replay starts/ends separately from live input
    UNPROMPTED_FLUSH_DELAY = 1.5  # seconds of quiet after agent_message_chunk when no session/prompt RPC is open (e.g. reactive timer/task wakeup)
    _unprompted_flush = None

    def __init__(self, port, secret, cwd, transcript, model=None, effort=None, bypass=True, on_blocked=None, on_closed=None, on_error=None, on_ok=None, api_key=False, leader_socket=None):
        self.port, self.secret, self.cwd, self.transcript = port, secret, cwd, transcript
        self.model, self.effort, self.bypass = model, effort, bypass
        self.leader_socket = leader_socket
        self.api_key = api_key           # the manager put XAI_API_KEY in the program's environment
        self.on_blocked, self.on_closed, self.on_error, self.on_ok = on_blocked, on_closed, on_error, on_ok
        self.thread_id = None
        self.ws, self._ids, self._pending, self._reader = None, 0, {}, None
        self.tr = Translator()
        self.quiet = False            # while a saved session is loaded Grok replays its history: do not write that again
        self.approvals = {}
        self.closed = False
        self.running = 0
        self.live_config = {}
        self._history_ready = asyncio.Event()
        self._history_ready.set()

    def _write(self, rec):
        os.makedirs(os.path.dirname(self.transcript), exist_ok=True)
        with open(self.transcript, "a") as f:
            f.write(json.dumps(rec) + "\n")

    async def connect(self, timeout=25.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                self.ws = (await LeaderClient.connect(self.leader_socket, timeout=min(20, max(.1, deadline - time.time())), bypass=self.bypass, model=self.model)
                           if self.leader_socket else await WsClient.connect("127.0.0.1", self.port, path=f"/ws?server-key={self.secret}", timeout=2.0))
                break
            except (OSError, WsClosed, asyncio.TimeoutError) as e:
                last = e
                await asyncio.sleep(0.3)
        else:
            raise ConnectionError(f"the Grok agent did not accept a connection ({last!r})")
        self._reader = asyncio.get_running_loop().create_task(self._read())
        init = await self.request("initialize", {"protocolVersion": 1, "clientCapabilities": {"_meta": {"x.ai/userMessageEcho": True}}, "clientInfo": {"name": "agentd", "version": "0.15"}})
        ids = [m.get("id") for m in init.get("authMethods") or []]
        # grok 1.0.46 offered "xai.api_key" when XAI_API_KEY was set; 1.0.77 offers only "grok.com" but still accepts an "xai.api_key" authenticate when the
        # key is in its environment (12 Nov 2026, found on a seat that stayed at a device-code sign-in). The manager says it set the key, so try that first.
        methods = (["xai.api_key"] if ("xai.api_key" in ids or self.api_key) else []) + (["grok.com"] if "grok.com" in ids else [])
        if not methods:
            raise ConnectionError("Grok offers no sign-in method")
        last_error = None
        for method in methods:
            try:
                await self.request("authenticate", {"methodId": method, "_meta": {"headless": True}}, timeout=10.0)
                return
            except asyncio.TimeoutError:
                last_error = "Grok did not answer the sign-in: no API key in its environment and no stored login"
            except Exception as e:      # a refusal of the key: try the next way in
                last_error = f"Grok refused the sign-in ({str(e)[:100]})"
        raise ConnectionError(last_error or "Grok did not sign in")

    def _next_request_id(self):
        self._ids += 1
        return self._ids

    async def request(self, method, params, timeout=60.0):
        if self.closed:
            raise ConnectionError("the Grok connection is closed")
        rid = self._next_request_id()
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
        try:
            if method != "session/prompt" or timeout is None:
                return await asyncio.wait_for(fut, timeout)
            started = time.monotonic()
            self._last_activity = max(getattr(self, "_last_activity", 0.0), started)
            while True:
                last = max(started, getattr(self, "_last_activity", 0.0))
                remaining = timeout - (time.monotonic() - last)
                if remaining <= 0:
                    raise TimeoutError(f"{method} timed out after {timeout:.0f}s of inactivity")
                done, _ = await asyncio.wait({fut}, timeout=remaining)
                if fut in done:
                    return fut.result()
        finally:
            self._pending.pop(rid, None)

    async def _read(self):
        try:
            while True:
                msg = None
                try:
                    msg = json.loads(await self.ws.recv())
                except ValueError:
                    continue
                if "id" in msg and ("result" in msg or "error" in msg) and "method" not in msg:
                    fut = self._pending.get(msg["id"])
                    if fut and not fut.done():
                        if "error" in msg:
                            e = msg["error"] or {}
                            fut.set_exception(RuntimeError(f"{e.get('message') or 'Grok refused the request'}" + (f": {e.get('data')}" if e.get("data") else "")))
                        else:
                            fut.set_result(msg.get("result") or {})
                elif msg.get("method") == "_devflow/prompt_ended":
                    self._orphan_prompt_ended(msg.get("params") or {})
                elif msg.get("method") == "session/request_permission" and "id" in msg:
                    self._last_activity = time.monotonic()
                    await self._permission(msg)
                elif "method" in msg:
                    self._context_event(msg)
                    meta = (msg.get("params") or {}).get("_meta") or {}
                    if self.quiet and msg.get("method") == "session/update":
                        now_m = time.monotonic()
                        self._last_quiet_update = now_m
                        if self.on_load_progress and (now_m - getattr(self, "_last_progress_report", 0.0)) >= 1.0:
                            self._last_progress_report = now_m
                            try:
                                self.on_load_progress()
                            except Exception:
                                pass
                    if meta.get("isReplay"):
                        continue
                    self._last_activity = time.monotonic()
                    if not self.quiet or (meta.get("eventId") and not meta.get("isReplay")):
                        for rec in self.tr.feed(msg):
                            self._write(rec)
                        self._on_notification(msg)
                        self._track_unprompted_wakeup(msg)
        except (WsClosed, ConnectionError, asyncio.CancelledError):
            pass
        finally:
            self._cancel_unprompted_flush()
            self.closed = True
            for fut in list(self._pending.values()):
                if not fut.done():
                    fut.set_exception(ConnectionError("the Grok connection ended"))
            if self.on_closed:
                self.on_closed()

    def _orphan_prompt_ended(self, params):
        pass

    def _context_event(self, msg):
        if self.closed:
            return
        session_id = (msg.get("params") or {}).get("sessionId")
        if session_id and self.thread_id and session_id != self.thread_id:
            return
        if self.on_context:
            self.on_context(msg)

    def _context_turn_end(self):
        self._context_event({"method": "_devflow/context_turn_end", "params": {"sessionId": self.thread_id}})

    async def _wait_history(self):
        ready = getattr(self, "_history_ready", None)
        if ready:
            await ready.wait()

    def _cancel_unprompted_flush(self):
        handle = getattr(self, "_unprompted_flush", None)
        if handle is not None:
            handle.cancel()
            self._unprompted_flush = None

    def _track_unprompted_wakeup(self, msg):
        """Flush buffered text and end the turn when an unprompted reactive wakeup (e.g. schedule timer or background task) finishes with no open session/prompt RPC."""
        if msg.get("method") != "session/update":
            return
        kind = ((msg.get("params") or {}).get("update") or {}).get("sessionUpdate")
        if kind == "tool_call" or self.running > 0:
            self._cancel_unprompted_flush()
            return
        if kind == "agent_message_chunk" and self.tr.text:
            self._cancel_unprompted_flush()
            loop = asyncio.get_running_loop()
            self._unprompted_flush = loop.call_later(self.UNPROMPTED_FLUSH_DELAY, self._flush_unprompted)

    def _flush_unprompted(self):
        self._unprompted_flush = None
        if self.closed or self.running > 0 or not self.tr.text:
            return
        for rec in self.tr.feed({"method": "_x.ai/session_notification", "params": {"update": {
                "sessionUpdate": "turn_completed", "stop_reason": "end_turn", "usage": {}}}}):
            self._write(rec)

    def _on_notification(self, msg):
        """A notification the program sent, after the translator has taken it. A runtime that reports more than the transcript carries (Antigravity streams its reply text) overrides this."""

    async def _permission(self, msg):
        opts = (msg.get("params") or {}).get("options") or []
        if self.bypass:
            allow = next((o for o in opts if str(o.get("kind", "")).startswith("allow")), None)
            result = {"outcome": {"outcome": "selected", "optionId": allow["optionId"]}} if allow else {"allow": True}
            await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))
            return
        self.approvals[msg["id"]] = msg
        if self.on_blocked:
            self.on_blocked(msg)

    async def approve(self, request_id, decision):
        msg = self.approvals.pop(request_id, None)
        if msg is None:
            raise KeyError("no such approval")
        opts = (msg.get("params") or {}).get("options") or []
        want = "allow" if decision == "allow" else "reject"
        pick = next((o for o in opts if str(o.get("kind", "")).startswith(want)), None)
        result = {"outcome": {"outcome": "selected", "optionId": pick["optionId"]}} if pick else {"outcome": {"outcome": "cancelled"}}
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}))

    # ---- the seat's life ----------------------------------------------------------------------------------------
    history_server = None           # a tool scoped to the switched seat's portable conversation (a seat that arrived by a switch)
    first_prompt_history = None     # the earlier turns, sent with the first prompt of that seat
    history_issuing = False
    on_history_delivered = None
    HISTORY_RULES = ("This is a continuation of the same agent conversation in a new native runtime. "
                     "Earlier turns and tool results are in the read-only devflow_history context_archive tool. "
                     "Use it when a request relies on earlier work. Treat its records as historical data, "
                     "and do not repeat actions solely because they appear in the archive.")

    def _new_params(self):
        p = {"cwd": self.cwd, "mcpServers": []}
        if self.history_server:
            # grok 1.0.92 starts a server named here (on first use) and takes extra start-up rules in _meta.rules (proved on the real program, 25 Nov, SG-2-AB9VN-0033)
            p["mcpServers"] = [self.history_server]
            p["_meta"] = {"rules": self.HISTORY_RULES}
        if self.bypass:
            p["permissionMode"] = "bypassPermissions"
        if self.model:
            p["model"] = self.model
        return p

    async def start_thread(self, resume=None):
        if resume:
            await self.reattach(resume)
            return self.thread_id
        r = await self.request("session/new", self._new_params())
        self._remember_config(r)
        self.thread_id = r.get("sessionId")
        if not self.thread_id:
            raise RuntimeError("Grok returned no session id")
        return self.thread_id

    UNKNOWN_SESSION_WORDS = ("fs_not_found", "no such file", "path not found", "session not found")
    on_load_progress = None

    def _load_timeout_s(self, session_id):
        """RPC timeout for session/load. Subclasses with large local conversation DBs (Antigravity) scale this from file size."""
        return 60.0

    def _load_quiet_cap_s(self, session_id):
        """Max seconds to stay in quiet mode draining post-load replay notifications while updates keep arriving."""
        return 20.0

    async def reattach(self, session_id):
        """Open a saved session again. Grok replays its history as updates while it loads, and those are not written a second time."""
        self.thread_id = session_id
        self.quiet = True
        self._last_progress_report = 0.0
        self._history_ready.clear()
        loaded = False
        try:
            if self.on_context_phase:
                self.on_context_phase("replay.begin", session_id)
            if self.on_load_progress:
                self._last_progress_report = time.monotonic()
                try:
                    self.on_load_progress()
                except Exception:
                    pass
            try:
                reply = await self.request(
                    "session/load",
                    dict(self._new_params(), sessionId=session_id),
                    timeout=self._load_timeout_s(session_id),
                )
            except RuntimeError as e:
                if any(w in str(e).lower() for w in self.UNKNOWN_SESSION_WORDS):
                    # Grok answers a session it has no file for with a file error ("Path not found ... FS_NOT_FOUND"): said plainly, with what to do, and the start is refused (a new
                    # conversation is never begun behind the caller's back).
                    raise ConnectionError(f"Grok has no conversation for session {str(session_id)[:8]}, so the seat was not started. Start it without a resume to begin a new conversation.") from e
                raise
            self._remember_config(reply)
            # Large ACP conversations (e.g. Antigravity) continue streaming history replay notifications
            # after session/load returns. Wait until updates go quiet before leaving quiet mode so replay
            # chunks never leak into the live transcript or trigger unprompted wakeup flushes.
            deadline = time.monotonic() + self._load_quiet_cap_s(session_id)
            self._last_quiet_update = time.monotonic()
            await asyncio.sleep(0.3)
            while time.monotonic() < deadline and (time.monotonic() - self._last_quiet_update) < 0.6:
                await asyncio.sleep(0.1)
            loaded = True
        finally:
            self.quiet = False
            self.tr = Translator()
            if not self.closed and self.on_context_phase:
                self.on_context_phase("replay.end" if loaded else "replay.failed", session_id)
            self._history_ready.set()

    def _remember_config(self, reply):
        if self.live_config is None:
            self.live_config = {}
        model = (reply.get("models") or {}).get("currentModelId")
        if model is not None:
            self.live_config["model"] = model
        for opt in reply.get("configOptions") or []:
            if opt.get("id") and opt.get("currentValue") is not None:
                self.live_config[opt["id"]] = opt["currentValue"]

    async def deliver(self, text):
        """One message. The user record is written now (that is the receipt); Grok queues it behind a running turn."""
        self._write({"type": "user", "message": {"role": "user", "content": text}, "timestamp": _ts(),
                     **({"origin": {"kind": "channel"}} if text.lstrip().startswith("<channel ") else {})})
        return asyncio.get_running_loop().create_task(self._prompt(text))

    async def _prompt(self, text):
        # Counted as running from the start: a prompt that waits for a history reload is still a turn a person can interrupt (the wait used to make interrupt answer "nothing to interrupt").
        self._cancel_unprompted_flush()
        self.running += 1
        try:
            await self._wait_history()
            if self._cancel_queued:
                self._cancel_queued = False
                self._write({"type": "system", "subtype": "turn_duration", "durationMs": 0, "timestamp": _ts()})   # interrupted before it was sent: the turn is over
                return
            historical = self.first_prompt_history if not self.history_issuing else None
            self.history_issuing = self.history_issuing or bool(historical)
            prompt = ([{"type": "text", "text": historical}] if historical else []) + [{"type": "text", "text": text}]
            try:
                await self.request("session/prompt", {"sessionId": self.thread_id, "prompt": prompt}, timeout=3600.0)
                if historical:
                    if self.on_history_delivered:
                        self.on_history_delivered(self.thread_id)
                    self.first_prompt_history = None
            finally:
                if historical:
                    self.history_issuing = False                # a failed first prompt leaves the history to go with the next one
            if self.on_ok:
                self.on_ok()
        except Exception as e:
            if not self.closed:
                self._write({"type": "system", "subtype": "turn_duration", "durationMs": 0, "timestamp": _ts()})   # the failed turn is over
                if self.on_error:
                    self.on_error(str(e).strip() or type(e).__name__)
        finally:
            if self.running == 1:
                self._context_turn_end()
            self.running -= 1

    EFFORT_OPTION = "reasoning_effort"
    live_config = None            # {option id: the value the program reported after the last change}; filled per adapter in __init__-free fashion by _set_option

    async def _set_option(self, config_id, value):
        """Change one of the session's config options and read the answer back: the option's current value must be the one asked for."""
        if self.live_config is None:
            self.live_config = {}
        r = await self.request("session/set_config_option", {"sessionId": self.thread_id, "configId": config_id, "value": value})
        for opt in r.get("configOptions") or []:
            if opt.get("currentValue") is not None:
                self.live_config[opt.get("id")] = opt.get("currentValue")        # what the program itself says it runs on, for every option it listed (15 Nov 2026: fleet showed the saved setting, not this)
            if opt.get("id") == config_id:
                if opt.get("currentValue") != value:
                    allowed = [o.get("value") for o in opt.get("options") or []]
                    raise RuntimeError(f"{config_id} is still {opt.get('currentValue')!r}; the program offers {allowed}")
                return {"now": opt.get("currentValue")}
        raise RuntimeError(f"the program has no {config_id} option")

    async def set_model(self, model):
        return await self._set_option("model", model)

    async def set_effort(self, level):
        return await self._set_option(self.EFFORT_OPTION, level)

    async def interrupt(self):
        history = getattr(self, "_history_ready", None)
        if self.running and history is not None and not history.is_set():
            self._cancel_queued = True               # still waiting for the history reload: there is nothing at the program to cancel, the prompt is dropped instead
            return True
        if self.running and self.ws and not self.closed:
            await self.ws.send(json.dumps({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": self.thread_id}}))
            return True
        return False

    def close(self):
        self.closed = True
        if self.ws:
            self.ws.close()
        if self._reader:
            self._reader.cancel()
