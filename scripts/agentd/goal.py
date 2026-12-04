"""Claude Code's /goal, as the manager and DevFlow's host service use it (Claude Code 2.1.139 and later).

`/goal <condition>` makes Claude keep working until a separate check says the condition is met. `/goal clear` (or stop, off, reset, none,
cancel) ends it. `/goal` on its own shows it. Claude Code runs it only when it is TYPED into the terminal, in a trusted folder, with hooks
switched on. It refuses a /goal that arrives in a chat message, so a goal can only be set this way.

What Claude writes to its transcript (checked on 2.1.322):
  set     an `attachment` record {"type": "goal_status", "met": false, "sentinel": true, "condition": ...}, and a user record
          "<local-command-stdout>Goal set: ...</local-command-stdout>", then a real turn starts
  clear   {"type": "goal_status", "met": true, "sentinel": true, ...} and "<local-command-stdout>Goal cleared: ...</local-command-stdout>"
  met     {"type": "goal_status", "met": true, "reason": ...} (no sentinel)
  refuse  "<local-command-stdout>/goal is only available in trusted workspaces. ...</local-command-stdout>"
So the last goal_status record in a transcript says whether a goal is active: met false means active.
"""
import json
import os
import re

GOAL_MAX = 1000                      # Claude's own limit is 4000; a goal this long is a brief, not a condition
CLEAR_WORDS = ("clear", "stop", "off", "reset", "none", "cancel")


def blocker_refs(raw):
    """Explicit identities only. Unknown gate names remain manual waits at the verifier."""
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > 20:
        raise ValueError("blocker_refs is a list of at most 20 structured dependencies")
    out = []
    for ref in raw:
        fields = {"task": ("channelId", "taskId"), "question": ("channelId", "questionId"), "permission": ("gate",)}.get(ref.get("kind") if isinstance(ref, dict) else None)
        if not fields or any(not isinstance(ref.get(k), str) or not ref[k].strip() or len(ref[k]) > 200 for k in fields):
            raise ValueError("each blocker ref needs kind and its exact task, question or permission identity")
        item = {"kind": ref["kind"], **{k: ref[k].strip() for k in fields}}
        if item not in out:
            out.append(item)
    return out
# The pieces of Claude's refusal texts that say why it did not take the command (2.1.322).
REFUSALS = (
    ("not trusted", "/goal is only available in trusted workspaces"),
    ("hooks are switched off", "/goal can't run while hooks are restricted"),
    ("settings not read yet", "/goal can't run yet"),
    ("relayed", "This message was relayed from"),
)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def check_condition(text):
    """The condition to type, or ValueError with the plain reason. One line only: a newline would send the command early."""
    if not isinstance(text, str):
        raise ValueError("the goal needs a condition")
    cond = text.strip()
    if not cond:
        raise ValueError("the goal needs a condition")
    if _CONTROL.search(cond):
        raise ValueError("a goal is one line: it cannot hold a newline or a control character")
    if cond.endswith(";"):
        raise ValueError("a goal cannot end with a semicolon (the terminal would read it as the end of the command)")
    if len(cond) > GOAL_MAX:
        raise ValueError(f"a goal is at most {GOAL_MAX} characters (this one is {len(cond)})")
    if cond.lower() in CLEAR_WORDS:
        raise ValueError(f"'{cond}' would clear the goal: use the clear action, or word the goal differently")
    return cond


