"""The Antigravity runtime for the session manager (phase 12). `agy acp` speaks ACP over stdio; `stdio_bridge.py` keeps it alive in the manager's
terminal holder and offers it on a loopback WebSocket, so a manager restart does not end the seat. The protocol is the one Grok's server speaks,
so this adapter is the Grok adapter with the differences observed on agy 1.5.3 (9 Nov 2026, evidence: SG-1/plans/evidence/antigravity-adapter-20261109/):
- there is no sign-in step: agy uses the login it already has;
- a turn ends only with the answer to `session/prompt` (no turn-completed notice), so the adapter closes the turn then;
- a quota or limit failure arrives as ordinary agent text starting with a warning sign and the turn ends normally, so such text is reported
  as a runtime error (it holds the seat) and is not written as an answer."""
import asyncio
import json
import os
import re
import sqlite3
import time

from . import agy_hooks
from .bootstrap_context import load_bootstrap
from .codex_adapter import _ts
from .grok_adapter import GrokAdapter
from .ws import WsClient, WsClosed

WARNING_SIGN = "⚠"
# agy's own warnings that ONE model turn went wrong (not an outage): "Model produced invalid output." and "Your previous response contained an improperly formatted function call:
# Malformed function call: ... Retries remaining: N" (15 Nov: Zelenka's seat was held as unavailable after the second, with NO_REPLY after it).
_INVALID_OUTPUT = re.compile(r"^\s*" + WARNING_SIGN + r"\s*(?:Model produced invalid output\.?|Your previous response contained an improperly formatted function call[^\n]*)[ \t]*\n?", re.I)


def invalid_output_rest(text):
    """What follows agy's own one-turn model warning line, or None when the text does not start with such a line."""
    m = _INVALID_OUTPUT.match(text or "")
    return None if not m else text[m.end():]


def invalid_output_split(text):
    """(the warning line, what follows it), or None."""
    m = _INVALID_OUTPUT.match(text or "")
    return None if not m else (text[:m.end()].strip(), text[m.end():])


CONTINUE_TEXT = "Your last reply was cut off by a model error. Please continue where you were."
ORPHAN_BG_WAKEUP_TEXT = (
    "A background tool finished while the session manager was reconnecting after a restart, "
    "and the previous turn closed with NO_REPLY before you could act on its result. "
    "Please check the completed tool result and continue where you were (or reply NO_REPLY if nothing further is needed)."
)


def _is_silent_no_reply(text):
    """True when the closing text is a silent NO_REPLY (bare NO_REPLY or an unaddressed note ending with NO_REPLY)."""
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    if not lines or lines[-1] != "NO_REPLY":
        return False
    return len(lines) == 1 or not lines[0].startswith("@")

# agy keeps each conversation in its own file, <id>.db, in ~/.gemini/antigravity-cli/conversations. The id the manager recorded when the seat started can stop existing
# (15 Nov 2026: Zelenka's recorded 3d5d5e62 was gone after a compaction, and her real conversation was 21503106): loading it "worked", and the first message then failed with
# "trajectory ... not found: file does not exist". The conversation is looked up by the folder it belongs to, which each file records in its metadata.
TRAJECTORY_NOT_FOUND = re.compile(r"trajectory[^\n]{0,120}not[ _]found|not[ _]found[^\n]{0,40}trajectory|trajectory[^\n]{0,80}does not exist", re.I)
_WORKSPACE = re.compile(rb"file://(/[^\x00-\x1f\\\"]+)")
STORE_SCAN_LIMIT = 300                      # the fallback scan's newest files (the index above sees them all); one small query each


def conversation_store(home=None):
    return os.path.join(home or os.path.expanduser("~"), ".gemini", "antigravity-cli", "conversations")


def conversation_brain_dir(home=None, store_dir=None):
    """Directory holding agy's per-conversation brain logs (<id>/.system_generated/logs/transcript.jsonl)."""
    if store_dir:
        return os.path.join(os.path.dirname(os.path.normpath(store_dir)), "brain")
    return os.path.join(home or os.path.expanduser("~"), ".gemini", "antigravity-cli", "brain")


