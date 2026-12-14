"""The Codex runtime for the session manager (phase 12). `codex app-server --listen ws://127.0.0.1:PORT` runs in the manager's own terminal holder
(so it survives a manager restart and stops like any seat), and this module talks JSON-RPC to it over a WebSocket.

The manager already turns a transcript into every seat event (state, turns, tools, receipts, limits). So the adapter does not publish events:
it writes what Codex reports as Claude-shaped transcript records into the seat's own transcript file, and the existing follower and tracker do the rest.
A message goes in with `turn/start` and is answered by the protocol, so there is no typing, no Enter and no hook.
Observed on codex-cli 0.160.0, 9 Nov 2026 (evidence: SG-1/plans/evidence/codex-adapter-20261109/)."""
import asyncio
import json
import re
import os
import time

from .ws import WsClient, WsClosed


def _ts():
    now = time.time()
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + ".%03dZ" % int((now % 1) * 1000)


def _assistant(blocks, usage=None, **extra):
    msg = {"role": "assistant", "content": blocks}
    if usage:
        msg["usage"] = usage
    return dict({"type": "assistant", "message": msg, "timestamp": _ts()}, **extra)


def tool_name(item):
    t = item.get("type")
    if t == "commandExecution":
        return "Bash"
    if t == "fileChange":
        return "Edit"
    if t == "mcpToolCall":
        return f"mcp__{item.get('server') or 'server'}__{item.get('tool') or 'tool'}"
    if t == "dynamicToolCall":
        return str(item.get("tool") or "tool")
    if t == "webSearch":
        return "WebSearch"
    return None


def tool_input(item):
    t = item.get("type")
    if t == "commandExecution":
        return {"command": item.get("command") or ""}
    if t == "fileChange":
        return {"changes": [c.get("path") for c in (item.get("changes") or []) if isinstance(c, dict)][:10]}
    if t in ("mcpToolCall", "dynamicToolCall"):
        return item.get("arguments") if isinstance(item.get("arguments"), dict) else {}
    if t == "webSearch":
        return {"query": item.get("query") or ""}
    return {}


def item_failed(item):
    if item.get("type") == "commandExecution":
        return item.get("status") == "failed" or (item.get("exitCode") not in (None, 0))
    if item.get("type") == "mcpToolCall":
        return bool(item.get("error")) or item.get("status") == "failed"
    return item.get("status") == "failed"


def records_for(msg, usage_state=None):
    """Claude-shaped transcript records for one Codex notification (a list, maybe empty). Pure, so it is tested against recorded sequences."""
    method, params = msg.get("method"), msg.get("params") or {}
    out = []
    if method == "item/completed":
        item = params.get("item") or {}
        kind = item.get("type")
        if kind == "userMessage":
            text = "\n".join(c.get("text", "") for c in item.get("content") or [] if isinstance(c, dict) and c.get("type") == "text")
            rec = {"type": "user", "message": {"role": "user", "content": text}, "timestamp": _ts()}
            if text.lstrip().startswith("<channel "):       # a pushed message: the tracker reads this as the receipt
                rec["origin"] = {"kind": "channel"}
            out.append(rec)
        elif kind == "agentMessage":
            usage = None
            if usage_state and usage_state.get("last"):
                last = usage_state["last"]
                usage = {"input_tokens": int(last.get("inputTokens") or 0), "output_tokens": int(last.get("outputTokens") or 0),
                         "cache_read_input_tokens": int(last.get("cachedInputTokens") or 0)}
                window = int(usage_state.get("modelContextWindow") or 0)
                if window > 0 and last.get("totalTokens"):
                    usage["context_window_size"] = window                                       # the app-server reports the window; the share in use is the last request's tokens
                    usage["context_pct"] = round(100.0 * int(last.get("totalTokens") or 0) / window, 1)
            out.append(_assistant([{"type": "text", "text": item.get("text") or ""}], usage))
        elif kind == "reasoning":
            words = "\n".join(str(x) for x in (item.get("summary") or item.get("content") or []) if str(x).strip())
            if words:
                out.append(_assistant([{"type": "thinking", "thinking": words}]))               # the reasoning summary, shown like Claude's thinking
        elif tool_name(item):
            out.append({"type": "user", "timestamp": _ts(), "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": item.get("id"), "content": str(item.get("aggregatedOutput") or item.get("result") or "")[:2000],
                 **({"is_error": True} if item_failed(item) else {})}]}})
    elif method == "item/started":
        item = params.get("item") or {}
        if tool_name(item):
            out.append(_assistant([{"type": "tool_use", "id": item.get("id"), "name": tool_name(item), "input": tool_input(item)}]))
    elif method == "turn/completed":
        turn = params.get("turn") or {}
        if turn.get("status") == "interrupted":
            out.append({"type": "user", "timestamp": _ts(), "message": {"role": "user", "content": [{"type": "text", "text": "[Request interrupted by user]"}]}})
        elif turn.get("status") == "failed":
            out.extend(error_records((turn.get("error") or {})))
        out.append({"type": "system", "subtype": "turn_duration", "durationMs": int(turn.get("durationMs") or 0), "timestamp": _ts()})
    elif method == "error" and not params.get("willRetry"):
        out.extend(error_records(params.get("error") or {}))
    return out