# ------------------------------------------------------------------------------------------------ the set-time guard (14 Nov 2026)
# A goal the agent cannot finish ALONE makes Claude's Stop hook say "not met" for ever, and the agent can only write empty turns until Claude's cap.
# (13 Nov: a goal needed confirmation; three answers to the owner were lost in the loop. Post-mortem:
# platform/goal-stop-hook-loop-postmortem.md.) This words check is the FIRST guard only: a goal can look finishable and still wait on someone
# (a design gate that blocked Jack's own writes, 14 Nov), so the manager also clears a goal that loops (see Manager._goal_loop).
# The same patterns live in lib/agent-goal.ts (guardCondition); both are tested against fixtures/goal-guard-cases.json.
BLOCKED_ESCAPE = ", or what is still waiting on someone else is written as a 'Blocked on:' line in its task"
_ESCAPE_PRESENT = re.compile(r"\bblocked[\s-]+on\b", re.I)
# (label, pattern): wording that makes the goal depend on another party. Plain words, case-insensitive.
DEPENDS_ON_OTHERS = (
    ("has confirmed", r"\b(?:has|have|had)\s+confirmed\b|\bconfirmed\s+(?:by|that|it\s+has|they\s+have)\b|\bconfirmation\s+(?:from|by)\b"),
    ("approved", r"\bapproved\b|\bapproval\s+(?:from|by)\b|\bsigned[\s-]*off\b|\bsign[\s-]*off\b"),
    ("replied", r"\b(?:replied|replies|responded|responds|acknowledged)\b|\b(?:reply|response)\s+from\b"),
    ("agreed or accepted", r"\b(?:has|have)\s+(?:agreed|accepted|said|told)\b|\b(?:accepted|agreed)\s+by\b"),
    ("has what it needs", r"\bhas\s+what\s+(?:it|he|she)\s+needs\b|\bhave\s+what\s+they\s+need\b"),
    ("happy or satisfied", r"\b(?:is|are)\s+(?:happy|satisfied|content)\s+with\b"),
    ("go-ahead", r"\bgives?\s+(?:the\s+)?(?:go-ahead|green\s+light)\b"),
    ("waiting for", r"\b(?:waiting|waits?)\s+(?:for|on)\b|\bawaiting\b"),
    ("another team", r"\b(?:another|other|their|the\s+client's|the\s+customer's)\s+(?:team|channel|agent)s?\b"),
)
_DEPENDS_COMPILED = tuple((label, re.compile(rx, re.I)) for label, rx in DEPENDS_ON_OTHERS)


def guard_condition(text):
    """The guard for a goal about to be set. Returns {"condition": the text to type, "warning": plain words or None, "added": bool, "depends_on": [labels]}.
    A condition that depends on another party (their confirmation, approval, reply, ...) and has no 'Blocked on' escape gets the standard escape
    appended, so the agent can finish alone by writing what it waits for as a 'Blocked on:' line. A condition that already has one is left alone.
    Raises ValueError for a condition check_condition refuses."""
    cond = check_condition(text)
    found = [label for label, rx in _DEPENDS_COMPILED if rx.search(cond)]
    if not found or _ESCAPE_PRESENT.search(cond):
        return {"condition": cond, "warning": None, "added": False, "depends_on": found if _ESCAPE_PRESENT.search(cond) else []}
    base = cond.rstrip(" .,")
    out = base + BLOCKED_ESCAPE
    why = f"This goal depends on someone else ({', '.join(found[:3])}). An agent cannot finish a goal that needs another party, so it would loop with nothing to do."
    if len(out) > GOAL_MAX:
        return {"condition": cond, "warning": why + f" The standard 'Blocked on:' clause did not fit in {GOAL_MAX} characters, so the goal was NOT changed. Shorten it and set it again.",
                "added": False, "depends_on": found}
    return {"condition": out, "warning": why + " I added: \"or what is still waiting on someone else is written as a 'Blocked on:' line in its task\".", "added": True, "depends_on": found}


def command_for(op, condition=None):
    if op == "set":
        return "/goal " + guard_condition(condition)["condition"]
    if op == "clear":
        return "/goal clear"
    if op == "show":
        return "/goal"
    raise ValueError("op is set, clear or show")


def is_local_goal_command(prompt):
    """/goal with no argument, or /goal clear: Claude answers on its own and starts no turn. A /goal with a condition does start one."""
    m = re.match(r"^\s*/goal(?:\s+(\S+))?\s*$", str(prompt or ""))
    return bool(m) and (m.group(1) is None or m.group(1).lower() in CLEAR_WORDS)


def refusal_in(text):
    """Why Claude refused, taken from its own words, or None."""
    for why, needle in REFUSALS:
        if needle in text:
            return why
    return None


# ------------------------------------------------------------------------------------------------ the transcript

