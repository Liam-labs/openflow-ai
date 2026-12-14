"""Task evidence from real events (plan 5p, phase 17): chat proposes new work, tool calls and a seat ending prove it. Three notices, each sent once
and never cancelling anything:
  - a turn that edited or committed and never touched the agent's in-progress task: the agent is reminded once, with the facts;
  - a turn that edited or committed while the agent has no in-progress task: the agent is told once, and so is the Team Lead;
  - a seat that ends while its agent still has an in-progress task: the Team Lead is told once.
A seat that is waiting (a background job or a registered wake) is never reminded. This module only decides; the manager sends.

The sprint driver's turn-end hand-over (session manager row 40, task 1b3339ff, Closing-plan.md section 40 step 4) lives here too: when a seat stops with
nothing in hand it is given its next task from the board, built by code with no model call; if it stops again without claiming or touching it, one
reminder; at the third stop the Team Lead gets one note and the task is free to reallocate. Never to a waiting seat, once per stop, no loop."""
from datetime import datetime
import hashlib
import json
import os
import re
import subprocess

EDIT_TOOLS = ("Edit", "Write", "NotebookEdit", "MultiEdit")
WAIT_TOOLS = ("ScheduleWakeup", "Monitor", "CronCreate", "schedule", "Run schedule")
TOUCH = re.compile(r"api/collab/tasks|tasks\.(?:claim|update|complete|create)|\b(?:collab-tasks|devflow-tasks)\b|/task-claim|mcp__devflow__task", re.I)
# SG-2-AB9VN-0055 and -0056: only an actual `git commit` counts as a commit.
# The original rule was any "git" followed later by "commit" anywhere in the text. It flagged read-only checks
# (`git rev-parse --git-path hooks/post-commit`, `git log --grep commit`) and even prose that mentioned both words: an architect was
# told they had committed while writing a plan. That reported a commit, and the "no card claimed" conclusion that rides with it,
# when git had only been asked a question.
# It must also run on the COMMAND ONLY. The manager hands over transcript._summary(input): compact JSON, so a command that simply
# starts with `git commit` arrives as {"command":"git commit -m x"} and the character before `git` is a quote mark, not a space.
# Anchoring to a bare command silently missed every such call (Thorne's finding, SG-2-AB9VN-0056). Matching the description or a
# heredoc body instead is the opposite error: prose about a commit is not a commit. So read the command value out, then match it.
# git's own global options (-C <dir>, -c k=v, --no-pager) are allowed before the subcommand. `git commit-tree` is plumbing and is
# not a match: the subcommand must end there, not continue.
COMMIT = None  # replaced by bash_command()/is_commit() below; kept so older imports do not break.
# A heredoc body is text being handed to a command, not commands being run: `cat <<EOF` writing the words "git commit" is prose.
# Strip from the `<<WORD` marker to the line that is exactly WORD. An unclosed heredoc strips to the end, which errs toward missing
# a commit rather than inventing one.
_HEREDOC = re.compile(r"<<-?\s*[\"']?([A-Za-z_][A-Za-z0-9_]*)[\"']?[^\n]*\n(?:.*?\n)?[ \t]*\1[ \t]*(?:\n|$)", re.S)
# Shell text that separates one command from the next. A commit must be the first word of a command, not a word inside another
# command's argument: `echo "run git commit later"` is a message about a commit, not a commit.
_SEPARATOR = re.compile(r"[|;&()\n]|\$\(|`|\{|\}")

# git's own global options, which may sit between `git` and the subcommand: -C <dir>, -c k=v, --no-pager, --git-dir=<dir>.
_GIT_GLOBAL_OPTS = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"}
_GIT_FLAG_GLOBAL = {"--no-pager", "--no-replace-objects", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs",
                    "--icase-pathspecs", "--bare", "-p", "--paginate", "--no-optional-locks", "--version", "--html-path",
                    "--man-path", "--info-path"}


def _shell_words(segment):
    """Split one command segment into words, dropping quotes, keeping a quoted string as one word."""
    words, cur, quoted, i = [], [], None, 0
    while i < len(segment):
        ch = segment[i]
        if quoted:
            if ch == "\\" and i + 1 < len(segment):
                cur.append(segment[i + 1]); i += 2; continue
            if ch == quoted:
                quoted = None
            else:
                cur.append(ch)
        elif ch in "\"'":
            quoted = ch
        elif ch in " \t":
            if cur:
                words.append("".join(cur)); cur = []
        elif ch == "\\" and i + 1 < len(segment):
            cur.append(segment[i + 1]); i += 2; continue
        else:
            cur.append(ch)
        i += 1
    if cur:
        words.append("".join(cur))
    return words


def _is_git_commit(words):
    """True when these words are `git [global options] commit` — the subcommand itself, not a word in someone's argument."""
    i = 0
    while i < len(words) and (words[i] == "sudo" or words[i] == "command"):
        i += 1
    # A leading VAR=value assignment (`GIT_AUTHOR_NAME=x git commit`) is still the command that runs.
    while i < len(words) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", words[i] or ""):
        i += 1
    if i >= len(words) or os.path.basename(words[i]) != "git":
        return False
    i += 1
    while i < len(words):
        w = words[i]
        if w in _GIT_GLOBAL_OPTS:
            i += 2  # the option and its value
            continue
        if w.startswith("--") and "=" in w:
            i += 1
            continue
        if w in _GIT_FLAG_GLOBAL:
            i += 1
            continue
        if w.startswith("-") and not w.startswith("--"):
            # A short option cluster: -C and -c take a value, -p and the like do not.
            if w[-1:] in ("C", "c"):
                i += 2
            else:
                i += 1
            continue
        return w == "commit"
    return False


def bash_command(summ):
    """The shell command inside a tool-call summary, not the whole summary.

    The manager hands over transcript._summary(tool_input), which is compact JSON for an object input and plain text for a string
    input. Two things about that JSON decide how this must read it:

      - THE KEY IS NOT ALWAYS "command". Claude and Codex send {"command":...}. An Antigravity seat sends {"CommandLine":...,
        "Cwd":...}, and those are more than half the Bash calls in the manager's log (25,216 CommandLine against 21,079 command).
        Reading only "command" made every Antigravity commit invisible (Thorne, SG-2-AB9VN-0057).
      - It is CUT at 200 characters, so the JSON is often truncated mid-string and cannot be parsed. Reading past the cut is what
        makes a long command detectable at all; the old exact-match on a closing quote returned "" for every truncated summary,
        which silently disabled detection entirely (Thorne, SG-2-AB9VN-0056).

    Only the command decides a commit. A description, or a heredoc body, that talks about committing is prose.

    Returns "" when there is no command to read.
    """
    text = str(summ or "")
    if text.lstrip().startswith("{"):
        # Any CLI's key for the shell command. Read the value even when the closing quote was cut off.
        m = _COMMAND_KEYS.search(text)
        if not m:
            return ""  # JSON with none of these keys: there is no command to run.
        i, cur = m.end(), []
        while i < len(text):
            ch = text[i]
            if ch == "\\" and i + 1 < len(text):
                esc = text[i + 1]
                cur.append({"n": "\n", "t": "\t", '"': '"', "\\": "\\", "/": "/", "r": "\r"}.get(esc, esc))
                i += 2
                continue
            if ch == '"':
                break
            cur.append(ch)
            i += 1
        text = "".join(cur)
    return _HEREDOC.sub("\n", text)  # a newline, not "": the commands before and after the body were separate lines


_SHELL_WRAPPERS = {"bash", "sh", "zsh", "dash"}
_SHELL_STRING_OPTS = {"-c", "-lc", "-ic", "-cl"}
# The key each CLI uses for the shell command in a tool-call input. Claude and Codex: command. Antigravity: CommandLine.
_COMMAND_KEYS = re.compile(r'"(?:command|CommandLine)"\s*:\s*"')