AUTH_FAILURE_TEXT = re.compile(r"\b401\b|unauthorized|missing bearer|not logged in|log in again|sign in again|invalid(?: or expired)? (?:token|credentials)", re.I)


def error_records(err):
    """Limit and login failures in the shape the tracker already classifies (unavailable.py): a usage limit holds the seat, an expired login says so."""
    info = err.get("codexErrorInfo") if isinstance(err, dict) else None
    name = info if isinstance(info, str) else (next(iter(info)) if isinstance(info, dict) and info else "")
    text = str(err.get("message") or name or "Codex reported an error")[:400]
    base = {"type": "assistant", "isApiErrorMessage": True, "timestamp": _ts(),
            "message": {"model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": text}]}}
    if name in ("usageLimitExceeded", "sessionBudgetExceeded"):
        return [dict(base, error="rate_limit", quotaLimits={"rateLimitType": "seven_day", "resetsAt": err.get("resetsAt") or 0})]
    if name in ("apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded"):
        return [dict(base, error="billing_error")]
    if name == "rateLimitExceeded":
        return [dict(base, error="rate_limit")]
    if name == "serverOverloaded":
        return [dict(base, error="overloaded")]
    status = info.get("httpConnectionFailed", {}).get("httpStatusCode") if isinstance(info, dict) and isinstance(info.get("httpConnectionFailed"), dict) else None
    if name == "unauthorized" or (name == "httpConnectionFailed" and status in (401, 403)) or (not name or name in ("other", "unknown")) and AUTH_FAILURE_TEXT.search(text):
        return [dict(base, error="authentication_failed")]        # a missing login arrives as a plain 401 message, with no codexErrorInfo (Thorne, 12 Nov)
    return [dict(base, error="unknown")]


class CodexRequestError(RuntimeError):
    """An explicit app-server RPC refusal, distinct from a lost or timed-out reply."""
    def __init__(self, error):
        self.code = error.get("code")
        self.data = error.get("data")
        super().__init__(error.get("message") or "the Codex app-server refused the request")


class CodexBusy(RuntimeError):
    """Native compaction was not submitted because the seat is mid-turn, or another compaction was just accepted."""


class CodexUnsupported(RuntimeError):
    """This Codex program does not know the native compaction method."""


_STALE_TURN = re.compile(r"^expected active turn id `([A-Za-z0-9._-]{1,128})` but found `([A-Za-z0-9._-]{1,128})`[.]?$")