CHUNK_BYTES = 8 * 1024 * 1024        # a transcript can be hundreds of MB (images): it is read in blocks, never whole (the manager once held 1.1 GB for one)


def _records(path, since=0, needles=None):
    """The JSON records from byte `since`, read in blocks of CHUNK_BYTES so memory stays bounded whatever the file size. A line cut at the
    end of the file (Claude is mid-write) is skipped, as an unreadable line always was."""
    try:
        f = open(path, "rb")
    except OSError:
        return
    with f:
        f.seek(since)
        carry = b""
        while True:
            try:
                block = f.read(CHUNK_BYTES)
            except OSError:
                return
            if not block:
                break
            parts = (carry + block).split(b"\n")
            carry = parts.pop()
            for line in parts:
                rec = _record(line, needles)
                if rec is not None:
                    yield rec
        rec = _record(carry, needles)
        if rec is not None:
            yield rec


def _record(line, needles):
    if not line or (needles and not any(n in line for n in needles)):
        return None
    try:
        return json.loads(line)
    except ValueError:
        return None


def transcript_size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def goal_state(path, since=0):
    """What the transcript says from byte `since` on.
    {"active": bool|None, "condition": str|None, "status": the last goal_status record or None, "said": [Claude's local replies]}
    active is None when no goal_status record was seen in that part."""
    status, said = None, []
    for rec in _records(path, since, (b"goal", b"Goal")):    # Claude's own replies say "Goal set"/"Goal cleared": the capital counts
        a = rec.get("attachment")
        if rec.get("type") == "attachment" and isinstance(a, dict) and a.get("type") == "goal_status":
            status = a
            continue
        if rec.get("type") == "user":
            c = (rec.get("message") or {}).get("content")
            if isinstance(c, str) and c.startswith("<local-command-stdout>"):
                said.append(re.sub(r"</?local-command-stdout>", "", c).strip())
    active = None if status is None else (status.get("met") is False)
    return {"active": active, "condition": status.get("condition") if active else None, "status": status, "said": said}


def drive_consuming_turn(path, since, condition, session_ref):
    """Find a model turn descended from the exact native /goal command.

    The Set receipt alone is not consumption. Claude links the setter's
    sentinel, command, local reply and initial goal prompt through parentUuid.
    Only the assistant following that prompt proves the turn actually ran.
    """
    sentinel = command = reply = turn = None
    descendants = set()
    for record in _records(path, since):
        if record.get("isSidechain") or record.get("sessionId") != session_ref:
            continue
        record_id, parent_id = record.get("uuid"), record.get("parentUuid")
        if not isinstance(record_id, str) or not record_id:
            continue
        kind = record.get("type")
        attachment = record.get("attachment") or {}
        if kind == "attachment" and attachment.get("type") == "goal_status" and attachment.get("sentinel") is True:
            if sentinel:
                return None  # a later set or clear separates the command from any later turn
            if attachment.get("met") is False and attachment.get("condition") == condition:
                sentinel = record_id
            continue
        message = record.get("message") or {}
        content = message.get("content")
        if kind == "user" and isinstance(content, str):
            if sentinel and parent_id == sentinel and content.startswith("<command-name>/goal</command-name>"):
                if f"<command-args>{condition}</command-args>" in content:
                    command = record_id
                continue
            if command and parent_id == command and content == f"<local-command-stdout>Goal set: {condition}</local-command-stdout>":
                reply = record_id
                continue
            if reply and parent_id == reply and condition in content and not record.get("origin"):
                turn = record_id
                descendants.add(record_id)
                continue
        if turn and parent_id in descendants:
            if kind == "assistant" and message.get("role") == "assistant" and all(
                    message.get(field) for field in ("id", "model", "content")):
                return {"turn_id": turn, "event_id": record_id}
            if kind == "attachment":
                descendants.add(record_id)
    return None


# ------------------------------------------------------------------------------------------------ the screen

_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_DIM_PREFIX_RE = re.compile(r"^(?:\x1b\[[0-9;]*m)*\x1b\[(?:[0-9;]*;)?(?:2|90|38;5;24[0-9])(?:;[0-9;]*)?m")