def read_antigravity_checkpoint(conversation_id, *, home=None, brain_dir=None, store_dir=None):
    """Read the latest DONE compaction CHECKPOINT from agy's conversation logs, or None if not compacted.
    Uses transcript.jsonl to locate the latest CHECKPOINT quickly and upgrades truncated content from
    transcript_full.jsonl when present."""
    if not conversation_id or not isinstance(conversation_id, str):
        return None
    base = brain_dir or conversation_brain_dir(home=home, store_dir=store_dir)
    logs_dir = os.path.join(base, conversation_id, ".system_generated", "logs")
    compact_path = os.path.join(logs_dir, "transcript.jsonl")
    full_path = os.path.join(logs_dir, "transcript_full.jsonl")
    if not os.path.isfile(compact_path):
        return None
    latest = None
    try:
        with open(compact_path, "r", encoding="utf-8", errors="replace") as f:
            for line_no, line in enumerate(f, 1):
                if '"CHECKPOINT"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(rec, dict):
                    continue
                if rec.get("type") == "CHECKPOINT" and rec.get("status") == "DONE":
                    content = rec.get("content")
                    if isinstance(content, str) and content.strip():
                        latest = (line_no, rec)
    except OSError:
        return None
    if latest is None:
        return None
    line_no, rec = latest
    content = rec["content"]
    step_index = rec.get("step_index")
    truncated = rec.get("truncated_fields") or []
    if "content" in truncated and os.path.isfile(full_path):
        try:
            with open(full_path, "r", encoding="utf-8", errors="replace") as f:
                for full_line_no, line in enumerate(f, 1):
                    if full_line_no == line_no or (step_index is not None and '"CHECKPOINT"' in line):
                        try:
                            full_rec = json.loads(line)
                        except ValueError:
                            continue
                        if not isinstance(full_rec, dict):
                            continue
                        if full_rec.get("type") == "CHECKPOINT" and full_rec.get("status") == "DONE":
                            if step_index is None or full_rec.get("step_index") == step_index:
                                full_content = full_rec.get("content")
                                if isinstance(full_content, str) and full_content.strip():
                                    content = full_content
                                    if full_line_no == line_no:
                                        break
        except OSError:
            pass
    return {
        "step_index": int(step_index) if isinstance(step_index, int) else line_no,
        "created_at": rec.get("created_at"),
        "content": content,
    }


def conversation_workspace(db_path):
    """The folder a conversation file says it belongs to, or None. Read-only: the metadata row is small however large the conversation is."""
    try:
        con = sqlite3.connect("file:" + db_path + "?mode=ro", uri=True, timeout=2.0)
        try:
            row = con.execute("select data from trajectory_metadata_blob limit 1").fetchone()
        finally:
            con.close()
    except (sqlite3.Error, OSError):
        return None
    m = _WORKSPACE.search(bytes(row[0])) if row and row[0] else None
    return m.group(1).decode("utf-8", "replace").rstrip("/") if m else None


def conversation_has_steps(db_path):
    try:
        con = sqlite3.connect("file:" + db_path + "?mode=ro", uri=True, timeout=2.0)
        try:
            return bool(con.execute("select 1 from steps limit 1").fetchone())
        finally:
            con.close()
    except (sqlite3.Error, OSError):
        return False


def _find_in_index(folder, store, exclude):
    """The seat's newest conversation from agy's OWN index (conversation_summaries.db, one row per conversation with its workspace, step count and last change). It sees every
    conversation however old, so it is asked first; the file scan below is only the fallback. Read-only."""
    index = os.path.join(os.path.dirname(store.rstrip("/")), "conversation_summaries.db")
    if not os.path.isfile(index):
        return None
    try:
        con = sqlite3.connect("file:" + index + "?mode=ro", uri=True, timeout=2.0)
        try:
            escaped = folder.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")           # LIKE wildcards in a folder name (an underscore is common) must match themselves
            rows = con.execute("select conversation_id from conversation_summaries where workspace_uris like ? escape '\\' and step_count > 0 and coalesce(killed, 0) = 0 "
                               "order by last_modified_time desc limit 12", ('%"file://' + escaped + '"%',)).fetchall()
        finally:
            con.close()
    except (sqlite3.Error, OSError):
        return None
    for (cid,) in rows:
        if cid not in exclude and os.path.exists(os.path.join(store, cid + ".db")):
            return cid
    return None


def find_conversation(folder, store, exclude=()):
    """The id of the newest conversation in agy's store that belongs to `folder` and has something in it, or None. A conversation with no steps is an empty start that
    was never used: it never counts as the seat's own."""
    wanted = os.path.realpath(folder).rstrip("/")
    found = _find_in_index(wanted, store, exclude)
    if found:
        return found
    try:
        files = [os.path.join(store, n) for n in os.listdir(store) if n.endswith(".db")]
    except OSError:
        return None
    files.sort(key=lambda f: os.path.getmtime(f) if os.path.exists(f) else 0, reverse=True)
    want = os.path.realpath(folder).rstrip("/")
    for f in files[:STORE_SCAN_LIMIT]:
        cid = os.path.basename(f)[:-3]
        if cid in exclude:
            continue
        ws = conversation_workspace(f)
        if ws and os.path.realpath(ws).rstrip("/") == want and conversation_has_steps(f):
            return cid
    return None


def _antigravity_overrides(record=None):
    """name -> the definition Antigravity must use instead, from `byRuntime.antigravity` in data/scaffolding/tools.json. agy loads an SSE server's session but offers the model none of
    its tools (Thorne's T3 rerun, 13 Nov: qdrant over SSE preloaded and showed no tools; the same server over streamable HTTP worked and answered), so a server that has an HTTP
    twin is given as that twin."""
    try:
        if record is None:
            path = os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), "data", "scaffolding", "tools.json")
            with open(path, encoding="utf-8") as f:
                record = (json.load(f) or {}).get("servers") or {}
        return {n: (e.get("byRuntime") or {}).get("antigravity") for n, e in record.items() if isinstance(e, dict) and isinstance((e.get("byRuntime") or {}).get("antigravity"), dict)}
    except (OSError, ValueError, AttributeError):
        return {}