class CodexAdapter:
    """One seat's connection to its app-server."""

    on_context = None  # raw native events, before activity previews shorten them
    EFFORT_OPTION = "effort"

    def __init__(self, port, cwd, transcript, model=None, effort=None, bypass=True, on_blocked=None, on_closed=None):
        self.port, self.cwd, self.transcript = port, cwd, transcript
        self.model, self.effort, self.bypass = model, effort, bypass
        self.on_blocked, self.on_closed = on_blocked, on_closed
        self.thread_id, self.turn_id = None, None
        self._root_turn_id = None
        self._turn_completions = 0
        self._delivery_lock = asyncio.Lock()
        self._compact_hold_until = 0.0   # after Codex accepts a compaction its turn/started may still be in flight: a second request is refused until then
        self.ws, self._ids, self._pending, self._reader = None, 0, {}, None
        self.usage, self.approvals = {}, {}
        self.mcp, self.on_mcp = {}, None          # tool server -> {state, error}, as Codex reports each one starting, ready or failed
        self.closed = False
        self.live_config = {}
        self.native_identity = {}
        self.service_config = None
        self.developer_instructions = None
        self.on_text = None

    # ---- plumbing ----------------------------------------------------------------------------------------------
    def _write(self, rec):
        os.makedirs(os.path.dirname(self.transcript), exist_ok=True)
        with open(self.transcript, "a") as f:
            f.write(json.dumps(rec) + "\n")

    async def connect(self, timeout=20.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                self.ws = await WsClient.connect("127.0.0.1", self.port, timeout=2.0)
                break
            except (OSError, WsClosed, asyncio.TimeoutError) as e:
                last = e
                await asyncio.sleep(0.3)
        else:
            raise ConnectionError(f"the Codex app-server did not accept a connection ({last!r})")
        self._reader = asyncio.get_running_loop().create_task(self._read())
        capabilities = {"experimentalApi": True} if self.service_config is not None else {}
        await self.request("initialize", {"clientInfo": {"name": "agentd", "version": "0.15"}, "capabilities": capabilities})
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "method": "initialized"}))

    async def request(self, method, params, timeout=60.0):
        if self.closed:
            raise ConnectionError("the Codex connection is closed")
        self._ids += 1
        rid = self._ids
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}))
        try:
            return await asyncio.wait_for(fut, timeout)
        finally:
            self._pending.pop(rid, None)

    async def _read(self):
        try:
            while True:
                raw = await self.ws.recv()
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if "id" in msg and ("result" in msg or "error" in msg) and "method" not in msg:
                    fut = self._pending.get(msg["id"])
                    if fut and not fut.done():
                        if "error" in msg:
                            fut.set_exception(CodexRequestError(msg["error"] or {}))
                        else:
                            fut.set_result(msg.get("result") or {})
                elif "method" in msg and "id" in msg:                  # the server asks: an approval or a question
                    await self._server_request(msg)
                else:
                    self._notify(msg)
        except (WsClosed, ConnectionError, asyncio.CancelledError):
            pass
        finally:
            self.closed = True
            for fut in list(self._pending.values()):
                if not fut.done():
                    fut.set_exception(ConnectionError("the Codex connection ended"))
            if self.on_closed:
                self.on_closed()

    def _notify(self, msg):
        method, params = msg.get("method"), msg.get("params") or {}
        if params.get("threadId") and self.thread_id and params["threadId"] != self.thread_id:
            return
        if self.on_context:
            self.on_context(msg)
        if isinstance(method, str) and method.startswith("item/"):
            active = {self.turn_id, self._root_turn_id} - {None}
            if not active or params.get("turnId") not in active:
                return  # background results must not resurrect an ended turn or pollute its successor
        if method == "thread/tokenUsage/updated":
            self.usage = params.get("tokenUsage") or {}
        elif method == "mcpServer/startupStatus/updated" and params.get("name"):
            self.mcp[params["name"]] = {"state": params.get("status"), "error": params.get("error")}
            if self.on_mcp:
                self.on_mcp(dict(self.mcp))
        elif method == "item/agentMessage/delta" and self.on_text and params.get("delta"):
            self.on_text(params["delta"])
        elif method == "turn/started":
            turn = params.get("turn") or {}
            self.turn_id = turn.get("id")
            self._root_turn_id = turn.get("rootTurnId") or self.turn_id
        elif method == "turn/completed":
            turn = params.get("turn") or {}
            active = {self.turn_id, self._root_turn_id} - {None}
            if active and turn.get("id") not in active and turn.get("rootTurnId") not in active:
                return  # an older turn's late completion must not end the current turn
            self.turn_id = self._root_turn_id = None
            self._turn_completions += 1
        for rec in records_for(msg, self.usage):
            self._write(rec)

    async def _server_request(self, msg):
        """Approvals and questions. They are shown as "blocked" and answered through `approve`."""
        if self.service_config is not None:
            await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {
                "code": -32601, "message": "The Codex voice service only permits its configured voice tools.",
            }}))
            return
        self.approvals[msg["id"]] = msg
        if self.on_blocked:
            self.on_blocked(msg)

    async def approve(self, request_id, decision):
        msg = self.approvals.pop(request_id, None)
        if msg is None:
            raise KeyError("no such approval")
        result = {"decision": "accept" if decision == "allow" else "decline"}
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": request_id, "result": result}))

    # ---- the seat's life -------------------------------------------------------------------------------------------
    def _thread_params(self):
        p = {"cwd": self.cwd}
        if self.model:
            p["model"] = self.model
        if self.effort:
            p["config"] = {"model_reasoning_effort": self.effort}
        if self.service_config is not None:
            p.update(config=self.service_config, approvalPolicy="never", sandbox="read-only")
            if self.developer_instructions:
                p["developerInstructions"] = self.developer_instructions
        elif self.bypass:
            p["approvalPolicy"] = "never"
            p["sandbox"] = "danger-full-access"
        return p

    def _restore_active_turn(self, thread, completions):
        if self.turn_id is not None or completions != self._turn_completions:
            return  # a newer live notification wins over the resume snapshot
        active = next((t for t in reversed(thread.get("turns") or []) if t.get("status") == "inProgress"), None)
        if active:
            self.turn_id = active.get("id")
            self._root_turn_id = active.get("rootTurnId") or self.turn_id

    UNKNOWN_THREAD_WORDS = ("no rollout found", "invalid session id", "invalid thread id")
    resume_skipped = None       # set when a resume was asked for and Codex had no such thread: why, and which id

    async def start_thread(self, resume=None):
        """Start or resume the seat's thread. Codex files its rollouts under ITS OWN thread id. An id the manager made up (or a thread whose rollout is gone) has none, and
        Codex refuses to resume it ("no rollout found for thread id ..."), which left the seat stuck in `starting` (17 Nov 2026, the Codex cutover). Then a fresh thread is
        started instead and the skip is recorded in `resume_skipped`, so it is said, never silent. Any other failure is raised as before."""
        if resume:
            self.thread_id = resume
        completions = self._turn_completions
        try:
            r = await self.request("thread/resume" if resume else "thread/start", dict(self._thread_params(), **({"threadId": resume} if resume else {})))
        except CodexRequestError as e:
            # Codex says "no rollout found for thread id" for a UUID it never wrote and "invalid session id: ..." for an id that is not a UUID at all (a manager-made ULID).
            # Both mean it does not know this conversation. (Found live 18 Nov: the first version of this guard only knew the first wording.)
            if not resume or not any(w in str(e).lower() for w in self.UNKNOWN_THREAD_WORDS):
                raise
            self.resume_skipped = f"Codex has no conversation for thread {str(resume)[:8]}, so the seat started a new conversation"
            self.thread_id, resume = None, None
            r = await self.request("thread/start", self._thread_params())
        thread = r.get("thread") or {}
        self.thread_id = thread.get("id") or resume
        self._remember_config(r)
        self._restore_active_turn(thread, completions)
        return self.thread_id

    async def reattach(self, thread_id):
        """The app-server survives a manager restart. Restore its live turn as well as its thread."""
        self.thread_id = thread_id
        completions = self._turn_completions
        r = await self.request("thread/resume", dict(self._thread_params(), threadId=thread_id))
        self._remember_config(r)
        self._restore_active_turn(r.get("thread") or {}, completions)

    def _remember_config(self, reply):
        self.native_identity = {k: reply[k] for k in ("modelProvider", "model", "cwd") if reply.get(k) is not None}
        for field, native in (("model", "model"), ("effort", "reasoningEffort")):
            if reply.get(native) is not None:
                self.live_config[field] = reply[native]

    async def deliver(self, text):
        """Serialise sends and use the ID Codex acknowledged. Never retry an uncertain send."""
        async with self._delivery_lock:
            item = [{"type": "text", "text": text}]
            for attempt in range(2):
                completions = self._turn_completions
                active = self.turn_id
                if active:
                    self._root_turn_id = self._root_turn_id or active
                    method = "turn/steer"
                    params = {"threadId": self.thread_id, "expectedTurnId": active, "input": item}
                else:
                    method = "turn/start"
                    extra = {k: v for k, v in (("model", self.model), ("effort", self.effort)) if v}
                    params = dict({"threadId": self.thread_id, "input": item, "summary": "auto"}, **extra)
                try:
                    result = await self.request(method, params)
                except CodexRequestError as error:
                    mismatch = _STALE_TURN.fullmatch(str(error))
                    if attempt or method != "turn/steer" or not mismatch or mismatch.group(2) != active:
                        raise
                    # Only this explicit refusal proves no input was accepted. A timeout,
                    # disconnect or generic error can never cause another send.
                    if completions == self._turn_completions:
                        self.turn_id = mismatch.group(1)
                    continue  # a completion during the refusal may now require turn/start
                if completions == self._turn_completions:
                    if method == "turn/steer" and result.get("turnId"):
                        self.turn_id = result["turnId"]
                    elif method == "turn/start" and (result.get("turn") or {}).get("id"):
                        turn = result["turn"]
                        self.turn_id = turn["id"]
                        self._root_turn_id = turn.get("rootTurnId") or self.turn_id
                        if self.model:
                            self.live_config["model"] = self.model
                        if self.effort:
                            self.live_config["effort"] = self.effort
                return result

    COMPACT_HOLD_S = 10.0

    async def compact(self):
        """Ask Codex's own app-server to compact this seat's conversation (`thread/compact/start`; its reply is an empty object, and the compaction runs as a turn that is
        reported by the usual turn notifications). Returns only when Codex has ACCEPTED the request. Never types anything and never falls back to a prompt.
        Refuses, plainly and without sending, while a turn is open, while a delivery or another compaction is being submitted, or in the moment after one was accepted.
        An explicit refusal from Codex is raised as CodexRequestError (an unknown method as CodexUnsupported); a lost or timed-out reply is raised as it is and is NEVER retried,
        because the compaction may have started."""
        if self.closed or self.ws is None:
            raise ConnectionError("the Codex connection is closed")
        if not self.thread_id:
            raise RuntimeError("the seat has no Codex conversation to compact yet")
        if self._delivery_lock.locked() or self.turn_id or time.monotonic() < self._compact_hold_until:
            raise CodexBusy("Codex is busy with a turn or a compaction")
        async with self._delivery_lock:                        # one submission at a time, and never beside a message being delivered
            if self.turn_id:
                raise CodexBusy("Codex is busy with a turn")
            try:
                await self.request("thread/compact/start", {"threadId": self.thread_id})
            except CodexRequestError as error:
                text = str(error).lower()
                if error.code in (-32601, -32600) and ("unknown variant" in text or "method not found" in text or "unknown method" in text):
                    raise CodexUnsupported("this Codex version does not know native compaction") from error
                raise
            self._compact_hold_until = time.monotonic() + self.COMPACT_HOLD_S
        return {"accepted": True}

    async def export_history(self):
        """Read complete native items, not the activity transcript's previews."""
        result = await self.request("thread/read", {"threadId": self.thread_id, "includeTurns": True})
        thread = result.get("thread")
        if not isinstance(thread, dict) or thread.get("id") != self.thread_id or not isinstance(thread.get("turns"), list):
            raise RuntimeError("Codex did not return the requested conversation history")
        return thread

    async def available_models(self):
        """The models THIS account can use, from Codex's own `model/list` (ids and model names, lower case). None when Codex cannot say (an older program, or the call failed), so
        a caller never refuses on a list it did not get."""
        names, cursor = set(), None
        try:
            for _ in range(20):
                r = await self.request("model/list", {"includeHidden": True, **({"cursor": cursor} if cursor else {})}, timeout=15.0)
                for m in r.get("data") or []:
                    for key in ("id", "model"):
                        if isinstance(m.get(key), str):
                            names.add(m[key].lower())
                cursor = r.get("nextCursor")
                if not cursor:
                    break
        except Exception:
            return None
        return names or None

    async def inject_items(self, items):
        """Append raw Responses API items to this thread's model-visible history without a turn (Cross Model Context: how another runtime's history reaches Codex).
        An empty list is not sent. A refusal raises with Codex's own words."""
        if not items:
            return 0
        await self.request("thread/inject_items", {"threadId": self.thread_id, "items": items})
        return len(items)

    async def set_model(self, model):
        self.model = model
        return await self._setting_readback("model", model)

    async def set_effort(self, level):
        self.effort = level
        return await self._setting_readback("effort", level)

    async def _setting_readback(self, field, value):
        # Settings remain next-turn overrides. The manager's saved value is not proof
        # that Codex has applied it. Only thread/read supplies the program's own state.
        readback = {}
        try:
            r = await self.request("thread/read", {"threadId": self.thread_id, "includeTurns": False}, timeout=10)
            thread = r.get("thread") or {}
            readback = {"model": thread.get("model"), "effort": thread.get("reasoningEffort")}
        except (RuntimeError, ConnectionError, asyncio.TimeoutError):
            pass  # new threads and older app-servers may have no readback yet
        if readback.get(field) == value:
            self.live_config[field] = value
        else:
            # Clear stale thread-start config so _record_live_config does not overwrite
            # the newly requested setting back to the old thread default before turn/start.
            self.live_config.pop(field, None)
        return {"applies": "from the next message", "readback": readback,
                "confirmed": readback.get(field) == value}

    async def interrupt(self):
        if self.turn_id:
            await self.request("turn/interrupt", {"threadId": self.thread_id, "turnId": self.turn_id})
            return True
        return False

    def close(self):
        self.closed = True
        if self.ws:
            self.ws.close()
        if self._reader:
            self._reader.cancel()