def composer(screen):
    """The state of Claude's prompt line on the screen: "empty", "text" (something typed and not sent) or None (no prompt shown, for
    example a dialog is open). The grey suggestion Claude shows in an empty prompt (Try "..." or ANSI dim/faint ghost text) is not text."""
    raw_lines = str(screen or "").split("\n")
    matched = [l for l in raw_lines if _ANSI_RE.sub("", l).startswith("\u276f")]
    if not matched:
        return None
    raw = matched[-1]
    idx = raw.find("\u276f")
    after_raw = raw[idx + 1:].lstrip(" \t\xa0") if idx >= 0 else ""
    rest = _ANSI_RE.sub("", after_raw).strip()
    if not rest or rest.startswith('Try "'):
        return "empty"
    # Contextual autosuggestions in Claude Code render in ANSI dim (`\x1b[2m`) or muted grey (`\x1b[90m` / `38;5;24x`).
    if _DIM_PREFIX_RE.match(after_raw):
        return "empty"
    return "text"


def dialog(screen):
    """The question of a Claude Code modal dialog open on the screen, or None. Matches two shapes:
    1) A numbered option list with the arrow on an option ("\u276f 1. ...") and a footer "Enter to continue/confirm/select" or "Esc to cancel/exit/go back".
    2) An unnumbered review/confirmation dialog such as Claude's auto-mode setup review ("\u276f Looks good \u2013 save it" / "Discard and exit").
    A permission request ("Esc to cancel \u00b7 Tab to amend", "Do you want to proceed") is not this: the hook reports it. Used when a seat reads idle or
    working quietly while a modal screen holds its terminal."""
    lines = [l.rstrip() for l in str(screen or "").split("\n")]
    tail = [l for l in lines if l.strip()][-14:]
    if re.search(r"Tab to amend|Do you want to proceed", "\n".join(tail)):
        return None
    if any(re.search(r"Enter to (continue|confirm|select)|Esc to (cancel|exit|go back)", l) for l in tail):
        at = next((i for i in range(len(lines) - 1, -1, -1) if re.match(r"\s*\u276f\s*\d+\.\s", lines[i])), None)
        if at is not None:
            above = [l.strip() for l in lines[max(0, at - 8):at] if l.strip() and not set(l.strip()) <= set("\u2500\u2501-=")]
            question = next((l for l in reversed(above) if l.endswith("?")), above[-1] if above else "a numbered choice")
            return " ".join(question.split())[:200]
    last_opts = tail[-8:]
    has_save = any(re.search(r"Looks good\s*[-\u2013\u2014]\s*save it", l, re.I) for l in last_opts)
    has_discard = any(re.search(r"Discard and exit", l, re.I) for l in last_opts)
    has_cursor = any(re.match(r"\s*\u276f\s*(Looks good\s*[-\u2013\u2014]\s*save it|Discard and exit)\b", l, re.I) for l in last_opts)
    if has_save and has_discard and has_cursor:
        non_empty = [l.strip() for l in lines if l.strip() and not set(l.strip()) <= set("\u2500\u2501-=")]
        header = next((l for l in non_empty if re.search(r"Review proposed auto-mode setup", l, re.I)), None)
        return " ".join((header or "Review proposed auto-mode setup").split())[:200]
    return None


def screen_answer(screen, command):
    """Claude's reply to `command` as the screen shows it: the lines under the LAST prompt line that holds exactly the command, "⎿" stripped.
    None when the command is not on screen or nothing follows it yet. A clear of a goal that is already paused or gone is answered "No goal set" on the
    screen only: Claude writes no transcript record for it (found by Thorne's recorded test, 11 Nov)."""
    lines = str(screen or "").split("\n")
    at = -1
    for i in range(len(lines) - 1, -1, -1):
        if re.sub(r"\s+", " ", lines[i]).strip() == "\u276f " + command:
            at = i
            break
    if at < 0:
        return None
    for line in lines[at + 1:]:
        text = line.replace("\u23bf", "").strip()
        if text.startswith("\u276f") or text.startswith("\u2500"):      # the next prompt or its rule: Claude said nothing
            return None
        if text:
            return text
    return None