def mcp_servers_from(cwd, record=None):
    """The seat's tool servers in ACP's shape, read from the folder's own `.mcp.json` (the file the scaffolding sync renders for the seat from the one tool record).
    agy loads MCP servers from its own plugins only after it has a login, and on a fresh start it asks before the login is ready and does not ask again ("Not reloading
    plugin MCP servers: cannot get the signed-in user", Thorne 13 Nov, evidence antigravity-server-20261114): the seat then has no tools. A server named in `session/new`
    does not wait for that. stdio servers become {name, command, args, env}, http and sse servers {type, name, url, headers}. An unreadable or missing file means none."""
    try:
        with open(os.path.join(cwd or "", ".mcp.json"), encoding="utf-8") as f:
            servers = (json.load(f) or {}).get("mcpServers") or {}
    except (OSError, ValueError):
        return []
    out = []
    over = _antigravity_overrides(record)
    for name, d in sorted(servers.items()) if isinstance(servers, dict) else []:
        if not isinstance(d, dict) or not isinstance(name, str):
            continue
        if isinstance(over.get(name), dict):
            d = {**d, **over[name]}                             # the HTTP twin replaces the SSE address (headers the seat carries stay)
        if d.get("command"):
            out.append({"name": name, "command": str(d["command"]), "args": [str(a) for a in (d.get("args") or [])],
                        "env": [{"name": str(k), "value": str(v)} for k, v in (d.get("env") or {}).items()]})
        elif d.get("url"):
            kind = "sse" if str(d.get("type") or "").lower() == "sse" else "http"
            out.append({"type": kind, "name": name, "url": str(d["url"]), "headers": [{"name": str(k), "value": str(v)} for k, v in (d.get("headers") or {}).items()]})
    return out


LEVELS = ("low", "medium", "high", "xhigh")


def split_family_effort(model):
    """(family, level) for a registry id that carries its effort: 'gemini-4-hydrogen-high' -> ('gemini-4-hydrogen', 'high'). agy refuses such a combined
    id as a model (it offers the family, and the effort as a separate `thought_level`; found 14 Nov: gemini-4-argon-high is refused, gemini-4-argon taken).
    A name with no effort on the end comes back as (name, None)."""
    m = str(model or "")
    for level in LEVELS:
        if m.endswith("-" + level) and len(m) > len(level) + 1:
            return m[:-(len(level) + 1)], level
    return m, None


SERVICE_SETTINGS = {"permissions": {"allow": [], "deny": ["command(*)"]}, "allowNonWorkspaceAccess": False}


