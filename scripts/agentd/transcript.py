"""Turn a Claude Code transcript (one JSON record per line, written one whole block at a time) into contract events.

Pure logic here (SeatTracker) so it is tested without a terminal. The follower reads only complete lines.
"""
import datetime
import json
import os
import re

from .goal import is_local_goal_command
from .ids import now_ms, ulid
from .unavailable import classify_claude_error, classify_runtime_text

_CHANNEL_ID = re.compile(r'<channel\b[^>]*\bid="([^"]+)"')
# A local settings command (the manager types /model and /effort itself) fires the prompt hook but makes no turn and no turn_duration record, so it must not leave the seat "working".
_LOCAL_COMMAND_RECORDS = ("<local-command-caveat>", "<command-name>", "<local-command-stdout>")
LOCAL_HOOK_WINDOW_MS = 10_000   # how long after a slash command's output row its prompt hook may still arrive
_LOCAL_COMMAND = re.compile(r'^\s*/(model|effort)(\s|$)')   # /goal with no argument or with clear is local too (goal.is_local_goal_command); /goal <condition> starts a real turn


def project_dir_name(cwd):
    """Claude keeps a session under ~/.claude/projects/<the working path, every non-alphanumeric character as '-'>."""
    return re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(cwd))


def project_dir(cwd, home=None):
    return os.path.join(home or os.path.expanduser("~"), ".claude", "projects", project_dir_name(cwd))


def parse_ts(s):
    try:
        return int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, AttributeError):
        return None


def _text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
    return ""


def _summary(value, limit=200):
    s = value if isinstance(value, str) else json.dumps(value, separators=(",", ":"), default=str)
    s = " ".join(s.split())
    return s if len(s) <= limit else s[: limit - 1] + "…"


_STOP_FEEDBACK = re.compile(r"^Stop hook feedback:\s*\[(.*?)\]: ?(.*)$", re.S)     # a goal's check: "[<condition>]: <why it is not met>"



def request_text(tool, tool_input, limit=1500):
    """What a seat is waiting for a person to answer, in words: for Claude's question tool the exact question and every option, otherwise the tool and what it was
    asked to do. Sent to Riley once when the seat blocks (task 3c1bbad1)."""
    ti = tool_input if isinstance(tool_input, dict) else {}
    qs = ti.get("questions") if isinstance(ti.get("questions"), list) else None
    if str(tool) == "AskUserQuestion" and qs:
        parts = []
        for q in qs:
            if not isinstance(q, dict):
                continue
            opts = [str(o.get("label") if isinstance(o, dict) else o) for o in (q.get("options") or [])]
            parts.append(f"Question: {str(q.get('question') or '').strip()}" + (f"\nOptions: {' | '.join(opts)}" if opts else "\nFree-text answer."))
        if parts:
            return "\n\n".join(parts)[:limit]
    detail = ti.get("command") or ti.get("file_path") or ti.get("url") or ti.get("description") or json.dumps(ti, ensure_ascii=False)
    return f"Permission needed for {tool}: {' '.join(str(detail).split())}"[:limit]