def screen_answers(screen, command):
    """Claude's reply under EVERY prompt line that holds exactly `command`, oldest first (None for a command nothing follows yet). The number of
    entries says how often the command has been typed, so a reply to an earlier identical command is never taken for the new one."""
    lines = str(screen or "").split("\n")
    out = []
    for i, line in enumerate(lines):
        if re.sub(r"\s+", " ", line).strip() != "\u276f " + command:
            continue
        reply = None
        for nxt in lines[i + 1:]:
            text = nxt.replace("\u23bf", "").strip()
            if text.startswith("\u276f") or text.startswith("\u2500"):
                break
            if text:
                reply = text
                break
        out.append(reply)
    return out


def screen_goal_state(screen):
    """What the newest goal line on the visible screen says about the goal: "paused", "ended" or "active"; None when no goal line is visible.
    The transcript's last goal_status is not enough: a paused goal and a goal Claude ended itself ("Goal could not be achieved") still read as unmet,
    and a clear of either writes no record (Thorne's recorded tests, 11 Nov)."""
    for line in reversed([l.strip() for l in str(screen or "").split("\n") if l.strip()]):
        text = line.replace("\u23bf", "").strip()
        if "Goal paused" in text:
            return "paused"
        if ("Goal could not be achieved" in text or "Goal achieved" in text or text.startswith("Goal cleared") or text.startswith("No goal set")):
            return "ended"
        if "Goal not yet met" in text or text.startswith("Goal set:"):       # not the footer "/goal active": it stays under a paused goal too
            return "active"
    return None


# ------------------------------------------------------------------------------------------------ the folder

def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def facts(cwd, home=None, managed=("/etc/claude-code/managed-settings.json",)):
    """What Claude Code needs before it takes /goal, read from the files on THIS machine.
    {"trusted": True|False|None, "hooks_blocked": True|False|None, "why": plain reason or ""}; None means this machine cannot tell
    (the config file is not here), and Claude's own refusal then decides. The folder is trusted when it or a parent folder has
    hasTrustDialogAccepted in ~/.claude.json, which is how Claude Code itself decides."""
    home = home or os.path.expanduser("~")
    cwd = os.path.realpath(cwd)
    cfg = _read_json(os.path.join(home, ".claude.json"))
    trusted = None
    if isinstance(cfg, dict):
        projects = cfg.get("projects") if isinstance(cfg.get("projects"), dict) else {}
        trusted, p = False, cwd
        while True:
            if (projects.get(p) or {}).get("hasTrustDialogAccepted") is True:
                trusted = True
                break
            parent = os.path.dirname(p)
            if parent == p:
                break
            p = parent
    blocked, seen_any = False, False
    sources = [os.path.join(home, ".claude", "settings.json"), os.path.join(cwd, ".claude", "settings.json"),
               os.path.join(cwd, ".claude", "settings.local.json")]
    for path in sources:
        d = _read_json(path)
        if d is None and not os.path.exists(path):
            continue
        seen_any = True
        if isinstance(d, dict) and d.get("disableAllHooks") is True:
            blocked = True
    for path in managed:
        d = _read_json(path)
        if isinstance(d, dict):
            seen_any = True
            if d.get("disableAllHooks") is True or d.get("allowManagedHooksOnly") is True:
                blocked = True
    why = ""
    if trusted is False:
        why = "the agent's folder is not trusted by Claude Code (no accepted trust prompt for it or a parent folder)"
    elif blocked:
        why = "hooks are switched off in the agent's Claude settings (disableAllHooks or allowManagedHooksOnly)"
    return {"trusted": trusted, "hooks_blocked": blocked if (blocked or seen_any) else None, "why": why}


if __name__ == "__main__":      # python3 goal.py facts <folder>: used by DevFlow for an agent whose folder is on this machine
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "facts":
        print(json.dumps(facts(sys.argv[2])))
    else:
        sys.exit("usage: goal.py facts <folder>")