def _strip_comments(text):
    """Drop `#` comments before anything reads quotes.

    An apostrophe in a comment was opening a fake quote that swallowed the next line's commit (`# don't forget` then `git commit`).
    A `#` starts a comment at the start of a word, outside quotes. Inside quotes it is literal text.
    """
    out, quoted, i, prev = [], None, 0, "\n"
    while i < len(text):
        ch = text[i]
        if quoted:
            out.append(ch)
            if ch == "\\" and quoted == '"' and i + 1 < len(text):
                out.append(text[i + 1]); i += 2; continue
            if ch == quoted:
                quoted = None
        elif ch in "\"'":
            quoted = ch; out.append(ch)
        elif ch == "#" and prev in "\n \t|;&(":
            while i < len(text) and text[i] != "\n":
                i += 1
            out.append("\n"); prev = "\n"; continue
        else:
            out.append(ch)
        if ch not in " \t":
            prev = ch
        i += 1
    return "".join(out)


def _split_commands(command):
    """Split shell text into command segments, looking inside substitutions too.

    Three things this has to get right, each one a bug found by Thorne (SG-2-AB9VN-0056):

      - A separator inside quotes is data, not a boundary: `grep -n "no-verify|git commit|autosave"` is a search pattern, not a
        commit. Splitting blindly there invented commands out of quotes.
      - A substitution still runs. `x=`git commit`` and `echo "$(git commit -m y)"` DO commit, so the inside of a backtick or
        `$( )` is scanned recursively. Single quotes are the one place nothing runs.
      - A brace group `{ git commit -m x; }` runs its contents as a command.
    """
    segments, cur, quoted, i = [], [], None, 0
    while i < len(command):
        ch = command[i]
        if quoted == "'":                      # nothing inside single quotes runs
            cur.append(ch)
            if ch == "'":
                quoted = None
            i += 1
            continue
        if ch in "\"'":
            # Only the quote we are inside may close it, and a different quote inside it is literal text: the apostrophe in
            # "it's ok" is not a quote, and treating it as one left everything after it unread (Thorne, RETEST 4).
            if quoted is None:
                quoted = ch
            elif quoted == ch:
                quoted = None
            cur.append(ch); i += 1; continue
        if ch == "\\" and i + 1 < len(command):
            cur.append(ch); cur.append(command[i + 1]); i += 2; continue
        if ch == "`":                          # backtick substitution: its contents are commands
            j = command.find("`", i + 1)
            j = len(command) if j == -1 else j
            segments.extend(_split_commands(command[i + 1:j]))
            i = j + 1; continue
        if ch == "$" and i + 1 < len(command) and command[i + 1] == "(":
            depth, j = 1, i + 2
            while j < len(command) and depth:
                if command[j] == "(":
                    depth += 1
                elif command[j] == ")":
                    depth -= 1
                j += 1
            segments.extend(_split_commands(command[i + 2:j - 1]))
            i = j; continue
        if quoted is None and ch in "|;&\n{}":
            segments.append("".join(cur)); cur = []; i += 1; continue
        cur.append(ch); i += 1
    segments.append("".join(cur))
    return segments



_SHELL_WRAPPERS = {"bash", "sh", "zsh", "dash"}
_SHELL_STRING_OPTS = {"-c", "-lc", "-ic", "-cl"}
# ssh runs its final argument as a command on the far machine, so `ssh server 'cd ~/DevFlow && git commit …'` is a real commit.
_REMOTE_WRAPPERS = {"ssh", "dx"}


def _commit_in(command, depth=0):
    """True when any command in this shell text is `git commit`, looking inside wrappers too."""
    if depth > 3:  # a wrapper inside a wrapper inside a wrapper is not worth chasing
        return False
    for segment in _split_commands(command):
        words = _shell_words(segment)
        if _is_git_commit(words):
            return True
        for i, w in enumerate(words):
            base = os.path.basename(w)
            # /bin/bash -lc 'git commit …' — the quoted program passed to a shell is still a command that runs.
            if base in _SHELL_WRAPPERS:
                for j in range(i + 1, len(words)):
                    if words[j] in _SHELL_STRING_OPTS and j + 1 < len(words):
                        if _commit_in(words[j + 1], depth + 1):
                            return True
                        break
            # ssh <host> '<commands>' — the remote command string is a command too. Every argument after the host is passed
            # through, so scan them all rather than guess which is the host.
            elif base in _REMOTE_WRAPPERS:
                for j in range(i + 1, len(words)):
                    if _commit_in(words[j], depth + 1):
                        return True
    return False


def is_commit(summ):
    """True when the tool call ran `git commit` (any form), false for a read-only git check or prose about a commit."""
    command = bash_command(summ)
    if not command:
        return False
    return _commit_in(_strip_comments(command))


NO_TASK_COOLDOWN_MS = 6 * 3600 * 1000
REMIND_COOLDOWN_MS = 20 * 60 * 1000
_FILE_KEYS = re.compile(r'"(?:file_path|notebook_path|path|file|target_file)"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)', re.I)
_SHORT_ID_RE = re.compile(r"\b([0-9a-f]{8})\b", re.I)


def _edited_file(summ):
    """Best-effort file path from an edit tool's input_summary (compact JSON or plain path)."""
    text = str(summ or "").strip()
    if not text:
        return None
    if text.lstrip().startswith("{"):
        m = _FILE_KEYS.search(text)
        if not m:
            return None
        val = m.group(1).replace("\\\\", "\\").replace('\\"', '"').strip()
        return val or None
    return text


def read_release_owners(state_dir):
    """Read release-owners.json from manager state safely, returning {} on missing or unreadable data."""
    if not state_dir:
        return {}
    path = os.path.join(str(state_dir), "release-owners.json")
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _owner_lookup_keys(path):
    norm = str(path or "").replace("\\", "/").strip()
    if not norm:
        return []
    keys = [norm]
    if "/scripts/agentd/" in norm:
        keys.append(norm.split("/scripts/agentd/", 1)[1])
    elif norm.startswith("scripts/agentd/"):
        keys.append(norm[len("scripts/agentd/"):])
    return keys


def _extract_owner_card(owner_text, board_tasks=None):
    """Return (card_ref, is_done) from a release-owners.json owner string, or (None, False) when no card is named."""
    text = str(owner_text or "").strip()
    if not text:
        return None, False
    by_code = {}
    by_short_id = {}
    for t in board_tasks or ():
        if not isinstance(t, dict):
            continue
        code = str(t.get("code") or "").strip().upper()
        if code:
            by_code[code] = t
        for fc in t.get("formerCodes") or ():
            fc_up = str(fc or "").strip().upper()
            if fc_up:
                by_code[fc_up] = t
        tid = str(t.get("id") or "").strip().lower()
        if len(tid) >= 8:
            by_short_id[tid[:8]] = t

    m = _DEPENDENCY_CODE_RE.search(text)
    if m:
        code = m.group(1).upper()
        task = by_code.get(code)
        if task is not None:
            return task_ref(task), task.get("status") in ("done", "cancelled")
        return code, False

    if by_short_id:
        for sm in _SHORT_ID_RE.finditer(text):
            task = by_short_id.get(sm.group(1).lower())
            if task is not None:
                return task_ref(task), task.get("status") in ("done", "cancelled")

    return None, False


def file_card_attribution(files, owners, board_tasks=None):
    """Classify edited files against release-owners.json and board_tasks.
    Returns None when any edited file lacks card attribution, ("open", card, label) when an owning card is open,
    or ("done", card, label) when all edited files belong to finished cards."""
    if not files or not isinstance(owners, dict) or not owners:
        return None
    matched = []
    for path in files:
        claim = None
        for key in _owner_lookup_keys(path):
            if key in owners:
                claim = owners[key]
                break
        owner_str = claim.get("owner") if isinstance(claim, dict) else None
        card, is_done = _extract_owner_card(owner_str, board_tasks)
        if not card:
            return None
        matched.append((path, card, is_done))
    for path, card, is_done in matched:
        if not is_done:
            return "open", card, os.path.basename(str(path).replace("\\", "/")) or str(path)
    path, card, _ = matched[0]
    return "done", card, os.path.basename(str(path).replace("\\", "/")) or str(path)


class TurnEvidence:
    """What one turn did, from its tool calls."""

    def __init__(self):
        self.edited = self.committed = self.touched = self.waiting = False
        self.files = []
        self.started_ms = None

    def feed(self, ev):
        if ev.get("kind") != "tool.call":
            return
        if self.started_ms is None and isinstance(ev.get("ts"), (int, float)):
            self.started_ms = int(ev["ts"])
        name, summ = str(ev.get("name") or ""), str(ev.get("input_summary") or "")
        if name in EDIT_TOOLS:
            self.edited = True
            path = _edited_file(summ)
            if path and path not in self.files:
                self.files.append(path)
        if name == "Bash" and is_commit(summ):
            self.committed = True
        if TOUCH.search(summ) or TOUCH.search(name):
            self.touched = True
        if name in WAIT_TOOLS or "run_in_background" in summ:
            self.waiting = True

    @property
    def work(self):
        return self.edited or self.committed

    def facts(self):
        return " and ".join(x for x, on in (("edited files", self.edited), ("made a commit", self.committed)) if on)