class SeatTracker:
    """Feed it transcript records in order. It returns the events to publish and keeps the seat's state."""

    def __init__(self, seat_id, host, clock=now_ms, credential_id=None):
        self.seat_id, self.host, self.clock = seat_id, host, clock
        self.credential_id = credential_id
        self.unavailable = None  # the reason record while the program cannot run (plan 5m); None when it can
        self.state, self.state_seq = "starting", 0
        self.state_detail = None
        self.hooks_blocked = None  # why the seat's safety hooks did not load (Antigravity, R26+); while set the seat stays blocked and takes no work
        self._seen, self._delivered = set(), set()
        self.dialog = None        # the question of a Claude Code dialog found open on a seat that read idle (mark_dialog); None when there is none
        self.permission_tool = None  # tool name of a PermissionRequest block while waiting for approval; cleared when moving out of "blocked"
        self.asks = {}            # tool_use id -> input of a question-tool call that has no result yet (task 3c1bbad1): an open dialog is one that stays here
        self._local_prompt = False  # the "turn" now open was started by a slash command typed at the prompt (/compact ...), not by a message: no turn_duration will end it
        self._local_output_at = None  # when a slash command's output row was last seen while no turn was open: the prompt hook for that same command may arrive AFTER it (see feed_hook)

    def _event(self, kind, rec=None, **fields):
        ev = {"event_id": ulid(), "seat_id": self.seat_id, "kind": kind, "ts": self.clock(), "host": self.host}
        src = parse_ts(rec.get("timestamp")) if isinstance(rec, dict) else None
        if src is not None:
            ev["source_ts"] = src
        ev.update(fields)
        return ev

    def _set_state(self, state, rec=None, detail=None):
        if state == self.state or (self.hooks_blocked and state != "ended" and state != "blocked"):
            return []
        self.state, self.state_seq = state, self.state_seq + 1
        self.state_detail = detail        # what the seat is holding in this state (the tool's name in `tool`), so a refused sleep can name it
        if state != "blocked":
            self.dialog = None         # any move out of "blocked" ends a dialog block too
            self.permission_tool = None
        return [self._event("seat.state", rec, state=state, detail=detail, seq=self.state_seq)]

    def mark_ready(self):
        return self._set_state("idle") if self.state == "starting" else []

    def mark_hooks_blocked(self, why, prompt_text=None):
        """The seat's gate (its hooks file) did not load, and it runs with auto-approve: hold it for good. A finished turn cannot release it."""
        if self.hooks_blocked or self.state == "ended":
            return []
        self.hooks_blocked = why
        return [self._event("blocked", None, blocked_kind="human", why=why, **({"prompt_text": prompt_text} if prompt_text else {}))] + self._set_state("blocked", None, detail="hooks")

    def mark_history_broken(self, why, prompt_text):
        """A finished turn left no trace in the file this tracker reads. Not held for good: if rows do arrive, they move the seat on as usual."""
        if self.state != "working":
            return []
        return [self._event("blocked", None, blocked_kind="human", why=why, prompt_text=prompt_text, question_text=why)] + self._set_state("blocked", None, detail="history")

    def mark_dialog(self, question):
        """A modal dialog is open in a seat's terminal while the seat reads idle or working (the transcript shows nothing). Same event and state as a permission request, so
        the same alert reaches Riley. Never answers the dialog."""
        if self.state not in ("idle", "working") or self.dialog:
            return []
        self.dialog = question
        why = f"a Claude Code dialog is open: {question}"
        out = [self._event("blocked", None, blocked_kind="human", why=why, prompt_text=question[:300], question_text=why)]
        out += self._set_state("blocked", None, detail="dialog")
        self.dialog = question                 # _set_state on the way into "blocked" must not drop it
        return out

    def clear_dialog(self):
        """The dialog is gone from the screen: the seat is idle again (a turn that starts on its own moves the state itself)."""
        if not self.dialog or self.state != "blocked":
            return []
        return self._set_state("idle", None, detail="dialog closed")

    def clear_permission(self, next_state="tool"):
        """A permission prompt disappeared from the screen after input was sent: leave `blocked` without waiting for tool_result."""
        if not self.permission_tool or self.state != "blocked":
            return []
        tool = self.permission_tool
        return self._set_state(next_state, None, detail=tool if next_state == "tool" else "permission closed")

    def mark_ended(self, reason, **cause):
        out = self._set_state("ended")
        out.append(self._event("seat.ended", reason=reason, **cause))
        return out

    def feed_hook(self, event, payload):
        """Events from Claude's hooks, which fire the moment something happens (the transcript can be behind)."""
        payload = payload if isinstance(payload, dict) else {}
        if event == "UserPromptSubmit":
            if _LOCAL_COMMAND.match(str(payload.get("prompt") or "")) or is_local_goal_command(payload.get("prompt")):
                return []
            prompt_text = str(payload.get("prompt") or "")
            if (re.match(r"^\s*/[A-Za-z]", prompt_text) and self._local_output_at is not None
                    and 0 <= self.clock() - self._local_output_at <= LOCAL_HOOK_WINDOW_MS):
                # For a slash command Claude fires this hook when the command has FINISHED: its output row is already in the transcript (live run, 18 Nov 2026: the seat
                # was marked working after the row that would have closed it, and stayed working). That row said the command is done, so no turn opens.
                self._local_output_at = None
                return []
            m = _CHANNEL_ID.search(str(payload.get("prompt") or ""))
            out = []
            # Every message in the prompt, not only the first: two messages typed before one Enter arrive as ONE prompt, and the second was
            # reported as never confirmed (Jack's seat, 3 Dec, SG-1-PSS7M-0366).
            for mid in dict.fromkeys(_CHANNEL_ID.findall(str(payload.get("prompt") or ""))):
                if mid not in self._delivered:
                    self._delivered.add(mid)
                    out.append(self._event("message.delivered", None, id=mid, via="hook"))
                if mid not in self._seen:
                    self._seen.add(mid)
                    out.append(self._event("message.seen", None, id=mid, via="hook"))
            if self.state in ("idle", "starting"):
                out.append(self._event("turn.started", None, message_id=m.group(1) if m else None, via="hook",
                                       prompt=_summary(str(payload.get("prompt") or ""), 500)))
                out += self._set_state("working", None)
                self._local_prompt = bool(re.match(r"^\s*/[A-Za-z]", str(payload.get("prompt") or "")))
            return out
        if event == "PermissionRequest" and self.state in ("working", "tool", "idle"):
            tool = payload.get("tool_name") or "a tool"
            out = [self._event("blocked", None, blocked_kind="human", why=f"permission needed for {tool}",
                               prompt_text=_summary(payload.get("tool_input", {}), 300), tool=tool,
                               question_text=request_text(tool, payload.get("tool_input")))]
            out += self._set_state("blocked", None, detail=tool)
            self.permission_tool = tool
            return out
        return []

    def feed(self, rec):
        if not isinstance(rec, dict):
            return []
        t, sub = rec.get("type"), rec.get("subtype")
        if t == "permission-mode":      # Claude writes the mode the session is really in when it starts and whenever it changes
            mode = rec.get("permissionMode")
            if mode == getattr(self, "_permission_mode", None):
                return []                  # Claude repeats the record every turn: only a first sight or a change is an event
            self._permission_mode = mode
            return [self._event("seat.permission_mode", rec, mode=mode)]
        if t == "queue-operation":
            return self._queue(rec)
        if t == "attachment":
            return self._hook_context(rec)
        if t == "user":
            return self._user(rec)
        if t == "assistant":
            return self._assistant(rec)
        if t == "system" and sub == "turn_duration":
            out = [self._event("turn.ended", rec)]
            return out + self._set_state("idle", rec)
        return []

    def _hook_context(self, rec):
        """Messages the manager handed over between tool calls (SG-1-PSS7M-0425) reach the model as a PostToolUse hook's context: Claude Code writes that as an
        attachment record. A channel message named in it has been seen."""
        a = rec.get("attachment") if isinstance(rec.get("attachment"), dict) else {}
        if a.get("type") != "hook_additional_context" or a.get("hookEvent") != "PostToolUse":
            return []
        out = []
        for each in dict.fromkeys(_CHANNEL_ID.findall("\n".join(str(c) for c in (a.get("content") or [])))):
            if each not in self._seen:
                self._seen.add(each)
                out.append(self._event("message.seen", rec, id=each))
        return out

    _TASK_ID = re.compile(r"<task-id>\s*([A-Za-z0-9_-]{4,40})\s*</task-id>")
    _TASK_STATUS = re.compile(r"<status>\s*([A-Za-z_]+)\s*</status>")
    TASK_ENDED = ("completed", "failed", "killed", "stopped", "cancelled", "canceled", "error", "timeout")

    def _queue(self, rec):
        content = rec.get("content") or ""
        if rec.get("operation") == "enqueue" and "<task-notification>" in content:
            # A background command, monitor or wake reports in. It arrives as a queued row WHETHER OR NOT it starts a turn (while the seat is mid-turn it never does), so this is the
            # only place that sees every one. `terminal` says the task is over for good; a persistent monitor's ordinary event is not.
            t = self._TASK_ID.search(content)
            if not t:
                return []
            st = self._TASK_STATUS.search(content)
            status = (st.group(1).lower() if st else "")
            terminal = status in self.TASK_ENDED or "Monitor expired" in content or "stream ended" in content
            return [self._event("task.notice", rec, task_id=t.group(1), status=status or None, terminal=terminal)]
        m = _CHANNEL_ID.search(content)
        if not m:
            return []
        mid, op = m.group(1), rec.get("operation")
        out = []
        if op == "enqueue" and mid not in self._delivered:
            self._delivered.add(mid)
            out.append(self._event("message.delivered", rec, id=mid))
        elif op == "remove" and str(rec.get("reason", "")).startswith("absorbed") and mid not in self._seen:
            self._seen.add(mid)
            out.append(self._event("message.seen", rec, id=mid))
        return out

    def _user(self, rec):
        msg = rec.get("message") or {}
        content = msg.get("content")
        out = []
        if isinstance(content, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            self._local_prompt = False
            results = [b for b in content if isinstance(b, dict) and b.get("type") == "tool_result"]
            for b in results:
                self.asks.pop(b.get("tool_use_id"), None)
                extra = {}
                launched = rec.get("toolUseResult")
                # A subagent started in the background (Agent tool, "Async agent launched"): its id names the task.notice that ends it (SG-1-PSS7M-0417).
                if len(results) == 1 and isinstance(launched, dict) and launched.get("status") == "async_launched" and isinstance(launched.get("agentId"), str) and launched["agentId"]:
                    extra["bg_task"] = launched["agentId"][:80]
                out.append(self._event("tool.result", rec, id=b.get("tool_use_id"), ok=not b.get("is_error"),
                                       summary=_summary(b.get("content", "")), **extra))
            return out + self._set_state("working", rec)
        if rec.get("isCompactSummary"):
            return []          # Claude's own compaction summary is written as a user row, but nobody asked anything: reading it as a prompt opened a turn that never closed (the real cause of the stuck `working`, 18 Nov 2026)
        text = _text_of(content)
        if text.startswith("<task-notification>") and "didn't finish before the previous session ended" in text:
            # Post-reboot/resume notice for a dead background shell command from the previous session: Claude prints the line and stays at the idle prompt without running a turn.
            # Opening a turn here left the seat stuck in `working` and caused seat.restart to refuse with "an unfinished turn cannot be replayed safely" (29 Nov 2026).
            return []
        if text.startswith("<local-command-stdout>") and self._local_prompt and self.state in ("working", "tool"):
            # The output row of a slash command that started the "turn" through the prompt hook (/compact): the command is done, and Claude writes no turn_duration for it. Without this the
            # seat stayed `working` for good after a manual /compact (live run, 18 Nov 2026). Any assistant or tool record clears the flag first, so a real turn is never cut short.
            self._local_prompt = False
            return [self._event("turn.ended", rec, local_command=True)] + self._set_state("idle", rec)
        if text.startswith(_LOCAL_COMMAND_RECORDS):
            if text.startswith("<local-command-stdout>") and self.state in ("idle", "starting"):
                self._local_output_at = self.clock()      # a slash command finished while no turn was open: its prompt hook may still be on its way
            return []          # a local command (/effort, /model) the user ran inside Claude: its caveat, name and output are not a turn
        if text.startswith("[Request interrupted by user"):
            # Escape ends the turn without a turn_duration record: this note is the only sign of it.
            if self.state in ("working", "tool"):
                out.append(self._event("turn.ended", rec, interrupted=True))
            return out + self._set_state("idle", rec, detail="interrupted")
        if text.startswith("Stop hook feedback:"):
            # A Stop hook (a /goal that is not met yet) kept the turn open: Claude Code wrote this as a user record and carries on. The manager counts
            # these to see a goal that loops with nothing to do, and to deliver an answer written just before it (14 Nov 2026, Jack's goal loops).
            m = _STOP_FEEDBACK.match(text)
            out.append(self._event("stop.continued", rec, goal=bool(m), condition=(m.group(1).strip()[:400] if m else None),
                                   reason=(m.group(2).strip()[:300] if m else text[len("Stop hook feedback:"):].strip()[:300])))
        origin = rec.get("origin") if isinstance(rec.get("origin"), dict) else {}
        mid = None
        m = _CHANNEL_ID.search(text) if (origin.get("kind") == "channel" or "<channel " in text) else None
        if m:
            mid = m.group(1)
            for each in dict.fromkeys(_CHANNEL_ID.findall(text)):      # every message in the prompt (SG-1-PSS7M-0366), the first still names the turn
                if each not in self._seen:
                    self._seen.add(each)
                    out.append(self._event("message.seen", rec, id=each))
        self._local_output_at = None
        if self.state in ("idle", "starting", "ended"):
            out.append(self._event("turn.started", rec, message_id=mid, prompt=_summary(text, 500)))
        return out + self._set_state("working", rec)

    def report_runtime_error(self, runtime, text, credential_id=None):
        """Another runtime's adapter hands over the error text it saw (plan 5m). One event per outage, like the Claude path: a repeat of the same
        reason and reset time says nothing new."""
        info = classify_runtime_text(runtime, text, credential_id)
        if info is None:
            return []
        if self.unavailable and self.unavailable.get("reason") == info["reason"] and self.unavailable.get("resets_at") == info["resets_at"] \
                and self.unavailable.get("resets_text") == info.get("resets_text"):
            return []
        self.unavailable = info
        return [self._event("seat.unavailable", None, **info)]

    def report_runtime_ok(self):
        """The adapter saw the program answer again: the outage is over."""
        if not self.unavailable:
            return []
        self.unavailable = None
        return [self._event("seat.available", None)]

    def _assistant(self, rec):
        self._local_prompt = False           # a model answer: this is a real turn, whatever started it
        self._local_output_at = None
        info = classify_claude_error(rec, self.credential_id)
        if info is not None:  # the program's own failure, not an answer: name the reason once per outage, run nothing
            out = []
            if not (self.unavailable and self.unavailable.get("reason") == info["reason"] and self.unavailable.get("resets_at") == info["resets_at"]):
                self.unavailable = info
                out.append(self._event("seat.unavailable", rec, **info))
            # A failed API turn never emits a Stop/turn_duration record; settle working/tool back to idle so the roster does not show a held seat as "Thinking..." (SG-1-PSS7M-0213).
            if self.state in ("working", "tool"):
                self.state = "idle"
                out.append(self._event("seat.state", rec, state="idle", detail=None))
            return out
        msg = rec.get("message") or {}
        out, uid = [], rec.get("uuid") or ulid()
        if self.unavailable:  # a real answer after a failure: the program runs again
            self.unavailable = None
            out.append(self._event("seat.available", rec))
        if self.state in ("idle", "starting"):  # adopted mid-turn, or a turn we did not see start
            out += self._set_state("working", rec)
        # Real model output proves the account can run: the manager reads `real_answer` to end a usage-limit outage on the seats that share the account.
        # A synthetic record (the program's own note, never the model's words) proves nothing.
        real = msg.get("model") != "<synthetic>"
        for i, b in enumerate(msg.get("content") or []):
            if not isinstance(b, dict):
                continue
            bid = f"{uid}:{i}"
            if b.get("type") == "thinking":
                out.append(self._event("thinking", rec, block_id=bid, text=b.get("thinking", ""), **({"real_answer": True} if real else {})))
            elif b.get("type") == "text":
                out.append(self._event("text", rec, block_id=bid, text=b.get("text", ""), **({"real_answer": True} if real and str(b.get("text") or "").strip() else {})))
            elif b.get("type") == "tool_use":
                if b.get("name") == "AskUserQuestion" and b.get("id"):
                    self.asks[b["id"]] = b.get("input") or {}
                out.append(self._event("tool.call", rec, id=b.get("id"), name=b.get("name"), input_summary=_summary(b.get("input", {})), **({"real_answer": True} if real else {})))
                if self.state != "blocked":  # the permission hook can beat the transcript: the question stays open until answered
                    out += self._set_state("tool", rec, detail=b.get("name"))
        if not real and _text_of(msg.get("content")).strip() == "No response requested.":
            # Claude's own line after it resumed a conversation whose last tool call was cut off: no turn runs and no turn_duration follows. The seat used to stay
            # `working` for good, and every message for it waited (SG-1-PSS7M-0657).
            return out + self._set_state("idle", rec)
        u = msg.get("usage")
        if isinstance(u, dict):
            out.append(self._event("usage", rec, input=u.get("input_tokens"), output=u.get("output_tokens"),
                                   cache_read=u.get("cache_read_input_tokens"), cache_creation=u.get("cache_creation_input_tokens"),
                                   **({"thinking": u["thinking_tokens"]} if u.get("thinking_tokens") else {}),
                                   context_pct=u.get("context_pct"), **({"context_window_size": u["context_window_size"]} if u.get("context_window_size") else {})))
        return out


CHUNK_BYTES = 8 * 1024 * 1024      # how much of a transcript is read and parsed at once


class Follower:
    """Reads new complete lines of one growing file. Call poll() when inotify says the file changed."""

    def __init__(self, path, from_start=True):
        self.path, self._buf, self._done = path, b"", 0
        self.offset = 0 if from_start else (os.path.getsize(path) if os.path.exists(path) else 0)

    def poll(self):
        return [rec for rec, _end in self.poll_with_offsets()]

    def _read_chunk(self, limit):
        """([(record, end offset)], more): the complete lines in at most `limit` new bytes. `more` says the file held more than was read. A line that
        crosses the end of the chunk waits in the buffer for the next one."""
        try:
            size = os.path.getsize(self.path)
        except FileNotFoundError:
            return [], False
        if size < self.offset:  # truncated or replaced: start over
            self.offset, self._buf, self._done = 0, b"", 0
        if size == self.offset:
            return [], False
        with open(self.path, "rb") as f:
            f.seek(self.offset)
            data = f.read(min(size - self.offset, limit))
        base = self.offset - len(self._buf)  # offset of the first byte in the buffer
        self.offset += len(data)
        self._buf += data
        *lines, self._buf = self._buf.split(b"\n")
        out, pos = [], 0
        for ln in lines:
            pos += len(ln) + 1
            if ln.strip():
                try:
                    out.append((json.loads(ln), base + pos))
                except ValueError:
                    pass
        return out, self.offset < size

    def iter_with_offsets(self, chunk_bytes=None):
        """Every new record with the byte offset just after its line, one chunk at a time: a caller that feeds each batch and drops it holds at most one
        chunk in memory, however long the transcript is. (11 Nov: the manager read a 370 MB transcript whole, three times over, at every start, and was
        OOM-killed five times in a row with swap full.)"""
        more = True
        while more:
            pairs, more = self._read_chunk(chunk_bytes or CHUNK_BYTES)
            if pairs:
                yield pairs

    def poll_with_offsets(self):
        """Like poll(), but each record comes with the byte offset just after its line (to resume exactly after it). Keeps every record: for a long backlog
        use iter_with_offsets."""
        out = []
        for pairs in self.iter_with_offsets():
            out += pairs
        return out