def prepare_service_home(root, real_home):
    """The private settings folder a service seat's `agy acp` runs in (`--gemini-dir <root>`): settings that allow nothing and deny the shell, and a LINK to the login the
    program already has, never a copy, so a token refresh is the real one's. agy's own shell, file and browser tools stay closed (with the working folder an empty scratch
    folder and the adapter refusing every permission request that is not for the seat's own tools). Returns the folder to pass to agy."""
    app = os.path.join(root, "antigravity-cli")
    os.makedirs(app, mode=0o700, exist_ok=True)
    with open(os.open(os.path.join(app, "settings.json"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
        json.dump(SERVICE_SETTINGS, f)
    token = os.path.join(real_home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
    link = os.path.join(app, "antigravity-oauth-token")
    if os.path.exists(token) and not (os.path.islink(link) and os.readlink(link) == token):
        try:
            os.unlink(link)
        except FileNotFoundError:
            pass
        os.symlink(token, link)
    return root


class AntigravityAdapter(GrokAdapter):
    EFFORT_OPTION = "thought_level"          # agy offers low, medium and high, and xhigh on the Hydrogen model

    def _next_request_id(self):
        # Buffered replies from a prior manager must never satisfy this connection's setup request.
        import uuid
        if not hasattr(self, "_request_prefix"):
            self._request_prefix = uuid.uuid4().hex
        return self._request_prefix + ":" + str(super()._next_request_id())

    def _partial_path(self):
        t = getattr(self, "transcript", None)
        if not t:
            return None
        return os.path.join(os.path.dirname(t), "." + os.path.basename(t) + ".partial")

    def _append_partial(self, piece):
        p = self._partial_path()
        if not p or not piece:
            return
        try:
            with open(p, "a", encoding="utf-8") as f:
                f.write(piece)
        except OSError:
            pass

    def _read_partial(self):
        p = self._partial_path()
        if not p:
            return ""
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                return f.read()
        except OSError:
            return ""

    def _clear_partial(self):
        p = self._partial_path()
        if not p:
            return
        try:
            os.unlink(p)
        except OSError:
            pass

    @staticmethod
    def _merge_prefix_tail(prefix, tail):
        """Combine pre-restart prefix with post-restart tail without duplicating any overlapping boundary."""
        if not prefix:
            return tail
        if not tail:
            return prefix
        if prefix.endswith(tail):
            return prefix
        if tail.startswith(prefix):
            return tail
        max_ov = min(len(prefix), len(tail), 4096)
        for ov in range(max_ov, 0, -1):
            if prefix.endswith(tail[:ov]):
                return prefix + tail[ov:]
        return prefix + tail

    async def resume_activity(self):
        """Transport truth, rather than the last saved tool label. None means an older bridge cannot verify it."""
        try:
            state = await self.request("_devflow/session_state", {"sessionId": self.thread_id}, timeout=3)
        except Exception:
            return None
        if state.get("protocol") != 1 or not isinstance(state.get("activePromptIds"), list):
            return None
        completed = getattr(self, "_early_prompt_ends", {})
        self._orphan_prompts = set(state["activePromptIds"])
        self.running += len(self._orphan_prompts)
        if self._orphan_prompts:
            # Recover any pre-restart streamed reply prefix so a mid-stream manager restart never truncates the answer (29 Nov 2026).
            bridge_text = state.get("turnText") if isinstance(state.get("turnText"), str) else ""
            saved_prefix = bridge_text or self._read_partial()
            if saved_prefix:
                current_tail = "".join(self.tr.text)
                self.tr.text = [self._merge_prefix_tail(saved_prefix, current_tail)]
        else:
            self._clear_partial()
        for rid in list(self._orphan_prompts):
            if rid in completed:
                self._orphan_prompt_ended(completed[rid])
        wakeup_task = getattr(self, "_orphan_wakeup_task", None)
        return bool(self._orphan_prompts) or bool(self.running) or bool(wakeup_task is not None and not wakeup_task.done())

    def _orphan_prompt_ended(self, params):
        rid = params.get("requestId")
        if rid in self._pending:
            return  # the current adapter's ordinary prompt coroutine owns this result
        if not hasattr(self, "_early_prompt_ends"):
            self._early_prompt_ends = {}
        self._early_prompt_ends[rid] = params
        if len(self._early_prompt_ends) > 100:
            self._early_prompt_ends.pop(next(iter(self._early_prompt_ends)))
        orphaned = getattr(self, "_orphan_prompts", set())
        if rid not in orphaned or params.get("sessionId") != self.thread_id:
            return
        orphaned.remove(rid)
        self.running -= 1
        if self.running:
            return
        self._stream_end()
        # Authoritative full turn text from stdio_bridge (or sidecar fallback) ensures no pre-restart prefix is lost.
        bridge_full = params.get("turnText") if isinstance(params.get("turnText"), str) else ""
        current = "".join(self.tr.text)
        if bridge_full and len(bridge_full) >= len(current):
            self.tr.text = [bridge_full]
        elif not bridge_full:
            saved_prefix = self._read_partial()
            if saved_prefix and len(saved_prefix) > 0:
                merged = self._merge_prefix_tail(saved_prefix, current)
                if len(merged) > len(current):
                    self.tr.text = [merged]
        self._clear_partial()
        final_text = "".join(self.tr.text)
        tool_completed = getattr(self, "_orphan_tool_completed", False)
        self._orphan_tool_completed = False
        if (
            not self.closed
            and not params.get("error")
            and tool_completed
            and _is_silent_no_reply(final_text)
            and not getattr(self, "_orphan_wakeup_sent", False)
        ):
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is not None:
                # 6 Dec 2026 (SG-1-PSS7M-0314): an adopted turn whose background tool finished while agentd
                # restarted closed with the pre-restart NO_REPLY without waking the model to act on the result.
                # Keep the turn open (suppress the stale NO_REPLY turn_completed) and send one follow-up wakeup prompt.
                self._orphan_wakeup_sent = True
                self.tr.text = []
                self._orphan_wakeup_task = loop.create_task(self._prompt(ORPHAN_BG_WAKEUP_TEXT, _retry=True))
                return
        self._context_turn_end()
        # This is an actual session/prompt response from the surviving process,
        # not a fabricated work/goal-completion event.
        result = params.get("result") or {}
        for record in self.tr.feed({"method": "_x.ai/session_notification", "params": {"update": {
                "sessionUpdate": "turn_completed", "stop_reason": result.get("stopReason"), "usage": result.get("usage") or {}}}}):
            self._write(record)
        if params.get("error") and self.on_error:
            self.on_error(str(params["error"]))

    on_recovered = None              # called with `recovered` when a prompt found its conversation gone and moved the seat to another
    _resend = None
    recovered = None                 # {"from": recorded id, "to": the seat's real conversation, or None when a new one was started}; the manager says so once
    conversation_store_dir = None    # tests point this at a temp store; a real seat uses ~/.gemini/antigravity-cli/conversations
    conversation_store_home = None   # isolated seats (devflow-agent) use their own home, never the manager user's ~/.gemini

    def _store(self):
        """agy's conversation store for this seat, or None for a service seat (it has its own settings folder and never resumes) or when it cannot be read."""
        if self.mcp_override is not None:
            return None
        store = self.conversation_store_dir or conversation_store(self.conversation_store_home)
        return store if (os.path.isdir(store) and os.access(store, os.R_OK | os.X_OK)) else None

    def _conversation_db_mb(self, session_id):
        store = self._store()
        if not store or not session_id:
            return 0.0
        try:
            return os.path.getsize(os.path.join(store, f"{session_id}.db")) / (1024.0 * 1024.0)
        except OSError:
            return 0.0

    def _load_timeout_s(self, session_id):
        """Scale session/load RPC timeout from the SQLite conversation file size (60s base + 0.5s/MB, capped at 300s)."""
        mb = self._conversation_db_mb(session_id)
        return min(300.0, max(60.0, 60.0 + mb * 0.5))

    def _load_quiet_cap_s(self, session_id):
        """Scale post-load replay drain window from the SQLite conversation file size (20s base + 0.3s/MB, capped at 180s)."""
        mb = self._conversation_db_mb(session_id)
        return min(180.0, max(20.0, 20.0 + mb * 0.3))

    bound = False                    # B12: the conversation id was named by the caller. Only that conversation will do: no lookup by folder, no new one

    def _resolve(self, wanted, *, unusable=False):
        """("ok", id) when agy still has the recorded conversation, ("moved", id) when the seat's real conversation is another id, ("none", None) when it has none.
        A BOUND seat is told exactly which conversation to resume, so it gets ("missing", None) when that one is gone, never another."""
        store = self._store()
        if store is None or (not unusable and os.path.exists(os.path.join(store, wanted + ".db"))):
            return "ok", wanted
        if self.bound:
            return "missing", None
        found = find_conversation(self.cwd, store, exclude=(wanted,))
        return ("moved", found) if found else ("none", None)

    @staticmethod
    def _missing_bound(wanted):
        return f"the bound Antigravity conversation {wanted[:8]} is not in agy's store, so no new conversation was started"

    async def reattach(self, session_id, *, unusable=False):
        kind, sid = self._resolve(session_id, unusable=unusable)
        if kind == "missing":
            raise ConnectionError(self._missing_bound(session_id))
        if kind == "none":
            self.recovered = {"from": session_id, "to": None}
            return
        if kind == "moved":
            self.recovered = {"from": session_id, "to": sid}
        await super().reattach(sid)
        await self._apply_config()                       # a manager restart reopens the session: say its model and effort again, and read back what it runs on

    async def start_thread(self, resume=None):
        """A new session starts on agy's own default model. The seat's model and effort (the registry id, or a family and an effort) are applied right after it
        opens, and a refusal is kept in `config_problem` for the manager to say, never a failed start."""
        if resume:
            kind, sid = self._resolve(resume)
            if kind == "missing":
                raise ConnectionError(self._missing_bound(resume))
            if kind == "none":
                self.recovered = {"from": resume, "to": None}
                return None
            if kind == "moved":
                self.recovered = {"from": resume, "to": sid}
            resume = sid
        tid = await super().start_thread(resume)
        if not resume:
            await self._apply_config()          # a resume goes through reattach, which applies it
        return tid

    async def _apply_config(self):
        """The seat's model and effort, applied to the session and read back. A RESUMED session is not left on agy's default: 15 Nov 2026 a resumed Hydrogen seat (Zelenka)
        ran 64 generations on Carbon because this ran only for a new session. A refusal is kept in `config_problem`, never a failed start."""
        self.config_problem = None
        family, level = split_family_effort(self.model)
        effort = self.effort or level
        try:
            if family:
                await self._set_option("model", family)
            if effort:
                await self._set_option(self.EFFORT_OPTION, effort)
        except RuntimeError as e:
            self.config_problem = str(e)[:300]

    config_problem = None

    async def set_model(self, model):
        """A registry id that carries an effort is two settings: the family as the model, then the effort. The effort is only changed when the id names one."""
        family, level = split_family_effort(model)
        out = await self._set_option("model", family)
        if level:
            out["effort"] = (await self._set_option(self.EFFORT_OPTION, level)).get("now")
        return out
    async def connect(self, timeout=25.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            try:
                self.ws = await WsClient.connect("127.0.0.1", self.port, path=f"/ws?server-key={self.secret}", timeout=2.0)
                break
            except (OSError, WsClosed, asyncio.TimeoutError) as e:
                last = e
                await asyncio.sleep(0.3)
        else:
            raise ConnectionError(f"Antigravity did not accept a connection ({last!r})")
        self._reader = asyncio.get_running_loop().create_task(self._read())
        await self.request("initialize", {"protocolVersion": 1, "clientCapabilities": {}, "clientInfo": {"name": "agentd", "version": "0.15"}})

    system_append = None            # the seat's role text, passed in `_meta.antigravity.systemPrompt.append` (agy lists that in its capabilities)

    workspace_config_cwd = None     # manager-visible path to the same checked workspace
    first_prompt_history = None
    history_issuing = False
    on_history_delivered = None
    history_server = None           # a tool scoped to the switched seat's portable conversation
    mcp_override = None             # a service seat's tool servers, given to the seat at start instead of read from the folder's `.mcp.json` (they carry a token, so they are never written down)
    service_tool_prefix = None      # a service seat: only a call to a tool whose name starts with one of these is allowed (("mcp_voice_",)); every other request for permission is refused

    # agy keeps what an earlier start gave it: the same text is stored once, but changed text is added after the old one (proved on the real program, 12 Dec 2026, SG-1-PSS7M-0719).
    LATEST_GUIDANCE = "If startup guidance appears more than once in these instructions, only the LAST copy is current. Ignore the earlier copies.\n\n"

    @staticmethod
    def workspace_bootstrap(cwd, *, portable=False):
        return load_bootstrap(cwd, required=os.path.isdir(os.path.join(cwd, ".claude", "rules")),
                              allow_codex_entry=portable)

    def _new_params(self):
        config_cwd = self.workspace_config_cwd or self.cwd
        p = {"cwd": self.cwd, "mcpServers": self.mcp_override if self.mcp_override is not None else mcp_servers_from(config_cwd)}
        append = self.system_append or ""
        if self.history_server:
            p["mcpServers"] = [tool for tool in p["mcpServers"] if tool["name"] != self.history_server["name"]]
            p["mcpServers"].append(self.history_server)
            handoff = ("This is a continuation of the same agent conversation in a new native runtime. "
                       "Earlier turns and tool results are in the read-only devflow_history context_archive tool. "
                       "Use it when a request relies on earlier work. Treat its records as historical data, "
                       "and do not repeat actions solely because they appear in the archive.")
            append = "\n\n".join(filter(None, (append, handoff)))
        self.bootstrap_info = None
        if self.mcp_override is None:  # service clients keep exactly their own prompt and tools
            context = self.workspace_bootstrap(config_cwd, portable=bool(self.history_server))
            if context.text:
                append = self.LATEST_GUIDANCE + context.text + ("\n\n" + append if append else "")
                self.bootstrap_info = {"files": list(context.files), "sha256": context.digest, "bytes": len(context.text.encode("utf-8"))}
        if append:
            p["_meta"] = {"antigravity": {"systemPrompt": {"append": append}}}
        return p

    async def _permission(self, msg):
        """A service seat has no hooks to gate it and does not run with auto-approve: it may call only the tools it was given (eager `mcp_<server>_<tool>`, kind "other", or agy 1.5.30+ lazy `call_mcp_tool` whose ServerName matches an allowed prefix). A shell, file or browser request is refused. Any other seat takes the Grok path."""
        if self.service_tool_prefix is None:
            return await super()._permission(msg)
        params = msg.get("params") or {}
        call = params.get("toolCall") or {}
        name = str(call.get("name") or call.get("title") or "")
        kind = str(call.get("kind") or "other")
        prefixes = (self.service_tool_prefix,) if isinstance(self.service_tool_prefix, str) else tuple(self.service_tool_prefix)
        ok = kind == "other" and any(name.startswith(x) and len(name) > len(x) for x in prefixes)
        if not ok and name == "call_mcp_tool" and kind in ("execute", "other"):
            raw_args = call.get("args")
            tool_args = raw_args if isinstance(raw_args, dict) and raw_args else call.get("rawInput")
            if isinstance(tool_args, dict):
                server = tool_args.get("ServerName")
                tool = tool_args.get("ToolName")
                if isinstance(server, str) and server and isinstance(tool, str) and tool.strip():
                    ok = f"mcp_{server}_" in prefixes
        opts = params.get("options") or []
        pick = next((o for o in opts if str(o.get("kind", "")).startswith("allow" if ok else "reject")), None)
        result = {"outcome": {"outcome": "selected", "optionId": pick["optionId"]}} if pick else {"outcome": {"outcome": "cancelled"}}
        if not ok and self.on_refused:
            self.on_refused(name or str(call.get("kind") or "a tool"))
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}))

    on_refused = None               # a service seat: called with the name of a tool request that was refused

    # ---- reply text as it arrives ------------------------------------------------------------------------------------------------
    on_text = None                  # called with each piece of the reply as agy sends it (about every 0.1 s). The transcript still gets the whole block, once, as before
    _gate = None                    # None until two characters of the turn are known; then True (stream) or False (a warning: held back, reported at the turn's end)
    _held = ""
    BG_TURN_FLUSH_DELAY = 2.0       # seconds of quiet after agent_message_chunk while an open background tool holds session/prompt open
    _bg_flush = None
    _bg_flushed = False
    _orphan_tool_completed = False
    _orphan_wakeup_sent = False
    _orphan_wakeup_task = None

    def _open_tools_set(self):
        tools = getattr(self, "_open_tools", None)
        if tools is None:
            tools = set()
            self._open_tools = tools
        return tools

    def _cancel_bg_flush(self):
        handle = getattr(self, "_bg_flush", None)
        if handle is not None:
            handle.cancel()
            self._bg_flush = None

    def _schedule_bg_flush(self):
        self._cancel_bg_flush()
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self._bg_flush = loop.call_later(self.BG_TURN_FLUSH_DELAY, self._flush_bg_turn)

    def _flush_bg_turn(self):
        """Flush a completed reply and emit turn_completed when a background tool task keeps agy's outer session/prompt RPC open."""
        self._bg_flush = None
        if self.closed or self.running <= 0 or not self._open_tools_set() or not self.tr.text:
            return
        self._stream_end()
        said = "".join(self.tr.text)
        split = invalid_output_split(said)
        if split is not None:
            rest = split[1]
            self.tr.text = [rest] if rest.strip() else []
            said = rest
            if not rest.strip():
                return
        if said.lstrip().startswith(WARNING_SIGN):
            return
        self._clear_partial()
        for rec in self.tr.feed({"method": "_x.ai/session_notification", "params": {"update": {
                "sessionUpdate": "turn_completed", "stop_reason": "end_turn", "usage": {}}}}):
            self._write(rec)
        self._bg_flushed = True

    def _on_notification(self, msg):
        if msg.get("method") != "session/update":
            return
        up = (msg.get("params") or {}).get("update") or {}
        kind = up.get("sessionUpdate")
        if kind == "tool_call":
            self._cancel_bg_flush()
            self._bg_flushed = False
            self._clear_partial()
            tid = up.get("toolCallId")
            if tid:
                self._open_tools_set().add(tid)
            return
        if kind == "tool_call_update":
            self._cancel_bg_flush()
            if up.get("status") in ("completed", "failed", "cancelled", "error"):
                tid = up.get("toolCallId")
                if tid:
                    self._open_tools_set().discard(tid)
                sid = (msg.get("params") or {}).get("sessionId")
                if not self.thread_id or sid in (None, self.thread_id):
                    self._orphan_tool_completed = True
            return
        if kind == "agent_thought_chunk":
            self._cancel_bg_flush()
            self._bg_flushed = False
            return
        if kind != "agent_message_chunk":
            return
        c = up.get("content") or {}
        piece = c.get("text") if c.get("type") == "text" else ""
        if piece:
            self._append_partial(piece)
            if self.on_text is not None:
                self._stream(piece)
            if self.running > 0 and self._open_tools_set() and self.tr.text:
                self._schedule_bg_flush()

    def _stream(self, piece):
        if self._gate is False:
            return
        if self._gate is None:
            self._held += piece
            if len(self._held.strip()) < 2:
                return                                        # too short to tell yet: agy writes a quota or limit failure as text that starts with the warning sign
            self._gate = not self._held.lstrip().startswith(WARNING_SIGN)
            piece, self._held = self._held, ""
            if not self._gate:
                return
        try:
            self.on_text(piece)
        except Exception:
            pass                                              # a listener never costs the turn

    def _stream_end(self):
        """The turn is over: a short answer that never reached two characters is let out unless it is the start of a warning."""
        held, gate = self._held, self._gate
        self._gate, self._held = None, ""
        if gate is None and held and not held.strip().startswith(WARNING_SIGN) and self.on_text is not None:
            try:
                self.on_text(held)
            except Exception:
                pass

    on_hooks_failed = None          # called with agy's complaint when the seat's hooks file did not load (R26+): the seat runs with auto-approve, so those hooks are its only gate

    async def _watch_hooks(self, t0):
        """agy loads the hooks when a prompt starts, about a second before the model's first tool call, and writes a line if they did not load.
        Watch for it while the turn runs; on a complaint, cancel the turn and hand the seat over to be held."""
        for _ in range(40):
            await asyncio.sleep(0.25)
            if self.closed or not self.running:
                return
            problem = await asyncio.to_thread(agy_hooks.hooks_problem, self.cwd, t0)
            if problem:
                try:
                    await self.interrupt()
                finally:
                    if self.on_hooks_failed:
                        self.on_hooks_failed(problem)
                return

    _retried = False
    _retry_next = False

    async def _prompt(self, text, _retry=False):
        await self._wait_history()
        self._cancel_unprompted_flush()
        self._cancel_bg_flush()
        self._bg_flushed = False
        self._orphan_tool_completed = False
        if not _retry:
            self._retried = False                            # a new prompt from outside starts a fresh turn: its one retry is unspent
        self.running += 1
        if self.running == 1:
            self._gate, self._held = None, ""                # a new turn: its first words decide whether its text is a warning
            self._clear_partial()
        watcher = asyncio.ensure_future(self._watch_hooks(time.time() - 1)) if self.on_hooks_failed else None
        historical = self.first_prompt_history if not self.history_issuing else None
        self.history_issuing = self.history_issuing or bool(historical)
        prompt = [{"type": "text", "text": text}]
        if historical:
            prompt.insert(0, {"type": "text", "text": historical})
        try:
            res = await self.request("session/prompt", {"sessionId": self.thread_id, "prompt": prompt}, timeout=3600.0)
            await asyncio.sleep(0.05)                       # the last text chunk is read before the answer is, but let the reader finish it
            if self.running > 1:
                # A message that arrives while the seat is mid-turn is taken into that running turn by agy: its prompt request answers at once ("Sending user message
                # to conversation", no new turn), and the running turn's own answer is the one that ends the work. Writing a turn end here made the manager say the
                # seat ended its turn with nothing to post, while it went on to answer (14 Nov 2026: Dozer and Daniel, reply.missing about 70 ms after message.seen).
                return
            self._stream_end()
            said = "".join(self.tr.text)
            split = invalid_output_split(said)
            rest = None if split is None else split[1]
            if rest is not None:
                # agy's "Model produced invalid output." and its "improperly formatted function call" warning are one turn the model got wrong, not an outage (14 Nov 2026: a
                # four-check seat said NO_REPLY after it, and the manager held the seat as unavailable and queued Thorne's next message). Whatever the model said after the warning
                # is its answer (NO_REPLY is a finished silent turn). With NOTHING after it the turn is a soft failure: ONE retry with a short continue prompt, not reported as ended;
                # only when the retry fails the same way is the seat held, with the exact error.
                self.tr.text = [rest] if rest.strip() else []
                said = rest
                if not rest.strip():
                    if text != "/compact" and not self._retried:
                        self._retried, self._retry_next = True, True
                        self.tr.text = []
                        return                                # no turn end is written: the retry carries on the same turn (see finally)
                    self.tr.text = []
                    self._write({"type": "system", "subtype": "turn_duration", "durationMs": 0, "timestamp": _ts()})
                    if self.on_error:
                        self.on_error(split[0])               # the retry failed too: hold the seat with the exact error
                    return
            if said.lstrip().startswith(WARNING_SIGN):
                self.tr.text = []
                self._write({"type": "system", "subtype": "turn_duration", "durationMs": 0, "timestamp": _ts()})
                if self.on_error:
                    self.on_error(said.strip())
                return
            self._clear_partial()
            for rec in self.tr.feed({"method": "_x.ai/session_notification", "params": {"update": {
                    "sessionUpdate": "turn_completed", "stop_reason": (res or {}).get("stopReason"), "usage": (res or {}).get("usage") or {}}}}):
                self._write(rec)
            if historical and said.strip() and (res or {}).get("stopReason") != "cancelled":
                if self.on_history_delivered:
                    self.on_history_delivered(self.thread_id)
                self.first_prompt_history = None
            if self.on_ok:
                self.on_ok()
        except Exception as e:
            self._stream_end()
            if isinstance(e, TimeoutError) and getattr(self, "_bg_flushed", False):
                # A background tool (such as a long schedule timer) kept session/prompt open past the inactivity guard,
                # but the closing reply and turn_completed were already flushed. Release the outer RPC without holding the seat.
                return
            if text != "/compact" and not self.closed and not _retry and TRAJECTORY_NOT_FOUND.search(str(e)) and self._store() is not None:
                try:
                    await self.reattach(self.thread_id, unusable=True)         # the recorded conversation is gone or unreadable by agy: skip the .db shortcut and move/start fresh
                    self._resend = text
                    if self.on_recovered:
                        self.on_recovered(self.recovered)
                    return
                except Exception as e2:
                    e = e2
            if not self.closed:
                self._write({"type": "system", "subtype": "turn_duration", "durationMs": 0, "timestamp": _ts()})
                if self.on_error:
                    self.on_error(str(e).strip() or type(e).__name__)
        finally:
            if historical:
                self.history_issuing = False
            if self.running == 1:
                self._cancel_bg_flush()
                self._open_tools_set().clear()
                self._context_turn_end()
            self.running -= 1
            if watcher:
                watcher.cancel()
            if getattr(self, "_resend", None) is not None and not self.closed:
                again, self._resend = self._resend, None
                asyncio.ensure_future(self._prompt(again, _retry=True))
            if self._retry_next and not self.closed:
                self._retry_next = False
                asyncio.ensure_future(self._prompt(CONTINUE_TEXT, _retry=True))

    COMPACT_HOLD_S = 10.0
    _compact_hold_until = 0.0

    async def compact(self, on_settled=None):
        """Compact this Antigravity seat's running conversation via agy's advertised `/compact` slash command (`session/prompt`).
        Keeps the same sessionId and preserves conversation context. Refuses cleanly when closed, unattached, or busy."""
        import time as _time
        if self.closed or self.ws is None:
            raise ConnectionError("the Antigravity connection is closed")
        if not self.thread_id:
            raise RuntimeError("the seat has no Antigravity conversation to compact yet")
        if self.running or _time.monotonic() < self._compact_hold_until:
            raise RuntimeError("Antigravity is busy (a turn or a compaction is already running), so nothing was sent")
        self._compact_hold_until = _time.monotonic() + self.COMPACT_HOLD_S
        task = await self.deliver("/compact")
        if on_settled is not None:
            task.add_done_callback(lambda _task: on_settled())
        return {"accepted": True}