def _file_sha256(path):
    """Return hex SHA-256 of a regular file on disk, or None if missing/unreadable."""
    try:
        if not os.path.isfile(path):
            return None
        h = hashlib.sha256()
        with open(path, "rb") as handle:
            for chunk in iter(lambda: handle.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def _find_git_root(path):
    cur = os.path.dirname(os.path.abspath(path))
    while cur:
        if os.path.exists(os.path.join(cur, ".git")):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent
    return None


def _git_status_line(path):
    """Return `git status --porcelain` output for `path` if inside a git repo, or None if outside git/unavailable."""
    root = _find_git_root(path)
    if not root:
        return None
    try:
        res = subprocess.run(
            ["git", "-C", root, "status", "--porcelain", "--untracked-files=all", "--", os.path.abspath(path)],
            capture_output=True, text=True, timeout=2,
        )
        if res.returncode != 0:
            return None
        return res.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def _changed_files_on_disk(files, notices, *, cwd=None, file_hashes=None):
    """Return subset of `files` whose content changed on disk; update recorded hashes in `notices`/`file_hashes`."""
    if not files:
        return []
    hashes = file_hashes if file_hashes is not None else notices.setdefault("_file_hashes", {})
    changed = []
    for raw in files:
        p = str(raw or "").strip()
        if not p:
            continue
        resolved = os.path.abspath(os.path.join(cwd, p)) if (cwd and not os.path.isabs(p)) else os.path.abspath(p)
        cur = _file_sha256(resolved)
        if cur is not None:
            if resolved in hashes:
                if hashes[resolved] == cur:
                    continue
                hashes[resolved] = cur
                changed.append(raw)
                continue
            status = _git_status_line(resolved)
            hashes[resolved] = cur
            if status == "":
                continue  # tracked and byte-identical to git HEAD: nothing changed on disk
            changed.append(raw)
        else:
            status = _git_status_line(resolved)
            if status:
                hashes.pop(resolved, None)
                changed.append(raw)  # tracked deletion or change reported by git
    return changed


def task_ref(task):
    """What a notice calls a task: its board code (SG-1-K7M4P-0014), or the first 8 characters of its id for a card that has none (lib/board-codes.ts displayTaskId)."""
    return str(task.get("code") or str(task.get("id"))[:8])


def due(notices, key, now_ms, cooldown_ms):
    """True once per cooldown for this key; records the time when it returns True."""
    last = notices.get(key)
    if last is not None and now_ms - last < cooldown_ms:
        return False
    notices[key] = now_ms
    return True


def _task_ts_ms(raw):
    """Parse an epoch ms/s number or ISO-8601 string into epoch milliseconds, or None."""
    if isinstance(raw, (int, float)):
        v = int(raw)
        return v if v > 1_000_000_000_000 else v * 1000
    return _parse_iso_ms(raw)


def _completed_own_task_this_turn(board_tasks, participant_id, agent_name, started_ms, *, skew_ms=5000):
    """True when the agent closed or handed off one of their own tasks during the current turn.
    Prevents a false 'no task claimed' alarm when a chained shell command (>200 chars in input_summary)
    commits and completes the claimed card before the turn ends."""
    if not board_tasks or started_ms is None:
        return False
    pid = str(participant_id or "").strip()
    aname = str(agent_name or "").strip().lower()
    if not pid and not aname:
        return False
    floor_ms = int(started_ms) - int(skew_ms)
    for t in board_tasks:
        if not isinstance(t, dict):
            continue
        if t.get("status") not in ("done", "completed", "in_review", "review"):
            continue
        tid_pid = str(t.get("assigneeId") or "").strip()
        tname = str(t.get("assigneeName") or t.get("assignee") or "").strip().lower()
        owned = (bool(pid) and tid_pid == pid) or (not tid_pid and bool(aname) and tname == aname)
        if not owned:
            continue
        for key in ("completedAt", "completed_at", "updatedAt", "updated_at"):
            ts_ms = _task_ts_ms(t.get(key))
            if ts_ms is not None and ts_ms >= floor_ms:
                return True
    return False


def decide_turn(ev, tasks, notices, now_ms, *, owners=None, board_tasks=None, cwd=None, file_hashes=None,
                participant_id=None, agent_name=None):
    """What to do at the end of a turn. `tasks` are the agent's in-progress tasks (dicts with id and title). Returns None or
    ("remind", text) or ("no_task", text)."""
    if not ev.work or ev.touched or ev.waiting:
        return None
    if tasks:
        t = tasks[0]
        if not due(notices, "remind:" + str(t.get("id")), now_ms, REMIND_COOLDOWN_MS):
            return None
        return ("remind", f"You {ev.facts()} this turn but did not touch your task \"{str(t.get('title'))[:80]}\" ({task_ref(t)}). "
                          "Update it, or complete it with a note if it is done. If this work belongs to no task, say so in one line.")
    if _completed_own_task_this_turn(board_tasks, participant_id, agent_name, getattr(ev, "started_ms", None)):
        return None
    files = list(getattr(ev, "files", None) or [])
    if ev.edited and files and not ev.committed:
        files = _changed_files_on_disk(files, notices, cwd=cwd, file_hashes=file_hashes)
        if not files:
            return None
    attr = file_card_attribution(files, owners, board_tasks)
    if attr:
        state, card, label = attr
        if not due(notices, f"no_task:{card}", now_ms, NO_TASK_COOLDOWN_MS):
            return None
        if state == "open":
            return ("no_task", f"You {ev.facts()} this turn on {label}, which belongs to open card {card}: commit under {card} when ready.")
        return ("no_task", f"You {ev.facts()} this turn on {label}, which is attributed to finished card {card}. Open a follow-up with the Team Lead only if this is new work.")
    if not due(notices, "no_task", now_ms, NO_TASK_COOLDOWN_MS):
        return None
    return ("no_task", f"You {ev.facts()} this turn with no task claimed. Claim a task with `devflow-tasks claim TASK` (or ask the Team Lead for one) so the work is on the board. " + NOT_FOUND_HINT)


# --- the sprint driver: next task at turn end, one reminder, then the lead -------------------------------------------------------------------
PRIORITY_RANK = {"critical": 0, "urgent": 0, "high": 1, "medium": 2, "normal": 2, "low": 3}
OPEN_STATUS = ("todo", "in_progress")
WAITING_CARD_MS = 24 * 3600 * 1000          # a pending question protects the seat for a day, then the lead hears the card is stale
_MARKERS = r"(?:done when|test|owner|risk|depends on|plan|plan of record|source|lean|waits for)"


def _line_after(description, label):
    """The text after `label:` up to the next marker, a blank line or the end, one line, at most 220 characters. None when the label is absent."""
    m = re.search(rf"(?:^|[\n.]\s*|\s){label}\s*:\s*(.+?)(?=\s+{_MARKERS}\s*:|\n\s*\n|\n[A-Z]|$)", description or "", re.I | re.S)
    if not m:
        return None
    text = re.sub(r"\s+", " ", m.group(1)).strip().rstrip(".")
    return text[:220] if text else None


def parse_task_lines(task):
    """(done_when, test) from a task's description, each None when the task does not say."""
    d = task.get("description") or ""
    return _line_after(d, "done when"), _line_after(d, "test")


def is_driven_backlog(s):
    """True for a backlog sprint that the owner explicitly opted into Drive and has not completed, cancelled, or undone."""
    if not isinstance(s, dict) or not s.get("backlog"):
        return False
    if s.get("status") in ("completed", "cancelled"):
        return False
    return (s.get("drive") or {}).get("on") is True and not s.get("driveUndoneAt")


def is_driven_sprint(s):
    """Mirror lib/sprint-drive-driven.ts: active non-backlog sprints or open backlog sprints with drive.on and not undone."""
    if not isinstance(s, dict) or s.get("driveUndoneAt") or (s.get("drive") or {}).get("on") is not True:
        return False
    if s.get("backlog") is True:
        return s.get("status") not in ("completed", "cancelled")
    return s.get("status") == "active"


def board_empty(tasks, sprints):
    """True when no open task belongs to an ACTIVE non-backlog sprint or an explicitly driven backlog sprint (task P2).
    Untouched or undone backlogs and planned sprints do not count as work being done."""
    live = {
        s.get("id") for s in sprints or []
        if (s.get("status") == "active" and not s.get("backlog")) or is_driven_backlog(s)
    }
    return not any(t.get("status") not in ("done", "cancelled") and t.get("sprintId") in live for t in tasks or [])


_STAGE_LINE_RE = re.compile(r"^\s*(?:[-*]\s*)?(?:\*\*)?stage(?:\*\*)?\s*:\s*(\d+)\s+of\s+(\d+)\b", re.I | re.M)
_STAGE_BLOCKER_RE = re.compile(r"^\s*(?:[-*]\s*)?(?:\*\*)?(?:blocked|waiting)[\s_-]*on(?:\*\*)?\s*[:=\-]\s*\**\s*stage\s+(\d+)\b", re.I | re.M)
_DEPENDS_ON_LINE_RE = re.compile(r"^[\s>*_`#-]*depends[\s_-]*on\b[\s*_`]*[:=\-]\s*(.+)$", re.I | re.M)
_DEPENDENCY_CODE_RE = re.compile(r"\b([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{4})\b")


def has_open_dependency(task, sibling_tasks=None):
    """True when a task's `Depends on:` line names an explicit board code of a still-open sibling task (SG-1-PSS7M-0196).
    Mirrors `hasOpenDependency` in `lib/task-wait-text.ts`. Plain prose without a board code never blocks."""
    desc = str((task or {}).get("description") or "")
    if not desc:
        return False
    codes = set()
    for m in _DEPENDS_ON_LINE_RE.finditer(desc):
        for cm in _DEPENDENCY_CODE_RE.finditer(m.group(1) or ""):
            codes.add(cm.group(1).upper())
    if not codes:
        return False
    tid = (task or {}).get("id")
    for sib in sibling_tasks or ():
        if sib.get("id") == tid:
            continue
        if sib.get("status") in ("done", "cancelled"):
            continue
        code = str(sib.get("code") or "").upper()
        if code and code in codes:
            return True
        for fc in sib.get("formerCodes") or ():
            if str(fc or "").upper() in codes:
                return True
    return False


def parse_task_stage(task):
    """Parse an explicit `Stage: M of N` marker from a card's description (SG-1-PSS7M-0177)."""
    m = _STAGE_LINE_RE.search(str((task or {}).get("description") or ""))
    if not m:
        return None
    cur, total = int(m.group(1)), int(m.group(2))
    if cur < 1 or total < 2 or cur > total:
        return None
    return (cur, total)


def is_unreachable_staged_task(task, sibling_tasks=None):
    """True when a staged card (`Stage: M of N`) names `Blocked on: stage K` not cleared by a newer `Unblocked:` note
    or a completed sibling `Stage: K of N` card in the same sprint (SG-1-PSS7M-0177)."""
    stage = parse_task_stage(task)
    if not stage:
        return False
    _, total = stage
    notes = str((task or {}).get("notes") or "")
    newest = _NOTE_SPLIT.split(notes)[-1].strip() if notes.strip() else ""
    if newest and _UNBLOCKED_LINE.search(newest):
        return False
    m = (_STAGE_BLOCKER_RE.search(newest) if newest else None) or _STAGE_BLOCKER_RE.search(str((task or {}).get("description") or ""))
    if not m:
        return False
    req = int(m.group(1))
    if req < 1:
        return False
    tid = (task or {}).get("id")
    sid = (task or {}).get("sprintId")
    for sib in sibling_tasks or ():
        if sib.get("id") == tid or sib.get("status") != "done":
            continue
        if sid and sib.get("sprintId") and sib.get("sprintId") != sid:
            continue
        st = parse_task_stage(sib)
        if st and st[0] == req and st[1] == total:
            return False
    return True


def pick_next(tasks, sprints, phases, me, exclude_ids=None, *, eligible_statuses=("todo",)):
    """This agent's next task, or None. Counts the CURRENT phase of an ACTIVE non-backlog sprint or an explicitly driven
    backlog sprint, always prioritising active sprints ahead of driven backlogs. Order: active before backlog, driven
    before non-driven, sprint age, phase, single-stage before staged (SG-1-PSS7M-0177), priority, task age."""
    excluded = set(exclude_ids or ())
    sp = {s.get("id"): s for s in sprints or []}
    ph = {p.get("id"): p for p in phases or []}
    open_by_sprint = {}
    for t in tasks:
        if t.get("status") in OPEN_STATUS:
            open_by_sprint.setdefault(t.get("sprintId"), []).append(t)
    cands = []
    for sid, ts in open_by_sprint.items():
        s = sp.get(sid)
        if not s:
            continue
        active_sprint = s.get("status") == "active" and not s.get("backlog")
        driven_backlog = is_driven_backlog(s)
        if not (active_sprint or driven_backlog):
            continue
        backlog_rank = 1 if driven_backlog else 0
        is_driven = 0 if ((s.get("drive") or {}).get("on") is True and not s.get("driveUndoneAt")) else 1
        order = lambda t: (ph.get(t.get("phaseId")) or {}).get("sortOrder", -1) if t.get("phaseId") else -1
        current = min(order(t) for t in ts)
        for t in ts:
            b_val = blocked_on(t, structured_only=(is_driven == 0))
            if b_val and parse_task_stage(t) and not isinstance(t.get("waitingOn"), dict) and re.match(r"^stage\s+\d+\b", str(b_val), re.I):
                b_val = None
            if (t.get("assigneeId") == me and t.get("status") in eligible_statuses and order(t) == current
                and t.get("id") not in excluded
                and not b_val
                and not is_unreachable_staged_task(t, tasks)
                and not has_open_dependency(t, tasks)):
                if driven_backlog and not parse_task_lines(t)[0]:
                    continue
                staged_rank = 1 if parse_task_stage(t) else 0
                cands.append((backlog_rank, is_driven, str(s.get("activatedAt") or s.get("createdAt") or ""), order(t), staged_rank, PRIORITY_RANK.get(str(t.get("priority") or "normal").lower(), 2),
                              str(t.get("createdAt") or ""), t))
    if not cands:
        return None
    return sorted(cands, key=lambda c: c[:7])[0][7]


def pick_approved_continuation(tasks, sprints, phases, me, approved_task_ids, *, paused=False):
    """Recheck the exact approved work against the current channel board."""
    if paused or not approved_task_ids:
        return None
    driven = {
        s["id"] for s in sprints
        if (s.get("drive") or {}).get("on") is True and not s.get("driveUndoneAt")
    }
    approved = set(approved_task_ids)
    excluded = {
        t["id"] for t in tasks
        if t["id"] not in approved or t.get("sprintId") not in driven
        or not all(parse_task_lines(t))
    }
    return pick_next(tasks, sprints, phases, me, excluded, eligible_statuses=("in_progress",))


# Owner's standing text (14 Nov, reworded 15 Nov): on every hand-over, so an agent never reads a nudge as "wait" or "ask". A card is only for the owner's own
# decisions, the same list as data/scaffolding/decision-policy.json and the card gate in DevFlow (lib/ask-owner/card-gate.ts). Everything else, do it and report.
# A seat that started before the manager made the seat-command folder (B8) has no devflow-tasks on its PATH. Every seat has AGENTD_STATE, and the folder is there, so the full form works for old and new seats.
from .ids import owner_name as _owner_name
NOT_FOUND_HINT = "If devflow-tasks is not found, type `$AGENTD_STATE/seat-bin/devflow-tasks` instead."
STANDING = (f"The only thing that should block you is a decision only {_owner_name()} can make: money, deleting or overwriting data, contact with outsiders, "
            "a live change to a client's system, a sign-in or physical step on their devices, or a taste choice where you have no recommendation. "
            "For those, send a question card with its evidence. Anything else, take your recommended option or a safe default, carry on, and report afterwards.")


def with_sprint_name(task, sprints):
    """A copy of the board's task that carries its sprint's name, for the words of a hand-over."""
    names = {s.get("id"): s.get("name") for s in sprints or []}
    return dict(task, sprintName=names.get(task.get("sprintId")) or "")


def _where(task):
    name = str(task.get("sprintName") or "").strip()
    return f"sprint \"{name[:80]}\", task {task_ref(task)}" if name else f"task {task_ref(task)}"


def next_text(task):
    """The hand-over message. Built from the board, no model call. It names the sprint and the task, says the agent owns it and it is not complete, gives the next step and
    what done looks like, and carries the standing text. When it is done the driver hands over the next one."""
    done_when, test = parse_task_lines(task)
    parts = [f"Next: {_where(task)}: {str(task.get('title'))[:120]}. You own this task and it is not complete."]
    parts.append("First step: claim it and start.")
    parts.append(f"Done looks like: {done_when or 'the task says nothing: ask the Team Lead what done means before you start'}.")
    parts.append(f"Test: {test or 'none written: write the check that proves it and record the result in the task'}.")
    parts.append("Write the result in the task and mark it complete: the driver then hands you the next one.")
    parts.append(STANDING)
    return " ".join(parts)


def no_done_when_text(agent, task):
    return (f"{_where(task)}: \"{str(task.get('title'))[:80]}\" is owned by {agent} but has no \"Done when:\" line, so I did not hand it over. Please add what done looks like to the task.")


def reminder_text(task, claimed):
    t = f"{_where(task)}: \"{str(task.get('title'))[:80]}\""
    return ((f"You stopped again without touching {t}. You own this task and it is not complete: the board still shows it unchanged. Update it with where you are, "
             f"or finish it with the recorded test. ") if claimed else
            (f"You stopped again without claiming {t}. You own this task and it is not complete: the board still shows it unchanged. Claim it and start. ")) + STANDING


def lead_text(agent, task, claimed):
    t = f"\"{str(task.get('title'))[:80]}\" ({task_ref(task)})"
    return (f"{agent} stopped three times without {'touching' if claimed else 'claiming'} {t}. It can be reallocated. Nothing was changed.")


# The task is named by its board code (SG-1-K7M4P-0014) or, for a card with none, by the first characters of its id (hex). Both are letters, digits and dashes.
_HANDOVER_MSG = re.compile(r"Next:\s+(?:sprint\s+\"[^\"]*\",\s+)?task\s+([0-9A-Za-z][0-9A-Za-z-]{3,}):\s+.+?You own this task and it is not complete", re.I | re.S)


def extract_handover_task_id(text):
    """The task code or id prefix a delivered `Next:` hand-over message names, lower case, or None."""
    m = _HANDOVER_MSG.search(str(text or ""))
    return m.group(1).lower() if m else None


def _match_delivered_prefix(tid_low, delivered, codes=()):
    """The key of `delivered` that names this task: its board code (or a code it used to have), or the start of its id."""
    for pfx in sorted((delivered or {}).keys(), key=len, reverse=True):
        low = str(pfx).lower()
        if low in codes or tid_low.startswith(low):
            return str(pfx)
    return None


def _parse_iso_ms(raw):
    """Parse an ISO-8601 UTC/offset timestamp into epoch milliseconds, or None when absent/invalid."""
    s = str(raw or "").strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return int(datetime.fromisoformat(s).timestamp() * 1000)
    except ValueError:
        return None


def reconcile_turn_tasks(handover_watch, delivered_handovers, unowned_watch, tasks, sprints, me, *, turn_started_ms=None):
    """Shared end-of-turn task hygiene check for one seat (P29 b71d7420 hand-overs + 42c559d0 newly created unowned tasks).
    Scans the board once and returns:
      (new_handover_watch, new_delivered, to_escalate_handovers, new_unowned_watch, to_escalate_unowned).
    Planned and backlog sprints never trigger unowned-task alerts here; sprint activation handles pre-existing planned tasks."""
    watch = dict(handover_watch or {})
    delivered = dict(delivered_handovers or {})
    uwatch = dict(unowned_watch or {})
    sprint_by_id = {s.get("id"): s for s in (sprints or []) if s.get("id")}
    live_sprints = {sid for sid, s in sprint_by_id.items() if (s.get("status") == "active" and not s.get("backlog")) or is_driven_backlog(s)}
    planned_sprints = {sid for sid, s in sprint_by_id.items() if s.get("status") == "planned" and not s.get("backlog")}
    by_id = {str(t.get("id")): t for t in (tasks or []) if t.get("id")}
    new_watch = {}
    new_uwatch = {}
    to_escalate_handovers = []
    to_escalate_unowned = []
    consumed_prefixes = set()

    for tid, t in by_id.items():
        sp_id = t.get("sprintId")
        status = t.get("status")
        assignee = str(t.get("assigneeId") or "").strip()

        # 1) Unowned newly-created task check for this seat (`42c559d0`): creator's turn ended.
        if t.get("createdBy") == me and status in OPEN_STATUS:
            prev_u = uwatch.get(tid)
            if sp_id in planned_sprints:
                new_uwatch[tid] = "cleared" if assignee else (prev_u or "planned")
            elif sp_id in live_sprints:
                if assignee:
                    new_uwatch[tid] = "cleared"
                elif prev_u in ("escalated", "cleared", "planned", "preactivation"):
                    new_uwatch[tid] = prev_u
                else:
                    c_ms = _parse_iso_ms(t.get("createdAt"))
                    sp = sprint_by_id.get(sp_id) or {}
                    a_ms = _parse_iso_ms(sp.get("activatedAt") or (sp.get("drive") or {}).get("since"))
                    if c_ms is not None and a_ms is not None and c_ms + 500 < a_ms:
                        new_uwatch[tid] = "preactivation"
                    else:
                        new_uwatch[tid] = "escalated"
                        to_escalate_unowned.append(with_sprint_name(t, sprints))

        # 2) Handed-over `todo` task check (`b71d7420`): owner left it untouched.
        if sp_id not in live_sprints or assignee != me:
            continue
        tid_low = tid.lower()
        codes = {str(c).lower() for c in [t.get("code"), *(t.get("formerCodes") or [])] if c}
        match_pfx = _match_delivered_prefix(tid_low, delivered, codes)
        del_entry = delivered.get(match_pfx) if match_pfx else None
        ho_at = str(t.get("handOverAt") or "")
        prev = watch.get(tid) if isinstance(watch.get(tid), dict) else None

        if status != "todo":
            # Moved off `todo` (`in_progress`, etc.): silently clear pending handover.
            if match_pfx:
                consumed_prefixes.add(match_pfx)
            if status == "in_progress" and ho_at:
                # Remember this handOverAt token as cleared while open, in case it reverts without a new hand-over.
                new_watch[tid] = {"token": ho_at, "status": "cleared"}
            continue

        if not ho_at and del_entry is None:
            if prev and prev.get("status") in ("escalated", "cleared"):
                new_watch[tid] = prev
            continue

        # A task handed over AFTER this turn started (e.g. while a Team Lead was still creating the sprint
        # or while the seat was busy on an earlier turn) has not had a turn to be claimed yet (2 Dec 2026,
        # extended 5 Dec 2026 to also guard delivered_handovers queued during a pre-existing turn).
        del_at = del_entry.get("at", 0) if isinstance(del_entry, dict) else 0
        if turn_started_ms is not None:
            if del_entry is not None and del_at and del_at > turn_started_ms:
                if prev:
                    new_watch[tid] = prev
                continue
            if del_entry is None and ho_at:
                ho_ms = _parse_iso_ms(ho_at)
                if ho_ms is not None and ho_ms >= turn_started_ms:
                    if prev:
                        new_watch[tid] = prev
                    continue

        if match_pfx:
            consumed_prefixes.add(match_pfx)

        if ho_at:
            token = ho_at
        elif prev and str(prev.get("token", "")).startswith("msg:"):
            token = prev["token"]
        else:
            token = f"msg:{del_at}:{t.get('assignedAt') or ''}"

        cur_notes = str(t.get("notes") or "").strip()
        has_snapshot = ("handOverNotes" in t) or bool(ho_at)
        base_notes = str(t.get("handOverNotes") or "").strip() if has_snapshot else ""
        noted = bool(cur_notes) and (cur_notes != base_notes)
        marked_waiting = bool(t.get("waitingOn")) or bool(str(t.get("blockedReason") or "").strip())
        if noted or marked_waiting:
            new_watch[tid] = {"token": token, "status": "cleared"}
            continue

        if prev and prev.get("token") == token:
            new_watch[tid] = prev
            continue

        new_watch[tid] = {"token": token, "status": "escalated"}
        to_escalate_handovers.append((with_sprint_name(t, sprints), token))

    new_delivered = {k: v for k, v in delivered.items() if k not in consumed_prefixes}
    return new_watch, new_delivered, to_escalate_handovers, new_uwatch, to_escalate_unowned


def reconcile_handovers(watch, delivered, tasks, sprints, me, *, turn_started_ms=None):
    """Backwards-compatible slice over `reconcile_turn_tasks` returning (handover_watch, delivered, to_escalate)."""
    return reconcile_turn_tasks(watch, delivered, {}, tasks, sprints, me, turn_started_ms=turn_started_ms)[:3]


def handed_task_ids(tasks, watch, delivered):
    """Ids of tasks handled by event hand-over / unclaimed escalation so `_drive_stop` does not send a duplicate `Next:` or lead nag."""
    out = set(k for k in (watch or {}).keys())
    prefixes = [str(p).lower() for p in (delivered or {}).keys()]
    for t in tasks or []:
        tid = str(t.get("id") or "")
        if not tid:
            continue
        if t.get("handOverAt"):
            out.add(tid)
            continue
        low = tid.lower()
        codes = {str(c).lower() for c in [t.get("code"), *(t.get("formerCodes") or [])] if c}      # a hand-over names the card by its board code
        if any(low.startswith(p) or p in codes for p in prefixes):
            out.add(tid)
    return out


def card_waiting(pending_card_at, now_ms):
    """A question card the seat asked and nobody answered yet. It protects the seat for 24 hours; after that it no longer does."""
    return bool(pending_card_at) and now_ms - pending_card_at < WAITING_CARD_MS


def decide_stop(drive, te, interrupted, mine_in_progress, nxt, now_ms, pending_card_at=None, agent="the agent"):
    """What the driver does at one turn end. `drive` is the seat's saved driver state ({task, stage, at} or None), `te` the turn's evidence,
    `mine_in_progress` the agent's in-progress tasks and `nxt` its next task (None when it has none). Returns (new_drive, action) where action is
    None, ("next", text, task), ("remind", text, task) or ("lead", text, task). At most one action per stop.

    Stages: handed (the next task was handed over) -> reminded (it stopped again) -> escalated (the lead was told; silent from then on until the
    seat makes progress or the situation changes)."""
    if interrupted or te.waiting or card_waiting(pending_card_at, now_ms):
        return drive, None                                      # a person steered the turn, or the seat is waiting on something: nothing, and nothing counts
    if te.work or te.touched:
        return None, None                                       # real progress: the cycle starts over at the next idle stop
    drive = dict(drive) if drive else None
    held = {str(t.get("id")): t for t in (mine_in_progress or [])}
    if drive:
        tid = drive.get("task")
        if tid in held:
            task, claimed = held[tid], True                     # it claimed what was handed over
        elif not held and nxt is not None and str(nxt.get("id")) == tid:
            task, claimed = nxt, False                          # still unclaimed
        else:
            drive = None                                        # the task moved on (done, reallocated, another one in hand): start over
    if not drive:
        if held or nxt is None:
            return None, None                                   # something is already in hand (not handed by us), or nothing is due
        if not parse_task_lines(nxt)[0]:
            # A task that does not say what done is is not handed over (contract S3): the lead hears once and adds the line. Nothing is said to the seat.
            return {"task": str(nxt.get("id")), "stage": "escalated", "at": now_ms}, ("lead", no_done_when_text(agent, nxt), nxt)
        return {"task": str(nxt.get("id")), "stage": "handed", "at": now_ms}, ("next", next_text(nxt), nxt)
    stage = drive.get("stage")
    if stage == "handed":
        drive.update(stage="reminded", at=now_ms)
        return drive, ("remind", reminder_text(task, claimed), task)
    if stage == "reminded":
        drive.update(stage="escalated", at=now_ms)
        return drive, ("lead", lead_text(agent, task, claimed), task)
    return drive, None                                          # escalated: no third message, no loop


# ---- idle watch (task 1b3339ff; shortened to 10 min on 20 Nov 2026) ------------------------------------------------------------------
# One-shot event-driven timer armed when a seat goes idle and cancelled when it starts working (no polling).
# After IDLE_REMIND_S (default 10 minutes, configurable via DEVFLOW_IDLE_NUDGE_SECONDS), one reminder built from the task;
# at IDLE_LEAD_S (60 minutes) the Team Lead hears once (or ONE combined note when IDLE_GROUP_MIN+ owners cross within IDLE_GROUP_S).
IDLE_REMIND_S = max(60, int(os.environ.get("DEVFLOW_IDLE_NUDGE_SECONDS", str(10 * 60))))
IDLE_LEAD_S = 60 * 60
IDLE_GROUP_S = 10 * 60
IDLE_GROUP_MIN = 3


# "Waiting on: X", "Waiting on (15 Nov, Reviewer): X" and "Waiting on Lead: X": a short name between "on" and the colon.
_BLOCKED_ON = re.compile(r"^[\s>*_`#-]*(?:blocked|waiting)[\s_-]*on\b(?:[ \t]+(?P<who>[A-Za-z][\w'-]{0,30}(?:[ \t]+[A-Za-z][\w'-]{0,30}){0,2}))?(?:[ \t]*\([^)\n]{0,60}\))?[\s*_`]*[:=\-]\s*\**\s*(?P<what>\S.{2,})$", re.I | re.M)
_UNBLOCKED_LINE = re.compile(r"^[\s>*_`#-]*(?:unblocked|blocker[\s_-]*cleared|not[\s_-]*blocked)\b[\s*_`]*[:=\-]", re.I | re.M)
_NON_BLOCKER_VALUE = re.compile(r"^(?:none|nothing(?:\s+(?:external|else|left|pending|blocking))?|n/a|cleared|resolved|unblocked|no\s+longer\s+blocked|no\s+recorded\s+result)\b", re.I)
_NOTE_SPLIT = re.compile(r"\r?\n\s*---\s*\r?\n")


def _status_line_in_text(text):
    """Return ('blocked', value), ('cleared', None), or None based on the LAST block/clear status line in `text`.
    Keeps scripts/agentd/taskwatch.py in step with lib/task-wait-text.ts."""
    if not text:
        return None
    last = None
    for m in _BLOCKED_ON.finditer(text):
        what = m.group("what").strip().rstrip(".")
        who = m.group("who")
        if not who and _NON_BLOCKER_VALUE.match(what):
            last = (m.start(), "cleared", None)
        else:
            val = (f"{who}: {what}" if who else what).strip()
            last = (m.start(), "blocked", val)
    for m in _UNBLOCKED_LINE.finditer(text):
        if last is None or m.start() > last[0]:
            last = (m.start(), "cleared", None)
    return (last[1], last[2]) if last is not None else None


def _is_expired_self_park(task, mark, now_s=None):
    """True when a structured waitingOn is a self-park (whoParticipantId == assigneeId) whose `until` ISO timestamp is <= now."""
    if not isinstance(task, dict) or not isinstance(mark, dict):
        return False
    who_pid = str(mark.get("whoParticipantId") or "").strip()
    assignee_pid = str(task.get("assigneeId") or "").strip()
    if not who_pid or not assignee_pid or who_pid != assignee_pid:
        return False
    raw = str(mark.get("until") or "").strip()
    if not raw:
        return False
    try:
        from datetime import datetime, timezone
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        now = datetime.now(timezone.utc).timestamp() if now_s is None else float(now_s)
        return dt.timestamp() <= now
    except Exception:
        return False


def blocked_on(task, *, structured_only=False, now_s=None):
    """What the task says it is blocked on, or None. A line "Blocked on: <someone or something>" (also "Blocked-on:", and "Waiting on:", which the team writes and the board has
    no state for: 14 Nov, idle nudges every 30 minutes on a task waiting on the owner's watch) in the NEWEST progress note first, then the description.
    Only the newest note counts, and an explicit clear line ("Unblocked: ...", "Blocker cleared: ...", "Blocked on: none/nothing/nothing external/cleared")
    in the newest note overrides any stale "Blocked on:" line left in the description. Matches lib/task-wait-text.ts.
    When `structured_only=True` (driven sprints, SG-1-N425U-0119), only a resolved structured `waitingOn` pauses Drive; prose alone cannot pause."""
    w = task.get("waitingOn")      # the structured mark (B1, 18 Nov): who the task waits on and why, set through the task API; it wins over any text line
    if isinstance(w, dict) and str(w.get("who") or "").strip() and str(w.get("why") or "").strip() and task.get("status") not in ("done", "cancelled"):
        if str(w.get("targetKind") or "").strip().lower() == "unresolved":
            return None            # an unresolved legacy wait does not exempt a stalled card from Drive or idle nudges
        if _is_expired_self_park(task, w, now_s=now_s):
            return None            # expired self-park unblocks automatically so Drive offers the card again
        return f"{str(w['who']).strip()}: {str(w['why']).strip()}"[:120]
    if structured_only:
        return None
    notes = str(task.get("notes") or "").strip()
    newest = _NOTE_SPLIT.split(notes)[-1].strip() if notes else ""
    for text in (newest, str(task.get("description") or "")):
        status = _status_line_in_text(text)
        if status is None:
            continue
        kind, val = status
        if kind == "cleared":
            return None
        return val[:120]
    return None


def _norm_wait_name(text):
    m = _WHO_WORD.search(str(text or "").lstrip("@").strip())
    return m.group(0).lower() if m else ""


def resolve_task_blocker(task, now_s=None):
    """SG-1-PSS7M-0185: Resolve whether a card is blocked using canonical precedence:
    1. Structured waitingOn wins (unless status is done/cancelled, targetKind is unresolved,
       or it is an expired self-park whose waitingOn.until <= now).
       An Unblocked: prose line NEVER clears a structured waitingOn.
       If prose also names a blocker: same person is agreement (no conflict);
       different person records the disagreement while structured waitingOn still wins.
    2. Prose Blocked-on/Waiting-on is used ONLY when there is no structured waitingOn,
       and a newer Unblocked: note can clear a prose-only blocker."""
    if not isinstance(task, dict) or task.get("status") in ("done", "cancelled"):
        return {"blocked": False, "source": "none", "who": None, "why": "", "summary": None, "disagreement": None}

    notes = str(task.get("notes") or "").strip()
    newest = _NOTE_SPLIT.split(notes)[-1].strip() if notes else ""
    prose_status = None
    for text in (newest, str(task.get("description") or "")):
        st = _status_line_in_text(text)
        if st is not None:
            prose_status = st
            break

    w = task.get("waitingOn")
    if isinstance(w, dict) and str(w.get("who") or "").strip() and str(w.get("why") or "").strip():
        if _is_expired_self_park(task, w, now_s=now_s):
            return {"blocked": False, "source": "none", "who": None, "why": "", "summary": None, "disagreement": None}
        if str(w.get("targetKind") or "").strip().lower() != "unresolved":
            who = str(w["who"]).strip()
            why = str(w["why"]).strip()
            disagreement = None
            if prose_status is not None and prose_status[0] == "blocked":
                prose_val = str(prose_status[1] or "").strip()
                if _norm_wait_name(prose_val) and _norm_wait_name(who) and _norm_wait_name(prose_val) != _norm_wait_name(who):
                    disagreement = f"structured waitingOn ({who}) overrides prose Blocked on ({prose_val[:60]})"
            return {
                "blocked": True,
                "source": "structured",
                "who": who,
                "why": why,
                "summary": f"{who}: {why}"[:120],
                "disagreement": disagreement,
            }

    if prose_status is not None and prose_status[0] == "blocked":
        val = str(prose_status[1] or "").strip()[:120]
        return {"blocked": True, "source": "prose", "who": val, "why": "", "summary": val, "disagreement": None}

    return {"blocked": False, "source": "none", "who": None, "why": "", "summary": None, "disagreement": None}


def evaluate_drive_goal_board(tasks, sprints, participant_id):
    """SG-1-PSS7M-0185: Deterministic board-level verdict for a seat's Drive goal.
    Reads structured waitingOn first (never overridden by prose Unblocked: notes) and reports
    both blocked and actionable cards in board terms."""
    driven_ids = {s.get("id") for s in (sprints or []) if is_driven_sprint(s)}
    driven_backlog_ids = {s.get("id") for s in (sprints or []) if is_driven_backlog(s)}
    actionable = []
    blocked = []
    blocker_refs = []
    for t in (tasks or []):
        if t.get("assigneeId") != participant_id:
            continue
        if t.get("sprintId") not in driven_ids:
            continue
        if t.get("status") not in ("todo", "in_progress"):
            continue
        if t.get("sprintId") in driven_backlog_ids and not parse_task_lines(t)[0]:
            continue
        res = resolve_task_blocker(t)
        label = str(t.get("code") or str(t.get("id") or "")[:8])
        title = str(t.get("title") or "")[:60]
        if res["blocked"]:
            blocked.append({
                "id": t.get("id"),
                "code": label,
                "title": title,
                "who": res["who"],
                "why": res["why"],
                "source": res["source"],
                "disagreement": res["disagreement"],
            })
            if t.get("channelId") and t.get("id"):
                blocker_refs.append({"kind": "task", "channelId": str(t["channelId"]), "taskId": str(t["id"])})
        else:
            actionable.append({
                "id": t.get("id"),
                "code": label,
                "title": title,
                "reason": "open with no active wait",
            })

    if actionable:
        summary = ", ".join(f"{c['code']} ({c['title']})" for c in actionable[:5])
        more = f" (+{len(actionable) - 5} more)" if len(actionable) > 5 else ""
        reason = f"{len(actionable)} actionable open card(s) remain on the board: {summary}{more}."
    elif blocked:
        parts = []
        for c in blocked[:5]:
            item = f"{c['code']} waits on {c['who']}"
            if c.get("disagreement"):
                item += f" [{c['disagreement']}]"
            parts.append(item)
        more = f" (+{len(blocked) - 5} more)" if len(blocked) > 5 else ""
        reason = f"All {len(blocked)} open driven-sprint card(s) are blocked on the board: {', '.join(parts)}{more}."
    else:
        reason = "No open driven-sprint cards remain on the board."

    return {
        "satisfied": len(actionable) == 0,
        "actionable": actionable,
        "blocked": blocked,
        "blocker_refs": blocker_refs[:20],
        "reason": reason,
    }


# ---- a wait names someone: tell them (21 Nov 2026) ------------------------------------------------------------------------------------------
# Marking a card "waiting on <person>" only changed the card, so they never knew. When a seat sets the mark through the manager, the manager messages the person named,
# once per wait. A wait on the owner already has its Question Card (lib/task-owner-wait.ts), so it is left alone. A name that is nobody in the channel goes to the Team Lead.
WAIT_NOTE_COOLDOWN_MS = 24 * 3600 * 1000
_OWNER_WHO = re.compile(rf"^@?(?:{re.escape(_owner_name())}|the\s+owner|owner)\b", re.I)
_WHO_WORD = re.compile(r"[A-Za-z][\w'-]*")


from dataclasses import dataclass


@dataclass(frozen=True)
class WaitTargets:
    """Typed result of parsing waitingOn.who (SG-1-N425U-0114): always iterable, never None."""
    kind: str  # "owner" | "empty" | "names"
    names: tuple = ()

    def __iter__(self):
        return iter(self.names)

    def __bool__(self):
        return bool(self.names)


def resolve_wait_targets(who) -> WaitTargets:
    """Parse waitingOn.who into a typed state (owner, empty, or candidate participant names)."""
    text = str(who or "").strip()
    if not text:
        return WaitTargets("empty")
    if _OWNER_WHO.match(text):
        return WaitTargets("owner")
    words = [re.sub(r"['\u2019]s$", "", w, flags=re.I) for w in _WHO_WORD.findall(text.split("(")[0].split(":")[0])[:3]]
    candidates = tuple(" ".join(words[:n]) for n in (1, 2, 3) if len(words) >= n and words[n - 1])
    return WaitTargets("names", candidates) if candidates else WaitTargets("empty")


def wait_target_names(who):
    """The names to look up for the free text of a waiting mark ("Alex (privileged operator)", "@Lead's slot rule"), shortest first: the first word, then the first two
    and three. None for a wait on the owner, which has its own card. Prefer resolve_wait_targets() in new callers."""
    res = resolve_wait_targets(who)
    return list(res.names) if res.kind == "names" else None


_NOT_A_NAME = frozenset({"the", "a", "an", "some", "someone", "somebody", "whoever", "anyone", "any", "my", "our", "his", "her", "their"})
_WHO_IN_CHANNEL = re.compile(r"^@?([A-Za-z][\w'-]*)\s+in\s+([^(:,]+?)\s*(?:[(:,]|$)")


def wait_explicit_channel(who):
    """Return the channel explicitly named in `Name in Channel`, or None."""
    text = str(who or "").strip()
    if not text or _OWNER_WHO.match(text):
        return None
    m = _WHO_IN_CHANNEL.match(text)
    return m.group(2).strip() if m else None


def wait_outside_address(who):
    """How to reach the person a wait names when nobody in the seat's own channel answers to the name: "Riley in Engineering" as written, or the first word alone
    (the message tool finds the one channel that has that name, or says there are several). None for a wait on the owner."""
    text = str(who or "").strip()
    if not text or _OWNER_WHO.match(text):
        return None
    m = _WHO_IN_CHANNEL.match(text)
    if m:
        return f"{m.group(1)} in {m.group(2).strip()}"
    first = wait_target_names(text)
    return first[0] if first and first[0].casefold() not in _NOT_A_NAME else None


def wait_unreachable_text(who, task):
    """Told to the waiting seat when its wait named nobody the manager could reach."""
    return (f"Your task \"{str(task.get('title'))[:80]}\" ({str(task.get('id'))[:8]}) is marked waiting on \"{str(who)[:40]}\", but nobody by that name is reachable, so nobody was told. "
            f"Name the person as `Name in Channel` (for example `Riley in Engineering`), then update the task again. If the wait is on a thing and not a person, the Team Lead was told once.")


def wait_note_text(to, agent, task, why):
    """What the person waited on is told: whose task, what it needs from them, and what to do when it is done."""
    return (f"@{to} {agent}'s task \"{str(task.get('title'))[:80]}\" ({str(task.get('id'))[:8]}) is waiting on you: {str(why)[:200]}. "
            f"Please do that piece when you can and tell {agent} here when it is done, so the task can carry on.")


WAIT_REPROMPT_S = max(1, int(os.environ.get("DEVFLOW_WAIT_REPROMPT_SECONDS", str(10 * 60))))
WAIT_REPROMPT_MAX = 2


def wait_reprompt_text(to, agent, task, why, minutes, attempt):
    """Follow-up prompt after WAIT_REPROMPT_S when a blocked card is still unchanged."""
    code = task_ref(task)
    return (f"@{to} Follow-up {attempt}/{WAIT_REPROMPT_MAX}: {agent}'s task \"{str(task.get('title'))[:80]}\" ({code}) has been waiting on you for {minutes} minutes without change: {str(why)[:200]}. "
            f"Please complete the needed piece, or update the card and change who it is blocked on (`devflow-tasks update {code} --waiting-on WHO --why WHY`).")


def wait_lead_text(lead, agent, task, who, why):
    return (f"@{lead} {agent}'s task \"{str(task.get('title'))[:80]}\" ({str(task.get('id'))[:8]}) is waiting on \"{str(who)[:40]}\": {str(why)[:200]}. "
            f"I could not find anyone by that name in this channel, so please route it to whoever can do it.")


def idle_text(task, idle_minutes):
    """The one reminder, built from the task: its title, the unmet done-when line and how long the seat has been idle."""
    done_when, _test = parse_task_lines(task)
    t = f"{_where(task)}: \"{str(task.get('title'))[:80]}\""
    if task.get("status") == "todo":                                  # handed to this seat and never started
        return (f"{t} was assigned to you {idle_minutes} minutes ago and you have not started it. Claim it (`devflow-tasks claim TASK`) and start, or mark it waiting on whoever or whatever blocks you (`devflow-tasks update TASK --waiting-on WHO --why WHY`). {NOT_FOUND_HINT} "
                f"Done looks like: {done_when or 'the task does not say: ask the Team Lead'}. {STANDING}")
    return (f"You have been idle for {idle_minutes} minutes with {t} in progress. You own this task and it is not complete. Done looks like: {done_when or 'the task does not say: ask the Team Lead'}. "
            f"Update the task with where you are (`devflow-tasks update TASK --notes TEXT`) or finish it with the recorded test (`devflow-tasks complete TASK --how-it-works TEXT`). {NOT_FOUND_HINT} {STANDING}")


def idle_lead_text(agent, task, idle_minutes):
    t = f"\"{str(task.get('title'))[:80]}\" ({task_ref(task)})"
    if task.get("status") == "todo":
        return f"{agent} was assigned {t} {idle_minutes} minutes ago and has not started it, and its reminder did not move it. It can be reallocated. Nothing was changed."
    return f"{agent} has been idle for {idle_minutes} minutes with {t} in progress, and its reminder did not move it. It can be reallocated. Nothing was changed."


def idle_group_text(entries, idle_minutes):
    names = "; ".join(f"{e['agent']} ({str(e['task_title'])[:50]})" for e in entries[:8])
    unstarted = any((e.get("task") or {}).get("status") == "todo" for e in entries)
    return (f"{len(entries)} owners have been idle for {idle_minutes} minutes or more with tasks {'not finished' if unstarted else 'in progress'}, and they stopped within 10 minutes of each other: "
            f"{names}. That looks like one cause, not {len(entries)} stalls. Nothing was changed.")


def wait_until_remaining_s(mark, now_s=None):
    """Seconds remaining until a scheduled wait's ISO `until` deadline, or 0.0 when absent/past (SG-1-SSZXN-0062)."""
    if not isinstance(mark, dict):
        return 0.0
    raw = str(mark.get("until") or "").strip()
    if not raw:
        return 0.0
    try:
        from datetime import datetime, timezone
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        now = datetime.now(timezone.utc).timestamp() if now_s is None else float(now_s)
        return max(0.0, dt.timestamp() - now)
    except Exception:
        return 0.0


def waiting_on_me(tasks, sprints, agent_name, my_participant_id=None, my_channel=None, my_channel_id=None):
    """Open tasks in active sprints or driven backlogs where another owner's structured waitingOn names `agent_name`."""
    if not agent_name:
        return []
    target = str(agent_name).strip().casefold()
    own_channels = {str(c).strip().casefold() for c in (my_channel, my_channel_id) if str(c or "").strip()}
    active_sprints = {
        s.get("id") for s in (sprints or [])
        if (s.get("status") == "active" and not s.get("backlog")) or is_driven_backlog(s)
    }
    out = []
    for t in (tasks or []):
        if t.get("status") not in ("todo", "in_progress"):
            continue
        sid = t.get("sprintId")
        if active_sprints and sid and sid not in active_sprints:
            continue
        if my_participant_id and t.get("assigneeId") == my_participant_id:
            continue
        mark = t.get("waitingOn")
        if not isinstance(mark, dict):
            continue
        if wait_until_remaining_s(mark) > 0:
            continue
        who = str(mark.get("who") or "").strip()
        why = str(mark.get("why") or "").strip()
        if not who or not why:
            continue
        explicit_ch = wait_explicit_channel(who)
        if explicit_ch and own_channels and explicit_ch.casefold() not in own_channels:
            continue
        who_ch_id = str(mark.get("whoChannelId") or "").strip()
        if who_ch_id and own_channels and who_ch_id.casefold() not in own_channels:
            continue
        names = [n.casefold() for n in resolve_wait_targets(who)]
        if target in names:
            out.append((with_sprint_name(t, sprints), why))
    return out


def idle_waits_text(agent_name, items):
    lines = [f"- {task_ref(t)} ({str(t.get('title'))[:70]}): {why[:180]}" for t, why in items[:8]]
    more = f" (+{len(items) - 8} more)" if len(items) > 8 else ""
    return (f"You are idle while {len(items)} open sprint task(s) are waiting on {agent_name}{more}:\n"
            + "\n".join(lines)
            + "\nPlease take the needed verification or unblock step and update each card when done.")
