"""The session manager. One asyncio process per machine: owns seats (agent sessions held in tmux), follows each seat's
transcript by inotify, publishes contract events, and answers controls over a private Unix socket (NDJSON)."""
import traceback
import asyncio
import base64
import datetime
import glob
import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from . import PROTOCOL, booking, codex_service, store, wrapper_processes
from .ids import now_ms, ulid
from . import goal
from .dfbridge import Bridge, mark_inbox_read, mark_wrapper_state
try:
    import skill_router_hint  # noqa: E402  (scripts/skill_router_hint.py: the one hint client every runtime shares; dfbridge puts scripts/ on the path)
    SkillHintClient = skill_router_hint.SkillHintClient
except ImportError:
    class SkillHintClient:  # noqa: N801  (OpenFlow public repo has no skill-router hint client)
        def __init__(self, *_a, **_kw):
            pass

        def hint_for(self, _message_id):
            return None
from .dfincoming import Incoming, format_message, _wrapper, asks_reply, reply_channel
from . import askcard
from . import overnight
from . import artlinks
from .adapters import make_watcher
from .tmuxhold import Holder
from .process_stop import reap_codex_port
from . import approved_continuation, taskwatch
from . import drive_goal
from .drive_receipts import DriveEvidence, queue_actions, record_evidence
from .terminal import Terminals, TerminalRefused
from .mask import mask_text
from .codex_adapter import CodexAdapter, CodexBusy, CodexRequestError, CodexUnsupported
from .grok_adapter import GrokAdapter
from .antigravity_adapter import AntigravityAdapter, prepare_service_home, split_family_effort
from . import agy_hooks
from . import permission_scratchpad
from . import user_isolation
from . import trip_window
from . import wall as wall_rules
from .unavailable import classify_runtime_text
from . import peer as peerlink
from .tools import apply_fenced_tools, codex_servers, failed_signature, parse_mcp_list, probe_subprocess_env, seat_fenced
from .memwatch import MemoryWatch
from .ids import owner_name
from . import release_notice
from .transcript import Follower, SeatTracker, project_dir, project_dir_name, request_text
from .unavailable import plain_sentence, short_held
from .gemini_quota import QuotaReader, model_quota
from .context_capture import ContextCapture
from .compaction_dispatch import CompactionCoordinator
from .jev_observation import Observation
from .context_file import ContextFile
from .context_hydrate import budget_chars, claude_transcript, codex_items, select_history

# metadata.client of a note about what became of a message (held, back, not confirmed). DevFlow's own notices carry the same kind, so a reader
# that must not speak or count them (the voice) tells them from a message that needs a person without reading the words.
DELIVERY_NOTICE = {"kind": "devflow.delivery-notice"}

CAPABILITIES = ["seat.restart", "seat.upgrade_terminal", "seat.terminal_target", "seat.list", "seat.start", "seat.stop", "seat.adopt", "seat.attach", "seat.observe", "seat.interrupt", "seat.compact",
                "events.subscribe", "events.replay", "host.report", "seat.state", "turn.events", "seat.blocked", "seat.message", "bridge.devflow", "seat.keys", "seat.screen", "seat.terminal", "seat.terminal_read", "seat.terminal_input", "seat.terminal_close", "seat.set_model", "seat.set_effort", "seat.goal", "goal.snapshot", "seat.set_posts", "seat.set_driver", "seat.task_assigned", "seat.task_completed", "seat.task_waiting", "seat.task_continuation", "usage.context", "bridge.incoming", "client", "who", "subscription.cursor", "request", "request.cancel", "request.status", "seat.owner", "logins.changed", "seat.tools", "tool.stats", "job.run", "job.get", "job.list", "job.cancel", "message", "peer", "seat.move", "seat.relocate", "seat.pin", "seat.runtime_error", "seat.runtime_ok", "usage.stats", "usage.quota", "model.select", "service.start", "service.prompt", "service.interrupt", "service.stop",
                "service.codex.v1", "seat.tasks.v1"]            # a seat may list, claim, update and finish tasks of its own channel through seat.api (B3): advertised only with SEAT_TASK_FIELDS below
HOLD_STATES = ("starting", "blocked")
ANSWERED_RE = re.compile(r'answered your question[^"\n]*: "(?P<q>.*?)"\s*\n→ (?P<choice>[^\n]+)', re.S)      # DevFlow's routed text for an answered question card (lib/ask-owner/route.ts)
ASK_OPEN_S = float(os.environ.get("AGENTD_ASK_OPEN_S", "30"))      # a question-tool call with no result after this long is an open dialog (see _ask_watch)
CARD_UNANSWERED_S = 600       # an unanswered question card is told to Riley Voice once, after this long (one setting; 14 Nov, SG-2's Jack sat 44 minutes at his card)
ANSWER_CONFIRM_S = 120        # an answer to a card that the seat has not taken in this long is told to Riley Voice once
GOAL_LOOP_LIMIT = int(os.environ.get("AGENTD_GOAL_LOOP_LIMIT", "3"))      # empty Stop-hook continuations in a row before a goal is cleared (14 Nov 2026)
GOAL_LOOP_ALERT_CHANNEL = os.environ.get("AGENTD_GOAL_LOOP_ALERT_CHANNEL", "0549dda4-c6ea-4d11-a185-e2d796fdbe42")   # where a dropped goal is reported (14 Nov 2026); never the owner
GOAL_LOOP_ALERT_TO = os.environ.get("AGENTD_GOAL_LOOP_ALERT_TO", "operator")
VERSION_CHANGE_ALERT_CHANNEL = os.environ.get("AGENTD_VERSION_CHANGE_ALERT_CHANNEL", "0549dda4-c6ea-4d11-a185-e2d796fdbe42")   # owns scripts/agentd/unavailable.py (SG-1-PSS7M-0267)
VERSION_CHANGE_ALERT_TO = os.environ.get("AGENTD_VERSION_CHANGE_ALERT_TO", "operator")


def approved_project_servers(folder, fleet_file=None, unlisted=False):
    """The server names Claude Code would ask about for a seat in `folder`, as approved here (X9b).
    Claude reads `.mcp.json` from the seat's folder AND from every folder above it (the user's home holds the fleet's shared file), so all of them are asked about. Approved: those
    that are on the fleet list (data/scaffolding/tools.json), in the order found (the seat's own file first). With unlisted=True: the seat's OWN file's servers that are NOT on the list
    (a shared file above the seat is the fleet's business, not this agent's, and would tell Riley about every agent). Empty when the files are missing or unreadable."""
    if not folder:
        return []
    try:
        with open(fleet_file or os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), "data", "scaffolding", "tools.json"), encoding="utf-8") as f:
            fleet = (json.load(f) or {}).get("servers") or {}
    except (OSError, ValueError, AttributeError):
        return []
    def names_in(directory):
        try:
            with open(os.path.join(directory, ".mcp.json"), encoding="utf-8") as f:
                return list((json.load(f) or {}).get("mcpServers") or {})
        except (OSError, ValueError, AttributeError):
            return []
    own = names_in(str(folder))
    if unlisted:
        return [n for n in own if n not in fleet]
    found, seen, here = [], set(), os.path.abspath(str(folder))
    while True:
        for n in names_in(here):
            if n in fleet and n not in seen:
                seen.add(n)
                found.append(n)
        parent = os.path.dirname(here)
        if parent == here:
            break
        here = parent
    return found


ADAPTER_PANE_PREFIX = ("/bin/sh", "-c", 'stty -echo -icanon -isig -ixon 2>/dev/null; exec "$@"', "sh")        # run before an adapter's program in its tmux pane


NO_ONE_SENDERS = frozenset({"system", "devflow", "devflow system"})      # a reply "to" these reaches no participant: "@System" matches nobody, so DevFlow broadcasts it to every seat (17 Nov 2026)
PSEUDO_SENDERS = frozenset({"system", "devflow", "devflow system", "riley voice"})     # automated senders: nobody is there to resend, and "@System" matches no participant, so the notice would reach everyone


def delivery_notice_text(agent, env, why):
    """The note to the sender of a message the seat never confirmed, or None when there is nobody to tell (Jack, 14 Nov: two broadcasts "from Thorne" on one seat's failures).
    It names the target (an @mention of a real sender reaches that sender only), says plainly that the SESSION MANAGER wrote it, not the seat, and quotes the message's first line so
    the sender knows which one to resend. A message from an automated sender (System, DevFlow) or a terminal delivery notice gets no note: the failure is in the log (message.failed)."""
    if env.get("client_kind") == "devflow.delivery-notice":
        return None
    sender = str(env.get("from") or "").strip()
    if not sender or sender.lower() in PSEUDO_SENDERS or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}", sender):
        return None
    first = " ".join(str(env.get("text") or "").split())
    first = re.sub(r"^\[Channel message from [^\]]*\]:?\s*", "", first)               # the delivery wrapper is not the sender's own words
    first = (first[:80] + "...") if len(first) > 80 else first
    quoted = f' ("{first}")' if first else ""
    return f"@{sender} [Delivery notice from the session manager, not from {agent}] Your message to {agent}{quoted} was not confirmed: {why}. Please send it again."


NOTICE_WINDOW_S = 600      # one delivery notice per (seat, sender) in this time: a sender that answers the notice itself would otherwise start a loop (17 Nov 2026)


def notice_due(last_sent, key, now_s, window_s=NOTICE_WINDOW_S):
    """True when a delivery notice for `key` (seat, sender) may be posted now, and records it. A second failure inside the window stays in the log only.
    The 17 Nov loop: a notice named the sender, the sender's reply to it failed to deliver too, and each failure made a new notice."""
    prev = last_sent.get(key)
    if prev is not None and now_s - prev < window_s:
        return False
    last_sent[key] = now_s
    return True


def is_throwaway_channel(name, bridge=None):
    """A channel made by the test harness: carries the server-written `testRun` mark on its bridge (unless `alerts` is true).
    Agent-settable flags (`testChannel`) and channel names (`TEST-`, `ZZ-`, `(delete me)`) never silence alerts."""
    if bridge is None or getattr(bridge, "alerts_enabled", False):
        return False
    return bool(getattr(bridge, "is_test_channel", False))
# Suppress private agent-health notices for unanswered requests when disabled.
DELIVERY_ALERT = os.environ.get("AGENTD_DELIVERY_ALERT", "1") != "0"
DELIVERY_ALERT_CHANNEL = os.environ.get("AGENTD_DELIVERY_ALERT_CHANNEL", "0549dda4-c6ea-4d11-a185-e2d796fdbe42")   # Manager-memory health checks use the SG-1 home channel.
GOAL_LOOP_FRESH_MS = 10 * 60 * 1000                                         # a continuation older than this (an old record read again after a restart) is history, not a loop
DIRECT_POST_TRIES, DIRECT_POST_TIMEOUT_S = 3, 20      # a direct message: tries with one id, and how long each waits for DevFlow's answer
SPRINT_DRIVER_DEFAULT = os.environ.get("AGENTD_SPRINT_DRIVER_DEFAULT", "1") != "0"   # Jack rolled the idle watch out to every agent seat on 13 Nov 2026 (a job never has it); AGENTD_SPRINT_DRIVER_DEFAULT=0 turns the default off


def _env_positive_float(name, default):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        v = float(raw)
        return v if v > 0 else default
    except ValueError:
        return default


# UNATTENDED START MODE (task 3c1bbad1, 14 Nov 2026): ONE place decides how every seat the manager starts handles permissions, whatever its roster flag says.
#   Claude and DeepSeek (Claude Code): --permission-mode auto with a soft-allow rule ("Allow permissions; run without blocking"), set in `_hook_settings`; the hooks (PC guard,
#     database gate, etiquette) still refuse destructive actions. AGENTD_PERMISSION_MODE=bypass goes back to --dangerously-skip-permissions.
#   Codex: approvalPolicy never + sandbox danger-full-access (CodexAdapter bypass).   Grok: permissionMode bypassPermissions (GrokAdapter bypass).
#   Antigravity: agy acp --dangerously-skip-permissions (always; its hooks refuse instead).
# Exceptions, each with a reason: a service seat (`_gemini_dir`: its adapter answers each permission request itself) and any agent named in AGENTD_ATTENDED_SEATS (none by default).
PERMISSION_MODE = os.environ.get("AGENTD_PERMISSION_MODE", "auto").strip().lower()
if PERMISSION_MODE not in ("auto", "bypass"):
    PERMISSION_MODE = "auto"
SOFT_ALLOW_RULE = "Allow permissions; run without blocking"
ROUTINE_INTERNAL_RULE = (
    "Reading ~/.secrets or project config files, running DevFlow/system checks, and using DevFlow tools "
    "for the assigned task is routine internal work"
)
# Auto mode's classifier judged a seat's cross-channel message "Unsanctioned Communication" and blocked it (C7, 14 Nov, auto): the seat said nothing and
# nobody was told. Team messages through DevFlow are what these seats are for, so the classifier is told so in the same allow section as the rule above.
CHANNEL_MESSAGE_RULE = ("Sending messages to DevFlow channels, including other channels and other agents, with scripts/collab_helper.py, the devflow message and reply tools or a "
                        "cross-channel reply is sanctioned team communication; so is replying to the agent that wrote to you")
# Claude's built-in Artifact tools publish to claude.ai, where neither the owner nor DevFlow's artifact panel sees them (H4 run, 15 Nov).
# Denied on every manager-started Claude seat while leaving user-opened terminals untouched.
DENIED_ARTIFACT_TOOLS = ("Artifact", "ArtifactComments", "ArtifactData")
ARTIFACT_DENIED_REASON = (
    "Claude's built-in Artifact tools publish to claude.ai instead of DevFlow. "
    "Publish work through `devflow-hub` or the channel's artifact panel (`publish_artifact`) instead."
)
# PER MACHINE (14 Nov 2026): the server's seats work on the desktop's folders through a file share, which auto mode cannot always resolve ("where ... leads on disk could not be
# determined"), and it asks before a read outside the working directories (~/DevFlow). Each of those is a prompt nobody sees. One line in this file, `bypass` or `auto`, decides for
# the machine, read at each seat start (a change needs no restart). The environment variable above is the default when the file is absent.
PERMISSION_MODE_FILE = os.environ.get("AGENTD_PERMISSION_MODE_FILE") or os.path.join(os.path.expanduser("~"), ".config", "devflow", "agentd-permission-mode")


def permission_mode():
    """"auto" or "bypass" for a seat started now: the machine's file first, else AGENTD_PERMISSION_MODE, else auto. An unreadable or unknown file value is ignored."""
    try:
        with open(PERMISSION_MODE_FILE) as f:
            value = f.read().strip().lower()
        if value in ("auto", "bypass"):
            return value
    except OSError:
        pass
    return PERMISSION_MODE
ATTENDED_SEATS = frozenset(n.strip().lower() for n in os.environ.get("AGENTD_ATTENDED_SEATS", "").split(",") if n.strip())


def expected_permission_mode(p):
    """The permission mode a Claude seat started with these params should report in its own transcript: "auto", "bypassPermissions", or None (attended: nothing is expected)."""
    if p.get("runtime", "claude") != "claude" or not unattended(p):
        return None
    return "auto" if permission_mode() == "auto" else "bypassPermissions"


ATTENDED_FILE = os.environ.get("AGENTD_ATTENDED_FILE") or os.path.join(os.path.expanduser("~"), ".config", "devflow", "agentd-attended-seats")


def attended_names():
    """The exception list: names in AGENTD_ATTENDED_SEATS plus one name per line in ~/.config/devflow/agentd-attended-seats (read at each start, so a change needs no restart;
    the file does not exist by default)."""
    names = set(ATTENDED_SEATS)
    try:
        with open(ATTENDED_FILE) as f:
            names |= {ln.strip().lower() for ln in f if ln.strip() and not ln.lstrip().startswith("#")}
    except OSError:
        pass
    return names


def unattended(p):
    """True when the seat started with these params runs without ever stopping at a permission prompt. Every seat does, except the named exceptions above."""
    if str(p.get("agent") or "").strip().lower() in attended_names():
        return False
    if p.get("_gemini_dir"):
        return False
    return True


LONG_TURN_S = _env_positive_float("AGENTD_LONG_TURN_S", 2 * 3600.0)       # S2g: a single turn with no tool call or output for over 2 h gives the lead one note
LONG_TURN_OPEN_CALL_S = _env_positive_float("AGENTD_LONG_TURN_OPEN_CALL_S", 4 * 3600.0)  # an actively open model call gets a longer limit before alerting
# A seat's own token may only do what that seat does for itself: its hooks, its status line, its channel stream and its tools.
HOP_LIMIT = 6              # agent messages in one thread before a person must answer
THREAD_RATE = (10, 60_000)   # at most this many messages per thread in this many ms
# The manager on the other machine may forward what a client of this machine asked for, and read the event stream. Nothing else.
PEER_METHODS = ("message", "request", "request.cancel", "request.status", "who", "peer.events", "move.put", "move.start", "goal.snapshot", "host.wrapper_owner", "booking.lookup")
PEER_QUICK_S = 2.0       # a client's call that needs the other machine waits this long for it, then is told "busy" (the call goes on in the background). The voice waits 3 s, so the answer always comes first
BOOKING_LOOKUP_S = 40.0  # the other manager gives the Mail Hub 20 s
PEER_SLOW_CALL_S = 30.0  # how long a forwarded client call goes on in the background after its client was told "busy"
START_HOLD_S = 30.0      # a request that arrives while the manager is still re-attaching its seats waits this long (then gets "still starting", which a client holds and retries)
DRAIN_S = 8.0            # a stopping manager lets the calls already running finish for at most this long (the unit gives it 15 s)
SEAT_SCOPE_METHODS = ("seat.hook", "seat.status", "seat.channel", "seat.tool", "seat.api", "seat.wait_pc_free")
# What a seat's helpers may ask DevFlow for through the manager (scripts/seat_api.py): its channel's project hub and artifact panel, as itself, in its own channel only.
SEAT_API_ACTIONS = ("hub.list", "hub.add_entry", "hub.replace_entry", "artifacts.list", "artifacts.publish", "artifacts.delete",
                    "tasks.list", "tasks.claim", "tasks.update", "tasks.complete", "tasks.create", "tasks.assign", "tasks.carry", "sprints.create", "phases.create")
# The commands a manager seat is told to type (reminders, hub and artifact guidance). They are on every seat's PATH through a folder of symlinks the manager keeps in its own
# state folder (B8, 18 Nov 2026: a reminder told seats to run devflow-tasks and it was on no PATH, so a seat got "command not found").
SEAT_COMMANDS = ("devflow-tasks", "devflow-hub", "devflow-artifact")
# The board actions a manager seat may use, and the only fields each may carry (B3, 18 Nov 2026). Everything else a seat could type is refused before it reaches DevFlow: the owner
# of a task cannot be changed here (assigneeId), nothing can be created, cancelled or carried, and no session id is accepted. The manager fills in the channel and the participant.
SEAT_TASK_FIELDS = {
    "tasks.list": ("status",),
    "tasks.claim": ("taskId",),
    "tasks.update": ("taskId", "notes", "status", "waitingOn", "reminderProgress", "description", "title", "tags", "priority", "howItWorks", "resolution"),
    "tasks.complete": ("taskId", "howItWorks", "resolution", "idempotencyKey", "expectedUpdatedAt", "expectedAssigneeId"),
    # A seat may board what it finds (SG-2-AB9VN-0019, 22 Nov 2026: an architect found a defect and could not create the card). The card is created as this seat, in this seat's own
    # channel. The owner, the status and a phase are not the seat's to set: DevFlow gives a new card its creator and leaves assignment to the Team Lead.
    "tasks.create": ("title", "description", "priority", "tags", "sprintId"),
}
# Opening a sprint or a phase, assigning a task, or carrying a task between sprints is the Team Lead's act (SG-2-AB9VN-0076, SG-1-PSS7M-0242):
# only the seat named as its channel's Team Lead, and only these fields.
SEAT_LEAD_FIELDS = {
    "sprints.create": ("name", "description", "startDate", "endDate"),
    "phases.create": ("sprintId", "name", "description", "color"),
    "tasks.assign": ("taskId", "assigneeId"),
    "tasks.carry": ("taskId", "targetSprintId"),
}
SOCKET_LINE_LIMIT = 80 * 1024 * 1024    # one request line: an artifact of up to 50 MB travels as base64 in a single line
ARTIFACT_MAX_BYTES = 50 * 1024 * 1024  # DevFlow's artifact limit (artifacts.publish); a seat's bigger one is refused here, before it is sent on
# A registered client (for example the voice assistant) reads the event stream, keeps its own cursor and followed channels, and sends messages.
CLIENT_METHODS = ("events.subscribe", "subscription.ack", "subscription.pause", "subscription.resume", "subscription.follow", "subscription.unfollow",
                  "seat.message", "who", "request", "request.cancel", "request.status", "tool.stats", "usage.stats", "usage.quota", "model.select", "message",
                  "service.start", "service.prompt", "service.interrupt", "service.stop")
ATTEMPT_LIMIT = 3  # attempts per sender per outage that are held and answered; after that they are refused
FAULT_LIMIT = 5
PERMISSION_PROMPT = re.compile(r"Do you want to proceed|Esc to cancel . Tab to amend", re.I)
READY_MARKER = re.compile(r"\? for shortcuts|bypass permissions|auto mode|accept edits|plan mode|manual mode")   # "manual mode on" is the footer of a seat in default mode (an attended exception)
DIALOG_MARKER = re.compile(r"Allow external CLAUDE\.md file imports|Enter to confirm|Quick safety check|Do you trust|trust this folder|Space to select|Enable selected|Esc to reject|New MCP server", re.I)
TRUST_DIALOG = re.compile(r"trust this folder", re.I)
IMPORTS_DIALOG = re.compile(r"Allow external CLAUDE\.md file imports", re.I)
DEV_CHANNEL_DIALOG = re.compile(r"Loading development channels", re.I)
NEW_MCP_SERVER_DIALOG = re.compile(r"New MCP server found in this project:\s*([A-Za-z0-9._-]+)", re.I)
MAX_QUEUE = 10000


def state_dir():
    return os.environ.get("AGENTD_STATE") or os.path.join(os.path.expanduser("~"), ".local", "state", "devflow", "agentd")


# A seat's tool servers name the variables they need (the `github` server's `Bearer ${GITHUB_PAT_CURRENT}` header), and a seat this manager starts has no
# shell that ran `. ~/.secrets`, so the server sent an empty token (13 Nov 2026). Jack's rule: a seat gets ONLY the variables its own tool and settings config
# reference as ${NAME} or $NAME, with the values read as data (never run) from ~/.secrets and then ~/.config/devflow/env. Not the whole file.
SEAT_SECRET_FILES = (("~", ".secrets"), ("~", ".config", "devflow", "env"))       # later file wins, as in the shell
SEAT_SECRET_NEVER = frozenset({"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT",
                               "PATH", "HOME", "PYTHONPATH"})   # account and program variables: never passed, even when a config names one (AGENTD_* is never passed either)
WALLED_ACCOUNT_ENV = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")      # a walled seat runs on the signed-in account: it keeps no copy of these that the manager already held
_SECRET_LINE = re.compile(r"(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,127})=(.*)")
_SECRET_BARE = re.compile(r"[^\s'\"`$\\;&|()<>*?\[\]{}~!]+")
_SECRET_COMMENT = re.compile(r"\s*(?:#.*)?")


def parse_secret_value(raw):
    """One shell-style value, read as data: single quoted (literal), double quoted (only backslash, quote, dollar and backtick escapes) or a bare word.
    Returns None for anything a shell would have to expand or run (a variable, a command, an unclosed quote, a glob, ; & | and so on):
    a wrong value is worse than none."""
    raw = raw.strip()
    if raw[:1] == "'":
        end = raw.find("'", 1)
        return raw[1:end] if end > 0 and _SECRET_COMMENT.fullmatch(raw[end + 1:]) else None
    if raw[:1] == '"':
        out, i = [], 1
        while i < len(raw):
            c = raw[i]
            if c == "\\" and i + 1 < len(raw) and raw[i + 1] in '\\"$`':
                out.append(raw[i + 1])
                i += 2
            elif c == '"':
                return "".join(out) if _SECRET_COMMENT.fullmatch(raw[i + 1:]) else None
            elif c in "$`\\":
                return None
            else:
                out.append(c)
                i += 1
        return None
    word = re.split(r"\s+#", raw, maxsplit=1)[0].strip()
    return word if _SECRET_BARE.fullmatch(word) else None


def _secret_assignments(home=None):
    """(name, unread value) for every assignment line in the secret files, in file order. Names in SEAT_SECRET_NEVER and AGENTD_* are skipped."""
    base = home or os.path.expanduser("~")
    for parts in SEAT_SECRET_FILES:
        try:
            with open(os.path.join(base, *parts[1:]), encoding="utf-8", errors="replace") as f:
                lines = f.read().splitlines()
        except OSError:
            continue
        for line in lines:
            m = _SECRET_LINE.fullmatch(line.strip())
            if m and m.group(1) not in SEAT_SECRET_NEVER and not m.group(1).startswith("AGENTD_"):
                yield m.group(1), m.group(2)


def secret_file_names(home=None):
    """Every name the secret files assign, whether or not its value can be read as data. A walled seat gets none of them."""
    return {name for name, _ in _secret_assignments(home)}


def read_secret_files(home=None):
    """Every plain `NAME=value` / `export NAME=value` assignment in the secret files, read as data. Comments, blanks, the file's own `[ -f ... ] && . ...` line,
    empty values and anything unparseable are skipped. Names in SEAT_SECRET_NEVER and AGENTD_* are skipped. A missing or unreadable file is quietly nothing."""
    out = {}
    for name, raw in _secret_assignments(home):
        value = parse_secret_value(raw)
        if value and "\0" not in value:
            out[name] = value
    return out


_VAR_REF = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-=?+][^}]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)")


def _refs_in(node, names):
    if isinstance(node, str):
        names.update(m.group(1) or m.group(2) for m in _VAR_REF.finditer(node))
    elif isinstance(node, dict):
        for v in node.values():
            _refs_in(v, names)
    elif isinstance(node, list):
        for v in node:
            _refs_in(v, names)


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _server_refs(servers, names):
    """The names a set of tool servers refers to, in what is handed to the server: env, headers, args and url."""
    for server in (servers or {}).values() if isinstance(servers, dict) else ():
        if isinstance(server, dict):
            for key in ("env", "headers", "args", "url"):
                _refs_in(server.get(key), names)


def referenced_seat_variables(cwd, home=None):
    """The variable names a seat's own tool and settings config refer to as ${NAME} or $NAME: the user-level `mcpServers` of ~/.claude.json, the entry of
    its `projects` for the seat's folder, the folder's .mcp.json, and the `env` block of the folder's .claude/settings.json and settings.local.json."""
    base = home or os.path.expanduser("~")
    names = set()
    user = _read_json(os.path.join(base, ".claude.json"))
    _server_refs(user.get("mcpServers"), names)
    folder = str(cwd or "")
    if folder and os.path.isabs(folder):
        projects = user.get("projects") if isinstance(user.get("projects"), dict) else {}
        for key in dict.fromkeys((folder, os.path.realpath(folder))):
            entry = projects.get(key)
            _server_refs(entry.get("mcpServers") if isinstance(entry, dict) else None, names)
        _server_refs(_read_json(os.path.join(folder, ".mcp.json")).get("mcpServers"), names)
        for name in ("settings.json", "settings.local.json"):
            _refs_in(_read_json(os.path.join(folder, ".claude", name)).get("env"), names)
    return names


def load_seat_secrets(cwd, home=None, log=True):
    """The variables a seat's program gets from the secret files: only the names its own config refers to (referenced_seat_variables), minus SEAT_SECRET_NEVER and
    AGENTD_*. Read fresh at each seat start, so a rotated token reaches the next start without restarting the manager. A referenced name that is in neither
    file nor the manager's own environment is logged by name as missing. Logs names and counts, never a value."""
    names = {n for n in referenced_seat_variables(cwd, home) if n not in SEAT_SECRET_NEVER and not n.startswith("AGENTD_")}
    if not names:
        return {}
    found = read_secret_files(home)
    out = {n: found[n] for n in sorted(names) if n in found}
    missing = sorted(n for n in names if n not in found and n not in os.environ)
    if log:
        print(f"agentd: {len(out)} referenced variables passed to the seat's program" + (": " + ", ".join(out) if out else "")
              + (f"; referenced but not found in the secret files: {', '.join(missing)}" if missing else ""), file=sys.stderr, flush=True)
    return out


def read_host_report(host, seats):
    mem, load = None, None
    try:
        for line in open("/proc/meminfo"):
            if line.startswith("MemAvailable:"):
                mem = int(line.split()[1]) // 1024
        load = float(open("/proc/loadavg").read().split()[0])
    except OSError:
        pass
    return {"host": host, "free_mem_mb": mem, "load": load, "seats": seats, "manager_version": PROTOCOL}


REPLY_WAIT_S = 15.0     # how long Claude has to answer a /model or /effort typed into its prompt
SCREEN_HISTORY = 2000   # lines of scrollback read when counting how often a command was typed (tmux keeps 2000 by default)
def _registry_models():
    path = os.environ.get("DEVFLOW_MODELS_FILE") or os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), ".AppData", "models.json")
    try:
        with open(path) as f:
            return json.load(f).get("models", [])
    except (OSError, ValueError):
        return []


def _find_model_entry(models, name):
    """The registry entry for a name: its id or an alias. A retired entry that is still registered (a seat uses it) gives its successor's entry,
    the same rule as DevFlow's findModelEntry."""
    for m in models:
        if name == m.get("id") or name in (m.get("aliases") or []):
            succ = m.get("successor")
            if m.get("deprecated") and succ and succ != m.get("id"):
                nxt = next((x for x in models if x.get("id") == succ), None)
                if nxt:
                    return nxt
            return m
    return None


def successor_model(name, models=None):
    """For a seat starting on a model the provider retired: the name to start it on instead (the successor's own api id, else its id).
    None when the name is a live registry id or unknown, so a live seat's model is never changed."""
    if not name:
        return None
    models = _registry_models() if models is None else models
    exact = next((m for m in models if m.get("id") == name), None)
    if exact is not None and not (exact.get("deprecated") and exact.get("successor")):
        return None
    hit = _find_model_entry(models, name)
    if hit is None or hit.get("id") == name:
        return None
    return hit.get("apiId") or hit["id"]


ADAPTER_RUNTIMES = ("codex", "grok", "antigravity")   # runtimes a seat talks to over a connection to a server in its terminal, not by typing


class Seat:
    def __init__(self, rec):
        self.rec = rec
        self.tracker = None
        self.follower = None
        self.tail_task = None
        self.channels = set()  # delivery streams (queues) of this seat's channel server
        self.hold = []         # messages waiting for a human decision to be answered
        self.outage_at = 0     # when the current outage began (ms): only an answer after this can prove the account runs again
        self.sibling_cleared = None   # (outage key, percent used or None) that live evidence already cleared once; the same outage is not cleared that way twice
        self.rate_limits = None       # the newest statusline reading of the account's allowance this seat reported, and when the manager got it (ms)
        self.rate_at = 0
        self.turn = new_turn()  # forgotten-reply watch for the current turn
        self.bridge = None     # the DevFlow bridge (join, session file, heartbeat, read mark) when the seat has one
        self.incoming = None   # the channel's message stream for this seat (the incoming side of the bridge)
        self.read_marks = {}   # message id -> DevFlow message timestamp, for the read mark
        self.unconfirmed = {}  # message id -> {env, idle_ms, stage}: pushed, and no receipt yet
        self.ready_evt = None  # set when a job seat first reaches its prompt
        self.thread_of = {}    # message id -> thread id, for the messages that came from an agent and expect an answer
        self.long_turn_open = False
        self.long_turn_noted = False
        self.long_turn_gen = 0
        self.long_turn_msg_id = None
        self.long_turn_started_ms = 0
        self.long_turn_activity_ms = 0
        self.long_turn_timer = None
        self.context_capture = None
        self.context_refresh = None
        self.context_backfill = None
        self.switch_queue = None            # a list while a model switch has the seat fenced: messages wait here, in order, and go to whichever seat the switch ends with
        self.switch_active = False
        self.compaction_revision = 0

    @property
    def id(self):
        return self.rec["seat_id"]



def addressed_answer(text):
    """The answer in a closing text that ends with a NO_REPLY line, or None. NO_REPLY means "nothing to say", so a text that is only NO_REPLY, or a note to nobody
    followed by NO_REPLY, stays silent. But a text that begins `@Name` and says something is an answer to that person that carries a stray NO_REPLY line
    (the model adds it from the "nothing needs saying" rule): the answer is posted, without the NO_REPLY line. A seat lost three replies this way on 13 Nov."""
    lines = str(text or "").strip().splitlines()
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines or lines[-1].strip() != "NO_REPLY":
        return None
    body = "\n".join(lines[:-1]).strip()
    return body if re.match(r"@[A-Za-z0-9_-]+", body) and len(body.split()) >= 4 else None

def new_turn():
    """The forgotten-reply watch for one turn. `posts` holds every reply the seat itself posted (a helper call or a reply tool), each with the messages it
    answers, so one early post cannot stand for every message of the turn (14 Nov: a short note mid-turn dropped the closing answer)."""
    return {"expects": [], "posted": False, "silent": False, "reminded": False, "last_text": None, "posts": {}}


_BASH_COMMAND = re.compile(r'^\{"command":\s*"((?:[^"\\]|\\.)*)')
_BASH_WRAPPER = re.compile(r"""^(?:/[^\s"']*/)?(?:ba|z|da)?sh\s+-[a-z]*c\s+["']""")
_HELPER_SETUP = re.compile(
    r"""^(?:(?:cd|source|\.)[ \t]+(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s"';&|<>]+)"""
    r"""|set[ \t]+[+-][A-Za-z]+)[ \t]*(?:&&|;|\n)[ \t\n]*"""
)
_HELPER_COMMAND = re.compile(
    r"""^(?:exec\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;|&]+\s+)*(?:exec\s+)?"""
    r"""(?:(?:/[^\s"']*/)?python(?:3(?:\.\d+)?)?\s+(?:-[BIuE]\s+)*)?"""
    r"""(?P<quote>["']?)(?:[^\s"'|;&]*/)?collab_helper\.py(?P=quote)(?=\s|$)"""
)
_HELPER_SENT = re.compile(
    r"""^(?:Sent\.|Warning: HTTP 404 Participant not found — auto-rejoined channel '[^']+'\. Sent\.)(?=\s|$)"""
)


def is_post_call(name, summ):
    """Recognize a direct helper invocation, including Codex's shell wrapper."""
    if name != "Bash":
        return name in ("mcp__devflow__message", "mcp__devflow__reply")
    try:
        command = json.loads(summ).get("command") if summ.startswith("{") else summ
    except (ValueError, AttributeError):
        # The transcript summary may end before the closing quote. Decode the
        # available command prefix so the executable can still be recognized.
        match = _BASH_COMMAND.match(summ)
        if not match:
            return False
        try:
            command = json.loads('"' + match.group(1) + '"')
        except ValueError:
            return False
    if not isinstance(command, str):
        return False
    command = _BASH_WRAPPER.sub("", command.strip(), count=1).lstrip()
    while (setup := _HELPER_SETUP.match(command)):
        command = command[setup.end():]
    return bool(_HELPER_COMMAND.match(command))


def post_scope(summ):
    """Who and where a reply call is aimed at, read from the call's (cut-down) input summary: the --to names and @names, the --channel, a thread id.
    names is None when the call is a broadcast or names nobody we can read: then it counts for every message in its channel."""
    names = set()
    for m in re.finditer(r"--to[ =]+([A-Za-z0-9_,-]+)", summ):
        names.update(x.lower() for x in m.group(1).split(",") if x)
    m = re.search(r'"to":"([A-Za-z0-9_-]+)', summ)
    if m:
        names.add(m.group(1).lower())
    names.update(x.lower() for x in re.findall(r"@([A-Za-z0-9_-]+)", summ))
    m = re.search(r"--channel[ =]+([0-9A-Za-z-]{8,})", summ)
    t = re.search(r'"thread_id":"([^"]+)"', summ)
    return {"names": None if re.search(r"--broadcast\b", summ) or not names else names, "channel": m.group(1) if m else None, "thread": t.group(1) if t else None}


def _same_channel(a, b):
    return not a or not b or a.startswith(b) or b.startswith(a)


def post_succeeded(name, ev):
    """Require a send receipt for Bash. A successful command is not a receipt."""
    summary = str(ev.get("summary") or "").strip()
    if name == "Bash":
        if summary.startswith("["):
            try:
                records = json.loads(summary)
                summary = " ".join(row["text"] for row in records
                                   if isinstance(row, dict) and isinstance(row.get("text"), str)).strip()
            except (ValueError, TypeError):
                return False
        return bool(_HELPER_SENT.match(summary))
    return ev.get("ok") is True and not re.search(r"choices\W", summary)


_REPLY_TO_LINE_RE = re.compile(r"^Reply-To:[ \t]+([A-Za-z0-9_-]+)[ \t]*$", re.I)


_COMPACTION_ANALYSIS_RE = re.compile(r"^\s*<analysis>[\s\S]*?</analysis>\s*<summary>[\s\S]*?</summary>\s*$", re.I)
_COMPACTION_START_RE = re.compile(r"^\s*<analysis>\b[\s\S]*?<summary>\b", re.I)


def _is_compaction_summary_text(text):
    """Detect internal compaction summary output (<analysis>...</analysis> + <summary>...</summary>)
    so a compaction turn or leaked summary is never posted to a channel as a reply (23 Nov 2026: SG-2 Jack)."""
    if not isinstance(text, str):
        return False
    s = text.strip()
    if not s:
        return False
    return bool(_COMPACTION_ANALYSIS_RE.match(s) or (_COMPACTION_START_RE.match(s) and "</summary>" in s.lower()))


def _extract_reply_to_blocks(text):
    """Extract (target_id, body) pairs from Reply-To: <id> lines outside fenced code blocks.
    Accepts Reply-To: on line 1 or after a short preamble (e.g. a one-line 'belongs to no task' note
    requested in the same turn), and supports multiple Reply-To: blocks in one response."""
    if not text:
        return []
    lines = text.splitlines()
    blocks = []
    in_fence = False
    cur_id = None
    cur_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```"):
            in_fence = not in_fence
            if cur_id is not None:
                cur_lines.append(line)
            continue
        if not in_fence:
            m = _REPLY_TO_LINE_RE.match(line)
            if m:
                if cur_id is not None:
                    body = "\n".join(cur_lines).strip()
                    if body:
                        blocks.append((cur_id, body))
                cur_id = m[1]
                cur_lines = []
                continue
        if cur_id is not None:
            cur_lines.append(line)
    if cur_id is not None:
        body = "\n".join(cur_lines).strip()
        if body:
            blocks.append((cur_id, body))
    return blocks


def single_host_mode(state_dir_path=None, env=None):
    """True when agentd runs in single-host mode (no peer link, no desktop bridge, no PC guard, no systemd).
    Explicit AGENTD_HOST_MODE / DEVFLOW_HOST_MODE wins ('single' vs 'multi'). When unset, defaults to single-host
    unless a two-host peers.json is configured in state_dir (so two-host DevFlow setups stay multi-host)."""
    env = os.environ if env is None else env
    raw = (env.get("AGENTD_HOST_MODE") or env.get("DEVFLOW_HOST_MODE") or "").strip().lower()
    if raw in ("single", "local", "standalone"):
        return True
    if raw in ("multi", "two-host", "pair"):
        return False
    d = state_dir_path or state_dir()
    return not os.path.isfile(os.path.join(d, "peers.json"))


class Manager:
    def __init__(self, directory=None, host=None, holder=None, claude=None, codex=None, grok=None, agy=None, ready_timeout=45, confirm_ms=8000, confirm_tick=0.5, long_turn_s=None, runtime_updater=None, *, jev_consultancy=None):
        self.dir = directory or state_dir()
        self.compaction = CompactionCoordinator(self)
        # Only the isolated study supplies a local observer. No production
        # event, API method or environment variable starts consultation.
        if jev_consultancy is not None and directory is None:
            raise ValueError("a Jev study needs its own manager state directory")
        self.jev_observation = Observation(self.dir, jev_consultancy) if jev_consultancy is not None else None
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        os.chmod(self.dir, 0o700)
        self.host = host or os.environ.get("AGENTD_HOST") or socket.gethostname()
        self.holder = holder or Holder(os.environ.get("AGENTD_TMUX_SOCKET", "agentd"))
        self.terminals = Terminals(self.holder, ulid)
        self.claude = claude or shutil.which("claude") or os.path.expanduser("~/.local/bin/claude")
        self.codex = codex or self._find_program("codex")
        self.grok = grok or self._find_program("grok")
        self.antigravity = agy or self._find_program("agy")
        self.quota_reader = None      # gemini_quota.QuotaReader, made at the first usage.quota call
        self.failover_ledger = None   # failover.Ledger, made at the first limit: which seats an outage has decided, and how many went to each target
        self.failover_select = None   # the one model lookup; a test can replace it. Default: model_select.fetch through DevFlow's GET /api/models/select
        self.wall = self._probe_walled_tools      # the walled trip PA's start check: async (start params) -> {"tools": [...], "mcp_servers": [...]} (wall.py)
        self.trip_window = trip_window.TripWindow(self.dir, pressed=self._trip_window_pressed)
        self.adapters = {}      # seat id -> CodexAdapter (a Codex seat is spoken to over its app-server connection, not typed to)
        self.ready_timeout = ready_timeout
        self.confirm_ms, self.confirm_tick = confirm_ms, confirm_tick   # idle time a pushed message may stay unconfirmed before the next step
        self.sock_path = os.path.join(self.dir, "agentd.sock")
        self.seat_sock_dir = os.path.join(self.dir, "seat-sock")
        os.makedirs(self.seat_sock_dir, mode=0o750, exist_ok=True)
        self.seat_sock_path = os.path.join(self.seat_sock_dir, "agentd.sock")
        self.seats_path = os.path.join(self.dir, "seats.json")
        self.token_path = os.path.join(self.dir, "admin.token")
        self.log = store.EventLog(os.path.join(self.dir, "events.log"), max_age_ms=7 * 86400 * 1000, max_bytes=200 * 1024 * 1024)
        self.deliveries = store.EventLog(os.path.join(self.dir, "deliveries.log"), max_age_ms=30 * 86400 * 1000)  # written before anything is delivered
        self.seen_ids = {(r["id"], r["seat_id"]) for r in self.deliveries.records if r.get("kind") == "message.accepted"}
        self._load_settled()
        self.seats = {}
        self.bind_reservations = {}        # conversation id -> (start token, owner) while a bound start is between its check and its registration
        self.subs = set()
        self.conns = set()  # every open client connection, so shutdown can close the idle ones
        self.channel_asked = set()  # seat ids whose channel server has asked for its delivery stream (the missing-channel warning reads it)
        self._channel_recovery_attempts = {}  # seat_id -> automatic channel-recovery restarts tried since last healthy stream
        self._channel_recovery_asked = set()  # seat_ids whose channel server reached us before an automatic recovery restart
        # A restart is a normal event (be637f69): until serve() has re-attached the seats a request is HELD, not refused or lost (`_ready` is made by serve(), so a Manager used without serve() never waits);
        # once a stop begins new requests are answered "restarting" (a refusal that ran nothing, so a client asking again runs it once), and the calls already running finish first (`_inflight`, `_drained`).
        self._ready = None
        self._stopping = False
        self._inflight = 0
        self._drained = None
        self.ino = None
        self.memwatch = None
        self.pc_guard_wake = None
        self.token = self._load_token()
        self.clients_path = os.path.join(self.dir, "clients.json")
        self.codex_services_path = os.path.join(self.dir, "codex-services.json")
        self.codex_services = store.read_json(self.codex_services_path, {})
        self.clients = store.read_json(self.clients_path, {})        # client_id -> {name, cursor (an event id), follow [channel], paused}
        self.versions_path = os.path.join(self.dir, "program-versions.json")
        self.overnight_path = os.path.join(self.dir, "overnight.json")       # U4: the night window and idle threshold of the overnight refresh (overnight.py DEFAULTS)
        self.versions = store.read_json(self.versions_path, {})      # runtime -> {version, seen_at}: the program version the error texts were last matched against
        self.version_cache = {}                                       # runtime -> (sig, version) read this run, so a second seat does not ask the program again
        # Automatic model discovery is a manager lifecycle feature, independent of seat starts.
        from .model_discovery_schedule import ModelDiscoverySchedule
        self.model_discovery_schedule = ModelDiscoverySchedule() if directory is None else None
        if runtime_updater is not None:
            self.runtime_updater = runtime_updater
        elif directory is None:
            from .runtime_updater import RuntimeUpdater
            self.runtime_updater = RuntimeUpdater(
                binaries={k: v for k, v in (('claude', self.claude), ('codex', self.codex), ('grok', self.grok), ('agy', self.antigravity)) if v},
                seats_path=self.seats_path,
                on_runtime_updated=lambda rt, _f, _t: self.version_cache.pop({'agy': 'antigravity'}.get(rt, rt), None),
            )
        else:
            self.runtime_updater = None
        if self.model_discovery_schedule is not None:
            self.model_discovery_schedule.version_check = self.runtime_updater      # the same four-hour tick also checks the runtime versions
        self.idle_remind_s, self.idle_lead_s, self.idle_group_s = taskwatch.IDLE_REMIND_S, taskwatch.IDLE_LEAD_S, taskwatch.IDLE_GROUP_S   # tests shorten these
        self.direct_retry_s = 2.0                                                  # the pause before a direct message is tried again (times the try number); tests shorten it
        self.history_check_s = 20.0                                                # how long after a Claude turn ends before an unchanged history file counts as broken; tests shorten this
        self.long_turn_s = LONG_TURN_S if long_turn_s is None else float(long_turn_s)  # S2g: tests and isolated runs may shorten this
        self.idle_crossings = {}                                      # lead name -> the seats that crossed the idle line (for the one combined note)
        self.notices_path = os.path.join(self.dir, "notices.json")
        self.notices = store.read_json(self.notices_path, {})        # "abandoned:<agent>:<task id>" -> when the Team Lead was last told (ms). Not on the seat record: every start makes a new one
        self.notices_lock = threading.Lock()
        self.client_conns = {}                                       # client_id -> its live event subscription, if any
        self.outbox_tick = 2.0   # how often the outbox looks for copies that are due
        self.single_host = single_host_mode(self.dir)
        self.peer_cfg = None if self.single_host else peerlink.load_config(self.dir)    # None = no peer link on this machine
        self.peer_state_path = os.path.join(self.dir, "peer-state.json")
        self.peer_state = store.read_json(self.peer_state_path, {})                      # peer name -> last event id taken from it
        self.peer_status = {}                                                            # peer name -> "up" | "down: reason"
        self.peer_sessions = {}                                                          # peer name -> the live PeerSession
        self._peer_who_tasks, self._peer_who_cache = {}, {}                              # (peer, query) -> the `who` call in flight / what the peer last said
        self._forwards = {}                                                              # (method, id) -> a client's forwarded call that is still running
        self.threads_path = os.path.join(self.dir, "threads.json")
        self.threads = store.read_json(self.threads_path, {})                         # thread id -> {origin, hops, last_from, window, ...}
        self.jobs_path = os.path.join(self.dir, "jobs.json")
        self.jobs = store.read_json(self.jobs_path, {})      # job id -> record (never the prompt itself)
        self.job_cap = 2                                    # one-shot jobs running at once on this machine
        self._probe_lock = asyncio.Lock()   # one tool check at a time: each starts a short-lived program
        self.probe_timeout = 90
        self.mcp_recovery_interval = 30.0
        self.mcp_recovery_attempts = 10
        self.mcp_reconnect_cooldown = 120.0
        self.requests_path = os.path.join(self.dir, "requests.json")
        self.requests = store.read_json(self.requests_path, {})       # request_id -> {seat_id, text, status: running|result|cancelled, ...}
        self.outbox_path = os.path.join(self.dir, "outbox.json")
        self.outbox = store.read_json(self.outbox_path, [])   # copies of direct messages DevFlow has not accepted yet: {id, seat_id, content, tries, next_at}
        self.seat_tokens = {}   # token -> seat id, for seats that are not ended (files in <state>/seat-tokens, so a restart keeps them)
        self.ended_archive_dir = os.path.join(self.dir, "ended-seats")
        self._prune_queued = False
        self._load_seats()
        self._prune_ended()
        self._load_seat_tokens()

    # ---- persistence -------------------------------------------------------------------------------------------
    @staticmethod
    def _trust_codex_folder(folder):
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        try:
            from codex_workspace_trust import ensure_codex_workspace_trusted
        finally:
            sys.path.pop(0)
        home = os.environ.get("CODEX_HOME") or os.path.join(os.path.expanduser("~"), ".codex")
        if os.path.realpath(folder) in (os.path.realpath(os.path.expanduser("~")), "/"):
            raise Refused("that folder is too broad to trust")
        ensure_codex_workspace_trusted(folder, os.path.join(home, "config.toml"))

    @staticmethod
    def _trust_agy_folder(folder):
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        try:
            import agent_trust
        finally:
            sys.path.pop(0)
        try:
            agent_trust.trust_folders([folder], home=os.environ.get("AGENTD_TRUST_HOME") or None)
        except Exception as e:
            raise Refused(f"the folder could not be trusted for Antigravity: {e}")

    @staticmethod
    def _prepare_agy_hooks(folder, agent_name):
        """Write <folder>/.agents/hooks.json for a manager-launched Antigravity seat.

        The collab wrapper used to install the etiquette hook; a manager seat starts agy itself, so nobody did, and the
        seat ran with no etiquette hook at all (found 15 Nov 2026). Advisory, so a failure is ignored: a missing style
        hook must never stop a seat from starting."""
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        try:
            import etiquette_antigravity
        except ImportError:
            return
        finally:
            sys.path.pop(0)
        try:
            etiquette_antigravity.ensure_antigravity_etiquette_hook(folder, agent_name=agent_name)
        except Exception:
            pass

    @staticmethod
    def _prepare_grok_seat(folder):
        sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
        try:
            import grok_seat
        finally:
            sys.path.pop(0)
        try:
            grok_seat.prepare(folder)
        except Exception as e:
            raise Refused(f"the Grok seat could not be prepared: {e}")

    @staticmethod
    def _find_program(name):
        """A service's PATH has no nvm and no ~/.local/bin, and Codex lives in the newest nvm folder: look there too."""
        found = shutil.which(name)
        if found:
            return found
        home = os.path.expanduser("~")
        cands = [os.path.join(home, ".local", "bin", name), os.path.join(home, ".npm-global", "bin", name)]
        nvm = os.path.join(home, ".nvm", "versions", "node")
        if os.path.isdir(nvm):
            cands += [os.path.join(nvm, v, "bin", name) for v in sorted(os.listdir(nvm), reverse=True)]
        for c in cands:
            if os.access(c, os.X_OK):
                return c
        return os.path.join(home, ".local", "bin", name)

    @staticmethod
    def _nvm_default_node():
        """The node a login shell would use: nvm's default alias (a version like `20` or `v20.19.5`), so the tools installed globally under it
        (pm2, codex) are on a seat's PATH as they are for an agent started from a terminal. None when there is no alias or no matching version."""
        home = os.path.expanduser("~")
        try:
            alias = open(os.path.join(home, ".nvm", "alias", "default")).read().strip().lstrip("v")
            versions = os.listdir(os.path.join(home, ".nvm", "versions", "node"))
        except OSError:
            return None
        if not re.fullmatch(r"\d+(\.\d+){0,2}", alias):
            return None
        def key(v):
            return tuple(int(x) for x in re.findall(r"\d+", v))
        match = sorted((v for v in versions if re.fullmatch(r"v\d+\.\d+\.\d+", v) and (v.lstrip("v") + ".").startswith(alias + ".")), key=key)
        if not match:
            return None
        node = os.path.join(home, ".nvm", "versions", "node", match[-1], "bin", "node")
        return node if os.access(node, os.X_OK) else None

    def _load_token(self):
        try:
            return open(self.token_path).read().strip()
        except FileNotFoundError:
            t = secrets.token_urlsafe(32)
            fd = os.open(self.token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(t)
            return t

    # ---- registered clients (contract section 5) ---------------------------------------------------------------
    def _save_clients(self):
        store.atomic_write_json(self.clients_path, self.clients)

    def _client_token_path(self, client_id):
        d = os.path.join(self.dir, "client-tokens")
        os.makedirs(d, mode=0o700, exist_ok=True)
        return os.path.join(d, client_id)

    async def client_register(self, p):
        """Admin: register a client once. Its token goes in a private file the client reads; the answer carries the file's path, never the token."""
        cid = p.get("client_id")
        if not isinstance(cid, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,39}", cid):
            raise Refused("a client_id is 2 to 40 lowercase letters, digits, dot, dash or underscore")
        path = self._client_token_path(cid)
        if cid not in self.clients:
            self.clients[cid] = {"name": str(p.get("name") or cid), "cursor": self.log.head(), "follow": [], "paused": False}     # events after this moment are kept for it until it first connects
            self._save_clients()
        if not os.path.exists(path):
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(secrets.token_urlsafe(32))
        return {"client_id": cid, "token_file": path, "cursor": self.clients[cid]["cursor"], "follow": self.clients[cid]["follow"]}

    def _client_for_token(self, client_id, given):
        try:
            with open(self._client_token_path(client_id)) as f:
                token = f.read().strip()
        except OSError:
            return None
        return client_id if client_id in self.clients and hmac.compare_digest(given, token) else None

    def _client(self, p):
        cid = p.get("client_id")
        if cid not in self.clients:
            raise Refused("no such client")
        return cid, self.clients[cid]

    async def subscription_ack(self, p):
        """Everything up to and including this event is handled. By position in this manager's log, never by comparing ids, and never backwards."""
        cid, c = self._client(p)
        eid = p.get("event_id")
        pos = self.log.position(eid)
        if pos is None:
            raise Refused("that event is not in the log, so it cannot be acknowledged")
        cur = self.log.position(c["cursor"]) if c["cursor"] else -1
        if cur is not None and pos < cur:
            return {"cursor": c["cursor"], "moved": False}
        c["cursor"] = eid
        self._save_clients()
        return {"cursor": eid, "moved": True}

    async def subscription_follow(self, p):
        cid, c = self._client(p)
        ch = p.get("channel")
        if not isinstance(ch, str) or not ch:
            raise Refused("a channel is needed")
        if ch not in c["follow"]:
            c["follow"].append(ch)
            self._save_clients()
        return {"follow": c["follow"]}

    async def subscription_unfollow(self, p):
        cid, c = self._client(p)
        if p.get("channel") in c["follow"]:
            c["follow"].remove(p["channel"])
            self._save_clients()
        return {"follow": c["follow"]}

    async def subscription_pause(self, p):
        cid, c = self._client(p)
        c["paused"] = True
        self._save_clients()
        return {"paused": True}

    async def subscription_resume(self, p):
        cid, c = self._client(p)
        c["paused"] = False
        self._save_clients()
        sub = self.client_conns.get(cid)
        if sub:                                             # release what was held, in order
            held, sub["held"] = sub["held"], []
            for ev in held:
                sub["q"].put_nowait(ev)
        return {"paused": False}

    async def who(self, p):
        q = str(p.get("query") or "").lower()
        online = [{"agent": s.rec["agent"], "state": s.rec["state"], "host": self.host, "owner": s.rec.get("owner"), "channel": self._seat_channel(s)}
                  for s in self.seats.values() if s.rec["state"] != "ended" and not s.rec.get("job") and not s.rec.get("service") and q in s.rec["agent"].lower()]
        slow = []
        if not p.get("_from_peer"):                                      # seats on the other machine too, each with its own host
            # The peers are asked together and for PEER_QUICK_S at most. A slow peer (a busy machine) is answered from what it last said, marked `stale`,
            # and named in `peers_slow`: one slow machine must not make every client of this one wait or give up (15 Nov 2026: the voice's 3 s call
            # timed out on the 8 s peer wait, dropped its connection and reconnected in a loop for minutes). A dead link is skipped, as before.
            tasks = {name: self._peer_who_task(name, sess, q) for name, sess in list(self.peer_sessions.items())}
            if tasks:
                await asyncio.wait(list(tasks.values()), timeout=PEER_QUICK_S)
            for name, t in tasks.items():
                if not t.done():
                    slow.append(name)
                    online += [dict(w, stale=True) for w in self._peer_who_cache.get((name, q), [])]
                elif not t.cancelled() and t.exception() is None:
                    online += t.result()
        out = {"online": online}
        if slow:
            out["peers_slow"] = slow
        return out

    def _peer_who_task(self, name, sess, q):
        """One `who` call to a peer at a time per (peer, query): a slow peer is asked once, not once per client poll."""
        key = (name, q)
        t = self._peer_who_tasks.get(key)
        if t is not None and not t.done():
            return t

        async def ask():
            online = (await sess.call("who", {"query": q})).get("online", [])
            self._peer_who_cache[key] = online
            return online
        t = self._peer_who_tasks[key] = asyncio.ensure_future(ask())
        t.add_done_callback(lambda d, k=key: (d.cancelled() or d.exception(), self._peer_who_tasks.get(k) is d and self._peer_who_tasks.pop(k, None)))
        return t

    def _seat_token_dir(self):
        d = os.path.join(self.dir, "seat-tokens")
        os.makedirs(d, mode=0o700, exist_ok=True)
        return d

    def _load_seat_tokens(self):
        d = self._seat_token_dir()
        for sid in os.listdir(d):
            seat = self.seats.get(sid)
            if seat and seat.rec["state"] != "ended":
                try:
                    self.seat_tokens[open(os.path.join(d, sid)).read().strip()] = sid
                except OSError:
                    pass
            else:
                try:
                    os.unlink(os.path.join(d, sid))
                except OSError:
                    pass

    def _issue_seat_token(self, seat_id):
        """A token that is good for one seat only. Written to a private file the seat's programs read (AGENTD_SEAT_TOKEN_FILE)."""
        t = secrets.token_urlsafe(32)
        path = os.path.join(self._seat_token_dir(), seat_id)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(t)
        self.seat_tokens[t] = seat_id
        return path

    def _drop_seat_token(self, seat_id):
        for t in [t for t, sid in self.seat_tokens.items() if sid == seat_id]:
            del self.seat_tokens[t]
        try:
            os.unlink(os.path.join(self._seat_token_dir(), seat_id))
        except OSError:
            pass
        user_isolation.cleanup_seat_view(self.dir, seat_id)

    def _load_seats(self):
        cleaned = False
        for rec in store.read_json(self.seats_path, {}).values():
            if rec.get("state") != "ended":
                rec.pop("quarantined", None)
                rec["faults"] = 0
            else:
                for key in ("pending_card", "pending_card_at", "question_not_posted_at"):
                    if rec.pop(key, None) is not None:
                        cleaned = True
            self.seats[rec["seat_id"]] = Seat(rec)
        if cleaned:
            self._save()

    def _save(self):
        store.atomic_write_json(self.seats_path, {s.id: s.rec for s in self.seats.values()})

    ENDED_RETAIN_MS = 24 * 3600_000
    TEST_ENDED_RETAIN_MS = 15 * 60_000

    def _prune_ended(self):
        """Move expired ended metadata out of the hot registry, at startup and after an end event.
        Keep recent/undated and every live seat. Archive before removal, so crash/session
        metadata stays readable. Transcripts and DevFlow's roster/H0 session are untouched.
        """
        self._prune_queued = False
        now, stale = now_ms(), {}
        undated = {sid for sid, seat in self.seats.items() if seat.rec.get("state") == "ended"
                   and not (seat.rec.get("ended_at") or seat.rec.get("state_since"))}
        ended_events = {}
        if undated:
            for ev in self.log.records:
                sid = ev.get("seat_id")
                if sid in undated and (ev.get("kind") == "seat.ended" or (ev.get("kind") == "seat.state" and ev.get("state") == "ended")):
                    stamp = ev.get("ts")
                    if isinstance(stamp, (int, float)):
                        ended_events[sid] = max(stamp, ended_events.get(sid, 0))
        for sid, seat in self.seats.items():
            rec = seat.rec
            if rec.get("state") != "ended":
                continue
            if rec.get("parked_goal") or rec.get("switch_intent"):
                continue  # this record still owns recovery work
            stamp = rec.get("ended_at") or rec.get("state_since") or ended_events.get(sid)
            if not isinstance(stamp, (int, float)) or not stamp:
                continue                                    # no reliable end timestamp: keep it
            bridge = rec.get("bridge") or {}
            # Legacy test labels select metadata retention only. They grant no
            # test-pass authority and never control alerts or card pushes.
            test = bridge.get("is_test_channel") is True or any(re.match(r"^(?:ZZ|TEST[-_])", str(label or ""), re.I)
                for label in (rec.get("agent"), bridge.get("channel_name")))
            retain = self.TEST_ENDED_RETAIN_MS if test else self.ENDED_RETAIN_MS
            if stamp <= now - retain:
                stale[sid] = dict(rec)
        if not stale:
            return 0
        archive = os.path.join(self.ended_archive_dir, "batch-" + ulid() + ".json")
        try:
            store.atomic_write_json(archive, stale)
        except OSError as e:
            print(f"agentd: ended-seat archive failed; registry kept: {e}", file=sys.stderr, flush=True)
            return 0
        for sid in stale:
            self._drop_seat_token(sid)
            del self.seats[sid]
        self._save()
        self.publish({"event_id": ulid(), "kind": "seats.pruned", "seat_id": None, "ts": now, "host": self.host,
                      "count": len(stale), "retained": len(self.seats), "archive": os.path.basename(archive)})
        return len(stale)

    def _archived_seat(self, sid):
        """Historical controls/readback can still find an ended record without repopulating seat.list."""
        try:
            files = sorted((e.path for e in os.scandir(self.ended_archive_dir) if e.name.startswith("batch-") and e.name.endswith(".json")), reverse=True)
        except FileNotFoundError:
            return None
        for path in files:
            rec = store.read_json(path, {}).get(sid)
            if isinstance(rec, dict) and rec.get("state") == "ended":
                return Seat(rec)
        return None

    # ---- events ------------------------------------------------------------------------------------------------
    @staticmethod
    def _settles(ev):
        """The message id this event finishes with: the seat saw it, started a turn on it, or the manager gave up on it."""
        kind = ev.get("kind")
        if kind in ("message.seen", "message.failed"):
            return ev.get("id")
        return ev.get("message_id") if kind == "turn.started" else None

    def _settled_note(self, mid, seat_id, how):
        """The note that a message in the delivery log needs no resend (SG-2-AB9VN-0068), or None when there is nothing to note. The event log that holds the
        receipt is cut after 7 days or 200 MB while the delivery log keeps the message for 30 days, so a restart took every older receipt for a message
        never delivered."""
        key = (mid, seat_id)
        if not mid or key not in self.seen_ids or key in self.settled:
            return None
        self.settled.add(key)
        return {"event_id": ulid(), "kind": "message.settled", "id": mid, "seat_id": seat_id, "how": how, "ts": now_ms(), "host": self.host}

    def _note_settled(self, mid, seat_id, how):
        note = self._settled_note(mid, seat_id, how)
        if note:
            self.deliveries.append(note)

    def _load_settled(self):
        """Read the notes back, then take over every receipt the event log still holds that has no note yet, before retention can cut it."""
        self.settled = {(r.get("id"), r.get("seat_id")) for r in self.deliveries.records if r.get("kind") == "message.settled"}
        notes = [self._settled_note(self._settles(e), e.get("seat_id"), e.get("kind")) for e in self.log.records]
        self.deliveries.append_many([n for n in notes if n])

    def publish(self, ev, persist=True):
        owner = self._service_owner(ev)
        if owner is not None:
            persist = False                                                      # a service seat's events are its owner's live stream: the conversation is not kept in the log
        if persist:
            self.log.append(ev)
            self._note_settled(self._settles(ev), ev.get("seat_id"), ev.get("kind"))
        for sub in list(self.subs):
            if sub["seat"] and sub["seat"] != ev.get("seat_id"):
                continue
            if sub["kinds"] and ev["kind"] not in sub["kinds"]:
                continue
            if owner is not None:                                                # a service seat's events go to the stream its owner opened for that seat, and to an admin stream (not the words as they arrive); nobody else, not the other machine
                admin = not (sub.get("scope_client") or sub.get("client") or sub.get("peer"))
                if sub.get("scope_client") != owner and not (admin and ev["kind"] != "text.delta"):
                    continue
            if sub.get("peer") and ev.get("peer_origin"):
                continue                                                                # an event that came from the peer is never sent back to it
            cid = sub.get("client")
            if cid:
                c = self.clients.get(cid) or {}
                if ev["kind"] == "message" and ev.get("channel") not in (c.get("follow") or []):
                    continue                                   # a client gets the messages of the channels it follows
                if ev["kind"] == "message" and ev.get("quiet") and sub.get("drop_quiet"):
                    continue                                   # automatic and needs nothing from a person: this client asked not to see it
                if c.get("paused"):
                    sub["held"].append(ev)                     # held in order, released on resume
                    continue
            if sub["q"].qsize() >= MAX_QUEUE:  # a stuck reader is cut off, it can replay from its last event id
                self.subs.discard(sub)
                sub["q"].put_nowait(None)
                continue
            sub["q"].put_nowait(ev)

    def _fault(self, seat, where, exc):
        """One seat's failure stays that seat's: it is reported and counted, and after too many the seat is quarantined (no longer
        followed), so it can never take the manager or another seat down."""
        n = seat.rec["faults"] = seat.rec.get("faults", 0) + 1
        print(f"agentd: fault in {where} for seat {seat.id}: {exc!r}", file=sys.stderr, flush=True)
        try:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.fault", "ts": now_ms(), "host": self.host,
                          "where": where, "error": repr(exc)[:200], "count": n})
        except Exception:
            pass
        if n >= FAULT_LIMIT and not seat.rec.get("quarantined"):
            seat.rec["quarantined"] = True
            seat.follower = None  # stop following it
            if "context" in seat.rec:
                seat.rec["context"].update(complete=False, problem="Transcript tracking was quarantined after repeated seat faults.")
                self._close_context(seat)
            try:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.quarantined", "ts": now_ms(), "host": self.host,
                              "why": f"{n} faults; the seat is no longer followed, its terminal is untouched"})
                self._save()
                b = getattr(seat, "bridge", None)
                lead = (seat.rec.get("bridge") or {}).get("team_lead")
                if b and lead:
                    agent_name = seat.rec.get("agent") or seat.id
                    notice = (
                        f"@{lead} Session manager quarantined {agent_name}'s seat ({seat.id}) after {n} faults "
                        f"(last fault in {where}: {repr(exc)[:160]}). Transcript tracking stopped while its terminal stays open, "
                        f"so delivery receipts and status will look stuck until devflow-agentd is restarted or the seat is respawned."
                    )
                    self._bg(b.post, notice)
            except Exception:
                pass

    def _bg(self, fn, *args):
        """Run a blocking call (HTTP to DevFlow) off the event loop. It never raises into the caller."""
        async def run():
            try:
                await asyncio.get_running_loop().run_in_executor(None, fn, *args)
            except Exception as e:
                print(f"agentd: background call failed: {e!r}", file=sys.stderr, flush=True)
        asyncio.ensure_future(run())

    def _post_card_text(self, seat, q):
        """A closing message in the Question: convention is posted as a card (N2). When DevFlow refuses it for its policy (15 Nov: it is not one of the owner's own
        decisions, or lacks its evidence) the seat has no tool result to read, so the one-line refusal is pushed to it as a notice from DevFlow."""
        async def run():
            try:
                res = await asyncio.get_running_loop().run_in_executor(None, lambda: seat.bridge.post(askcard.fallback_content(q), None, None, {"kind": askcard.KIND, "payload": q}))
            except Exception as e:
                print(f"agentd: background call failed: {e!r}", file=sys.stderr, flush=True)
                return
            line = askcard.refusal_line(res)
            if line:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "question.refused", "ts": now_ms(), "host": self.host, "count": 1, "line": line[:200]})
                try:
                    self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False,
                                      "text": f"{line} {askcard.REFUSED_NOTE}"})
                except Exception as e:
                    print(f"agentd: could not tell the seat its card was refused: {e!r}", file=sys.stderr, flush=True)
        asyncio.ensure_future(run())

    def _bg_reply(self, seat, ids, fn, *args, on_failure=None, on_success=None):
        """Post a seat's natural reply off the event loop, and SAY so when DevFlow did not take it. A reply that is lost without a sign is the worst kind
        (11 Nov: every cross-channel reply was dropped because the manager had no token for /api/agent, and nothing showed it)."""
        async def run():
            try:
                res = await asyncio.get_running_loop().run_in_executor(None, fn, *args)
            except Exception as e:
                res = {"success": False, "error": repr(e)}
            if not isinstance(res, dict) or res.get("success") is not True:
                err = str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
                if on_failure:
                    on_failure()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.undelivered", "ts": now_ms(), "host": self.host, "ids": list(ids), "error": err})
            elif on_success:
                on_success(res)
        asyncio.ensure_future(run())

    # An ending the manager or DevFlow chose is not an abandonment: a move or folder change, a job that finished, a copy that lost to a live one, and
    # a stop, a sleep or a removed view that someone asked for. Only a crash or a lost session tells the Team Lead (R4+, Closing plan row 4).
    QUIET_ENDS = ("moved to", "changing folder", "switching model", "job finished", "DevFlow already has a live copy", "stopped", "sleep", "observer removed")
    ABANDON_COOLDOWN_MS = 24 * 3600 * 1000

    def _abandon_due(self, agent, task_id):
        """True once per agent and task per 24 hours. The record is the manager's own (notices.json), keyed by agent and task: a seat record is
        new at every start, so keeping it there repeated the note after every restart."""
        return self._notice_due(f"abandoned:{agent}:{task_id}", self.ABANDON_COOLDOWN_MS)

    def _notice_due(self, key, cooldown_ms):
        """True once per cooldown for this key, recorded in notices.json before the caller sends."""
        now = now_ms()
        with self.notices_lock:
            if not taskwatch.due(self.notices, key, now, cooldown_ms):
                return False
            for k in [k for k, t in self.notices.items() if now - t > 7 * 86400 * 1000]:
                del self.notices[k]
            try:
                store.atomic_write_json(self.notices_path, self.notices)
            except OSError as e:
                print(f"agentd: could not save notices: {e!r}", file=sys.stderr, flush=True)
            return True

    def _leave_noting_open_tasks(self, seat, reason, loop, leave_args):
        """Runs in a worker thread: if the agent still has an in-progress task when its seat is lost or crashes, the Team Lead is told once per agent
        and task, then the seat leaves. Nothing is cancelled. A planned ending (QUIET_ENDS) says nothing. The answer to the post is published
        (task.abandoned.post), so a note that did not reach the chat shows."""
        b = seat.bridge
        try:
            lead = (seat.rec.get("bridge") or {}).get("team_lead")
            if not any(str(reason).startswith(q) for q in self.QUIET_ENDS):
                tasks = b.my_open_tasks()
                if tasks:
                    agent = seat.rec["agent"]
                    new = [t for t in tasks if self._abandon_due(agent, t["id"])]
                    if new:
                        loop.call_soon_threadsafe(self.publish, {"event_id": ulid(), "seat_id": seat.id, "kind": "task.abandoned", "ts": now_ms(), "host": self.host,
                                                                 "tasks": [t["id"] for t in new], "reason": str(reason)[:120]})
                        # Someone always hears. The Team Lead first. With no lead above this seat (it is the lead, or the channel has none) the channel's owner, a person.
                        # With neither, a message to the whole channel. Posting to nobody and logging a failure is the fault this note exists to prevent (SG-1-PSS7M-0154).
                        owner = getattr(b, "channel_owner", None)
                        target, via = (lead, "lead") if lead else ((owner, "owner") if owner and str(owner).casefold() != agent.casefold() else (None, "channel"))
                        names = "; ".join(f"\"{str(t['title'])[:60]}\" ({str(t['id'])[:8]})" for t in new[:3])
                        note = f"{agent}'s session ended ({str(reason)[:80]}) and still holds in-progress {'tasks' if len(new) > 1 else 'task'}: {names}. Nothing was changed."
                        if via == "owner":
                            note += " No Team Lead sits above this seat in this channel, so you are told."
                        elif via == "channel":
                            note += " No Team Lead or owner is recorded for this seat, so the whole channel is told."
                        try:
                            res = b.post(f"@{target} {note}" if target else note)
                        except Exception as e:
                            res = {"success": False, "error": repr(e)}
                        ok = isinstance(res, dict) and res.get("success") is True
                        err = None if ok else str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
                        loop.call_soon_threadsafe(self.publish, {"event_id": ulid(), "seat_id": seat.id, "kind": "task.abandoned.post", "ts": now_ms(), "host": self.host,
                                                                 "ok": ok, "lead": target, "via": via, "tasks": [t["id"] for t in new], **({"error": err} if err else {})})
        finally:
            b.leave(leave_args)

    def _check_permission_mode(self, seat, ev):
        """The seat's own transcript says which permission mode it came up in. If that is not the unattended mode the manager asked for, Riley is told once (task 3c1bbad1),
        because such a seat will stop at permission prompts that nobody sees."""
        want = seat.rec.get("permission_mode")
        got = str(ev.get("mode") or "")
        b = seat.bridge
        if not want or not got or got == want or not b or not b.joined or getattr(seat, "mode_alerted", False):
            return
        seat.mode_alerted = True
        agent = seat.rec["agent"]
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.permission_mode_wrong", "ts": now_ms(), "host": self.host, "wanted": want, "got": got})
        self._bg(b.escalate, "seat-mode", f"agent {agent} (seat {seat.id})", f"{agent} did not come up in {want} mode: it runs in {got} mode, so it can stop at a permission prompt that nobody sees.",
                 f"mode:{seat.id}:{got}", "Restart the seat from the dashboard so the manager starts it in the unattended mode.")

    def _riley_blocked(self, seat, ev):
        """A seat stopped at something only a person can answer (Claude's question tool, a permission request, a start-up question): ONE message to Riley Voice
        straight away with the exact question and every option, once per prompt (cleared when the seat moves on). Event triggered, no polling. Task 3c1bbad1: SG-2's
        A lead sat at its own question for 44 minutes because the card to the owner was never posted and nothing else told anyone."""
        b = seat.bridge
        if not b or not b.joined:
            return
        question = str(ev.get("question_text") or ev.get("prompt_text") or ev.get("why") or "").strip()
        key = f"blocked:{seat.id}:{hashlib.sha1(question.encode('utf-8', 'replace')).hexdigest()[:12]}"
        if getattr(seat, "blocked_alert_key", None) == key:
            return
        seat.blocked_alert_key = key
        agent = seat.rec["agent"]
        why = str(ev.get("why") or "it is waiting for a person")
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.blocked_riley", "ts": now_ms(), "host": self.host, "why": why[:200], "question": question[:400]})
        self._bg(b.escalate, "seat-blocked", f"agent {agent} (seat {seat.id})", f"{agent} is stopped at a question that nobody has answered: {why}.", f"{key}:{ev.get('event_id', '')}", question[:1500])

    def _bridge_event(self, seat, ev):
        b = seat.bridge
        if not b or not b.joined:
            return
        if ev["kind"] == "seat.state":
            self._bg(b.heartbeat, ev["state"], ev.get("detail"))
            if ev.get("state") != "blocked":
                seat.__dict__.pop("blocked_alert_key", None)       # the seat moved on from its question: the next one is a new prompt and is told again
        elif ev["kind"] == "blocked":
            self._riley_blocked(seat, ev)
        elif ev["kind"] == "seat.permission_mode":
            self._check_permission_mode(seat, ev)
        elif ev["kind"] == "seat.unavailable":  # the channel hears it once per outage; every sender who tries is answered separately
            action = ev.get("action") if isinstance(ev.get("action"), dict) and ev.get("reason") == "login_expired" else None
            self._bg(b.post, f"@{owner_name()} " + plain_sentence(seat.rec["agent"], ev, self._provider_name(seat)).replace(" Your message is held.", " Messages to it are held until it is back."), None, None,
                     {"kind": "message.action", "payload": {"kind": "sign-in", "credential_id": action["credential_id"]}} if action else DELIVERY_NOTICE)   # the Sign in button needs the owner; the rest is a notice
            seat.outage_alerted = True
        elif ev["kind"] == "seat.available" and getattr(seat, "outage_alerted", False):
            seat.outage_alerted = False                    # the channel heard the outage, so it hears the end of it, once
            self._bg(b.post, f"@{owner_name()} {seat.rec['agent']} is back. Held messages are being delivered.", None, None, DELIVERY_NOTICE)
        elif ev["kind"] == "message.seen":
            seat.rec.pop("pending_card_at", None)          # the answer to a question card arrives as a message
            seat.rec.pop("question_not_posted_at", None)
            inbox = seat.rec.get("inbox_dir") or os.path.join(seat.rec["cwd"], ".claude")
            self._bg(mark_inbox_read, inbox, b.participant_id, ev.get("id"))   # the unread copy DevFlow keeps in the agent's folder
            ts = seat.read_marks.pop(ev.get("id"), None)
            self._bg(mark_wrapper_state, inbox, ev.get("id"), ts)              # the wrapper's own cursor and injected ids, for a switch back
            self._bg(b.reconcile_native_receipt, ev.get("id"), seat.id, "message.seen", ev.get("ts"))
            if ts:
                self._bg(b.mark_read, ts)
                if seat.incoming:
                    seat.incoming.cursor = max(seat.incoming.cursor or "", ts)
                if isinstance(seat.rec.get("bridge"), dict):
                    seat.rec["bridge"]["cursor"] = max(seat.rec["bridge"].get("cursor") or "", ts)

    def _watch_task_evidence(self, seat, ev):
        """Edits and commits against the board (plan 5p). Real events, not chat: see taskwatch.py. Asked of DevFlow only when a turn ends with work in it."""
        if seat.rec.get("job") or not seat.bridge or not seat.bridge.joined:
            return
        te = getattr(seat, "evidence", None)
        if te is None:
            te = seat.evidence = taskwatch.TurnEvidence()
        if ev["kind"] == "tool.call":
            te.feed(ev)
        elif ev["kind"] == "turn.started":
            te.started_ms = ev.get("ts") or now_ms()
            self._cancel_idle(seat)                          # the seat is working again: this idle episode is over
            if seat.rec.pop("assigned_todo", None) is not None:
                self._save()                                 # and it has started: an assigned task it did not touch is the turn-end check's business (the hand-over watch)
            seat.idle_reminder_turn = bool(getattr(seat, "idle_reminder_sent", False))      # this turn answers an idle reminder
            seat.idle_reminder_sent = False
        elif ev["kind"] == "turn.ended":
            seat.evidence = taskwatch.TurnEvidence()
            if te.work and not te.touched and not te.waiting and not ev.get("interrupted"):
                asyncio.get_running_loop().create_task(self._task_evidence_notice(seat, te))
            if seat.rec.get("sprint_driver"):
                asyncio.get_running_loop().create_task(self._drive_stop(seat, te, bool(ev.get("interrupted"))))
                # Always re-arm the idle watch when a turn ends so neither the 10m reminder nor the 60m Team Lead
                # escalation can be silently dropped after CLI/helper board updates (62b5e936). Duplicate 10m reminders
                # for an unchanged task are prevented inside _idle_episode using real board progress (task.updatedAt).
                if te.touched or te.work:
                    seat.idle_reminder_task = None
                seat.idle_reminder_turn = False
                self._arm_idle(seat, te, bool(ev.get("interrupted")))
            elif te.touched or seat.rec.get("handover_watch") or seat.rec.get("delivered_handovers") or seat.rec.get("unowned_watch"):
                asyncio.get_running_loop().create_task(self._reconcile_stop_only(seat, te, bool(ev.get("interrupted"))))

    def _reconcile_turn_tasks(self, seat, b, tasks, sprints, interrupted, te):
        """Shared end-of-turn board check (P29 b71d7420 hand-overs + 42c559d0 newly created unowned tasks): ONE escalation per spell/handover."""
        if interrupted or te.waiting or self._bg_active(seat) or taskwatch.card_waiting(seat.rec.get("pending_card_at"), now_ms()) or b.paused:
            return seat.rec.get("handover_watch"), seat.rec.get("delivered_handovers")
        watch, delivered, to_escalate_handovers, uwatch, to_escalate_unowned = taskwatch.reconcile_turn_tasks(
            seat.rec.get("handover_watch"),
            seat.rec.get("delivered_handovers"),
            seat.rec.get("unowned_watch"),
            tasks,
            sprints,
            b.participant_id,
            turn_started_ms=getattr(te, "started_ms", None),
        )
        changed = (
            (watch != (seat.rec.get("handover_watch") or {}))
            or (delivered != (seat.rec.get("delivered_handovers") or {}))
            or (uwatch != (seat.rec.get("unowned_watch") or {}))
        )
        for key_name, val in (("handover_watch", watch), ("delivered_handovers", delivered), ("unowned_watch", uwatch)):
            if val:
                seat.rec[key_name] = val
            else:
                seat.rec.pop(key_name, None)
        if changed:
            self._save()
        for t, htoken in to_escalate_handovers:
            tid = str(t.get("id") or "")
            subject = f'task "{str(t.get("title") or "")[:80]}" ({tid[:8]})'
            sname = str(t.get("sprintName") or "").strip()
            where = f' in sprint "{sname}"' if sname else ""
            event = f"{seat.rec['agent']} ended a turn without claiming or noting handed-over task {tid[:8]}{where} (still todo)."
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.unclaimed_riley", "ts": now_ms(), "host": self.host, "task": tid})
            self._bg(b.escalate, "unclaimed-task", subject, event, f"unclaimed:{tid}:{htoken}")
        for t in to_escalate_unowned:
            tid = str(t.get("id") or "")
            title = str(t.get("title") or "(untitled)")[:80]
            sname = str(t.get("sprintName") or "").strip()
            status = str(t.get("status") or "todo")
            subject = f'task "{title}" ({tid[:8]})'
            sprint_label = f'active sprint "{sname}"' if sname else "an active sprint"
            event = f'Open {sprint_label} task "{title}" ({tid[:8]}) was left without an owner at {seat.rec["agent"]}\'s turn end.'
            detail = f'Sprint: "{sname}" (active). Status: {status}. Creator: {seat.rec["agent"]}. Create tasks with assigneeId or assign an owner with tasks.assign.' if sname else f'Status: {status}. Creator: {seat.rec["agent"]}. Create tasks with assigneeId or assign an owner with tasks.assign.'
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.unowned_riley", "ts": now_ms(), "host": self.host, "task": tid, **({"sprint": sname} if sname else {})})
            self._bg(b.escalate, "unowned-task", subject, event, f"unowned-task:{tid}", detail)
        return watch, delivered

    async def _reconcile_stop_only(self, seat, te, interrupted):
        """Run the shared turn-end check when sprint_driver is off so created unowned tasks are still judged at turn.ended."""
        b = seat.bridge
        try:
            await asyncio.sleep(0.2)
            if not b or not b.joined or seat.rec["state"] == "ended" or seat.rec.get("job") or self._unavailable(seat):
                return
            board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
            if board is not None and not b.paused:
                self._reconcile_turn_tasks(seat, b, board[0], board[1], interrupted, te)
        except Exception as e:
            self._fault(seat, "turn task reconcile", e)

    async def _drive_stop(self, seat, te, interrupted):
        """The sprint driver at one turn end (Closing-plan.md section 40 step 4, task 1b3339ff): hand the seat its next task, remind it once, then tell the
        lead. The decision is taskwatch.decide_stop; this asks DevFlow for the board, sends at most one message and records where it got to."""
        b = seat.bridge
        try:
            await asyncio.sleep(1.0)                           # let the reply watch and the evidence notice go first: one message per stop
            if not b or not b.joined or seat.rec["state"] == "ended" or seat.rec.get("job") or not self._routed(seat) or self._unavailable(seat):
                return
            work_turn = bool((te.work or te.touched) and not interrupted and not te.waiting)
            if work_turn:
                if seat.rec.pop("drive", None) is not None:
                    self._save()                               # real progress: the cycle starts over
            if not work_turn and now_ms() - getattr(seat, "last_push_ms", 0) < 3000:
                return                                         # something else was just sent at this stop
            board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
            if board is None:
                return                                         # DevFlow could not be asked: never guess
            if b.paused:
                return                                         # a channel paused on purpose is left alone: no hand-over, no reminder, no report
            tasks, sprints, phases = board
            self._empty_board_check(seat, tasks, sprints)
            if not work_turn:
                await self._escalate_unresolved_waits(seat, tasks, sprints)
            watch, delivered = self._reconcile_turn_tasks(seat, b, tasks, sprints, interrupted, te)
            if work_turn and now_ms() - getattr(seat, "last_push_ms", 0) < 3000:
                return                                         # honour last_push_ms guard after housekeeping so we never double-send
            me = b.participant_id
            active_sprints = {
                s.get("id") for s in sprints
                if (s.get("status") == "active" and not s.get("backlog")) or taskwatch.is_driven_backlog(s)
            }
            driven_sprints = {
                s.get("id") for s in sprints
                if ((s.get("status") == "active" and not s.get("backlog")) or taskwatch.is_driven_backlog(s))
                and (s.get("drive") or {}).get("on") is True and not s.get("driveUndoneAt")
            }
            mine = [
                taskwatch.with_sprint_name(t, sprints) for t in tasks
                if t.get("assigneeId") == me and t.get("status") == "in_progress"
                and t.get("sprintId") in active_sprints
                and not taskwatch.blocked_on(t, structured_only=(t.get("sprintId") in driven_sprints))
            ]
            handed_ids = taskwatch.handed_task_ids(tasks, watch, delivered)
            nxt = taskwatch.pick_next(tasks, sprints, phases, me, exclude_ids=handed_ids)
            nxt = taskwatch.with_sprint_name(nxt, sprints) if nxt is not None else None
            # On a working turn where the seat has no unblocked in_progress card left (SG-1-PSS7M-0175),
            # pass clean TurnEvidence to decide_stop so it hands over `nxt` instead of returning (None, None).
            # When `mine` is non-empty, decide_stop still returns (None, None) because the seat already holds work.
            stop_te = taskwatch.TurnEvidence() if work_turn else te
            drive, action = taskwatch.decide_stop(seat.rec.get("drive"), stop_te, interrupted, mine, nxt, now_ms(), seat.rec.get("pending_card_at"), seat.rec["agent"])
            if drive != seat.rec.get("drive"):
                if drive is None:
                    seat.rec.pop("drive", None)
                else:
                    seat.rec["drive"] = drive
                self._save()                                   # recorded before it is sent: a restart in between cannot send it twice
            if not action:
                self._surface_idle_waits(seat, tasks, sprints)
                return
            kind, text, task = action
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.driver_" + kind, "ts": now_ms(), "host": self.host, "task": task.get("id")})
            if kind == "lead":
                lead = (seat.rec.get("bridge") or {}).get("team_lead")
                if lead:
                    self._bg(b.post, f"@{lead} {text}")
            else:
                self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False, "text": text})
        except Exception as e:
            self._fault(seat, "sprint driver", e)

    def _surface_idle_waits(self, seat, tasks, sprints):
        """When an idle seat has no unblocked cards of its own, hand over ONE open sprint card waiting on it per turn end
        (SG-1-N425U-0119), tracking handed (task_id, sig) pairs so one unchanged card at the top never blocks the rest of the queue."""
        b = seat.bridge
        agent = seat.rec.get("agent")
        if not b or not agent or not self._routed(seat) or self._unavailable(seat) or self._bg_active(seat):
            return False
        waiting = taskwatch.waiting_on_me(tasks, sprints, agent, my_participant_id=b.participant_id)
        if not waiting:
            changed = seat.rec.pop("last_wait_handover", None) is not None
            changed = (seat.rec.pop("wait_handovers", None) is not None) or changed
            if changed:
                self._save()
            return False
        current_ids = {str(t.get("id") or "") for t, _ in waiting}
        raw_handed = seat.rec.get("wait_handovers")
        handed = dict(raw_handed) if isinstance(raw_handed, dict) else {}
        legacy = seat.rec.get("last_wait_handover")
        if isinstance(legacy, str) and "|" in legacy:
            handed.setdefault(legacy.split("|", 1)[0], legacy)
        pruned = {k: v for k, v in handed.items() if k in current_ids}
        picked = None
        for task, why in waiting:
            tid = str(task.get("id") or "")
            sig = f"{tid}|{hashlib.sha1(why.encode('utf-8', 'replace')).hexdigest()[:10]}"
            if pruned.get(tid) == sig:
                continue
            picked = (task, why, tid, sig)
            break
        if picked is None:
            dirty = (pruned != raw_handed) or ("last_wait_handover" in seat.rec)
            if dirty:
                if pruned:
                    seat.rec["wait_handovers"] = pruned
                else:
                    seat.rec.pop("wait_handovers", None)
                seat.rec.pop("last_wait_handover", None)
                self._save()
            return False
        task, why, tid, sig = picked
        pruned[tid] = sig
        seat.rec["wait_handovers"] = pruned
        seat.rec.pop("last_wait_handover", None)
        self._save()
        text = taskwatch.idle_waits_text(agent, [(task, why)])
        self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False, "text": text})
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.idle_waits_surfaced", "ts": now_ms(), "host": self.host,
                      "tasks": [tid]})
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None                                        # a caller outside the event loop (a test): the notice went out, no receipt is written
        if loop is not None:
            loop.create_task(self._wait_receipt(seat, task, agent, "idle_surface", True, None, b.channel_id))
        return True

    @staticmethod
    def _blocking_task_is_open(mark, tasks):
        """SG-1-PSS7M-0267: True when waitingOn.taskId names a task in `tasks` that is still open (not done/cancelled)."""
        if not isinstance(mark, dict):
            return False
        refs = {str(mark.get(k) or "").strip().casefold() for k in ("taskId", "taskCode") if str(mark.get(k) or "").strip()}
        if not refs:
            return False
        for other in (tasks or ()):
            if not isinstance(other, dict):
                continue
            keys = {str(other.get(k) or "").strip().casefold() for k in ("id", "code") if str(other.get(k) or "").strip()}
            if refs & keys:
                return other.get("status") not in ("done", "cancelled")
        return False

    async def _escalate_unresolved_waits(self, seat, tasks, sprints):
        """SG-1-SSZXN-0053: Any open active-sprint card whose structured waitingOn resolves to no real person
        (targetKind == 'unresolved', or a name that matches nobody in the channel or cross-channel directory)
        must reach the Team Lead once per 24h (recorded in notices.json), never be skipped in silence by Drive."""
        b = seat.bridge
        lead = (seat.rec.get("bridge") or {}).get("team_lead")
        if not b or not b.joined or not lead:
            return []
        active_sprints = {s.get("id") for s in (sprints or []) if s.get("status") == "active" and not s.get("backlog")}
        escalated = []
        loop = asyncio.get_running_loop()
        for t in (tasks or []):
            if t.get("status") in ("done", "cancelled") or t.get("sprintId") not in active_sprints:
                continue
            mark = t.get("waitingOn")
            if not isinstance(mark, dict):
                continue
            who = str(mark.get("who") or "").strip()
            why = str(mark.get("why") or "").strip()
            tid = str(t.get("id") or "")
            if not tid or not who:
                continue
            if self._blocking_task_is_open(mark, tasks):
                continue
            targets = taskwatch.resolve_wait_targets(who)
            if targets.kind == "owner":
                continue
            unresolved = str(mark.get("targetKind") or "").strip().lower() == "unresolved"
            if not unresolved:
                if targets.kind != "names":
                    unresolved = True
                else:
                    found, mine = await loop.run_in_executor(None, self._wait_target_in_channel, b, list(targets.names))
                    if found is None and not mine:
                        outside = taskwatch.wait_outside_address(who)
                        if not outside:
                            unresolved = True
                        elif hasattr(b, "find_targets"):
                            name_part, _, ch_part = outside.partition(" in ")
                            matches, _ = await loop.run_in_executor(None, lambda n=name_part, c=ch_part or None: b.find_targets(n, channel=c))
                            if not matches:
                                unresolved = True
                        else:
                            unresolved = True
            if not unresolved:
                continue
            wait_key = f"unresolved_wait:{tid}:{hashlib.sha1(f'{who}|{why}'.encode('utf-8', 'replace')).hexdigest()[:10]}"
            if not self._notice_due(wait_key, taskwatch.WAIT_NOTE_COOLDOWN_MS):
                continue
            owner_name = str(t.get("assigneeName") or t.get("assigneeId") or "An owner")
            text = taskwatch.wait_lead_text(lead, owner_name, t, who, why or "unresolved blocker")
            try:
                res = await loop.run_in_executor(None, lambda msg=text: b.post(msg, client_metadata={"kind": "devflow.wait-notice"}))
            except Exception as e:
                res = {"success": False, "error": repr(e)}
            ok = isinstance(res, dict) and res.get("success") is True
            err = None if ok else str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
            await self._wait_receipt(seat, t, lead, "lead_fallback", ok, err, b.channel_id)
            escalated.append(tid)
        return escalated

    def _empty_board_check(self, seat, tasks, sprints):
        """P2 (2d455304): this seat is idle at a turn end and the channel's board has no sprint work. When every seat the manager holds in the channel is idle too, say
        so to DevFlow with the seat's name. DevFlow knows the channel's team and goal and decides (the lead is asked once; the lead's next end of turn with
        the board still empty goes to Riley Voice). The report is an event, not a poll: it rides the turn end the driver already looks at."""
        b = seat.bridge
        if self._bg_active(seat):
            return                                              # a running background command: the seat is working, not idle
        if not taskwatch.board_empty(tasks, sprints):
            seat.rec.pop("empty_reported", None)               # work is on the board again: the next empty spell may be reported
            return
        mine = [s for s in self.seats.values() if s.bridge and s.bridge.channel_id == b.channel_id and s.rec["state"] != "ended"]
        if any(s.rec["state"] != "idle" for s in mine if s.id != seat.id):
            return
        # One report per end of turn on an empty board (DevFlow says each thing once): the first asks the lead, the lead's NEXT end of turn with the board still
        # empty is what tells DevFlow the ask did not work (dropped the 60-minute timer for Phase 29: the escalation is an event).
        self._bg(b.empty_board, True, seat.rec["agent"])

    # ---- the idle watch: one timer per idle episode, armed by the turn end and cancelled by the next turn (no polling) -------------------------------
    def _cancel_idle(self, seat):
        t = getattr(seat, "idle_task", None)
        seat.idle_ep = getattr(seat, "idle_ep", 0) + 1       # entries in the lead's crossing list for the old episode no longer count
        if t is not None and not t.done():
            t.cancel()
        seat.idle_task = None

    def _arm_idle(self, seat, te, interrupted):
        """A turn ended on a seat the driver watches. A person who steered it, or a seat that set a background wake or monitor, is not idle in this sense."""
        self._cancel_idle(seat)
        if interrupted or te.waiting or self._bg_active(seat) or seat.rec.get("job"):
            return
        seat.idle_task = asyncio.get_running_loop().create_task(self._idle_episode(seat, seat.idle_ep))

    def _seed_idle(self, seat, state=None):
        """The idle watch is armed by a turn end, so a seat that comes up idle with no turn behind it (a start or a restart that resumes, an adopted seat) never had one: Dixon sat idle for two hours on a task that was already in progress and nobody was told (15 Nov). The same one-shot
        episode is armed for it, once: it asks the board when it fires, so a task assigned in the meantime counts, and a new turn cancels it as usual."""
        if not seat.rec.get("sprint_driver") or (state or seat.rec["state"]) != "idle" or seat.rec.get("job") or seat.rec.get("service") or seat.rec.get("observe"):
            return                                           # `state` is the event's own: the watchers run before the record's state is updated
        t = getattr(seat, "idle_task", None)
        if t is not None and not t.done():
            return
        self._arm_idle(seat, taskwatch.TurnEvidence(), False)

    def _watch_idle_seed(self, seat, ev):
        if ev["kind"] == "seat.state" and ev.get("state") == "idle" and not getattr(seat, "idle_seeded", False):
            seat.idle_seeded = True                          # the first idle after the seat came up; later idles follow turn ends, which arm the watch themselves
            self._seed_idle(seat, "idle")

    def _idle_live(self, seat, ep):
        return seat.rec["state"] == "idle" and getattr(seat, "idle_ep", None) == ep

    async def _idle_in_progress(self, seat):
        b = seat.bridge
        if not b or not b.joined or not self._routed(seat) or self._unavailable(seat) or taskwatch.card_waiting(seat.rec.get("pending_card_at"), now_ms()):
            return None
        board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
        if board is None:
            return None                                       # DevFlow could not be asked: never guess
        if b.paused:
            return None                                       # a paused channel gets no idle reminder
        active = {
            x.get("id") for x in board[1]
            if (x.get("status") == "active" and not x.get("backlog")) or taskwatch.is_driven_backlog(x)
        }
        driven_backlogs = {x.get("id") for x in board[1] if taskwatch.is_driven_backlog(x)}
        driven = {
            x.get("id") for x in board[1]
            if ((x.get("status") == "active" and not x.get("backlog")) or taskwatch.is_driven_backlog(x))
            and (x.get("drive") or {}).get("on") is True and not x.get("driveUndoneAt")
        }
        def _idle_sort_key(t):
            raw_upd = str(t.get("updatedAt") or "")
            try:
                upd_ms = int(datetime.datetime.fromisoformat(raw_upd.replace("Z", "+00:00")).timestamp() * 1000) if raw_upd else 0
            except ValueError:
                upd_ms = 0
            return (
                1 if t.get("sprintId") in driven_backlogs else 0,
                0 if t.get("sprintId") in driven else 1,
                taskwatch.PRIORITY_RANK.get(str(t.get("priority") or "normal").lower(), 2),
                -upd_ms,
                str(t.get("id") or ""),
            )
        mine = [
            t for t in board[0]
            if t.get("assigneeId") == b.participant_id and t.get("status") == "in_progress"
            and t.get("sprintId") in active and not taskwatch.blocked_on(t, structured_only=(t.get("sprintId") in driven))
            and not (t.get("sprintId") in driven_backlogs and not taskwatch.parse_task_lines(t)[0])
        ]   # a task that names its blocker is waiting, not idle; active sprints and explicitly driven backlogs count
        if mine:
            mine.sort(key=_idle_sort_key)
            return taskwatch.with_sprint_name(mine[0], board[1])
        # A task DevFlow said was handed to this seat and that is STILL todo and still its own, in an active sprint that is not the backlog: assigned and not started.
        # Only the tasks named by the assigned-task event count, so a seat's queue of later todo tasks is never nagged about.
        assigned_todos = [
            t for t in board[0]
            if (t.get("id") in (seat.rec.get("assigned_todo") or {}) and t.get("assigneeId") == b.participant_id and t.get("status") == "todo"
                and t.get("sprintId") in active and not taskwatch.blocked_on(t, structured_only=(t.get("sprintId") in driven)))
        ]
        if assigned_todos:
            assigned_todos.sort(key=_idle_sort_key)
            return taskwatch.with_sprint_name(assigned_todos[0], board[1])
        return None

    async def _idle_episode(self, seat, ep):
        """30 minutes idle with an in-progress task: one reminder built from the task. 60 minutes: one note to the Team Lead, or ONE combined note when
        three or more owners crossed 30 minutes within 10 minutes of each other. Once per episode."""
        try:
            await asyncio.sleep(self.idle_remind_s)
            if not self._idle_live(seat, ep):
                return
            task = await self._idle_in_progress(seat)
            if task is None:
                if self._idle_live(seat, ep) and seat.bridge and seat.bridge.joined and not seat.bridge.paused:
                    board = await asyncio.get_running_loop().run_in_executor(None, seat.bridge.my_board)
                    if board is not None and self._idle_live(seat, ep):
                        self._surface_idle_waits(seat, board[0], board[1])
                return
            if not self._idle_live(seat, ep):
                return
            minutes = max(1, round(self.idle_remind_s / 60))
            task_stamp = (task.get("id"), str(task.get("updatedAt") or ""))
            already_reminded = getattr(seat, "idle_reminder_task", None) == task_stamp
            lead = (seat.rec.get("bridge") or {}).get("team_lead")
            entry = {"seat": seat, "ep": ep, "ts": now_ms(), "agent": seat.rec["agent"], "task_title": task.get("title"), "task": task, "noted": False}
            crossings = self.idle_crossings.setdefault(lead or "", [])
            crossings[:] = [c for c in crossings if now_ms() - c["ts"] < 3 * 3600 * 1000 and self._idle_live(c["seat"], c["ep"])] + [entry]
            if not already_reminded:
                seat.idle_reminder_sent = True
                seat.idle_reminder_task = task_stamp
                self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False,
                                  "text": taskwatch.idle_text(task, minutes)})
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.idle_reminder", "ts": now_ms(), "host": self.host, "task": task.get("id"), "minutes": minutes})
            await asyncio.sleep(max(0, self.idle_lead_s - self.idle_remind_s))
            if not self._idle_live(seat, ep) or not lead or entry["noted"]:
                return
            if await self._idle_in_progress(seat) is None or not self._idle_live(seat, ep):
                return
            group = [c for c in crossings if abs(c["ts"] - entry["ts"]) <= self.idle_group_s * 1000 and self._idle_live(c["seat"], c["ep"])]
            total = max(1, round(self.idle_lead_s / 60))
            if len(group) >= taskwatch.IDLE_GROUP_MIN:
                if any(c["noted"] for c in group):
                    entry["noted"] = True                     # the combined note already went out for this cluster
                    return
                for c in group:
                    c["noted"] = True
                text = taskwatch.idle_group_text(group, round(self.idle_remind_s / 60))
            else:
                entry["noted"] = True
                text = taskwatch.idle_lead_text(seat.rec["agent"], task, total)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.idle_lead", "ts": now_ms(), "host": self.host, "task": task.get("id"),
                          "combined": len(group) if len(group) >= taskwatch.IDLE_GROUP_MIN else 1})
            self._bg(seat.bridge.post, f"@{lead} {text}")
        except asyncio.CancelledError:
            raise
        except Exception as e:
            self._fault(seat, "idle watch", e)

    async def _task_evidence_notice(self, seat, te):
        b = seat.bridge
        loop = asyncio.get_running_loop()
        tasks = await loop.run_in_executor(None, b.my_open_tasks)
        if tasks is None or seat.rec["state"] == "ended":
            return
        owners = None
        board_tasks = None
        if not tasks:
            if getattr(te, "files", None):
                owners = taskwatch.read_release_owners(self.dir)
            if callable(getattr(b, "channel_tasks", None)) and (owners or getattr(te, "started_ms", None) is not None):
                board_tasks = await loop.run_in_executor(None, b.channel_tasks)
        notices = seat.rec.setdefault("notices", {})
        verdict = taskwatch.decide_turn(
            te, tasks, notices, now_ms(),
            owners=owners, board_tasks=board_tasks, cwd=seat.rec.get("cwd"),
            participant_id=getattr(b, "participant_id", None),
            agent_name=seat.rec.get("agent"),
        )
        if not verdict:
            return
        self._save()
        kind, text = verdict
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task." + kind, "ts": now_ms(), "host": self.host, "tasks": [t["id"] for t in tasks]})
        if self._routed(seat) and not self._unavailable(seat):
            self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False, "text": text})
        lead = (seat.rec.get("bridge") or {}).get("team_lead")
        if kind == "no_task" and lead and "with no task claimed" in text:
            self._bg(b.post, f"@{lead} {seat.rec['agent']} {te.facts()} with no task claimed. Nothing was changed.")

    def _show_files(self, seat, text, channel_id=None, loop=None):
        """N7: the reply with each local file it links turned into an artifact link (artlinks.transform). Runs where the post runs, off the event loop, and
        never raises: a failure leaves the text as the agent wrote it."""
        try:
            cwd = seat.rec.get("cwd") or ""
            # A seat in a private view writes into its folder as the SEAT sees it; this process sees the same folder at the share's own path, the
            # parent of the inbox folder (N9, 13 Nov 2026: the file was written there and looked for under the project path, where it does not exist).
            inbox = (seat.rec.get("inbox_dir") or "").rstrip(os.sep)
            mount = os.path.dirname(inbox) if inbox else None
            folders = [f for f in (cwd, cwd.split(os.sep + "Team" + os.sep)[0] if os.sep + "Team" + os.sep in cwd else None, mount) if f and os.path.isdir(f)]
            folders = list(dict.fromkeys(folders))
            aliases = [(cwd, mount)] if mount and cwd and os.path.isdir(mount) else []        # an absolute path the seat wrote under its project path lives under the mount
            b = seat.bridge
            if not folders or b is None or not b.joined or "](" not in text:
                return text
            new, results = artlinks.transform(text, folders, lambda title, name, data, src: b.publish_artifact(title, name, data, src, channel_id), aliases=aliases)
            if results and loop is not None:               # this runs in a worker thread: the event goes out on the loop
                loop.call_soon_threadsafe(self.publish, {"event_id": ulid(), "seat_id": seat.id, "kind": "artifact.links", "ts": now_ms(), "host": self.host,
                                                         "published": [r["id"] for r in results if r["ok"]], "refused": [{"target": r["target"], "why": r["why"]} for r in results if not r["ok"]]})
            return new
        except Exception as e:
            print(f"agentd: artifact links failed: {e!r}", file=sys.stderr, flush=True)
            return text

    def _watch_reply(self, seat, ev):
        """A message that expects a reply, a turn that ends, and nothing posted: tell the agent once, and count it."""
        t, kind = seat.turn, ev["kind"]
        loop = asyncio.get_running_loop()
        if kind == "message.seen":
            origins = getattr(seat, "pending_channel_origins", {})
            if ev["id"] in origins:
                channel, who = origins.pop(ev["id"])
                t.setdefault("seen_channels", set()).add(channel)
                if who:
                    t.setdefault("seen_sender_channels", {}).setdefault(who.casefold(), set()).add(channel)
                    t.setdefault("seen_sender_names", {})[who.casefold()] = who
            resumed = getattr(seat, "resume_replies", {}).pop(ev.get("id"), [])
            deferred = seat.rec.get("deferred_reply")
            if deferred and deferred["resume_id"] == ev.get("id"):
                resumed = deferred["items"]
            if resumed:
                t["deferred_resume_id"] = ev["id"]
                for item in resumed:
                    if not any(mid == item["id"] for mid, _ in t["expects"]):
                        t["expects"].append((item["id"], item["who"]))
                    if item.get("timestamp"):
                        t.setdefault("timestamps", {})[item["id"]] = item["timestamp"]
                    if item.get("channel"):
                        t.setdefault("channels", {})[item["id"]] = item["channel"]
            rem = getattr(seat, "reminded", None)
            if rem and ev.get("id") == rem["id"]:
                rem["seen"] = True                      # the seat has the reminder: the turn that ends next is its answer to it
                t["reminder"] = dict(rem)
            who = getattr(seat, "pending_replies", {}).pop(ev.get("id"), None)
            if who is not None:
                t["expects"].append((ev["id"], who))
                stamp = getattr(seat, "pending_reply_times", {}).pop(ev["id"], None)
                if stamp:
                    t.setdefault("timestamps", {})[ev["id"]] = stamp
                back = getattr(seat, "reply_channel", {}).pop(ev["id"], None)
                if back:
                    t.setdefault("channels", {})[ev["id"]] = back
                participant = getattr(seat, "pending_reply_participants", {}).pop(ev["id"], None)
                if participant:
                    t.setdefault("participants", {})[ev["id"]] = participant
                if ev["id"] in getattr(seat, "pending_no_reply_ok", set()):
                    seat.pending_no_reply_ok.discard(ev["id"])
                    t.setdefault("no_reply_ok", set()).add(ev["id"])
        elif kind == "turn.started":
            self._restore_closing_owed(seat, t)
            seat._drive_stop_blocks = 0
            t["silent"] = False  # a trailing NO_REPLY arriving between turns must never pre-poison the new turn
            if not self._unavailable(seat):
                t.pop("provider_blocked", None)  # an earlier idle outage is not a failure of this healthy turn
        elif kind == "tool.call":
            seat._drive_stop_blocks = 0
            t["answer"] = None                          # work after an answer: a later bare NO_REPLY is no longer "nothing to add" to it
            t["tool_since_text"] = True                 # the last text came before this work: it is narration, not what the seat ended on (stop-point delivery)
            t["silent"] = False                         # a mid-turn NO_REPLY before more tool work is not the turn's closing silence (3 Dec 2026)
            name, summ = str(ev.get("name") or ""), str(ev.get("input_summary") or "")
            if is_post_call(name, summ):
                self._note_post(seat, t, ev.get("id"), name, summ)
        elif kind == "tool.result":
            p = t.get("posts", {}).get(ev.get("id"))
            if p is not None:
                # Only a call that really posted counts (14 Nov 2026): a grep or --help that names the helper, a failed call, a refused reply tool, and a
                # "choices" answer (two agents of one name: nothing was sent) are not replies.
                p["ok"] = post_succeeded(p["name"], ev)
                t["posted"] = any(q["ok"] is True for q in t["posts"].values()) or bool(t.get("card"))
        elif kind == "text":
            raw_text = str(ev.get("text") or "").strip()
            lines = [x.strip() for x in raw_text.splitlines() if x.strip()]
            parsed_replies = _extract_reply_to_blocks(raw_text)
            if parsed_replies:
                # Multi-block Reply-To responses may end with a per-message NO_REPLY block (1 Dec 2026: Engineering Riley lost
                # real @Owner answers because lines[-1] == "NO_REPLY" skipped _extract_reply_to_blocks and marked the whole turn silent).
                real_replies = []
                for tid, body in parsed_replies:
                    if body.strip() == "NO_REPLY":
                        t.setdefault("no_reply_ok", set()).add(tid)
                    else:
                        real_replies.append((tid, body))
                if real_replies:
                    clean_text = "\n\n".join(f"Reply-To: {tid}\n{body}" for tid, body in real_replies)
                    t["last_text"] = clean_text
                    t["tool_since_text"] = False
                    t["silent"] = False
                    bucket = t.setdefault("explicit_replies", [])
                    for entry in real_replies:
                        if entry not in bucket:
                            bucket.append(entry)
                    answer_body = real_replies[-1][1]
                    t["answer"] = clean_text if re.match(r"@[A-Za-z0-9_-]+", answer_body) and len(answer_body.split()) >= 4 else None
                else:
                    t["silent"] = True
            elif lines and lines[-1] == "NO_REPLY":
                answer = addressed_answer(ev.get("text"))
                if answer:
                    t["last_text"] = answer       # a real answer to someone with a stray NO_REPLY line after it: post the answer, not the silence (14 Nov, 3 lost replies)
                    t["answer"] = answer
                elif t.get("answer") and lines == ["NO_REPLY"]:
                    # A bare NO_REPLY straight after an addressed answer, with no work in between, is the seat declining a Stop-hook "continue"
                    # (a /goal that is not met yet): the answer before it still stands. Jack lost two answers this way on 13 Nov.
                    t["last_text"] = t["answer"]
                else:
                    t["silent"] = True
            elif lines:
                t["last_text"] = raw_text   # the turn's closing words: what the manager posts when it posts the reply
                t["tool_since_text"] = False
                t["silent"] = False                       # newer non-NO_REPLY text supersedes any earlier NO_REPLY in the turn (20 Nov 2026: trailing NO_REPLY silently dropped owner update)
                t["answer"] = t["last_text"] if re.match(r"@[A-Za-z0-9_-]+", t["last_text"]) and len(t["last_text"].split()) >= 4 else None
        elif kind == "stop.continued":
            # A stop attempt the Stop hook turned down. What the seat wrote just before it is delivered NOW, whatever its wording. Words that came before
            # more work (tool calls) are narration, not what the seat stopped on, and wait for the turn's end as before.
            if not t.get("tool_since_text") and t.get("last_text"):
                asked = len(t["expects"])
                if self._deliver_closing(seat, t, loop, False) or len(t["expects"]) != asked:       # posted, or handed back through a thread
                    t["last_text"], t["answer"], t["delivered"] = None, None, True
        elif kind == "seat.unavailable":
            t["provider_blocked"] = dict(ev)  # retain the causal failure even if availability returns during the history read
        elif kind == "turn.ended":
            seat.turn = new_turn()  # detach the finished turn before a history read yields to the next one
            self._restore_closing_owed(seat, t)
            rem = t.get("reminder") or {}
            if seat.bridge and seat.bridge.joined and (t["expects"] or rem.get("items")):
                previous = getattr(seat, "reply_finish", None)
                async def finish():
                    if previous:
                        await previous
                    try:
                        items = [(i, who, t.get("channels", {}).get(i), t.get("timestamps", {}).get(i)) for i, who in t["expects"]]
                        items += [(i, who, ch, rem.get("timestamps", {}).get(i)) for i, who, ch in rem.get("items", [])]
                        done = await loop.run_in_executor(None, seat.bridge.answered_messages, items)
                        if done:
                            unconf = getattr(seat, "unconfirmed", None)
                            if unconf is not None:
                                for mid in done:
                                    unconf.pop(mid, None)
                            t["posts"]["stored"] = {"name": "stored message", "scope": done, "ok": True}
                            t["posted"] = t["posted"] or any(i in done for i, _ in t["expects"])
                            if rem and (getattr(seat, "reminded", None) or {}).get("id") == rem["id"]:
                                seat.reminded["items"] = [item for item in rem["items"] if item[0] not in done]
                            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.confirmed", "ts": now_ms(), "host": self.host, "ids": sorted(done)})
                    except (TimeoutError, urllib.error.URLError) as e:
                        # DevFlow can be slow or unavailable while the transcript is healthy.
                        print(f"agentd: reply history unavailable for seat {seat.id}: {e!r}", file=sys.stderr, flush=True)
                    except Exception as e:
                        self._fault(seat, "reply history check", e)
                    self._finish_reply_turn(seat, t, ev)
                seat.reply_finish = loop.create_task(finish())
            else:
                self._finish_reply_turn(seat, t, ev)

    def _restore_closing_owed(self, seat, t):
        items = seat.rec.get("closing_owed") or {}
        restored = t.setdefault("restored_closing", set())
        inflight = getattr(self, "_closing_inflight", set())
        for mid, item in items.items():
            if (seat.id, mid) in inflight or mid in restored or any(i == mid for i, _ in t["expects"]):
                continue
            t["expects"].append((mid, item["who"]))
            restored.add(mid)
            t.setdefault("channels", {})[mid] = item["channel"]
            if item.get("timestamp"):
                t.setdefault("timestamps", {})[mid] = item["timestamp"]
            if item.get("participant"):
                t.setdefault("participants", {})[mid] = item["participant"]
            if item.get("thread"):
                seat.thread_of[mid] = item["thread"]

    @staticmethod
    def _closing_obligation(seat, t, mid, who):
        return {"who": who, "channel": t.get("channels", {}).get(mid) or (seat.bridge.channel_id if seat.bridge else None),
                "timestamp": t.get("timestamps", {}).get(mid), "thread": seat.thread_of.get(mid),
                "participant": t.get("participants", {}).get(mid)}

    def _save_closing_owed(self, seat, t):
        old = seat.rec.get("closing_owed") or {}
        held = t.get("held_closing", set()) | old.keys()
        if not held:
            return
        items = dict(old)
        owed = dict(self._owed(t))
        for mid, who in t["expects"]:
            if mid not in held:
                continue
            if mid not in owed:
                items.pop(mid, None)
                seat.thread_of.pop(mid, None)
            elif mid not in old:
                items[mid] = self._closing_obligation(seat, t, mid, who)
        if items != old:
            if items:
                seat.rec["closing_owed"] = items
            else:
                seat.rec.pop("closing_owed", None)
            self._save()
        added = [mid for mid in items if mid not in old]
        if added:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.routing_held",
                          "ts": now_ms(), "host": self.host, "ids": added})
            self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False,
                              "kind": "system", "expects_reply": False,
                              "text": "NOT DELIVERED — your closing reply was NOT sent to the channel because multiple messages need separate replies (Closing reply held for "
                              + ", ".join(f"{items[i]['who']} in {items[i]['channel']} (message {i})" for i in added)
                              + "). The recipient did NOT see your answer. Do NOT reply NO_REPLY if you want your answer sent: "
                              "re-send it now with Reply-To: followed by the full message ID on line 1 (multiple Reply-To: blocks are supported in one turn). "
                              "Include files only for that recipient."})

    def _finish_reply_turn(self, seat, t, ev):
        interrupted = ev.get("interrupted")
        posted = self._deliver_closing(seat, t, asyncio.get_running_loop(), interrupted)
        self._save_closing_owed(seat, t)
        down = t.get("provider_blocked")
        if down and not posted and not t["silent"] and not interrupted:
            done = {mid for post in t.get("posts", {}).values() if post.get("ok") is True for mid in post.get("scope", [])}
            items = [{"id": mid, "who": who, "channel": t.get("channels", {}).get(mid), "timestamp": t.get("timestamps", {}).get(mid)}
                     for mid, who in self._owed(t) if mid not in (seat.rec.get("closing_owed") or {})]
            rem = t.get("reminder") or {}
            items += [{"id": mid, "who": who, "channel": ch, "timestamp": rem.get("timestamps", {}).get(mid)} for mid, who, ch in rem.get("items", []) if mid not in done]
            if items:
                old = seat.rec.get("deferred_reply") or {}
                merged = {item["id"]: dict(item) for item in old.get("items", []) + items if item["id"] not in done}
                rid = old.get("resume_id")
                if not rid or rid == t.get("deferred_resume_id"):
                    rid = ulid()
                seat.rec["deferred_reply"] = {"resume_id": rid, "items": list(merged.values()), "blocked": dict(down), "at": now_ms()}
                if rem and (getattr(seat, "reminded", None) or {}).get("id") == rem.get("id"):
                    seat.reminded = None
                self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.deferred", "ts": now_ms(), "host": self.host,
                              "ids": list(merged), "reason": down.get("reason")})
                self._flush_hold(seat)
                return
        deferred = seat.rec.get("deferred_reply")
        if deferred and deferred["resume_id"] == t.get("deferred_resume_id"):
            seat.rec.pop("deferred_reply", None)
            self._save()
        self._check_reminder_outcome(seat, t, posted, interrupted)
        owed = [item for item in self._owed(t) if item[0] not in (seat.rec.get("closing_owed") or {})]
        if t["silent"] and not posted and owed:
            no_reply_ok = t.get("no_reply_ok") or set()
            owed = [item for item in owed if item[0] not in no_reply_ok]
        if not posted and owed and not interrupted:
            seat.rec["missed_replies"] = seat.rec.get("missed_replies", 0) + 1
            ids = [i for i, _ in owed]
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.missing", "ts": now_ms(), "host": self.host, "ids": ids})
            if self._routed(seat) and not self._unavailable(seat) and not seat.rec.get("manager_posts"):
                # not to a seat that cannot run (the reminder would only fail again), and not to one whose answer the manager posts itself:
                # it has no tool to reply with, and the reminder would cost a second turn on every message
                rid = ulid()
                seat.reminded = {"id": rid, "seen": False, "timestamps": dict(t.get("timestamps", {})), "items": [(i, who, t.get("channels", {}).get(i)) for i, who in owed]}
                self._push(seat, {"id": rid, "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system",
                                  "expects_reply": False,
                                  "text": f"You ended your turn without replying to {owed[0][1]}. Post your answer, or tell the sender why you cannot provide it."})
            else:
                # No reminder can follow, so this IS the outcome: the turn ended with nothing to post and nothing posted.
                cause = ("the seat ended with NO_REPLY while an answer was expected" if t["silent"] else
                         "the seat ended its turn with no closing words to post, and posted nothing itself")
                self._alert_unacknowledged(seat, [(i, who, t.get("channels", {}).get(i)) for i, who in owed], cause)

    @staticmethod
    def _owed(t):
        """The messages of this turn that still have no answer: every expected reply, less those a successful post of the seat's own was aimed at."""
        done = set()
        for p in t.get("posts", {}).values():
            if p["ok"] is True:
                done |= p["scope"]
        return [x for x in t["expects"] if x[0] not in done]

    @staticmethod
    def _answered_senders(t):
        """Lower-cased names of the people whose message of this turn a successful post of the seat's own has already answered."""
        done = set()
        for p in t.get("posts", {}).values():
            if p["ok"] is True:
                done |= p["scope"]
        return {str(who).casefold() for mid, who in t["expects"] if mid in done}

    def _note_post(self, seat, t, call_id, name, summ):
        """The seat posted a reply itself (helper or reply tool). It answers the messages it is aimed at that the seat had already seen, in the channel it was
        sent to: not every message of the turn (a note to one agent is no answer to another, and none to a message that arrives after it)."""
        info = post_scope(summ)
        own = seat.bridge.channel_id if seat.bridge else None
        scope = set()
        for i, who in t["expects"]:
            if info["thread"] and seat.thread_of.get(i) == info["thread"]:
                scope.add(i)
                continue
            if not _same_channel(info["channel"] or own, t.get("channels", {}).get(i) or own):
                continue
            if info["names"] is None or who.lower() in info["names"] or (who.split() or [""])[0].lower() in info["names"]:
                scope.add(i)
        t.setdefault("posts", {})[call_id or f"call-{len(t.get('posts', {}))}"] = {"name": name, "scope": scope, "ok": None}

    def _check_reminder_outcome(self, seat, t, posted, interrupted):
        """Escalate once when the turn that read a required reply reminder still gives no answer."""
        rem = getattr(seat, "reminded", None)
        if not rem or not rem.get("seen") or interrupted:
            return
        seat.reminded = None
        if posted or t["posted"]:
            return
        self._alert_unacknowledged(seat, rem["items"], "the seat was reminded, and its next turn ended without an answer")

    def _alert_unacknowledged(self, seat, items, cause):
        """Record unanswered requests and route one agent-health alert per source channel."""
        bridge = seat.bridge
        if not DELIVERY_ALERT or not items or not bridge or not bridge.joined:
            return
        done = seat.__dict__.setdefault("alerted_ids", set())
        by_channel = {}
        for mid, sender, source in items:
            if mid in done:
                continue
            done.add(mid)
            by_channel.setdefault(source or bridge.channel_id, []).append((mid, sender))

        async def report(channel, messages):
            ids = [mid for mid, _ in messages]
            audit = {"event_id": ulid(), "seat_id": seat.id, "kind": "reply.alerted",
                     "ts": now_ms(), "host": self.host, "ids": ids, "channel_id": channel,
                     "seat_channel_id": bridge.channel_id, "senders": [sender for _, sender in messages], "cause": cause}
            if is_throwaway_channel(bridge.channel_name, bridge):
                self.publish(dict(audit, ok=True, to="none", skipped="test channel"))
                return
            key = hashlib.sha256(json.dumps([seat.id, channel, sorted(ids)]).encode()).hexdigest()
            agent = seat.rec["agent"]
            count = len(ids)
            event = f"{agent} has not answered {count} message{'s' if count != 1 else ''}."
            try:
                result = await asyncio.to_thread(bridge.escalate, "missing-reply", agent, event,
                                                 f"missing-reply:{key}", cause, channel)
            except Exception as exc:
                result = {"success": False, "error": str(exc)}
            self.publish(dict(audit, ok=result.get("success") is True, to=result.get("to"),
                              **{field: result[field] for field in ("skipped", "error") if field in result}))

        for channel, messages in by_channel.items():
            asyncio.ensure_future(report(channel, messages))

    def _post_foreign_closing(self, seat, bridge, channel, body, names, participants, loop, **identity):
        # The reply route comes from the accepted input. Before publishing files,
        # confirm its recipients still resolve uniquely inside that exact channel.
        targets = set(participants.values())
        if "](" in body:
            targets.clear()
            for name in names:
                matches, unknown = bridge.find_targets(name, channel)
                candidates = {m["participantId"] for m in (matches or []) if m.get("participantId") and m.get("channelId") == channel
                              and m.get("name", "").casefold() == name.casefold()}
                if unknown or len(candidates) != 1 or (participants.get(name) and participants[name] not in candidates):
                    return {"success": False, "error": f"Could not verify the closing reply destination for {name} in {channel}."}
                targets.update(candidates)
        target = next(iter(targets)) if len(names) == 1 and len(targets) == 1 else None
        return bridge.post_cross_channel(channel, self._show_files(seat, body, channel, loop), names,
                                         target_participant_id=target, **identity)

    def _remember_closing(self, seat, obligations):
        items = seat.rec.setdefault("closing_owed", {})
        items.update(obligations)
        self._save()

    def _publish_closing_receipt(self, seat, ids, **receipt):
        unconf = getattr(seat, "unconfirmed", None)
        if unconf is not None:
            for mid in (ids or ()):
                unconf.pop(mid, None)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.posted",
                      "ts": now_ms(), "host": self.host, "ids": ids, **receipt})

    @staticmethod
    def _closing_receipt(post, request_id, message_id):
        result = post()
        if not isinstance(result, dict) or result.get("success") is not True:
            time.sleep(2.0)
            result = post()
        if not isinstance(result, dict) or result.get("success") is not True:
            return result
        data = result.get("data") if isinstance(result.get("data"), dict) else result
        if data.get("messageId") != message_id or data.get("replyTo") != request_id:
            return {"success": False, "error": "DevFlow did not confirm the reply for this request"}
        return result

    def _queue_closing_reply(self, seat, t, mid, who, channel, text, loop):
        bridge = seat.bridge
        sender_identity = seat.rec.get("logical_session_id") or seat.id
        message_id = hashlib.sha256(json.dumps([sender_identity, channel, mid]).encode()).hexdigest()
        identity = {"message_id": message_id, "reply_to": mid}
        body = text if re.search(r"@" + re.escape(who) + r"(?![A-Za-z0-9_-])", text, re.I) else f"@{who} {text}"
        obligation = self._closing_obligation(seat, t, mid, who)
        self._remember_closing(seat, {mid: obligation})
        inflight = self.__dict__.setdefault("_closing_inflight", set())
        key = seat.id, mid
        inflight.add(key)
        post_state = t["posts"][("closing", mid)] = {"name": "closing reply", "scope": {mid}, "ok": None}

        def post():
            if channel == bridge.channel_id:
                return bridge.post(self._show_files(seat, body, None, loop), **identity)
            participants = {who: obligation["participant"]} if obligation.get("participant") else {}
            return self._post_foreign_closing(seat, bridge, channel, body, [who], participants, loop, **identity)

        def confirmed(_result):
            inflight.discard(key)
            current = self.seats.get(seat.id, seat)
            waiting = current.rec.get("closing_owed") or {}
            if mid in waiting:
                waiting.pop(mid)
                if not waiting:
                    current.rec.pop("closing_owed", None)
                self._save()
            post_state["ok"] = True
            t["posted"] = True
            self._publish_closing_receipt(seat, [mid], channel=channel, message_id=message_id)

        self._bg_reply(seat, [mid], self._closing_receipt, post, mid, message_id,
                       on_failure=lambda: inflight.discard(key), on_success=confirmed)

    def _post_verified_unprompted(self, seat, bridge, body, reply_to, own, loop):
        """Post an addressed wakeup/unprompted reply with a deterministic message_id, one retry on transient failure, and store confirmation."""
        sender_identity = seat.rec.get("logical_session_id") or seat.id
        msg_id = hashlib.sha256(json.dumps(
            [sender_identity, own, reply_to] if reply_to else [sender_identity, own, "unprompted", body]
        ).encode()).hexdigest()

        def send_with_verify():
            payload_text = self._show_files(seat, body, None, loop)
            res = bridge.post(payload_text, message_id=msg_id, reply_to=reply_to)
            if not isinstance(res, dict) or res.get("success") is not True:
                time.sleep(2.0)
                res = bridge.post(payload_text, message_id=msg_id, reply_to=reply_to)
            if not isinstance(res, dict) or res.get("success") is not True:
                return res
            data = res.get("data") if isinstance(res.get("data"), dict) else res
            got_id = data.get("messageId") or data.get("id")
            if got_id and got_id != msg_id and not data.get("duplicate"):
                return {"success": False, "error": f"DevFlow returned unexpected messageId {got_id}"}
            return res

        self._bg_reply(seat, [reply_to] if reply_to else [], send_with_verify,
                       on_success=lambda _, rt=reply_to, mid=msg_id: self._publish_closing_receipt(seat, [rt] if rt else [], unprompted=True, message_id=mid))
        return True

    def _deliver_one_closing(self, seat, t, picked, who, channel, thread, text, own, bridge, loop):
        card = askcard.parse_question_text(text) if channel == own and not thread else None
        if thread:
            asyncio.get_running_loop().create_task(self._thread_auto_reply(seat, thread, text))
        elif card:
            question = askcard.build_question(card["text"], card["options"],
                                              {"participantId": bridge.participant_id, "name": bridge.name}, own)
            self._post_card_text(seat, question)
        else:
            self._queue_closing_reply(seat, t, picked, who, channel, text, loop)
            return True
        t["posts"][("closing", picked)] = {"name": "closing reply", "scope": {picked}, "ok": True}
        seat.thread_of.pop(picked, None)
        return True

    def _deliver_closing(self, seat, t, loop, interrupted):
        """Route an automatic closing answer to exactly one owed input before posting text or files."""
        if interrupted:
            return False
        if hasattr(self, "compaction") and self.compaction.is_compacting(seat):
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.suppressed",
                          "ts": now_ms(), "host": self.host, "reason": "compaction_in_progress"})
            return False
        text = t.get("last_text")
        if text and _is_compaction_summary_text(text):
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.suppressed",
                          "ts": now_ms(), "host": self.host, "reason": "compaction_summary", "chars": len(text)})
            text = None
        explicit_replies = [
            (tid, body) for tid, body in t.pop("explicit_replies", [])
            if not _is_compaction_summary_text(body)
        ]
        if not explicit_replies and (not text or t["silent"]):
            return False
        bridge = seat.bridge
        manager_posts = seat.rec.get("manager_posts") and bridge
        own = bridge.channel_id if bridge else None
        routes = {}
        inflight = getattr(self, "_closing_inflight", set())
        owed_items = list(self._owed(t))
        if t.get("card") and (explicit_replies or text):
            # A turn that posted a replacement question card (AskUserQuestion) still needs its closing reply delivered
            # when the agent wrote an explicit Reply-To: block or directly addressed the sender (@Name) — e.g. answering
            # card feedback after replacing the card (3 Dec 2026).
            non_card_done = {
                mid for name, post in t.get("posts", {}).items()
                if name != "card" and post.get("ok") is True for mid in post.get("scope", [])
            }
            owed_ids = {mid for mid, _ in owed_items}
            explicit_ids = {tid for tid, _ in explicit_replies}
            for mid, who in t.get("expects", []):
                if mid in owed_ids or mid in non_card_done:
                    continue
                if mid in explicit_ids or (text and re.match(rf"^@{re.escape(who)}\b", text.strip(), re.I)):
                    owed_items.append((mid, who))
                    owed_ids.add(mid)
        for mid, who in owed_items:
            if (seat.id, mid) in inflight:
                continue
            thread = seat.thread_of.get(mid)
            if not thread and (not manager_posts or who.strip().lower() in NO_ONE_SENDERS):
                continue
            channel = t.get("channels", {}).get(mid) or own
            routes[mid] = (who, channel, thread)

        # An explicit `Reply-To: <id>` block targeting an owed/held message is never narration:
        # deliver it even if later mid-turn tool calls or a trailing NO_REPLY arrived for a different
        # coalesced message in the same turn (20 Nov 2026: lost Reply-To 25a9a62e).
        delivered_explicit = set()
        for target_id, body in explicit_replies:
            if target_id in routes and target_id not in delivered_explicit:
                who, channel, thread = routes.pop(target_id)
                self._deliver_one_closing(seat, t, target_id, who, channel, thread, body, own, bridge, loop)
                delivered_explicit.add(target_id)

        if not text or t["silent"]:
            if routes:
                t.setdefault("held_closing", set()).update(routes)
            return bool(delivered_explicit)
        if delivered_explicit:
            parsed_tail = _extract_reply_to_blocks(text)
            if parsed_tail and all(tid in delivered_explicit for tid, _ in parsed_tail):
                if routes:
                    t.setdefault("held_closing", set()).update(routes)
                return True

        if not routes:
            if delivered_explicit:
                return True
            if manager_posts and not getattr(seat, "_adopting", False) and not (t.get("seen_channels", set()) - {own}):
                body, reply_to = text, None
                m_rt = re.match(r"^Reply-To:[ \t]+([A-Za-z0-9_-]+)[ \t]*\r?\n", text, re.I)
                if m_rt:
                    body, reply_to = text[m_rt.end():].strip(), m_rt[1]
                # Deliver any explicitly addressed closing reply (@Name ...) even if an earlier message in the
                # same turn was already answered (e.g. a later owner report after an earlier peer post).
                # Deterministic message_id deduplicates if this exact reply already landed in DevFlow.
                if re.match(r"@[A-Za-z0-9_-]+", body):
                    # An earlier post of this turn that already answered the person this closing is addressed to stands for the answer: saying it again is a repost
                    # (SG-1-PSS7M-0157). A post to someone else does not, which is what the explicit-delivery rule above is for.
                    prefix = re.match(r"^(?:@[A-Za-z0-9_-]+(?:[ \t]+|$))+", body)
                    named = {n.casefold() for n in re.findall(r"@([A-Za-z0-9_-]+)", prefix[0])} if prefix else set()
                    if not (named and named <= self._answered_senders(t)):
                        return self._post_verified_unprompted(seat, bridge, body, reply_to, own, loop)
            elif not t["expects"] and not t["posted"] and manager_posts and not getattr(seat, "_adopting", False) and t.get("seen_channels"):
                # B10 (18 Nov 2026): the seat answered a message from ANOTHER channel that did not ask for a reply (an FYI, which owes none), and began the answer
                # with that sender's name. That is a deliberate message, as in the seat's own channel: it goes back to the channel the sender wrote from.
                # Any other answer to such a message has no destination, and is reported instead of vanishing (see below).
                prefix = re.match(r"^(?:@[A-Za-z0-9_-]+(?:[ \t]+|$))+", text)
                names = re.findall(r"@([A-Za-z0-9_-]+)", prefix[0]) if prefix else []
                back = t.get("seen_sender_channels", {}).get(names[0].casefold(), set()) if len(names) == 1 else set()
                if len(back) == 1 and own not in back and names[0].casefold() not in PSEUDO_SENDERS:
                    channel = next(iter(back))
                    self._bg_reply(seat, [], self._post_foreign_closing, seat, bridge, channel, text, [names[0]], {}, loop,
                                   on_success=lambda _: self._publish_closing_receipt(seat, [], unprompted=True, channel=channel))
                    return True
            if not t["posted"] and manager_posts and t.get("seen_channels"):
                # Closing words answering a message that asked for nothing, with no one to send them to: say so. A reply that exists only in a transcript is
                # the worst kind (B10: the first Filecloud Jack answered SG-2's Jack and the answer went nowhere, with no event at all).
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.unrouted", "ts": now_ms(), "host": self.host,
                              "channels": sorted(c for c in t["seen_channels"] if c), "chars": len(text),
                              "reason": "the message did not ask for a reply and the closing words do not begin with the name of the person who wrote it"})
                # An event alone tells nobody (Thorne's S3 on B10). When the message came from one identifiable person in one OTHER channel, tell that person plainly
                # that the answer was not delivered. The answer itself is not sent: only a name at the start of the answer says it is for them.
                senders = {n: c for n, c in t.get("seen_sender_channels", {}).items() if n not in PSEUDO_SENDERS and c - {own}}
                if len(senders) == 1:
                    name, chans = next(iter(senders.items()))
                    if len(chans) == 1:
                        shown = t.get("seen_sender_names", {}).get(name, name)
                        note = (f"@{shown} {seat.rec.get('agent') or 'The seat'} answered your message, but the answer did not begin with your name, so it was not delivered. "
                                f"Ask again with a reply requested, or ask {seat.rec.get('agent') or 'the seat'} to begin the answer with @{shown}.")
                        self._bg_reply(seat, [], bridge.post_cross_channel, next(iter(chans)), note, [shown])
            return False

        observed = {channel for _, channel, _ in routes.values()} | t.get("seen_channels", set())
        must_address = len(routes) > 1 or len(observed) > 1 or bool(t.get("restored_closing"))
        picked = None
        parsed_text_replies = _extract_reply_to_blocks(text)
        if parsed_text_replies:
            for tid, body in parsed_text_replies:
                if tid in routes:
                    picked, text = tid, body
                    break
        elif must_address:
            prefix = re.match(r"^(?:@[A-Za-z0-9_-]+(?:[ \t]+|$))+", text)
            names = re.findall(r"@([A-Za-z0-9_-]+)", prefix[0].casefold()) if prefix else []
            if len(names) == 1:
                name = names[0]
                seen = t.get("seen_sender_channels", {}).get(name, set())
                def named(candidates):
                    return [mid for mid, (who, channel, _) in candidates.items()
                            if who.casefold() == name and not (seen - {channel})]
                # A held reply from an earlier turn stays owed until it is answered. It must not make this turn's own message ambiguous (20 Nov 2026: eight
                # held replies from 19 Nov, one of them to the owner, stopped "@Owner ..." from reaching the owner's new message, so the answer reached only the terminal).
                # The inputs that arrived in this turn are matched first. Two of them from one person are still ambiguous, and an older held reply is
                # still answered by name when nothing in this turn is from that person, or by Reply-To.
                matches = named({mid: r for mid, r in routes.items() if mid not in t.get("restored_closing", ())}) or named(routes)
                if len(matches) == 1:
                    picked = matches[0]
        else:
            picked = next(iter(routes))

        t.setdefault("held_closing", set()).update(mid for mid in routes if mid != picked)
        if picked is None:
            # Stale restored closing_owed entries — or an unrelated in-turn notice when the seat wrote an
            # explicit Reply-To: <id> — must never block an explicitly addressed @Name answer in the seat's
            # own channel. Older/other routes stay safely in held_closing.
            only_restored = all(mid in t.get("restored_closing", ()) for mid in routes)
            m_rt = re.match(r"^Reply-To:[ \t]+([A-Za-z0-9_-]+)[ \t]*\r?\n", text, re.I)
            body_cand, reply_to_cand = (text[m_rt.end():].strip(), m_rt[1]) if m_rt else (text, None)
            m_addr = re.match(r"@([A-Za-z0-9_-]+)", body_cand)
            restored_ids = t.get("restored_closing", ())
            in_turn_for_addr = bool(m_addr) and any(
                mid not in restored_ids and who.casefold() == m_addr[1].casefold()
                for mid, (who, _, _) in routes.items()
            )
            if (not delivered_explicit and manager_posts and not getattr(seat, "_adopting", False)
                    and m_addr is not None and not ((t.get("seen_channels", set()) if only_restored else observed) - {own})
                    and (only_restored or m_rt is not None or not in_turn_for_addr)):
                return self._post_verified_unprompted(seat, bridge, body_cand, reply_to_cand, own, loop)
            if not delivered_explicit and not t["posted"] and manager_posts:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "reply.unrouted", "ts": now_ms(), "host": self.host,
                              "routes": sorted(routes), "chars": len(text),
                              "reason": "closing reply did not match any owed route and could not be delivered"})
            return bool(delivered_explicit)

        who, channel, thread = routes[picked]
        return self._deliver_one_closing(seat, t, picked, who, channel, thread, text, own, bridge, loop)

    # ---- a goal that loops (14 Nov 2026) ------------------------------------------------------------------------
    def _watch_goal_loop(self, seat, ev):
        """A /goal whose check keeps saying "not met" makes Claude Code carry on, and a seat that has nothing it can do about it writes empty turns (bare
        NO_REPLY or a line of text) until Claude's own cap of nine. Jack's goal needed another team's confirmation and looped this way on 13 and 14 Nov.
        GOAL_LOOP_LIMIT continuations in a row with no tool use between them mean the goal cannot be finished by this seat: it is parked once the
        seat is idle, with its authorised condition and dependency state preserved. The alert recipient receives the diagnostic alert; the seat's lead
        gets a short note in its own channel. The owner is never the fallback recipient. A tool call, a turn start or a turn end ends the run."""
        if seat.rec.get("runtime", "claude") != "claude":
            return
        if seat.rec.get("parked_goal"):
            return  # failed disarm remains visible and retries at idle, without another loop alert
        kind = ev["kind"]
        if kind == "text":
            tail = getattr(seat, "goal_tail", [])
            tail.append(str(ev.get("text") or "").strip()[:120])
            seat.goal_tail = tail[-4:]                      # the last few lines the seat wrote, for the alert's evidence
        if kind in ("tool.call", "turn.started", "turn.ended"):
            seat.goal_empty = 0
            return
        if kind != "stop.continued" or not ev.get("goal"):
            return
        seen = ev.get("source_ts") or ev.get("ts") or now_ms()
        if now_ms() - seen > GOAL_LOOP_FRESH_MS:
            return
        seat.goal_empty = getattr(seat, "goal_empty", 0) + 1
        if seat.goal_empty == 1:
            seat.goal_first_at = seen
            if self._is_drive_goal_active(seat) and not seat.rec.get("goal_loop"):
                asyncio.get_running_loop().create_task(self._check_drive_goal_board_satisfied(seat, ev))
        if seat.goal_empty >= GOAL_LOOP_LIMIT and not seat.rec.get("goal_loop"):
            seat.rec["goal_loop"] = {"condition": ev.get("condition") or "", "reason": ev.get("reason") or "", "count": seat.goal_empty, "at": now_ms(),
                                     "first_at": getattr(seat, "goal_first_at", seen), "last_at": seen, "tail": [t for t in getattr(seat, "goal_tail", []) if t][-3:]}
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.loop_detected", "ts": now_ms(), "host": self.host, "count": seat.goal_empty,
                          "condition": (ev.get("condition") or "")[:200]})
            if seat.rec["state"] == "idle":
                asyncio.get_running_loop().create_task(self._clear_looping_goal(seat))

    async def _clear_looping_goal(self, seat):
        """Persist and park a looping goal through seat.goal, then send the one diagnostic alert. The parked record survives a failed disarm.
        cleared_goal and goal.loop_cleared remain compatibility records. Runs on the seat's idle event; nothing polls."""
        loop_rec = seat.rec.get("goal_loop")
        if not loop_rec or getattr(seat, "goal_clearing", False):
            return
        seat.goal_clearing = True
        try:
            await asyncio.sleep(1.5)                       # the prompt needs a moment to settle after the turn ends
            if seat.rec["state"] != "idle" or self._composer_state(seat) != "empty":
                return                                     # not quiet after all: the next idle event tries again
            st = await asyncio.get_running_loop().run_in_executor(None, goal.goal_state, seat.rec["transcript"])
            if st["active"] is not True or goal.screen_goal_state(self.holder.capture(seat.rec["tmux"], 0)) == "ended":
                seat.rec.pop("goal_loop", None)            # the goal was met or ended meanwhile: nothing to clear and nothing to say
                self._save()
                return
            condition = (seat.rec.get("goal_control") or {}).get("condition") or st["condition"] or ""
            try:
                result = await self.seat_goal({"seat_id": seat.id, "op": "park", "reason": loop_rec.get("reason") or "Repeated empty continuations", "last_check": loop_rec})
            except Refused as e:
                result = dict(self._goal_answer("clear", False, None, str(e), ok=False))
            seat.rec.pop("goal_loop", None)
            if result.get("ok"):
                seat.rec["cleared_goal"] = {"condition": condition, "at": now_ms(), "count": loop_rec.get("count"), "reason": loop_rec.get("reason", "")[:300]}
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.loop_cleared", "ts": now_ms(), "host": self.host, "ok": bool(result.get("ok")),
                          "condition": condition[:200], "count": loop_rec.get("count")})
            b = seat.bridge
            if b and b.joined:
                agent = seat.rec["agent"]
                lead = (seat.rec.get("bridge") or {}).get("team_lead")
                n = loop_rec.get("count") or GOAL_LOOP_LIMIT
                if lead and lead.lower() not in (agent.lower(), owner_name().lower(), "owner"):
                    # the agent's own team lead gets a short note in the agent's own channel. The owner is never mentioned.
                    if result.get("ok"):
                        note = (f"@{lead} {agent}'s goal was parked after {n} empty continuations: it could not be finished by {agent} alone. "
                                f"The wording is kept on the seat. {GOAL_LOOP_ALERT_TO} has been told.")
                    else:
                        note = f"@{lead} {agent}'s goal is looping with nothing to do ({n} empty continuations) and could not be cleared. {GOAL_LOOP_ALERT_TO} has been told."
                    self._bg(b.post, note)
                await self._alert_goal_loop(seat, b, agent, condition, loop_rec, n, result)
        except Exception as e:
            self._fault(seat, "goal loop", e)
        finally:
            seat.goal_clearing = False

    # ---- repeated tool-error loop breaker (21 Nov 2026) --------------------------------------------------
    ERROR_LOOP_LIMIT = 12
    ERROR_LOOP_FATAL_LIMIT = 5
    ERROR_LOOP_COOLDOWN_MS = 600_000
    _FATAL_LOOP_RE = re.compile(
        r"working directory no longer leads where it did"
        r"|transport endpoint is not connected"
        r"|stale file handle"
        r"|agentdir not found",
        re.I,
    )

    def _watch_error_loop(self, seat, ev):
        """Detect consecutive failing tool results (or fatal dead-mount/cwd errors) and break runaway token-burning loops natively."""
        if seat.rec.get("service") or seat.rec.get("job") or seat.rec.get("observe"):
            return
        kind = ev["kind"]
        if kind == "tool.result":
            seen = ev.get("source_ts") or ev.get("ts") or now_ms()
            if now_ms() - seen > GOAL_LOOP_FRESH_MS:
                return
            if ev.get("ok") is True:
                seat.error_loop_count = 0
                seat.error_loop_fatal = 0
                seat.error_loop_sample = ""
                return
            if ev.get("ok") is False:
                summary = " ".join(str(ev.get("summary") or "").split())[:220]
                seat.error_loop_count = getattr(seat, "error_loop_count", 0) + 1
                if self._FATAL_LOOP_RE.search(summary):
                    seat.error_loop_fatal = getattr(seat, "error_loop_fatal", 0) + 1
                if summary:
                    seat.error_loop_sample = summary
                hit_fatal = getattr(seat, "error_loop_fatal", 0) >= self.ERROR_LOOP_FATAL_LIMIT
                hit_count = seat.error_loop_count >= self.ERROR_LOOP_LIMIT
                if (hit_fatal or hit_count) and not getattr(seat, "error_loop_breaking", False):
                    asyncio.get_running_loop().create_task(
                        self._break_error_loop(seat, seat.error_loop_count, hit_fatal, getattr(seat, "error_loop_sample", ""))
                    )
        elif kind == "stop.continued" and ev.get("goal"):
            seen = ev.get("source_ts") or ev.get("ts") or now_ms()
            if now_ms() - seen > GOAL_LOOP_FRESH_MS:
                return
            if getattr(seat, "error_loop_count", 0) >= 3 and not getattr(seat, "error_loop_breaking", False):
                asyncio.get_running_loop().create_task(
                    self._break_error_loop(
                        seat,
                        seat.error_loop_count,
                        getattr(seat, "error_loop_fatal", 0) > 0,
                        getattr(seat, "error_loop_sample", ""),
                    )
                )

    async def _break_error_loop(self, seat, count, fatal, sample):
        """Interrupt a seat caught in a tool-error loop, park any active goal, restart the seat once (with cooldown), and raise with the team lead."""
        if getattr(seat, "error_loop_breaking", False) or seat.rec.get("state") == "ended":
            return
        seat.error_loop_breaking = True
        seat.error_loop_count = 0
        seat.error_loop_fatal = 0
        try:
            agent = seat.rec.get("agent") or "agent"
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "seat.error_loop_detected",
                "ts": now_ms(), "host": self.host, "agent": agent,
                "count": count, "fatal": bool(fatal), "sample": (sample or "")[:220],
            })
            try:
                await self.seat_interrupt({"seat_id": seat.id})
            except Exception:
                pass
            goal_parked = False
            if seat.rec.get("runtime", "claude") == "claude":
                try:
                    park = await self.seat_goal({
                        "seat_id": seat.id, "op": "park",
                        "reason": f"Repeated tool-error loop ({count} consecutive failures): {(sample or 'unknown error')[:140]}",
                    })
                    goal_parked = bool(park.get("ok"))
                except Exception:
                    pass
            now = now_ms()
            last_restart = seat.rec.get("last_error_loop_restart_at") or 0
            restarted = False
            restart_reason = ""
            if now - last_restart < self.ERROR_LOOP_COOLDOWN_MS:
                restart_reason = "restarted within the last 10 minutes; left interrupted to prevent a restart loop"
            else:
                await asyncio.sleep(1.0)
                try:
                    res = await self.seat_restart({"seat_id": seat.id})
                    restarted = res.get("outcome") == "restarted"
                    if restarted:
                        seat.rec["last_error_loop_restart_at"] = now_ms()
                        self._save()
                except Exception as exc:
                    restart_reason = str(exc)[:200]
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "seat.error_loop_broken",
                "ts": now_ms(), "host": self.host, "agent": agent,
                "count": count, "fatal": bool(fatal), "goal_parked": goal_parked,
                "restarted": restarted, "restart_reason": restart_reason, "sample": (sample or "")[:220],
            })
            b = seat.bridge
            if b and b.joined and not is_throwaway_channel(b.channel_name, b):
                lead = (seat.rec.get("bridge") or {}).get("team_lead")
                target = lead if (lead and lead.lower() not in (agent.lower(), owner_name().lower(), "owner")) else None
                prefix = f"@{target} " if target else ""
                err_snip = f' (`{sample[:140]}`)' if sample else ""
                if restarted:
                    action = "Session Manager interrupted the turn, parked any active goal, and restarted the seat on its saved conversation."
                else:
                    why = f" ({restart_reason})" if restart_reason else ""
                    action = f"Session Manager interrupted the turn and parked any active goal, but could not restart the seat automatically{why}."
                note = (
                    f"{prefix}{agent} hit a repeated tool-error loop ({count} consecutive failures{err_snip}). "
                    f"{action} Please investigate and get the underlying cause fixed."
                )
                self._bg(b.post, note)
        except Exception as e:
            self._fault(seat, "error loop breaker", e)
        finally:
            seat.error_loop_breaking = False

    async def _alert_goal_loop(self, seat, b, agent, condition, loop_rec, n, result):
        """The one alert about a dropped goal goes to the configured alert recipient (config above), with the evidence to review it. Never the owner, never a fallback to them."""
        def hhmm(ms):
            return time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime((ms or 0) / 1000)) if ms else "unknown"
        if is_throwaway_channel(b.channel_name, b):         # a goal cleared in a test channel is the test working (14 Nov 2026): said in the log, not to a person
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.loop_test_channel", "ts": now_ms(), "host": self.host, "agent": agent, "channel": b.channel_name, "cleared": bool(result.get("ok"))})
            return
        ok = bool(result.get("ok"))
        head = (f"@{GOAL_LOOP_ALERT_TO} {agent}'s goal was parked after {n} empty pushes (the goal check kept saying not met and {agent} had nothing it could do)." if ok else
                f"@{GOAL_LOOP_ALERT_TO} {agent}'s goal is looping with nothing to do ({n} empty pushes) and I could not clear it: {str(result.get('readback'))[:160]}. Please clear it by hand.")
        tail = " | ".join(loop_rec.get("tail") or []) or "none seen"
        text = (f"{head}\n"
                f"Agent: {agent}, channel {(b.channel_name or 'unknown')} ({b.channel_id}).\n"
                f"Goal: {condition[:600]}\n"
                f"Last 'not met' reason: {(loop_rec.get('reason') or 'none')[:300]}\n"
                f"Evidence: transcript {seat.rec.get('transcript')}, session {seat.rec.get('session_ref') or 'unknown'}, "
                f"pushes between {hhmm(loop_rec.get('first_at'))} and {hhmm(loop_rec.get('last_at'))}. The seat's last lines: {tail[:300]}\n"
                + "The original condition is kept in parked_goal. seat.goal show displays it and resume re-arms that condition.\n"
                + "Please review the dependency or instruction conflict that parked this goal.")
        try:
            res = await asyncio.get_running_loop().run_in_executor(None, b.post_cross_channel, GOAL_LOOP_ALERT_CHANNEL, text, [GOAL_LOOP_ALERT_TO])
            if not (res or {}).get("success"):
                raise RuntimeError(f"alert to {GOAL_LOOP_ALERT_TO} not delivered: {str((res or {}).get('error'))[:160]}")
        except Exception as e:
            self._fault(seat, "goal loop alert", e)

    # ---- requests (a job with an id, contract section 2) ----------------------------------------------------------
    def _save_requests(self):
        store.atomic_write_json(self.requests_path, self.requests)

    def _request_event(self, r, kind, **extra):
        self.publish(dict({"event_id": ulid(), "seat_id": r["seat_id"], "kind": kind, "ts": now_ms(), "host": self.host, "request_id": r["request_id"]}, **extra))

    def _watch_requests(self, seat, ev):
        """A turn ending is not a job finishing: only an explicit reply with the request id is the result."""
        kind = ev["kind"]
        if kind == "turn.started":
            seat.closing_text = None
            seat.progress_text = None
        elif kind == "text":
            lines = [x.strip() for x in str(ev.get("text") or "").strip().splitlines() if x.strip()]
            if lines and lines[-1] != "NO_REPLY":
                seat.closing_text = str(ev.get("text") or "").strip()            # the turn's closing words, kept for a request that ends with them
            elif lines and addressed_answer(ev.get("text")):
                seat.closing_text = addressed_answer(ev.get("text"))
            if lines and lines[-1] == "NO_REPLY":
                seat.progress_text = "\n".join(str(ev.get("text") or "").strip().splitlines()[:-1]).strip() or None       # the progress words before a closing NO_REPLY line
        for r in [r for r in self.requests.values() if r["seat_id"] == seat.id and r["status"] == "running" and r.get("seen")]:
            if kind == "turn.ended" and not ev.get("interrupted"):
                closing = getattr(seat, "closing_text", None)
                if seat.rec.get("manager_posts") and closing:
                    # The seat answers by closing words, which the manager posts as its reply, so there is no reply tool call to wait for: those words
                    # are the request's one result (the voice reads this, not the chat).
                    r["status"], r["result"] = "result", closing
                    self._save_requests()
                    self._request_event(r, "request.result", text=closing, via="closing words")
                elif not closing and self._bg_active(seat):
                    # The turn ended with a background command still running (the full test suite, a wait): the job is in progress, not lost. The request stays
                    # running, so the next turn's closing words (after the command's completion notice) become its result.
                    self._request_event(r, "request.progress", text=getattr(seat, "progress_text", None) or "Still working: a background command is running.", via="background work")
                else:
                    self._request_event(r, "request.progress", turn_ended_no_result=True, text="The turn ended without a result for this request.")
            elif kind == "blocked":
                self._request_event(r, "request.blocked", why=ev.get("why") or "the seat is waiting for a person")
        if kind == "message.seen" and ev.get("id") in self.requests:
            self.requests[ev["id"]]["seen"] = True
            self._save_requests()

    # ---- long-turn watchdog (S2g: >2 h silent turn -> one plain note to lead, once per turn) ---------------------------
    def _cancel_long_turn(self, seat):
        seat.long_turn_gen = getattr(seat, "long_turn_gen", 0) + 1
        for attr in ("long_turn_timer", "long_turn_riley_timer"):
            t = getattr(seat, attr, None)
            if t is not None:
                t.cancel()
            setattr(seat, attr, None)

    def _arm_long_turn(self, seat, delay_s=None):
        self._cancel_long_turn(seat)
        default_delay = float(getattr(self, "long_turn_s", LONG_TURN_S) or 0)
        if (default_delay <= 0 or seat.rec.get("state") == "ended"
                or not getattr(seat, "long_turn_open", False)
                or getattr(seat, "long_turn_noted", False)
                or getattr(seat, "long_turn_blocked", False)):
            return
        delay = default_delay if delay_s is None else max(0.0, float(delay_s))
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        gen = seat.long_turn_gen
        seat.long_turn_timer = loop.call_later(delay, self._long_turn_reached, seat, gen)

    def _long_turn_step(self, seat, ev):
        """Advance long-turn state for one event; return 'arm', 'cancel', or None."""
        kind = ev["kind"]
        ts = ev.get("ts") or now_ms()
        if kind == "turn.started":
            mid = ev.get("message_id")
            if getattr(seat, "long_turn_open", False) and (mid is None or seat.long_turn_msg_id is None or mid == seat.long_turn_msg_id):
                # Hook UserPromptSubmit and JSONL prompt echo can both emit turn.started for one turn; preserve noted state.
                if not getattr(seat, "long_turn_noted", False) and not getattr(seat, "long_turn_blocked", False) and getattr(seat, "long_turn_timer", None) is None:
                    return "arm"
                return None
            seat.long_turn_open = True
            seat.long_turn_noted = False
            seat.long_turn_riley_sent = False
            seat.long_turn_blocked = False
            seat.long_turn_msg_id = mid
            seat.long_turn_started_ms = ts
            seat.long_turn_activity_ms = ts
            return "arm"
        if kind == "blocked":
            if getattr(seat, "long_turn_open", False):
                seat.long_turn_blocked = True
                return "cancel"
            return None
        if kind == "seat.state":
            st = ev.get("state")
            if st in ("idle", "ended"):
                seat.long_turn_open = False
                seat.long_turn_noted = False
                seat.long_turn_blocked = False
                seat.long_turn_msg_id = None
                return "cancel"
            if st == "blocked":
                if getattr(seat, "long_turn_open", False):
                    seat.long_turn_blocked = True
                    return "cancel"
                return None
            if st in ("working", "tool"):
                if getattr(seat, "long_turn_open", False):
                    if getattr(seat, "long_turn_blocked", False):
                        seat.long_turn_blocked = False
                        seat.long_turn_activity_ms = ts
                        if not getattr(seat, "long_turn_noted", False):
                            return "arm"
                    return None
                seat.long_turn_open = True
                seat.long_turn_noted = False
                seat.long_turn_riley_sent = False
                seat.long_turn_blocked = False
                seat.long_turn_msg_id = None
                seat.long_turn_started_ms = ts
                seat.long_turn_activity_ms = ts
                return "arm"
            return None
        if kind in ("tool.call", "tool.result", "text", "thinking"):
            if not getattr(seat, "long_turn_open", False):
                return None
            seat.long_turn_blocked = False
            seat.long_turn_activity_ms = ts
            return "cancel" if getattr(seat, "long_turn_noted", False) else "arm"
        if kind == "turn.long":
            if getattr(seat, "long_turn_open", False):
                seat.long_turn_noted = True
                return "cancel"
            return None
        if kind in ("turn.ended", "seat.ended", "seat.unavailable"):
            seat.long_turn_open = False
            seat.long_turn_noted = False
            seat.long_turn_riley_sent = False
            seat.long_turn_blocked = False
            seat.long_turn_msg_id = None
            return "cancel"
        return None

    def _watch_long_turn(self, seat, ev):
        """Arm one-shot timer on turn.started, re-arm on tool call or output activity, pause on blocked, cancel at turn/seat end."""
        if seat.rec.get("observe") or seat.rec.get("job"):
            return
        action = self._long_turn_step(seat, ev)
        if action == "arm":
            self._arm_long_turn(seat)
        elif action == "cancel":
            self._cancel_long_turn(seat)

    def _restore_long_turn(self, seat, tail):
        """Rebuild an open turn's silent-turn watchdog from the published event log after a manager restart."""
        if seat.rec.get("observe") or seat.rec.get("job"):
            return
        seat.long_turn_open = False
        seat.long_turn_noted = False
        seat.long_turn_blocked = False
        seat.long_turn_msg_id = None
        for ev in tail:
            self._long_turn_step(seat, ev)
        if seat.long_turn_open and not seat.long_turn_noted and not seat.long_turn_blocked:
            delay = float(getattr(self, "long_turn_s", LONG_TURN_S) or 0)
            if delay > 0:
                ref = getattr(seat, "long_turn_activity_ms", 0) or getattr(seat, "long_turn_started_ms", 0) or now_ms()
                elapsed_s = max(0.0, (now_ms() - ref) / 1000.0)
                self._arm_long_turn(seat, delay_s=max(0.0, delay - elapsed_s))

    @staticmethod
    def _format_quiet_duration(quiet_ms):
        secs = max(1, round(max(0, quiet_ms) / 1000))
        if secs >= 3600:
            hrs = round(secs / 3600)
            return f"{hrs} hour" + ("s" if hrs != 1 else "")
        if secs >= 60:
            mins = round(secs / 60)
            return f"{mins} minute" + ("s" if mins != 1 else "")
        return f"{secs} second" + ("s" if secs != 1 else "")

    def _long_turn_still_active(self, seat, gen, want_noted=False):
        if (seat.rec.get("state") in ("ended", "idle", "unavailable", "blocked")
                or not getattr(seat, "long_turn_open", False)
                or getattr(seat, "long_turn_blocked", False)
                or getattr(seat, "long_turn_gen", 0) != gen
                or self._unavailable(seat)):
            return False
        return bool(getattr(seat, "long_turn_noted", False)) if want_noted else not getattr(seat, "long_turn_noted", False)

    def _claude_prompt_is_idle(self, seat):
        """True when a managed Claude seat's live screen is cleanly at its idle prompt with no active turn/dialog."""
        if seat.rec.get("runtime", "claude") != "claude" or seat.rec.get("owner") != "manager" or seat.rec.get("observe"):
            return False
        tmux = seat.rec.get("tmux")
        if not tmux:
            return False
        try:
            pane = self.holder.capture(tmux, 0) or ""
        except Exception:
            return False
        if not pane or "esc to interrupt" in pane.lower():
            return False
        return bool(READY_MARKER.search(pane) and not DIALOG_MARKER.search(pane) and not PERMISSION_PROMPT.search(pane))

    async def _channel_paused(self, seat):
        """Read the channel's live `paused` flag at the moment the long-turn watchdog fires (never use a stale cached True)."""
        b = seat.bridge
        if not b or not b.joined:
            return False
        try:
            await asyncio.get_running_loop().run_in_executor(None, b.my_board)
        except Exception:
            return bool(getattr(b, "paused", False))
        return bool(getattr(b, "paused", False))

    def _long_turn_reached(self, seat, gen):
        seat.long_turn_timer = None
        if not self._long_turn_still_active(seat, gen, want_noted=False):
            return
        asyncio.ensure_future(self._long_turn_fire(seat, gen))

    @staticmethod
    def _format_utc_ms(ts_ms):
        if not ts_ms:
            return "none"
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ts_ms / 1000.0))

    def _long_turn_probe(self, seat):
        """Inspect the seat's own transcript and live runtime state before firing a stale-turn alert.

        Never scans arbitrary .jsonl files on the host: follows seat.rec['transcript'] only.
        Returns a dict with decision in {'reconcile_idle', 'defer', 'alert'} plus evidence fields.
        """
        now = now_ms()
        runtime = seat.rec.get("runtime", "claude")
        is_adapter = runtime in ("codex", "grok", "antigravity") or seat.rec.get("route") == "adapter"
        transcript_path = seat.rec.get("transcript")
        transcript_mtime_ms = None
        if isinstance(transcript_path, str) and transcript_path:
            try:
                transcript_mtime_ms = int(os.path.getmtime(transcript_path) * 1000)
            except OSError:
                transcript_mtime_ms = None

        dead_runtime = None
        open_call = False
        reconcile_detail = None

        if is_adapter:
            ad = self.adapters.get(seat.id)
            if ad is None or getattr(ad, "closed", False):
                dead_runtime = f"{runtime} adapter is closed or missing"
            elif getattr(ad, "proc", None) is not None and ad.proc.returncode is not None:
                dead_runtime = f"{runtime} process exited (code {ad.proc.returncode})"
            else:
                open_call = bool(getattr(ad, "running", False))
                if not open_call:
                    reconcile_detail = f"reconciled idle {runtime} adapter"
        elif seat.rec.get("owner") == "manager" and not seat.rec.get("observe"):
            tmux = seat.rec.get("tmux")
            if tmux:
                try:
                    alive = self.holder.has(tmux)
                except Exception:
                    alive = True
                if not alive:
                    dead_runtime = f"{runtime} tmux session {tmux} is dead"
                elif self._claude_prompt_is_idle(seat):
                    reconcile_detail = "reconciled idle prompt"
                else:
                    try:
                        pane = self.holder.capture(tmux, 0) or ""
                    except Exception:
                        pane = ""
                    open_call = "esc to interrupt" in pane.lower()

        event_activity_ms = getattr(seat, "long_turn_activity_ms", 0) or getattr(seat, "long_turn_started_ms", 0) or now
        started_ms = getattr(seat, "long_turn_started_ms", 0) or event_activity_ms
        effective_activity_ms = max(event_activity_ms, transcript_mtime_ms or 0)
        quiet_ms = max(0, now - effective_activity_ms)
        open_ms = max(0, now - started_ms)

        long_turn_s = float(getattr(self, "long_turn_s", LONG_TURN_S) or 0)
        threshold_ms = int(long_turn_s * 1000)
        open_call_override = getattr(self, "long_turn_open_call_s", None)
        if open_call_override is not None:
            open_call_limit_ms = int(float(open_call_override) * 1000)
        elif long_turn_s >= LONG_TURN_S:
            open_call_limit_ms = int(LONG_TURN_OPEN_CALL_S * 1000)
        else:
            open_call_limit_ms = threshold_ms

        turn_state = seat.rec.get("state") or "unknown"
        if dead_runtime:
            turn_state = f"{turn_state} (dead runtime)"
        elif open_call:
            turn_state = f"{turn_state} (open model call)"

        base = {
            "transcript": transcript_path,
            "transcript_mtime_ms": transcript_mtime_ms,
            "transcript_mtime_iso": self._format_utc_ms(transcript_mtime_ms),
            "event_activity_ms": event_activity_ms,
            "effective_activity_ms": effective_activity_ms,
            "quiet_ms": quiet_ms,
            "open_ms": open_ms,
            "open_call": open_call,
            "dead_runtime": dead_runtime,
            "turn_state": turn_state,
            "reconcile_detail": reconcile_detail,
        }

        if dead_runtime:
            return {**base, "decision": "alert", "reason": "dead_runtime", "remaining_s": 0.0}
        if reconcile_detail:
            return {**base, "decision": "reconcile_idle", "reason": reconcile_detail, "remaining_s": 0.0}
        if threshold_ms > 0 and quiet_ms < threshold_ms:
            return {**base, "decision": "defer", "reason": "transcript_recent", "remaining_s": max(0.05, (threshold_ms - quiet_ms) / 1000.0)}
        if open_call and open_call_limit_ms > 0 and open_ms < open_call_limit_ms:
            return {**base, "decision": "defer", "reason": "open_model_call", "remaining_s": max(0.05, (open_call_limit_ms - open_ms) / 1000.0)}
        return {**base, "decision": "alert", "reason": "stale_turn", "remaining_s": 0.0}

    def _format_long_turn_measured(self, probe):
        path = probe.get("transcript")
        mtime_iso = probe.get("transcript_mtime_iso")
        turn_state = probe.get("turn_state") or "working"
        if path and mtime_iso and mtime_iso != "none":
            return f"transcript {path} (mtime {mtime_iso}, state {turn_state})"
        event_iso = self._format_utc_ms(probe.get("event_activity_ms"))
        if path:
            return f"transcript {path} (missing, last event {event_iso}, state {turn_state})"
        return f"no transcript recorded (last event {event_iso}, state {turn_state})"

    async def _long_turn_fire(self, seat, gen):
        try:
            if await self._channel_paused(seat):
                return
            if not self._long_turn_still_active(seat, gen, want_noted=False):
                return
            probe = self._long_turn_probe(seat)
            if probe["decision"] == "reconcile_idle":
                # Orphaned turn (e.g. a post-reboot <task-notification> or an adapter adopted as working while actually idle).
                seat.long_turn_open = False
                seat.long_turn_noted = False
                if seat.tracker:
                    seat.tracker.state = "idle"
                    seat.tracker.state_seq += 1
                    seq = seat.tracker.state_seq
                else:
                    seq = 0
                seat.rec["state"] = "idle"
                self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.state", "ts": now_ms(), "host": self.host,
                              "state": "idle", "detail": probe["reconcile_detail"], "seq": seq})
                return
            if probe["decision"] == "defer":
                seat.long_turn_activity_ms = probe["effective_activity_ms"]
                self._arm_long_turn(seat, delay_s=probe["remaining_s"])
                return
            seat.long_turn_noted = True
            quiet_ms = probe["quiet_ms"]
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "turn.long", "ts": now_ms(), "host": self.host,
                "quiet_ms": quiet_ms, "transcript": probe["transcript"], "transcript_mtime_ms": probe["transcript_mtime_ms"],
                "turn_state": probe["turn_state"], "open_call": probe["open_call"], "dead_runtime": probe["dead_runtime"],
            })
            agent = seat.rec["agent"]
            lead = (seat.rec.get("bridge") or {}).get("team_lead")
            if seat.bridge and seat.bridge.joined and lead and lead.lower() not in (agent.lower(), owner_name().lower(), "owner"):
                dur = self._format_quiet_duration(quiet_ms)
                measured = self._format_long_turn_measured(probe)
                if probe["dead_runtime"]:
                    msg = f"@{lead} {agent}'s current turn has had no tool call or output for {dur} and its runtime is dead ({probe['dead_runtime']}). Measured {measured}. Nothing was changed."
                else:
                    msg = f"@{lead} {agent}'s current turn has had no tool call or output for {dur} and may be stuck. Measured {measured}. Nothing was changed."
                self._bg(seat.bridge.post, msg)
            riley_override = getattr(self, "long_turn_riley_s", None)
            riley_delay = float(riley_override if riley_override is not None else (getattr(self, "long_turn_s", LONG_TURN_S) or 0))
            if riley_delay > 0 and seat.bridge and seat.bridge.joined and not getattr(seat, "long_turn_riley_sent", False):
                seat.long_turn_riley_timer = asyncio.get_running_loop().call_later(riley_delay, self._long_turn_riley_reached, seat, gen)
        except Exception as e:
            self._fault(seat, "long-turn watchdog", e)

    def _long_turn_riley_reached(self, seat, gen):
        seat.long_turn_riley_timer = None
        if not self._long_turn_still_active(seat, gen, want_noted=True) or getattr(seat, "long_turn_riley_sent", False):
            return
        asyncio.ensure_future(self._long_turn_riley_fire(seat, gen))

    async def _long_turn_riley_fire(self, seat, gen):
        try:
            if await self._channel_paused(seat):
                return
            if not self._long_turn_still_active(seat, gen, want_noted=True) or getattr(seat, "long_turn_riley_sent", False):
                return
            b = seat.bridge
            if not b or not b.joined:
                return
            probe = self._long_turn_probe(seat)
            if probe["decision"] == "reconcile_idle":
                seat.long_turn_open = False
                seat.long_turn_noted = False
                seat.rec["state"] = "idle"
                self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.state", "ts": now_ms(), "host": self.host,
                              "state": "idle", "detail": probe["reconcile_detail"], "seq": 0})
                return
            if probe["decision"] == "defer":
                seat.long_turn_activity_ms = probe["effective_activity_ms"]
                seat.long_turn_riley_timer = asyncio.get_running_loop().call_later(probe["remaining_s"], self._long_turn_riley_reached, seat, gen)
                return
            seat.long_turn_riley_sent = True
            quiet_ms = probe["quiet_ms"]
            dur = self._format_quiet_duration(quiet_ms)
            measured = self._format_long_turn_measured(probe)
            agent = seat.rec["agent"]
            started = getattr(seat, "long_turn_started_ms", 0) or 0
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "turn.long_riley", "ts": now_ms(), "host": self.host,
                "quiet_ms": quiet_ms, "transcript": probe["transcript"], "transcript_mtime_ms": probe["transcript_mtime_ms"],
                "turn_state": probe["turn_state"], "open_call": probe["open_call"], "dead_runtime": probe["dead_runtime"],
            })
            detail = (f"{agent}'s turn has had no tool call or output for {dur} and its runtime is dead ({probe['dead_runtime']}). Measured {measured}."
                      if probe["dead_runtime"] else
                      f"{agent}'s turn has had no tool call or output for {dur} and remains stuck after alerting the lead. Measured {measured}.")
            self._bg(b.escalate, "long-turn", f"agent {agent} (seat {seat.id})", detail, f"long-turn:{seat.id}:{started}")
        except Exception as e:
            self._fault(seat, "long-turn riley follow-up", e)

    @staticmethod
    def _voice_unmatched(p):
        src = p.get("source") if isinstance(p.get("source"), dict) else {}
        return src.get("kind") == "voice" and src.get("matched") is False

    def _interrupt_seat(self, seat):
        if seat.rec.get("owner") == "manager" and not seat.rec.get("observe"):
            self.holder.send_keys(seat.rec["tmux"], "Escape")

    def _cancel_request(self, r, **extra):
        r["status"] = "cancelled"
        r.update(extra)
        self._save_requests()
        seat = self.seats.get(r["seat_id"])
        if seat:
            self._interrupt_seat(seat)
        self._request_event(r, "request.cancelled", **extra)

    # ---- the peer link (the PC manager dials the server's; one connection, both directions) ---------------------------
    async def handle_peer_conn(self, reader, writer):
        try:
            req = json.loads(await asyncio.wait_for(reader.readline(), 5))
        except (OSError, ValueError, asyncio.TimeoutError):
            writer.close()
            return
        params = req.get("params") or {}
        good = (req.get("method") == "hello" and self.peer_cfg and params.get("peer")
                and hmac.compare_digest(str(params.get("token", "")), self.peer_cfg["token"]))
        if not good:
            writer.write((json.dumps({"id": req.get("id"), "ok": False, "error": {"reason": "the peer token is wrong"}}) + "\n").encode())
            await writer.drain()
            writer.close()
            return
        writer.write((json.dumps({"id": req.get("id"), "ok": True, "result": {"protocol": PROTOCOL, "host": self.host, "peer": self.peer_cfg["name"]}}) + "\n").encode())
        await writer.drain()
        await self._peer_run(str(params["peer"])[:40], reader, writer)

    async def _peer_dialer(self, pr):
        delay = getattr(self, "peer_retry", 1.0)
        while True:
            try:
                reader, writer, _ = await peerlink.dial(pr["address"], self.peer_cfg["token"], self.peer_cfg["name"])
            except peerlink.PeerError as e:
                self.peer_status[pr["name"]] = f"down: {e}"
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30.0)
                continue
            delay = getattr(self, "peer_retry", 1.0)
            await self._peer_run(pr["name"], reader, writer)
            await asyncio.sleep(delay)

    async def _peer_run(self, name, reader, writer):
        old = self.peer_sessions.get(name)
        if old:
            old.close()
        holder = {}

        async def handler(method, params):
            return await self._peer_dispatch(holder["s"], method, params)

        async def on_event(ev):
            await self._peer_event(holder["s"], ev)
        sess = peerlink.PeerSession(name, reader, writer, handler, on_event, self._peer_closed)
        holder["s"] = sess
        self.peer_sessions[name] = sess
        self.peer_status[name] = "up"
        self.publish({"event_id": ulid(), "seat_id": None, "kind": "peer.up", "ts": now_ms(), "host": self.host, "peer": name})
        asyncio.get_running_loop().create_task(self._peer_subscribe(sess))
        await sess.run()

    def _peer_closed(self, sess):
        if self.peer_sessions.get(sess.name) is sess:
            del self.peer_sessions[sess.name]
            self.peer_status[sess.name] = "down: the link ended"
            self.publish({"event_id": ulid(), "seat_id": None, "kind": "peer.down", "ts": now_ms(), "host": self.host, "peer": sess.name})
        for sub in [x for x in self.subs if x.get("peer_session") is sess]:
            self.subs.discard(sub)
            sub["q"].put_nowait(None)

    async def _peer_subscribe(self, sess):
        """Ask the other manager for its events, from the last one taken (replay by log position, never by comparing ids)."""
        since = self.peer_state.get(sess.name)
        try:
            await sess.call("peer.events", {"since": since} if since else {})
        except peerlink.PeerError as e:
            if "cursor_too_old" in str(e) and since:
                self.peer_state.pop(sess.name, None)
                store.atomic_write_json(self.peer_state_path, self.peer_state)
                self.publish({"event_id": ulid(), "seat_id": None, "kind": "peer.missed", "ts": now_ms(), "host": self.host, "peer": sess.name})
                try:
                    await sess.call("peer.events", {})
                except peerlink.PeerError:
                    pass

    async def _peer_event(self, sess, ev):
        if not isinstance(ev, dict) or not ev.get("event_id") or self.log.has(ev["event_id"]):
            return                                                    # the same event twice (a replay after a reconnect) is taken once
        self.publish(dict(ev, peer_origin=sess.name))
        if ev.get("kind") == "goal.record" and self._adopt_goal_record(ev):
            self._save()
        self.peer_state[sess.name] = ev["event_id"]
        store.atomic_write_json(self.peer_state_path, self.peer_state)
        # Buffered peer replay can otherwise run continuously through synchronous
        # log/cursor fsyncs. Give control sockets and local seats a turn between
        # committed events, while preserving the durable cursor-before-next-event order.
        await asyncio.sleep(0)

    async def _peer_dispatch(self, sess, method, params):
        """What the other manager may ask of this one: forward a client's message or request, ask who is here, and read events."""
        if method not in PEER_METHODS:
            raise Refused("a peer manager may forward messages and requests, ask who is here and read events, nothing else")
        if method == "booking.lookup":
            return await self._peer_booking_lookup(params)               # one fixed question; this method is on the manager link and nowhere else
        params = dict(params, client_id="peer:" + sess.name, _from_peer=True)           # a forwarded call is never forwarded on again
        if method == "host.wrapper_owner":
            return await self._local_wrapper_owner(params)
        if method == "goal.snapshot":
            return await self.goal_snapshot(params)
        if method == "peer.events":
            sub = Sub(seat=None, kinds=set(), q=asyncio.Queue(), held=[], peer=True, peer_session=sess)
            since = params.get("since")
            try:
                backlog = [e for e in (self.log.since(since) if since else []) if not e.get("peer_origin")]
            except store.CursorTooOld:
                raise Refused("cursor_too_old: that event id is not in the log any more, so nothing was replayed")
            self.subs.add(sub)

            async def pump():
                for ev in backlog:
                    await sess.push_event(ev)
                while True:
                    ev = await sub["q"].get()
                    if ev is None:
                        break
                    await sess.push_event(ev)
            asyncio.get_running_loop().create_task(pump())
            return {"subscribed": True, "replayed": len(backlog)}
        if method == "move.put":
            return await self._move_put(sess, params)
        if method == "move.start":
            return await self._move_start(sess, params)
        if method == "message":
            return await self.client_message(params)
        if method == "request":
            return await self.request(params)
        if method == "request.cancel":
            return await self.request_cancel(params)
        if method == "request.status":
            return await self.request_status(params)
        return await self.who(params)

    # ---- the walled trip PA's booking question --------------------------------------------------------------------
    async def _peer_booking_lookup(self, params):
        """Asked by the other manager: two dates in, the Mail Hub's answer out. The Hub's key, address and seat name are this manager's own. Nothing is
        published, logged or saved."""
        if not wall_rules.LOOKUP_ON:
            raise Refused("the booking lookup is off")
        try:
            return await asyncio.get_running_loop().run_in_executor(None, wall_rules.lookup, params)       # refuses anything but exactly the two dates
        except wall_rules.LookupRefused as e:
            raise Refused(str(e)) from None

    async def _seat_booking_lookup(self, seat, args):
        """The walled seat's flight_lookup. This machine has no Hub key: the manager that has it is asked over the manager link. The real references and
        surname stay here, in memory, under booking letters. The seat gets the letters and checked flight facts."""
        seat.trip_secrets = {}
        try:
            first, last = wall_rules.lookup_dates(args)
        except wall_rules.LookupRefused as e:
            raise Refused(str(e)) from None
        sessions = list(self.peer_sessions.values())
        if len(sessions) != 1:
            raise Refused("the lookup cannot be asked: the link to the server's manager is not up")
        try:
            answer = await sessions[0].call("booking.lookup", {"from": first, "to": last}, timeout=BOOKING_LOOKUP_S)
        except peerlink.PeerError as e:
            raise Refused(f"the lookup could not be asked: {str(e)[:300]}") from None
        try:
            view, secrets_by_letter = booking.prepare(answer, first, last)
        except booking.Stop as e:
            held = answer.get("withheld") if isinstance(answer, dict) else None
            return {"stop": str(e), "records_held_back": held if type(held) is int else "not known"}
        seat.trip_secrets = secrets_by_letter
        return view

    async def _seat_airline_window(self, seat, args):
        """The walled seat's airline_window. A typed stand-in is turned into the real value here and goes only to the window, which puts it into the
        matching field of the Find booking form or refuses."""
        secret = None
        named = booking.stand_in(args.get("text")) if args.get("action") == "type" else None
        if named:
            value = getattr(seat, "trip_secrets", {}).get(named)
            if value is None:
                raise Refused("there is no booking value for that stand-in. Call flight_lookup first")
            secret = {"kind": named[0], "value": value}
        try:
            result = await self.trip_window.call(args, seat.id, **({"secret": secret} if secret else {}))
        except trip_window.WindowRefused as e:
            raise Refused(str(e)) from None
        if args.get("action") == "hand_over":
            seat.trip_secrets = {}
        return result

    # ---- addressing and threads (plan 5c): a name and an optional place, never a channel id ---------------------------
    @staticmethod
    def _seat_channel(seat):
        return seat.rec.get("home_channel") or (seat.rec.get("bridge") or {}).get("channel_name") or ""

    def _known_hosts(self):
        """Host names recognised in trailing ` on <host>` suffixes: this manager's host, configured or connected peers, and desktop/server."""
        hosts = {"desktop", "server"} | {h.strip().lower() for h in os.environ.get("AGENTD_KNOWN_HOSTS", "").split(",") if h.strip()}
        if self.host:
            hosts.add(str(self.host).strip().lower())
        cfg = self.peer_cfg or {}
        if cfg.get("name"):
            hosts.add(str(cfg["name"]).strip().lower())
        for pr in cfg.get("peers") or ():
            if isinstance(pr, dict) and pr.get("name"):
                hosts.add(str(pr["name"]).strip().lower())
        hosts.update(str(n).strip().lower() for n in self.peer_sessions if str(n).strip())
        hosts.discard("")
        return hosts

    def _address_parts(self, to):
        """Parse "Alex" or "Alex in Frontend" -> (name, stripped_channel, full_channel_without_wrapper_tag)."""
        m = re.fullmatch(r"\s*(.+?)\s+in\s+(.+?)\s*", str(to or ""), re.I)
        if not m:
            n = str(to or "").strip()
            return (n, None, None)
        name, raw = m.group(1).strip(), m.group(2).strip()
        raw = re.sub(r"\s*\(\s*a wrapper agent,\s*through DevFlow\s*\)\s*$", "", raw, flags=re.I).strip() or raw
        chan, known = raw, self._known_hosts()
        for _ in range(2):
            chan = re.sub(r"\s*\(\s*a wrapper agent,\s*through DevFlow\s*\)\s*$", "", chan, flags=re.I).strip() or chan
            hm = re.search(r"\s+on\s+(\S+)\s*$", chan, re.I)
            if hm and hm.group(1).lower() in known:
                chan = chan[:hm.start()].strip() or chan
        return (name, chan or None, raw or None)

    def _parse_address(self, to):
        """"Alex" or "Alex in Frontend" (or a legacy choice ending in "on <known host>" / "(a wrapper agent, through DevFlow)") -> (name, channel or None)."""
        return self._address_parts(to)[:2]

    def _live_named(self, name, channel=None):
        out = []
        for x in self.seats.values():
            if x.rec["agent"].lower() != str(name).lower() or x.rec["state"] == "ended" or x.rec.get("job") or x.rec.get("service") or x.rec.get("owner") != "manager" or x.rec.get("observe"):
                continue
            if channel and channel.lower() not in self._seat_channel(x).lower():
                continue
            out.append(x)
        return out

    def _local_named(self, name, channel, raw_channel=None):
        """Match live local seats, trying full channel text before stripping a known ` on <host>` suffix."""
        if raw_channel and raw_channel != channel:
            hit = self._live_named(name, raw_channel)
            if hit:
                return hit
        return self._live_named(name, channel)

    def _save_threads(self):
        cutoff = now_ms() - 24 * 3600 * 1000
        for tid in [t for t, th in self.threads.items() if th.get("last_activity", 0) < cutoff]:
            del self.threads[tid]
        store.atomic_write_json(self.threads_path, self.threads)

    def _thread_note(self, tid, p):
        """A message in a thread reached this manager: remember who wrote last (a reply goes there), keep the highest hop count, and let a person
        reset it, so a human answer always lets the conversation go on."""
        th = self.threads.setdefault(tid, {"thread_id": tid, "origin": {"agent": p.get("from"), "channel": p.get("channel")}, "hops": 0, "window": [],
                                           "created_at": now_ms(), "last_activity": now_ms()})
        th["hops"] = 0 if p.get("sender_kind") == "person" else max(th["hops"], int(p.get("hops") or 0))
        th["last_from"] = {"agent": p.get("from"), "channel": p.get("channel") or ""}
        th["last_activity"] = now_ms()
        self._save_threads()
        return th

    def _has_channel(self, channel):
        """True if any non-ended seat on this manager sits in `channel`."""
        want = str(channel or "").strip().lower()
        return bool(want) and any(want in self._seat_channel(x).lower() for x in self.seats.values() if x.rec["state"] != "ended")

    async def _agent_send(self, seat, to, text, thread_id=None, expects_reply=True):
        """An agent writes to an agent or person by name (and place). Joined seats resolve via DevFlow channel participants and send through
        the channel route first; unjoined seats (or local test seats DevFlow does not know) fall back to local and peer manager seats."""
        name, channel, raw_channel = self._address_parts(to)
        if not name or not isinstance(text, str) or not text.strip():
            raise Refused("a message needs a name and text")
        allowed = seat.rec.get("allowed_targets")
        if allowed is not None and name.lower() not in [str(x).lower() for x in allowed]:
            raise Refused(f"this seat may only message: {', '.join(allowed) or 'nobody'}")
        th = self.threads.get(thread_id) if thread_id else None
        if thread_id and th is None:
            raise Refused("no such thread")
        now = now_ms()
        if th:
            recent = [t for t in th["window"] if now - t < THREAD_RATE[1]]
            if len(recent) >= THREAD_RATE[0]:
                raise Refused("too many messages in this thread in the last minute. Wait before sending more.")
            if th["hops"] + 1 > HOP_LIMIT:
                raise Refused(f"this conversation has reached {HOP_LIMIT} agent messages. A person must reply before it can go on.")
        thread_id = thread_id or ulid()
        hops = (th["hops"] if th else 0) + 1
        mid = ulid()
        env = {"id": mid, "from": seat.rec["agent"], "channel": self._seat_channel(seat), "text": text, "sender_kind": "agent",
               "thread_id": thread_id, "hops": hops, "expects_reply": expects_reply}
        b = seat.bridge
        if b and b.joined:
            res = await self._send_via_devflow(seat, to, name, channel, text, allow_seat_fallback=True,
                                               raw_channel=raw_channel, expects_reply=expects_reply)
            if res is not None:
                if res.get("posted"):
                    th = self._thread_note(thread_id, dict(env, sender_kind="agent"))
                    th["hops"], th["window"] = hops, [t for t in th["window"] if now - t < THREAD_RATE[1]] + [now]
                    th["last_from"] = {"agent": res["agent"], "channel": res.get("channel") or ""}
                    self._save_threads()
                    return dict(res, thread_id=thread_id)
                return res
        local = self._local_named(name, channel, raw_channel)
        if len(local) > 1:
            return {"choices": [f"{x.rec['agent']} in {self._seat_channel(x) or '?'} on {self.host}" for x in local]}
        if local:
            result = await self.seat_message(dict(env, seat_id=local[0].id))
            self._enqueue_copy(seat, local[0].rec["agent"], text, mid)
        else:
            try:
                if not self._has_peers():
                    if channel and not (self._has_channel(channel) or (raw_channel and self._has_channel(raw_channel))):
                        raise Refused(f"no such channel {channel!r}")
                    raise Refused(f"nobody called {to!r} is reachable through this manager")
                result = await self._forward("message", dict(env, to=to), name)
                if result.get("choices"):
                    return result
            except Refused as e:
                msg = str(e).replace(". Send it again with the same id: a repeat is safe.", "")
                if "nobody called" not in msg:
                    raise Refused(msg)
                if channel and not (self._has_channel(channel) or (raw_channel and self._has_channel(raw_channel))):
                    raise Refused(f"no such channel {channel!r}")
                raise Refused(msg)
        th = self._thread_note(thread_id, dict(env, sender_kind="agent"))               # the sender's own record: hops and the rate window
        th["hops"], th["window"] = hops, [t for t in th["window"] if now - t < THREAD_RATE[1]] + [now]
        if not local:
            th["last_from"] = {"agent": name, "channel": channel or ""}                    # the other machine holds the target: a later reply from here goes to it
        self._save_threads()
        return dict(result, thread_id=thread_id)

    async def _send_via_devflow(self, seat, to, name, channel, text, allow_seat_fallback=False, raw_channel=None,
                                expects_reply=True):
        """Resolve a target through DevFlow channel participants (agents and humans like the owner) and send through the channel route (same-channel
        post or cross-channel message), matching collab_helper."""
        b = seat.bridge
        gone = Refused(f"nobody called {to!r} is reachable through this manager")
        if not b or not b.joined:
            raise gone
        loop = asyncio.get_running_loop()
        channels = [raw_channel, channel] if raw_channel and channel and raw_channel != channel else [channel]
        found, unknown_channel, tried_channel = None, False, channel
        for idx, tried_channel in enumerate(channels):
            found, unknown_channel = await loop.run_in_executor(None, b.find_targets, name, tried_channel)
            if found is None:
                if allow_seat_fallback and (self._local_named(name, channel, raw_channel) or self._has_peers()):
                    return None
                raise gone
            if unknown_channel and idx + 1 < len(channels):
                continue
            break
        if unknown_channel:
            if allow_seat_fallback and self._local_named(name, channel, raw_channel):
                return None
            raise Refused(f"no such channel {tried_channel!r}")
        if not found:
            if allow_seat_fallback and self._local_named(name, channel, raw_channel):
                return None
            if tried_channel:
                raise Refused(f"nobody called {name!r} is reachable in {tried_channel!r}")
            raise gone
        # Deduplicate exact (channelId, lower-name) pairs while keeping order.
        deduped, seen = [], set()
        for m in found:
            key = (m.get("channelId"), str(m.get("name") or "").lower())
            if key not in seen:
                seen.add(key)
                deduped.append(m)
        found = deduped
        # A human participant (e.g. the owner) is present in every channel: without an explicit `in <channel>`, address them in the sender's channel.
        if not channel and len(found) > 1:
            own_people = [m for m in found if m.get("channelId") == b.channel_id and m.get("runtime") == "user"]
            if own_people and all(m.get("runtime") == "user" for m in found):
                found = own_people[:1]
        if len(found) > 1:
            names = [str(m.get("channelName") or m["channelId"]) for m in found]
            choices = [
                f"{m['name']} in {m['channelId'] if names.count(m.get('channelName') or m['channelId']) > 1 else (m.get('channelName') or m['channelId'])}"
                for m in found
            ]
            return {"choices": choices}
        m = found[0]
        if m["channelId"] == b.channel_id and m.get("runtime") != "user":
            st = str(m.get("status") or "").lower()
            if (m.get("stoppedOnPurpose") or (not m.get("agentId") and st == "offline")) and not self._live_named(m["name"], b.channel_name):
                raise Refused(f"{m['name']} is offline in {m.get('channelName') or b.channel_name or 'this channel'} and cannot be reached right now")
        addressed = re.search(r"@" + re.escape(m["name"]) + r"(?![A-Za-z0-9_-])", text, re.I)
        content = text if addressed else f"@{m['name']} {text}"
        reply_metadata = {"expectsReply": False} if not expects_reply else None
        if m["channelId"] == b.channel_id:
            res = await self._post_direct(seat, b, m["name"], content, reply_metadata)
        else:
            res = await loop.run_in_executor(None, b.post_cross_channel, m["channelId"], content, [m["name"]], reply_metadata)
        if not isinstance(res, dict) or res.get("success") is not True:
            err = str((res or {}).get("error") if isinstance(res, dict) else res or "refused").strip()
            # /api/agent wraps errors with `[<domain>.<action>] `; unwrap it so cross-channel `Not sent:` refusals pass straight through in plain words.
            err = re.sub(r"^\[[a-z]+\.[a-z_]+\]\s*", "", err, flags=re.I)
            if err.lower().startswith("not sent:"):
                raise Refused(err)
            if isinstance(res, dict) and res.get("transport"):
                raise Refused(f"DevFlow did not answer for the message to {m['name']}: {err}. The manager tried {DIRECT_POST_TRIES} times with the same id, so it may have arrived once. Send it again if {m['name']} does not react: a repeat is safe")
            raise Refused(f"DevFlow did not take the message for {m['name']}: {err}")
        data = res.get("data") if isinstance(res.get("data"), dict) else {}
        note = data.get("wakeNote") or res.get("wakeNote")
        return {"posted": True, "via": "devflow", "agent": m["name"], "channel": m.get("channelName"), "status": m.get("status"), **({"note": note} if note else {})}

    async def _post_direct(self, seat, b, name, content, client_metadata=None):
        """A direct message into the sender's own channel. It keeps ONE id across every try, so DevFlow stores it once however many times it arrives (the
        id is the sender's, `clientMessageId`), and it is tried again when no answer came back: a timeout while DevFlow is busy used to drop the message and
        leave the owner of a task idle for two hours (Jack and Dixon, M4c, 15 Nov). A refusal that DevFlow answered is final and never retried."""
        loop = asyncio.get_running_loop()
        mid, res = ulid(), None
        for attempt in range(DIRECT_POST_TRIES):
            res = await loop.run_in_executor(
                None, lambda: b.post(content, [name], message_id=mid, client_metadata=client_metadata,
                                     timeout=DIRECT_POST_TIMEOUT_S))
            if not isinstance(res, dict) or res.get("success") is True or not res.get("transport"):
                return res
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.retry", "ts": now_ms(), "host": self.host, "to": name, "attempt": attempt + 1, "error": str(res.get("error"))[:120]})
            if attempt + 1 < DIRECT_POST_TRIES:
                await asyncio.sleep(self.direct_retry_s * (attempt + 1))
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.undelivered", "ts": now_ms(), "host": self.host, "to": name, "error": str((res or {}).get("error"))[:120]})
        return res

    async def _thread_auto_reply(self, seat, thread_id, text):
        """The turn that answered an agent's message ended: its closing words go back through the thread, with no helper and no chance to forget."""
        th = self.threads.get(thread_id)
        if not th or not th.get("last_from"):
            return
        back = th["last_from"]
        try:
            await self._agent_send(seat, f"{back['agent']} in {back['channel']}" if back.get("channel") else back["agent"], text, thread_id=thread_id, expects_reply=False)
        except Refused as e:                                                  # over the hop or rate limit, or the other side is gone: say so, never loop
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "thread.reply_failed", "ts": now_ms(), "host": self.host,
                          "thread_id": thread_id, "reason": str(e)})

    def _has_peers(self):
        return bool(self.peer_cfg and (self.peer_cfg["peers"] or self.peer_cfg["listen"]))

    async def peer_status_report(self, _p):
        return {"name": (self.peer_cfg or {}).get("name"), "peers": {n: self.peer_status.get(n, "down") for n in
                [x["name"] for x in (self.peer_cfg or {}).get("peers", [])] + list(self.peer_sessions)}}

    async def _forward(self, method, p, name, quick=False):
        """The seat is not on this machine: find it on a peer (exact name) and forward the call there. Not found, ambiguous and a dead link
        are plain refusals. A forwarded call carries the caller's id, so repeating it after a failure is safe.
        `quick` is for a registered client (the voice), which waits only a few seconds: after PEER_QUICK_S the client is told the peer is busy (PeerBusy)
        and the call goes on in the background under its id. The client asks again with the same id and gets the same call's answer, never a second call."""
        sessions = list(self.peer_sessions.values())
        if len(sessions) == 1:                                    # one peer (two machines): ask it directly, one round trip instead of two
            send = {k: v for k, v in p.items() if k not in ("client_id", "_from_peer")}
            try:
                if quick:
                    return await self._peer_call_quick(sessions[0], method, send, name)
                return dict(await sessions[0].call(method, send), via=sessions[0].name)
            except peerlink.PeerError as e:
                if "nobody called" in str(e):
                    raise Refused(f"nobody called {name!r} is reachable")
                raise Refused(f"{e}. Send it again with the same id: a repeat is safe.")
        found = []
        for sess in sessions:
            try:
                r = await sess.call("who", {"query": name})
            except peerlink.PeerError:
                continue
            found += [(sess, w) for w in r.get("online", []) if str(w.get("agent", "")).lower() == str(name).lower()]
        if len(found) > 1:
            raise Refused("more than one agent has that name: " + ", ".join(f"{w['agent']} on {w.get('host')}" for _s, w in found))
        if not found:
            down = [n for n, st in self.peer_status.items() if st != "up"]
            raise Refused(f"nobody called {name!r} is reachable" + (f" (the link to {', '.join(down)} is down, so agents there cannot be reached right now)" if down else ""))
        sess = found[0][0]
        send = {k: v for k, v in p.items() if k not in ("client_id", "_from_peer")}
        try:
            return dict(await sess.call(method, send), via=sess.name)
        except peerlink.PeerError as e:
            raise Refused(f"{e}. Send it again with the same id: a repeat is safe.")

    async def _peer_call_quick(self, sess, method, send, name):
        """A forwarded client call that never holds its client longer than PEER_QUICK_S. The call runs as one task per (method, id) while it is running: a
        repeat joins it instead of making a second call. Once it has finished nothing is kept: a repeat asks the peer again, and the peer answers a repeated
        id with the same reply and runs nothing twice (`duplicate` for a message). Raises PeerBusy while it is still running, PeerError (as a plain call would)
        when it failed."""
        ident = send.get("request_id") or send.get("id")
        key = (method, ident) if ident else None
        t = self._forwards.get(key) if key else None
        if t is None:
            async def go():
                return dict(await sess.call(method, send, timeout=PEER_SLOW_CALL_S), via=sess.name)
            t = asyncio.ensure_future(go())
            if key:
                self._forwards[key] = t

                def finished(d, key=key):
                    d.cancelled() or d.exception()                          # read it: a failure is the next repeat's to retry, never an unretrieved-exception warning
                    if self._forwards.get(key) is d:
                        del self._forwards[key]
                t.add_done_callback(finished)
        await asyncio.wait({t}, timeout=PEER_QUICK_S)
        if not t.done():
            raise PeerBusy(f"the other machine's manager has not answered yet (it is busy). The call is still going: ask again with the same id ({ident or 'no id'}) for its answer.")
        return t.result()

    async def client_message(self, p):
        """A registered client sends a message to an agent by name (it cannot learn a seat id). Same rules as any message: held when the seat cannot
        take it, the same id is one message, voice that is not matched cannot interrupt."""
        text = p.get("text")
        if not isinstance(text, str) or not text.strip():
            raise Refused("a message needs text")
        want, place, raw_place = self._address_parts(p.get("to"))
        live = self._local_named(want, place, raw_place)
        cid = p.get("client_id")
        name = (self.clients.get(cid) or {}).get("name") or cid or "client"
        mid = p.get("id") or ulid()
        if not live and not p.get("_from_peer") and self._has_peers():
            return await self._forward("message", dict(p, id=mid, **{"from": p.get("from") or name}), p.get("to"), quick=True)
        if not live:
            raise Refused(f"nobody called {p.get('to')!r} is run by this manager")
        if len(live) > 1:
            return {"choices": [f"{x.rec['agent']} in {self._seat_channel(x) or '?'} on {self.host}" for x in live]}
        seat = live[0]
        from_agent = bool(p.get("_from_peer")) and p.get("sender_kind") == "agent"             # an agent's message forwarded by the other machine
        sent = await self.seat_message({"seat_id": seat.id, "id": mid, "from": p.get("from") or name, "text": text, "channel": p.get("channel") or "",
                                        "expects_reply": bool(p.get("expects_reply", True)), "source": p.get("source"), "quiet": bool(p.get("quiet")),
                                        "delivery": p.get("delivery") or "next_boundary", "sender_kind": "agent" if from_agent else "person",
                                        **({"thread_id": p["thread_id"], "hops": p.get("hops")} if from_agent and p.get("thread_id") else {})})
        return dict(sent, seat_id=seat.id, agent=seat.rec["agent"])

    async def request(self, p):
        rid, text = p.get("request_id"), p.get("text")
        if not isinstance(rid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", rid):
            raise Refused("a request needs a request_id of 8 to 64 letters, digits, dash or underscore")
        if not isinstance(text, str) or not text.strip():
            raise Refused("a request needs text")
        if rid in self.requests:
            r = self.requests[rid]
            return {"request_id": rid, "seat_id": r["seat_id"], "accepted": True}            # the same reply for a repeated id
        sup = p.get("supersedes")
        if (sup or p.get("delivery") == "interrupt") and self._voice_unmatched(p):
            raise Refused("voice that was not matched to the speaker cannot cancel, replace or interrupt work")
        live = [x for x in self.seats.values() if x.rec["agent"].lower() == str(p.get("to", "")).lower() and x.rec["state"] != "ended"
                and x.rec.get("owner") == "manager" and not x.rec.get("observe")]
        if not live and not p.get("_from_peer") and self._has_peers():
            return await self._forward("request", dict(p, **{"from": p.get("from") or (self.clients.get(p.get("client_id")) or {}).get("name") or p.get("client_id") or "client"}), p.get("to"), quick=True)
        if not live:
            raise Refused(f"nobody called {p.get('to')!r} is run by this manager")
        if len(live) > 1:
            raise Refused("more than one seat has that name here: " + ", ".join(x.id for x in live))
        seat = live[0]
        finished = None
        if sup:
            old = self.requests.get(sup)
            if old is None:
                raise Refused("no such request to replace")
            if old["status"] == "running":
                self._cancel_request(old, superseded_by=rid)
                text = f"{old['text']}\n\n(Update to the request above, which replaces it: {text})"
            else:
                finished = {"request_id": sup, "status": old["status"], "text": old.get("result")}
        r = {"request_id": rid, "seat_id": seat.id, "to": seat.rec["agent"], "text": p["text"] if not sup or finished else text, "status": "running", "ts": now_ms(),
             "source": p.get("source"), "client": p.get("client_id")}
        self.requests[rid] = r
        self._save_requests()
        try:
            sent = await self.seat_message({"seat_id": seat.id, "id": rid, "from": p.get("from") or p.get("client_id") or "client", "text": text, "channel": p.get("channel") or "",
                                            "expects_reply": False, "request_id": rid, "source": p.get("source"), "quiet": bool(p.get("quiet")),
                                            "delivery": p.get("delivery") or "next_boundary", "sender_kind": "person"})
        except Refused:
            del self.requests[rid]
            self._save_requests()
            raise
        out = {"request_id": rid, "seat_id": seat.id, "accepted": True}
        if sent.get("queued"):                                           # accepted but held (the seat is blocked, starting or unavailable): say so in the reply
            out["queued"] = True
            if sent.get("reason_text"):
                out["reason_text"] = sent["reason_text"]
        if finished:
            out["already_finished"] = finished
        return out

    async def request_status(self, p):
        """What this manager knows of one request, for a client that lost track of it (the voice after a slow or broken connection): it reads this
        instead of guessing. `known` is True (with `status`: running, result or cancelled, and `text` once it has a result), False (this manager and its
        peer have no such request: it never arrived, or it is older than the record) or None (the other machine has not said yet: ask again)."""
        rid = p.get("request_id")
        if not isinstance(rid, str) or not rid:
            raise Refused("a request status needs a request_id")
        r = self.requests.get(rid)
        if r is not None:
            out = {"request_id": rid, "known": True, "status": r["status"], "to": r.get("to"), "seat_id": r.get("seat_id"), "ts": r.get("ts")}
            if r.get("result"):
                out["text"] = r["result"]
            return out
        if p.get("_from_peer") or not self.peer_sessions:
            return {"request_id": rid, "known": False}
        flying = self._forwards.get(("request", rid))
        if flying is not None and not flying.done():                       # the request itself is still on its way to the other machine
            return {"request_id": rid, "known": None, "reason": "the request is still being passed to the other machine"}
        unsure = False
        for sess in list(self.peer_sessions.values()):
            try:
                res = await self._peer_call_quick(sess, "request.status", {"request_id": rid}, rid)
            except PeerBusy:
                unsure = True
                continue
            except peerlink.PeerError:
                unsure = True                                                  # the link is down, failed, or the peer is an older manager that cannot say: that is not "no such request"
                continue
            if res.get("known"):
                return dict(res, via=sess.name)
        return {"request_id": rid, "known": None, "reason": "the other machine's manager has not answered"} if unsure else {"request_id": rid, "known": False}

    async def request_cancel(self, p):
        r = self.requests.get(p.get("request_id"))
        if r is None and not p.get("_from_peer") and self.peer_sessions:
            send = {k: v for k, v in p.items() if k not in ("client_id", "_from_peer")}
            for sess in list(self.peer_sessions.values()):                 # the request may be running on the other machine
                try:
                    return dict(await sess.call("request.cancel", send), via=sess.name)
                except peerlink.PeerError as e:
                    if "no such request" not in str(e):
                        raise Refused(f"{e}. Try again.")
        if r is None:
            raise Refused("no such request")
        if self._voice_unmatched(p):
            raise Refused("voice that was not matched to the speaker cannot cancel work")
        if r["status"] != "running":
            return {"request_id": r["request_id"], "already_finished": {"status": r["status"]}}
        self._cancel_request(r)
        return {"request_id": r["request_id"], "cancelled": True}

    def _request_reply(self, seat, a):
        """The agent's explicit answer. Only a running request of this seat takes it; anything from a cancelled one is dropped."""
        r = self.requests.get(a.get("request_id"))
        if r is None or r["seat_id"] != seat.id:
            raise Refused("that request is not yours or does not exist")
        if r["status"] != "running":
            return {"dropped": True, "why": "the request has ended"}                  # exactly one reply: a superseded request's late text goes nowhere
        text = str(a.get("text") or "")
        if a.get("progress"):
            self._request_event(r, "request.progress", text=text)
            return {"ok": True, "progress": True}
        r["status"], r["result"] = "result", text
        self._save_requests()
        self._request_event(r, "request.result", text=text)
        return {"ok": True}

    def _apply(self, seat, events, persist=True):
        for ev in events:
            if hasattr(self, "compaction") and ev.get("kind") in (
                "turn.started", "turn.ended", "tool.call", "tool.result",
                "seat.unavailable", "seat.available", "seat.blocked", "seat.state",
            ):
                if ev.get("kind") == "turn.started":
                    self.compaction.mark_work_activity(seat)
                self.compaction.bump_revision(seat, ev.get("kind", "state"))
            if ev["kind"] in ("turn.ended", "stop.continued"):
                self._settle_drive_goal_turn(seat)
            if ev["kind"] == "seat.unavailable" and ev.get("reason") == "usage_limit":
                seat.outage_at = ev.get("source_ts") or ev.get("ts") or now_ms()
                live = self._live_allowance(seat, ev)
                if live:                       # the account's own newest reading says there is allowance: this outage is stale (an old record read again). Not published, not announced.
                    print(f"agentd: usage limit not held for {seat.rec['agent']}: {live[2]}", file=sys.stderr, flush=True)
                    seat.tracker.unavailable = None
                    continue
            if ev["kind"] in ("tool.call", "tool.result"):
                self._ask_watch(seat, ev)
            try:
                self._bg_event(seat, ev)                       # first: it may say "working" for an idle that is not one
                self._refresh_event(seat, ev)
                if ev.get("kind") != "seat.state":
                    self._watch_stale_share(seat, ev)
            except Exception as e:
                self._fault(seat, "background command / overnight refresh", e)
            svc = bool(seat.rec.get("service"))
            if not svc or self._service_event(seat, ev):            # a service seat has no jobs, replies, tasks, requests, goal or bridge to watch: only its own turn
                self.publish(ev)
            if approved_continuation.remember_turn_evidence(seat.rec, ev):
                self._save()
            for stage, fn in (() if svc else (("jobs", self._watch_job), ("reply watch", self._watch_reply), ("task evidence", self._watch_task_evidence), ("idle seed", self._watch_idle_seed), ("requests", self._watch_requests), ("long turn", self._watch_long_turn), ("goal loop", self._watch_goal_loop), ("error loop", self._watch_error_loop), ("bridge", self._bridge_event))):
                try:
                    fn(seat, ev)
                except Exception as e:
                    self._fault(seat, stage, e)
            if ev["kind"] == "seat.state":
                seat.rec["state"] = ev["state"]
                seat.rec["state_detail"] = ev.get("detail")
                seat.rec["state_since"] = ev.get("ts") or now_ms()   # how long it has been in this state: DevFlow's auto-compact guard needs "idle for 2 minutes"
                if seat.hold or seat.rec.get("deferred_reply"):
                    self._flush_hold(seat)
                if ev["state"] == "idle" and seat.rec.get("goal_loop"):
                    asyncio.get_running_loop().create_task(self._clear_looping_goal(seat))    # a goal caught looping: the seat's idle event is the trigger to clear it
                if ev["state"] == "idle" and seat.rec.get("pending_goal"):
                    asyncio.get_running_loop().create_task(self._run_pending_goal(seat))    # a goal queued while the seat was busy: its idle event is the trigger
                if ev["state"] == "idle" and seat.rec.get("parked_goal"):
                    asyncio.get_running_loop().create_task(self._wake_parked_goal(seat))
                if ev["state"] == "idle" and seat.rec.get("pending_switch"):
                    asyncio.get_running_loop().create_task(self._run_pending_switch(seat))   # a model switch queued while the seat was busy: its idle event is the trigger
                if ev["state"] == "idle":
                    self._context_refresh_at_idle(seat)
                    self._wake_approved_continuation(seat)
                    self._maybe_respawn_stale_share(seat)
                    if hasattr(self, "compaction"):
                        self.compaction.schedule_idle_candidate(seat, refused_cls=Refused)
            elif ev["kind"] == "usage" and ev.get("context_pct") is not None and seat.rec.get("runtime", "claude") != "claude":
                # Codex gives its context window and token use with every answer (codex_adapter.records_for): the CTX bar for a seat with no status line
                old = seat.rec.get("status") or {}
                if ev["context_pct"] != old.get("context_pct"):
                    seat.rec["status"] = dict(old, context_pct=ev["context_pct"], context_window_size=ev.get("context_window_size"), context_tokens=ev.get("input"),
                                              model=seat.rec.get("model"))
                    if seat.bridge and seat.bridge.joined:
                        seat.context_posted_ms = now_ms()
                        self._bg(seat.bridge.context_health, seat.id, dict(seat.rec["status"]), None)
                    if hasattr(self, "compaction") and seat.rec.get("state") == "idle" and seat.id not in self.compaction._auto_timers:
                        self.compaction.schedule_idle_candidate(seat, refused_cls=Refused)
            elif ev["kind"] in ("message.seen", "message.delivered"):
                seat.unconfirmed.pop(ev.get("id"), None)
                self._wake_queued_model(seat)
                self._wake_approved_continuation(seat)
                if ev["kind"] == "message.seen":
                    getattr(seat, "answers_waiting", {}).pop(ev.get("id"), None)
            elif ev["kind"] == "seat.unavailable":
                seat.outage_at = ev.get("source_ts") or ev.get("ts") or now_ms()
                self._arm_reset_timer(seat)
                if ev.get("reason") in ("usage_limit", "credit"):
                    try:                                       # the provider's own limit signal is the whole trigger: no timer and no polling (task 958c432b)
                        asyncio.get_running_loop().create_task(self._failover(seat, dict(ev)))
                    except RuntimeError:
                        pass
            elif ev["kind"] == "seat.available":
                self._cancel_reset_timer(seat)
                seat.attempts = {}
                if seat.hold or seat.rec.get("deferred_reply"):
                    self._flush_hold(seat)  # the limit cleared or the login came back: release what was held
                else:
                    self._wake_queued_model(seat)
                self._wake_approved_continuation(seat)
            if ev.get("real_answer") and seat.rec.get("runtime", "claude") == "claude":
                try:
                    self._account_answered(seat, ev)
                except Exception as e:
                    self._fault(seat, "clearing the account's limit", e)
        if persist:
            if seat.follower:
                seat.rec["published_offset"] = seat.follower.offset
            self._save()

    # ---- following a seat's transcript ------------------------------------------------------------------------
    def _context_for(self, seat):
        if seat.rec.get("observe") or seat.rec.get("service") or seat.rec.get("job"):
            return None
        if seat.context_capture is None:
            logical = seat.rec.setdefault("logical_session_id", seat.id)
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical):
                raise ValueError("invalid logical session identity")
            marker = seat.rec.setdefault("context", {})
            seat.context_capture = ContextCapture(
                os.path.join(self.dir, "context", logical),
                marker,
                on_record=lambda rec, s=seat: self.compaction.on_captured_record(s, rec),
            )
        return seat.context_capture

    def _logical_for(self, p, session_id):
        """The logical session a started seat belongs to. A switch names it. A seat that resumes a conversation some earlier seat recorded keeps that seat's
        logical session, so a respawn, a crash recovery or a model switch never starts a second history for the same agent."""
        if p.get("logical_session_id"):
            return str(p["logical_session_id"])
        for other in self.seats.values():
            if other.rec.get("session_ref") == session_id and other.rec.get("logical_session_id"):
                return other.rec["logical_session_id"]
        return None

    def _context_backfill(self, seat, capture, path):
        """Read a Claude seat's whole transcript into its conversation file. A 42 MB history took 17 s inline, and every message and event waited for it: the read
        runs on a worker thread, one seat at a time, and the manager's own loop applies the result (review, 17 Nov 2026)."""
        def records():
            history = Follower(path, from_start=True) if path else None
            if history:
                history.offset = int((seat.rec.get("context") or {}).get("hydrated_offset") or 0)      # a switched seat's transcript starts with history the file already holds
                for batch in history.iter_with_offsets():
                    for r, _end in batch:
                        yield r
        capture._recover_conflict = True
        capture._native_path = path
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            capture.finish_claude(records())              # no running loop (a plain unit test): do it in place
            self._note_context_conflict_quarantined(seat, capture)
            return
        gate = self.__dict__.setdefault("_context_gate", asyncio.Semaphore(1))
        async def run():
            try:
                async with gate:
                    if seat.context_capture is not capture:
                        return                           # the seat ended before its turn came
                    await loop.run_in_executor(None, lambda: capture.backfill_claude(records()))
                if seat.context_capture is capture:
                    capture.complete_claude_backfill()
                    self._note_context_conflict_quarantined(seat, capture)
                    self._save()
            except Exception as e:
                if seat.context_capture is capture:
                    self._context_problem(seat, e)
            finally:
                if seat.context_capture is not capture:
                    capture.close()                      # the seat ended while this ran: nobody else will close it
        seat.context_backfill = loop.create_task(run())

    def _close_context(self, seat):
        """Close a seat's conversation file. A backfill still running on its worker thread is writing through that descriptor: closing it now could send those writes
        to whatever file reuses the number, so the backfill closes the file itself when it returns."""
        capture, seat.context_capture = seat.context_capture, None
        if not capture:
            return
        backfill = seat.context_backfill
        if backfill is not None and not backfill.done():
            capture.abort = True                         # the worker stops at its next record instead of finishing a long history for nobody
            return
        capture.close()

    def _context_problem(self, seat, error):
        marker = seat.rec.setdefault("context", {})
        problem = mask_text(str(error))[:240]
        previous = marker.get("problem")
        marker.update(complete=False, problem=problem)
        if previous != problem:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "context.capture_failed", "ts": now_ms(),
                          "host": self.host, "why": problem})
        self._save()

    def _context_event(self, seat, ad, event):
        if seat.rec["runtime"] == "codex" and getattr(seat, "cold_native_id", None) and seat.context_capture is None:
            # Cold recovery must read the old completed journal before opening
            # a writer on the replacement. The native startup export supplies
            # anything the app-server announces while it is still fenced.
            return
        try:
            capture = self._context_for(seat)
            if capture:
                capture.event(event)
        except Exception as e:
            self._context_problem(seat, e)

    def _context_phase(self, seat, phase, native):
        try:
            capture = self._context_for(seat)
            if not capture:
                return
            if phase == "replay.begin":
                capture.bind(seat.rec["runtime"], self._context_account(seat), native)
                capture.replay_begin()
            else:
                capture.replaying = False
                if phase == "replay.failed":
                    capture.marker.update(complete=False, problem="the native conversation replay failed")
        except Exception as e:
            self._context_problem(seat, e)

    def _note_context_conflict_quarantined(self, seat, capture):
        info = getattr(capture, "conflict_quarantine", None)
        if not info:
            return
        if (seat.rec.get("context_conflict_quarantine") or {}).get("path") == info.get("path"):
            return
        seat.rec["context_conflict_quarantine"] = dict(info)
        self._save()
        self.publish({
            "event_id": ulid(),
            "seat_id": seat.id,
            "kind": "context.conflict_quarantined",
            "ts": now_ms(),
            "host": self.host,
            "path": info["path"],
            "runtime": info.get("runtime"),
            "native_session": info.get("native_session"),
            "why": info.get("reason"),
        })
        if seat.bridge and seat.bridge.joined:
            agent = seat.rec["agent"]
            what = (
                f"{agent}'s native history disagreed with its durable copy during restore. "
                f"The seat came up on the durable copy and saved the conflicting native export at {info['path']} for inspection."
            )
            self._bg(seat.bridge.escalate, "driver-notice", f"agent {agent} (seat {seat.id})", what,
                     f"context-conflict:{seat.id}:{info['path']}", "")

    async def _context_adapter_ready(self, seat, ad, fresh=False):
        try:
            capture = self._context_for(seat)
            if not capture:
                return
            rt = seat.rec["runtime"]
            if capture.binding is None:
                capture.bind(rt, self._context_account(seat), ad.thread_id)
            if rt == "codex":
                # Codex does not persist a zero-turn rollout. A native fresh-start
                # receipt proves this is empty. A failed resume never does.
                capture.finish_codex({"id": ad.thread_id, "turns": []} if fresh else await ad.export_history(), recover_conflict=True)
            elif not getattr(ad, "running", 0) and seat.rec["state"] not in ("working", "tool"):
                capture.finish_acp(capture.replay_records(), idle=True, recover_conflict=True)
            self._note_context_conflict_quarantined(seat, capture)
            self._save()
        except Exception as e:
            self._context_problem(seat, e)

    def _context_refresh_at_idle(self, seat):
        capture = seat.context_capture
        if not capture or not capture.loading or seat.rec.get("state") != "idle" or seat.context_refresh:
            return
        ad = self.adapters.get(seat.id)
        if not ad or getattr(ad, "running", 0) or getattr(ad, "turn_id", None):
            return
        async def refresh():
            try:
                if seat.rec["runtime"] != "codex":
                    capture.discard_pending_at_idle()
                    await ad.reattach(ad.thread_id)
                await self._context_adapter_ready(seat, ad)
            except Exception as e:
                self._context_problem(seat, e)
            finally:
                seat.context_refresh = None
        seat.context_refresh = asyncio.create_task(refresh())

    HISTORY_MOUNT_FILE = ".devflow-history-mount"

    def _hold_history_folder(self, rec):
        """A seat whose history is another folder mounted over Claude's own project folder has an EMPTY folder underneath, and mounts are private to the seat. Every other Claude on this
        machine shares ~/.claude, sees an empty project folder, and its daily tidy-up removes it. Linux then drops the mount inside the seat without a word, and the seat writes its
        history where nobody reads (24-25 Nov 2026: three seats; SG-2-AB9VN-0040). The tidy-up leaves files it does not know, so one of ours underneath keeps the folder."""
        if rec.get("runtime", "claude") != "claude" or rec.get("observe") or rec.get("isolated_user") or not rec.get("cwd") or not rec.get("transcript"):
            return
        folder = project_dir(rec["cwd"])
        if os.path.realpath(os.path.dirname(rec["transcript"])) == os.path.realpath(folder):
            return                                                             # no other folder is mounted here: this is where the history really lives
        try:
            os.makedirs(folder, exist_ok=True)
            with open(os.path.join(folder, self.HISTORY_MOUNT_FILE), "x", encoding="utf-8") as f:
                f.write("DevFlow mounts a seat's history folder here. Do not delete this file or folder while the seat runs.\n")
        except FileExistsError:
            pass
        except OSError as e:
            print(f"agentd: could not hold the history folder {folder}: {e!r}", file=sys.stderr, flush=True)

    def _attach_tracking(self, seat, from_start, publish_from_offset=None):
        rec = seat.rec
        self._hold_history_folder(rec)
        seat.tracker = SeatTracker(seat.id, self.host, credential_id=self._credential_id(rec.get("runtime", "claude")))
        path = rec.get("transcript")
        seat.follower = Follower(path, from_start=from_start) if path else None
        if rec.get("runtime", "claude") == "claude":
            try:
                capture = self._context_for(seat)
                if capture:
                    capture.bind("claude", self._account_of(seat), rec["session_ref"])
                    self._context_backfill(seat, capture, path)
            except Exception as e:
                self._context_problem(seat, e)
        if seat.follower and publish_from_offset is not None:
            # rebuild the tracker's state silently from history, then publish only what came after `publish_from_offset`
            prev_state = rec.get("state")
            seat.follower.offset = 0
            last_end = publish_from_offset
            seat._adopting = True
            try:
                for pairs in seat.follower.iter_with_offsets():       # a chunk at a time: a long transcript is never held whole (see Follower.iter_with_offsets)
                    for r, end in pairs:
                        if end > last_end:
                            last_end = end
                        evs = seat.tracker.feed(r)
                        if end > publish_from_offset:  # only what the earlier run had not published yet
                            self._apply(seat, evs, persist=False)
            finally:
                seat._adopting = False
            # A switched Claude seat's carried-over transcript has no `turn_duration` records, so silently replaying
            # bytes already at or before `publish_from_offset` leaves the tracker in working/tool even though the
            # seat was saved as idle and zero new bytes arrived. Keep idle when nothing new was written.
            if last_end <= publish_from_offset and prev_state == "idle" and seat.tracker.state in ("working", "tool"):
                seat.tracker.state = "idle"
            rec["state"] = seat.tracker.state
            if seat.follower and last_end > seat.follower.offset:
                seat.follower.offset = last_end
            if last_end > (rec.get("published_offset") or 0):
                rec["published_offset"] = last_end
                self._save()
            # An outage found in old history says nothing about now: a model refusal or a login error may have been fixed since, and the seat
            # would stay held for ever (Thorne, 10 Nov). Credit holds need positive availability evidence; a restart cannot fund an account.
            u = seat.tracker.unavailable
            if u and u.get("reason") != "credit" and not self._reset_in_future(u.get("resets_at")):
                seat.tracker.unavailable = None
            else:
                seat.outage_at = now_ms()       # the start time is not kept across a restart: only an answer from now on can end it early
                self._arm_reset_timer(seat)
        elif seat.follower and not from_start and seat.follower.offset > (rec.get("published_offset") or 0):
            # A resumed seat attached at EOF must record its starting offset so a manager restart before the first new turn never replays history from byte 0.
            rec["published_offset"] = seat.follower.offset
        if path and self.ino:
            d = os.path.dirname(path)
            os.makedirs(d, exist_ok=True)
            self.ino.watch(d)

    # A timer by necessity: no runtime announces the end of a usage limit, but each states the time it resets. One timer per outage, set for that
    # moment (plus a few seconds, so the first try does not meet a clock that is still behind), clears the outage and tries the oldest held message.
    RESET_SLACK_S = 5.0

    def _cancel_reset_timer(self, seat):
        t = getattr(seat, "reset_timer", None)
        if t is not None:
            t.cancel()
        seat.reset_timer = None

    def _arm_reset_timer(self, seat):
        self._cancel_reset_timer(seat)
        u = seat.tracker.unavailable if seat.tracker else None
        if not u or not self._reset_in_future(u.get("resets_at")):
            return
        at = datetime.datetime.fromisoformat(str(u["resets_at"]).replace("Z", "+00:00")).timestamp()
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        seat.reset_timer = loop.call_later(max(0.0, at - time.time()) + self.RESET_SLACK_S, self._reset_reached, seat, u.get("resets_at"))

    def _reset_reached(self, seat, resets_at):
        seat.reset_timer = None
        u = seat.tracker.unavailable if seat.tracker else None
        if seat.rec["state"] == "ended" or not u or u.get("resets_at") != resets_at:    # a newer outage has its own timer
            return
        self._apply(seat, seat.tracker.report_runtime_ok())             # publishes "is back" and releases what was held, oldest first; if the
                                                                        # program still cannot run, its next answer reports the outage again

    # Evidence, not a clock: a usage limit is account-wide, and the program prints the reset time it was told, but the allowance can come back sooner
    # (refreshed 11 Nov 2026). Seats on one account are the seats with the same `account` (see `_claude_account`: by default the machine's one
    # subscription login, so every ordinary Claude seat here). When any of them completes a real model turn after another seat's outage began, that account demonstrably runs, and the other seat's outage ends at once.
    # Each outage is cleared by evidence at most once (`sibling_cleared`, see `_guarded`): if the retry fails again with the same limit, it stays held until
    # its reset time, a login change, a lower account reading or its own answer, so two seats can never ping-pong. A different outage (a new reset time)
    # is cleared the same way again.
    ACCOUNT_ENV = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR")

    def _claude_account(self, env):
        """Which account a Claude program runs on, from its environment: an API key, token or other provider address is its own account (a DeepSeek seat or an
        API-key job must never stand in for the subscription), another CLAUDE_CONFIG_DIR is another login, and anything else is the machine's one
        subscription login, the one DevFlow's Logins row names (claude@<machine>). Secrets are only ever hashed."""
        env = {k: v for k, v in (env or {}).items() if k in self.ACCOUNT_ENV and v}
        if any(k != "CLAUDE_CONFIG_DIR" for k in env):
            base = env.get("ANTHROPIC_BASE_URL", "")
            if "/caller/" in base:
                # Strip per-seat usage-tagging suffix (/caller/agent/<agent>/<channel>) so all seats sharing
                # one OpenRouter proxy keep the same provider account fingerprint across restarts and outages (SG-1-PSS7M-0212).
                env["ANTHROPIC_BASE_URL"] = base.split("/caller/", 1)[0].rstrip("/")
            return "provider:" + hashlib.sha256("|".join(f"{k}={env.get(k, '')}" for k in self.ACCOUNT_ENV[:3]).encode()).hexdigest()[:12]
        cfg = env.get("CLAUDE_CONFIG_DIR")
        if cfg and os.path.realpath(os.path.expanduser(cfg)) != os.path.realpath(os.path.join(os.path.expanduser("~"), ".claude")):
            return "dir:" + os.path.realpath(os.path.expanduser(cfg))
        return self._credential_id("claude")

    def _start_account(self, runtime, overrides):
        if runtime == "grok":
            key = (overrides or {}).get("XAI_API_KEY")
            if key:
                return "grok-key:" + hashlib.sha256(key.encode()).hexdigest()[:24]
            return f"grok-local@{self.host}"
        if runtime != "claude":
            return self._credential_id(runtime)
        env = dict(os.environ)
        for k, v in (overrides or {}).items():                  # the program's environment: the manager's own, changed by what the seat was started with (None removes)
            if v is None:
                env.pop(k, None)
            elif isinstance(v, str):
                env[k] = v
        return self._claude_account(env)

    def _account_of(self, seat):
        """The account a seat runs on: recorded when it started. A seat from before that was recorded is read once from its program's own environment."""
        rec = seat.rec
        if "account" not in rec:
            account = self._credential_id(rec.get("runtime", "claude"))
            pid = self.holder.pane_pid(rec["tmux"]) if rec.get("tmux") and rec.get("runtime", "claude") == "claude" and rec["state"] != "ended" else None
            if pid:
                try:
                    with open(f"/proc/{pid}/environ", "rb") as f:
                        env = dict(i.split(b"=", 1) for i in f.read().split(b"\0") if b"=" in i)
                    account = self._claude_account({k.decode(): v.decode() for k, v in env.items() if k.decode() in self.ACCOUNT_ENV})
                except (OSError, ValueError):
                    pass
            rec["account"] = account
        return rec["account"]

    def _context_account(self, seat):
        account = self._account_of(seat)
        if not account and seat.rec.get("runtime") == "grok":
            # Older Grok seats have no Logins row or stored account reference.
            # A local native thread ID belongs to this host's Grok store.
            return f"grok-local@{self.host}"
        return account

    @staticmethod
    def _outage_key(down):
        return (down.get("reason"), down.get("resets_at"), down.get("resets_text"))

    def _guarded(self, seat, down, pct=None):
        """True when live evidence already cleared this very outage once and the retry failed again: the evidence does not speak for this limit
        (for example a limit on one model that the account reading does not show), so it must not retry in a loop. A lower reading is new evidence."""
        g = seat.sibling_cleared
        return bool(g) and g[0] == self._outage_key(down) and (g[1] is None or pct is None or pct >= g[1])

    def _clear_outage(self, seat, note, pct=None, **fields):
        seat.sibling_cleared = (self._outage_key(seat.tracker.unavailable), pct)
        seat.tracker.unavailable = None
        print(f"agentd: {note}", file=sys.stderr, flush=True)
        self._apply(seat, [seat.tracker._event("seat.available", None, note=note, **fields)])      # publishes "is back" and releases what was held, oldest first

    def _account_answered(self, source, ev):
        at = ev.get("source_ts") or ev.get("ts") or now_ms()
        account = self._account_of(source)
        if not account:
            return
        for seat in list(self.seats.values()):
            down = self._unavailable(seat)
            if seat is source or not down or down.get("reason") != "usage_limit" or seat.rec["state"] == "ended":
                continue
            if self._account_of(seat) != account:
                continue                                                   # another account: untouched
            if at <= seat.outage_at or self._guarded(seat, down):
                continue                                                   # the answer is older than the outage, or this outage was already cleared this way once
            when = time.strftime("%H:%M", time.gmtime(at / 1000))
            self._clear_outage(seat, f"usage limit cleared for {seat.rec['agent']}: another seat on this account ({source.rec['agent']}) answered at {when} UTC",
                               cleared_by="account_answer", via_seat=source.id)

    # The live source: Claude's own statusline reports the account's allowance on every turn (rate_limits.seven_day / five_hour: used_percentage and
    # resets_at). `seat.status` keeps the latest reading of each seat with the time the manager received it. A stored outage (a printed reset time, an old
    # error record) is only the fallback for when no reading newer than the outage exists; the newest reading on the account outranks it.
    @staticmethod
    def _epoch(v):
        if isinstance(v, (int, float)) and v > 0:
            return v / 1000 if v > 1e11 else float(v)
        try:
            return datetime.datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
        except (ValueError, TypeError):
            return None

    def _live_allowance(self, seat, down):
        """(source seat, percent used, why) when the newest statusline reading on this seat's account, received after the outage began, shows the outage's
        window has allowance left (under 100 percent used, or a reset time later than the outage's). None when there is no such reading or it says 100."""
        if down.get("reason") != "usage_limit" or seat.rec.get("runtime", "claude") != "claude":
            return None
        account = self._account_of(seat)
        newest = None
        for s in self.seats.values():
            if s.rec.get("runtime", "claude") == "claude" and s.rec["state"] != "ended" and s.rate_at > seat.outage_at and isinstance(s.rate_limits, dict) \
                    and self._account_of(s) == account and (newest is None or s.rate_at > newest.rate_at):
                newest = s
        if newest is None:
            return None
        w = newest.rate_limits.get("seven_day" if down.get("window") == "weekly" else "five_hour")
        if not isinstance(w, dict):
            return None
        pct, resets, was = w.get("used_percentage"), self._epoch(w.get("resets_at")), self._epoch(down.get("resets_at"))
        pct = float(pct) if isinstance(pct, (int, float)) and not isinstance(pct, bool) else None
        newer_reset = bool(resets and was and resets > was)
        if not ((pct is not None and pct < 100) or newer_reset):
            return None                                                    # the account itself says it is used up: the hold stands
        if self._guarded(seat, down, pct):
            return None
        when = time.strftime("%H:%M", time.gmtime(newest.rate_at / 1000))
        shown = f"{pct:g}% used" if pct is not None else "a newer reset time"
        return (newest, pct, f"the account shows {shown} ({newest.rec['agent']}, {when} UTC)")

    def _clear_if_allowance(self, seat):
        """End this seat's usage-limit outage when the live reading shows allowance. True when it was cleared."""
        down = self._unavailable(seat)
        live = self._live_allowance(seat, down) if down and seat.rec["state"] != "ended" else None
        if not live:
            return False
        self._clear_outage(seat, f"usage limit cleared for {seat.rec['agent']}: {live[2]}", live[1], cleared_by="account_reading", via_seat=live[0].id)
        return True

    def _live_unavailable(self, seat):
        """The outage to act on right now: a stored usage-limit outage the newest account reading contradicts is ended first."""
        self._clear_if_allowance(seat)
        return self._unavailable(seat)

    @staticmethod
    def _reset_in_future(iso):
        try:
            return datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp() > time.time()
        except (ValueError, TypeError):
            return False

    def _ask_watch(self, seat, ev):
        """A question-tool call that gets no result is a dialog nobody answered (task 3c1bbad1: VEE Jack sat at one for hours, and no hook or permission event told anyone).
        The call arms ONE timer; its result cancels it; if it fires the seat is marked blocked at that question exactly as a permission request does it, so the alert to Riley
        and the hold on its messages follow. A normal question is denied by the card hook within seconds, so ASK_OPEN_S is well past that."""
        t = getattr(seat, "tracker", None)
        if t is None:
            return
        timers = seat.__dict__.setdefault("ask_timers", {})
        if ev["kind"] == "tool.call" and ev.get("name") == "AskUserQuestion" and ev.get("id") and ev["id"] not in timers:
            timers[ev["id"]] = asyncio.get_running_loop().call_later(getattr(self, "ask_open_s", ASK_OPEN_S), self._ask_still_open, seat, ev["id"])
        elif ev["kind"] == "tool.result":
            handle = timers.pop(ev.get("id"), None)
            if handle is not None:
                handle.cancel()

    def _ask_still_open(self, seat, tid):
        getattr(seat, "ask_timers", {}).pop(tid, None)
        t = getattr(seat, "tracker", None)
        inp = t.asks.get(tid) if t is not None else None
        if inp is None or seat.rec["state"] in ("blocked", "ended"):
            return
        self._apply(seat, t.feed_hook("PermissionRequest", {"tool_name": "AskUserQuestion", "tool_input": inp}))

    def _answer_open_dialog(self, seat, env):
        """DevFlow routes the owner's answer to a question card as a message ("... answered your question: "<question>"\n→ <option>"). A seat stuck at that very question in its
        terminal never sees it until the dialog is over, so the answer is also typed into the dialog: Down to the option, Enter. Only for a single-choice, single-question dialog
        whose question and option are on the screen right now; anything else is left to the owner or to Riley. Task 3c1bbad1 (VEE Jack, 14 Nov)."""
        if seat.rec.get("runtime", "claude") != "claude" or seat.tracker is None or not seat.rec.get("tmux"):
            return False
        m = ANSWERED_RE.search(str(env.get("text") or ""))
        if not m:
            return False
        asked, chosen = " ".join(m.group("q").split()), " ".join(m.group("choice").split()).casefold()
        pane = " ".join(self.holder.capture(seat.rec["tmux"], 0).split())
        for inp in list(seat.tracker.asks.values()):
            items = inp.get("questions") if isinstance(inp, dict) else None
            if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict) or items[0].get("multiSelect"):
                continue
            if " ".join(str(items[0].get("question") or "").split()) != asked:
                continue
            labels = [" ".join(str((o.get("label") if isinstance(o, dict) else o) or "").split()) for o in items[0].get("options") or []]
            idx = next((i for i, lab in enumerate(labels) if lab.casefold() == chosen), None)
            if idx is None or labels[idx] not in pane or asked[:40] not in pane:
                return False                           # the dialog is not on the screen as expected: type nothing
            asyncio.ensure_future(self._type_choice(seat, idx))
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "dialog.answered", "ts": now_ms(), "host": self.host, "option": labels[idx], "index": idx})
            return True
        return False

    async def _type_choice(self, seat, idx):
        for key in ["Down"] * idx + ["Enter"]:
            self.holder.send_keys(seat.rec["tmux"], key)
            await asyncio.sleep(0.05)

    def _memory_alert(self, key, sentence):
        """ONE message to Riley that the manager itself is short of memory, through any seat's DevFlow link (the manager has no channel of its own); the escalation
        names SG-1 as the channel. Task ee71a888."""
        b = next((s.bridge for s in self.seats.values() if s.bridge is not None and s.bridge.joined and s.rec["state"] != "ended"), None)
        self.publish({"event_id": ulid(), "seat_id": None, "kind": "manager.memory", "ts": now_ms(), "host": self.host, "what": key, "text": sentence})
        if b is not None:
            self._bg(b.escalate, "manager-memory", f"session manager on {self.host}", sentence, f"manager-memory:{self.host}:{key}:{now_ms() // 1800000}",
                     "Raise MemoryMax in devflow-agentd.service, or ask what holds the memory: the retained events (about 1.5 KB each) and the live seats.", DELIVERY_ALERT_CHANNEL)

    def _on_inotify(self):
        for d, name, _mask in self.ino.read():
            if self.memwatch is not None and self.memwatch.owns(d):
                try:
                    self.memwatch.on_change()
                except Exception as e:
                    print(f"agentd: memory watch failed: {e!r}", file=sys.stderr, flush=True)
                continue
            if self.pc_guard_wake is not None and self.pc_guard_wake.owns(d, name):
                try:
                    self.pc_guard_wake.on_change()
                except Exception as e:
                    print(f"agentd: pc_guard_wake failed: {e!r}", file=sys.stderr, flush=True)
                continue
            for seat in list(self.seats.values()):
                p = seat.rec.get("transcript")
                if p and seat.follower and os.path.dirname(p) == d and os.path.basename(p) == name:
                    try:
                        self._follow_one(seat, p)
                    except Exception as e:
                        self._fault(seat, "following the transcript", e)
            if self.runtime_updater is not None:
                try:
                    self.runtime_updater.on_inotify(d, name)
                except Exception as e:
                    print(f"agentd: runtime_updater inotify failed: {e!r}", file=sys.stderr, flush=True)

    def _follow_one(self, seat, p):
        evs = []
        records = seat.follower.poll()
        for r in records:
            if seat.rec.get("runtime", "claude") == "claude" and seat.context_capture:
                try:
                    seat.context_capture.claude(r)
                except Exception as e:
                    self._context_problem(seat, e)
            evs += seat.tracker.feed(r)
        if records and seat.bridge and seat.bridge.joined:
            self._bg(seat.bridge.transcript_changed)      # DevFlow's Live Feed shows every line, even one the tracker has no event for: read it now, no timer
        if not evs:
            return
        try:  # when the file was last written, so the manager's own delay can be told from the runtime's
            mtime = os.stat(p).st_mtime_ns // 1_000_000
            for ev in evs:
                ev["file_ts"] = mtime
        except OSError:
            pass
        self._apply(seat, evs)

    # ---- controls ----------------------------------------------------------------------------------------------
    def _seat(self, params):
        sid = params.get("seat_id")
        s = self.seats.get(sid) or self._archived_seat(sid)
        if not s:
            raise Refused("no such seat")
        return s

    @staticmethod
    def _reachable_folder(path):
        """A folder this manager can open for a caller's path. A caller on the desktop side (an agent in its view, DevFlow) names a folder by the path
        it sees, /home/<user>/<x>; a manager outside the view may not have that folder (SG-1 holds new folders only on the desktop), but the desktop's
        home is mounted at AGENTD_DESKTOP_HOME (default ~/.local/share/devflow-desktop/library/wsl-home). A folder that exists here is used as it is;
        only a missing one is looked up under the mount. Returns the usable path, or None (12 Nov 2026, Thorne's R30 jobs)."""
        if os.path.isdir(path):
            return path
        home = os.path.expanduser("~")
        rel = os.path.relpath(os.path.normpath(path), home)
        if rel == "." or rel.startswith(".."):
            return None
        mount = os.environ.get("AGENTD_DESKTOP_HOME") or os.path.join(home, ".local", "share", "devflow-desktop", "library", "wsl-home")
        candidate = os.path.join(mount, rel)
        return candidate if os.path.isdir(candidate) else None

    @staticmethod
    def _grok_login_present():
        """Is Grok signed in with a grok.com account (`grok login`, stored in ~/.grok/auth.json)? A subscription login is used before an API key: the key can be out of
        credit while the subscription works (14 Nov 2026: a seat that authenticated with the refused key failed every prompt with HTTP 403 'used all available credits')."""
        try:
            return os.path.getsize(os.path.join(os.environ.get("GROK_HOME") or os.path.join(os.path.expanduser("~"), ".grok"), "auth.json")) > 2
        except OSError:
            return False

    @staticmethod
    def _xai_api_key():
        """The xAI API key for a Grok seat, from an owner-only FILE (AGENTD_XAI_KEY_FILE, default ~/.config/devflow/xai-api-key), never from the
        manager's own environment: that environment reaches every seat through the terminal server. A file anyone else can read or write is
        refused, as for the manager's DevFlow token. Without it a Grok seat stays at sign-in and says so (11 Nov 2026, Thorne's E4 probe)."""
        path = os.environ.get("AGENTD_XAI_KEY_FILE") or os.path.join(os.path.expanduser("~"), ".config", "devflow", "xai-api-key")
        try:
            st = os.stat(path)
            if st.st_uid != os.getuid() or st.st_mode & 0o077:
                return ""
            with open(path) as f:
                return f.read().strip()
        except OSError:
            return ""

    def _grok_launch_key(self, overrides=None):
        key = (overrides or {}).get("XAI_API_KEY")
        return key or (None if self._grok_login_present() else self._xai_api_key())

    def _require_grok_restart_account(self, rec, key):
        saved = rec.get("account") or "unrecorded"
        current = self._start_account("grok", {"XAI_API_KEY": key})
        if current != saved:
            raise Refused(f"the saved Grok account {saved} differs from the available launch account {current}")

    def _supports_add_dirs(self, p):
        if p.get("argv"):
            return False
        rt = p.get("runtime", "claude")
        return rt == "claude" or (rt == "antigravity" and not p.get("_gemini_dir"))

    def _build_argv(self, p, session_id, seat_id="", add_dirs=None):
        if p.get("runtime", "claude") not in ("claude",) + ADAPTER_RUNTIMES:
            raise Refused("this runtime is not available yet")
        argv = p.get("argv")
        if p.get("runtime") == "antigravity" and not argv and p.get("_gemini_dir"):      # a service seat: its own settings folder, no auto-approve (the adapter answers each permission request itself)
            self._note_unsupported_add_dirs(p, seat_id, "service antigravity")
            return [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "stdio_bridge.py"), "--port", str(p["_port"]), "--",
                    self.antigravity, "acp", "--gemini-dir", str(p["_gemini_dir"]), "--disable-telemetry"]
        if p.get("runtime") == "antigravity" and not argv:
            cmd = [sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "stdio_bridge.py"), "--port", str(p["_port"]), "--",
                   self.antigravity, "acp", "--dangerously-skip-permissions"]   # always: with no auto-approve, agy waits for a permission answer that nothing gives (seen 13 Nov); the hooks refuse instead
            resolved = self._add_dirs(p, seat_id) if add_dirs is None else add_dirs
            for folder in resolved:
                cmd += ["--add-dir", folder]
            return cmd
        if p.get("runtime") == "grok" and not argv:
            self._note_unsupported_add_dirs(p, seat_id, "grok")
            if p.get("_leader_socket"):
                return self._grok_leader_argv(p["_leader_socket"])
            return [self.grok, "agent", "serve", "--bind", f"127.0.0.1:{p['_port']}"]   # `grok agent serve` has no --model (grok 1.0.46: "unexpected argument"); the adapter sends the model with session/new
        if p.get("runtime") == "codex" and not argv:
            self._note_unsupported_add_dirs(p, seat_id, "codex")
            return [self.codex] + (["--profile", str(p["profile"])] if p.get("profile") else []) + [
                "app-server", "--listen", f"ws://127.0.0.1:{p['_port']}", *p.get("_codex_service_options", ()),
            ]
        if argv:
            self._note_unsupported_add_dirs(p, seat_id, "custom argv")
            return list(argv)
        if wall_rules.is_walled_agent(p.get("agent")):       # the manager's own settings only: nothing from DevFlow's prepared file or the seat's folder
            settings = json.dumps({**json.loads(self._hook_settings()), **wall_rules.SCREEN_SETTINGS})
        else:
            settings = self._merged_settings(p.get("extra_settings_file"), self._seat_folder(p))
        argv = [self.claude, "--session-id", session_id, "--settings", settings]
        if p.get("channels", True):
            argv += ["--mcp-config", self._channel_config(seat_id, "native" if p.get("manager_posts") else None), "--dangerously-load-development-channels", "server:devflow"]
        elif p.get("bridge") and not p.get("job") and not p.get("service"):
            # A seat on the typing route (DeepSeek, Claude on an API key) cannot take the development-channels flag: the manager types its messages. It still needs the seat-scoped
            # board tool (B4, 18 Nov 2026), so it gets the same server in its tasks-only mode: tools only, no channel capability, nothing pushed. A seat with no DevFlow channel has no board.
            argv += ["--mcp-config", self._channel_config(seat_id, "native" if p.get("manager_posts") else None, tasks_only=True)]
        if p.get("model"):
            argv += ["--model", p["model"]]
        if p.get("effort"):
            argv += ["--effort", str(p["effort"])]
        if wall_rules.is_walled_agent(p.get("agent")):       # its role is the manager's fixed text. DevFlow's file can carry task lines and saved notes
            argv += ["--append-system-prompt-file", self._walled_role_file()]
        elif p.get("system_prompt_file"):  # the role, active tasks and rehydrate block DevFlow prepared
            argv += ["--append-system-prompt-file", str(p["system_prompt_file"])]
        if wall_rules.is_walled_agent(p.get("agent")):
            p = {k: v for k, v in p.items() if k not in wall_rules.DROPPED_START_FIELDS}
        if p.get("allowed_tools"):
            tools = p["allowed_tools"]
            argv += ["--allowedTools", tools if isinstance(tools, str) else ",".join(tools)]
        disallowed = list(DENIED_ARTIFACT_TOOLS)
        if p.get("disallowed_tools"):
            extra_dt = p["disallowed_tools"].split(",") if isinstance(p["disallowed_tools"], str) else p["disallowed_tools"]
            for t in extra_dt:
                t = str(t).strip()
                if t and t not in disallowed:
                    disallowed.append(t)
        argv += ["--disallowedTools", ",".join(disallowed)]
        resolved = [] if wall_rules.is_walled_agent(p.get("agent")) else self._add_dirs(p, seat_id) if add_dirs is None else add_dirs
        for folder in resolved:        # extra code folders this seat may read and edit without a prompt (Riley, 15 Nov: LedgerOS code is in ~/ledgeros, the seat's folder is elsewhere)
            argv += ["--add-dir", folder]
        if unattended(p):
            argv += ["--permission-mode", "auto"] if permission_mode() == "auto" else ["--dangerously-skip-permissions"]
        else:
            argv += ["--permission-mode", "default"]       # an attended exception must really ask: the user-level settings default to auto, so saying nothing would not be attended
        if wall_rules.is_walled_agent(p.get("agent")):
            return argv + list(wall_rules.LAUNCH_FLAGS)       # last, and nothing from the request after them
        return argv + [str(a) for a in p.get("args", [])]

    def _walled_role_file(self):
        """The walled seat's fixed role, written again at each start so it always matches this code."""
        path = os.path.join(self.dir, "walled-role.md")
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(wall_rules.ROLE_TEXT)
        return path

    def _validate_add_dir(self, raw, home=None):
        """Return `(real, None)` when `raw` is an existing directory strictly below `home`, or `(None, why)`."""
        raw = str(raw)
        if not os.path.isabs(raw):
            return None, "not an absolute path"
        real = os.path.realpath(raw)
        if not os.path.isdir(real):
            return None, "not a folder"
        home = home or os.path.realpath(os.path.expanduser("~"))
        if real == "/" or home == real or home.startswith(real.rstrip("/") + "/"):
            return None, "too broad"
        return real, None

    @staticmethod
    def _cwd_inside(cwd, root):
        if not cwd or not root:
            return False
        real_cwd = os.path.realpath(str(cwd))
        return real_cwd == root or real_cwd.startswith(root.rstrip("/") + "/")

    def _emit_add_dir_skip(self, seat_id, path, why):
        self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "seat.add_dir_skipped", "ts": now_ms(),
                      "host": self.host, "path": str(path)[:200], "why": why})

    def _resolve_project_add_dir(self, p, seat_id, home=None):
        """Return validated `project_path` when safe and containing the seat's `cwd`, else None (emitting skip if invalid)."""
        raw_pp = str(p.get("project_path") or "").strip()
        if not raw_pp:
            return None
        real_pp, why = self._validate_add_dir(raw_pp, home)
        if why:
            self._emit_add_dir_skip(seat_id, raw_pp, why)
            return None
        return real_pp if self._cwd_inside(p.get("cwd"), real_pp) else None

    def _note_unsupported_add_dirs(self, p, seat_id, runtime_label):
        """Publish one plain skipped event per requested extra folder when the runtime or custom launch shape has no --add-dir flag."""
        seen = set()
        for raw in p.get("add_dirs") or []:
            raw = str(raw)
            if os.path.isabs(raw):
                seen.add(os.path.realpath(raw))
            self._emit_add_dir_skip(seat_id, raw, f"{runtime_label} does not support --add-dir")
        real_pp = self._resolve_project_add_dir(p, seat_id)
        if real_pp and real_pp not in seen:
            self._emit_add_dir_skip(seat_id, real_pp, f"{runtime_label} does not support --add-dir")

    def _add_dirs(self, p, seat_id=""):
        """The extra folders a start asks for (`add_dirs`), plus the channel's `project_path` automatically when the seat's folder sits inside it.
        Every folder is validated to a real existing directory strictly below home; invalid or overly broad paths emit one plain event instead of
        stopping the seat."""
        out, home = [], os.path.realpath(os.path.expanduser("~"))
        for raw in p.get("add_dirs") or []:
            raw = str(raw)
            real, why = self._validate_add_dir(raw, home)
            if why:
                self._emit_add_dir_skip(seat_id, raw, why)
            elif real not in out:
                out.append(real)
        real_pp = self._resolve_project_add_dir(p, seat_id, home)
        if real_pp and real_pp not in out:
            out.append(real_pp)
        return out

    def _seat_tools_dir(self):
        """A folder of symlinks to the DevFlow commands a seat is told to type, in this manager's own state folder (never in the pushed scripts/ tree: the release guard takes
        regular files only). Rebuilt on every call, so a moved or replaced script is picked up and a stale link is replaced. A command whose script is missing is left out."""
        scripts = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        folder = os.path.join(self.dir, "seat-bin")
        os.makedirs(folder, mode=0o755, exist_ok=True)
        for name in SEAT_COMMANDS:
            target, link = os.path.join(scripts, name), os.path.join(folder, name)
            if not (os.path.isfile(target) and os.access(target, os.X_OK)):
                continue
            if os.path.islink(link) and os.readlink(link) == target:
                continue
            tmp = f"{link}.{os.getpid()}.tmp"
            try:
                os.unlink(tmp)
            except OSError:
                pass
            os.symlink(target, tmp)
            os.replace(tmp, link)                    # atomic: a seat starting at the same moment never sees a missing command
        return folder

    def _channel_config(self, seat_id, route=None, tasks_only=False):
        """Claude starts our channel server itself, as its own subprocess, with the seat's id and the manager's state folder. `tasks_only` is for a seat that cannot use
        development channels (it is told by typing): the same server, started with --tasks-only so it offers the board tool and registers no channel."""
        srv = os.path.join(os.path.dirname(os.path.abspath(__file__)), "channel_server.py")
        return json.dumps({"mcpServers": {"devflow": {"command": sys.executable, "args": [srv] + (["--tasks-only"] if tasks_only else []),
                                                      "env": {"AGENTD_STATE": self.dir, "AGENTD_SEAT": seat_id, "AGENTD_REPLY_ROUTE": route or os.environ.get("AGENTD_REPLY_ROUTE", "helper")}}}})

    def _merged_settings(self, extra_path, folder=None):
        """The manager's hooks and status line, plus the settings DevFlow prepared for this agent (the skill listing). Claude takes
        one --settings value, so the two are merged: a key DevFlow sets wins unless it is one of ours, and hooks join up per event."""
        ours = json.loads(self._hook_settings(folder))
        if not extra_path:
            return json.dumps(ours)
        try:
            with open(extra_path) as f:
                theirs = json.load(f)
        except (OSError, ValueError) as e:
            raise Refused(f"the settings file DevFlow prepared cannot be read: {e}")
        if not isinstance(theirs, dict):
            raise Refused("the settings file DevFlow prepared is not a JSON object")
        merged = dict(theirs)
        merged["statusLine"] = ours["statusLine"]
        merged.setdefault("showThinkingSummaries", ours["showThinkingSummaries"])   # the settings DevFlow prepared may say otherwise for one agent
        for key in ("enabledMcpjsonServers", "autoMode"):          # the start-path settings every seat gets (unattended mode, approved project servers): the prepared file may say otherwise
            if key in ours:
                merged.setdefault(key, ours[key])
        theirs_perms = theirs.get("permissions")
        if isinstance(theirs_perms, dict):
            perms = dict(theirs_perms)
            if "defaultMode" in ours["permissions"]:
                perms.setdefault("defaultMode", ours["permissions"]["defaultMode"])
            perms["allow"] = list(dict.fromkeys(list(perms.get("allow") or []) + ["mcp__devflow__*"]))
            perms["deny"] = list(dict.fromkeys(list(perms.get("deny") or []) + list(DENIED_ARTIFACT_TOOLS)))
            merged["permissions"] = perms
        else:
            merged["permissions"] = ours["permissions"]
        hooks = dict(theirs.get("hooks") or {})
        for event, entries in ours["hooks"].items():
            hooks[event] = list(hooks.get(event) or []) + entries
        merged["hooks"] = hooks
        return json.dumps(merged)

    def _skill_settings(self, seat_id):
        """The wrapper's skill-listing settings (every non-core skill listed by name only), written under the manager's own state folder:
        the agent's folder may exist only inside its sandbox view, and the skills are the same catalogue everywhere. None when the feature is off."""
        w = _wrapper()
        if not w or not hasattr(w, "skill_listing_settings"):
            return None
        try:
            return w.skill_listing_settings(os.path.join(self.dir, "launch", "skills-" + seat_id))
        except Exception:
            return None

    @staticmethod
    def _seat_folder(p):
        """The seat's own folder as THIS process can read it: through the share's mount when the seat runs in a view (its desktop path may not exist here), else its working directory."""
        inbox = p.get("inbox_dir")
        if inbox:
            return os.path.dirname(str(inbox).rstrip("/"))
        return p.get("cwd")

    def _tell_unlisted_servers(self, seat, agent, folder):
        """A server in the agent's .mcp.json that is not on the fleet list is not approved at start (see _hook_settings). Say so once to Riley, with the names, so a person decides
        whether it belongs on the list (Jack, 14 Nov). The key holds the agent and the names, so the same set is never told twice."""
        names = approved_project_servers(folder, unlisted=True)
        if not names:
            return
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.mcp_unlisted", "ts": now_ms(), "host": self.host, "servers": names})
        b = seat.bridge
        if not b or not b.joined:
            return
        key = "mcp-unlisted:" + hashlib.sha1((agent + "|" + ",".join(sorted(names))).encode("utf-8", "replace")).hexdigest()[:12]
        self._bg(b.escalate, "seat-blocked", f"agent {agent} (seat {seat.id})",
                 f"{agent}'s own .mcp.json lists tool servers that are not on the fleet list, so they were not enabled at start: {', '.join(names)}.", key,
                 "Not a stop: the seat runs without them. Add a server to data/scaffolding/tools.json to enable it for everyone, or leave it off.")

    def _hook_settings(self, folder=None):
        """Claude's own hooks tell the manager at once: a permission question (the transcript only shows it later) and a
        message reaching the model (the transcript is flushed about 100 ms after the fact)."""
        hook = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hookcli.py")

        def entry(event, timeout=5):
            cmd = f"cd / 2>/dev/null || true; {shlex.quote(sys.executable)} {shlex.quote(hook)} {event}"
            return [{"hooks": [{"type": "command", "command": cmd, "timeout": timeout}]}]
        status = f"cd / 2>/dev/null || true; {shlex.quote(sys.executable)} {shlex.quote(hook)} status"
        pre_tool_cmd = f"{shlex.quote(sys.executable)} {shlex.quote(hook)} PreToolUse"
        # N2: Claude's own question tool is caught before it runs, so the owner gets a card and the agent is told to carry on (askcard.py).
        # 01bb6d5a: built-in Artifact tools publish to claude.ai instead of DevFlow, so refuse them cleanly toward devflow-hub / artifact panel.
        pre_tool = [
            {"matcher": "AskUserQuestion", "hooks": [{"type": "command", "command": pre_tool_cmd, "timeout": 30}]},
            {"matcher": "|".join(DENIED_ARTIFACT_TOOLS), "hooks": [{"type": "command", "command": pre_tool_cmd, "timeout": 5}]},
        ]
        # Thinking summaries on: by default Claude writes no thinking text, only a token count, so the live view of a manager seat had nothing to show (row 5).
        out = {"hooks": {"PermissionRequest": entry("PermissionRequest"), "UserPromptSubmit": entry("UserPromptSubmit"), "PreToolUse": pre_tool, "Stop": entry("Stop", 10)},
               "statusLine": {"type": "command", "command": status}, "showThinkingSummaries": True,
               "permissions": {"allow": ["mcp__devflow__*"], "deny": list(DENIED_ARTIFACT_TOOLS)},
               }
        # A new agent folder has tool servers in its .mcp.json that nobody has approved, and Claude Code stops at "N new MCP servers found in this project" before it
        # reaches its first prompt (Thorne's X9b, 14 Nov: a new Claude seat on the PC stayed `starting` for 489 s). Approved here: ONLY the servers that are in this
        # agent's own .mcp.json AND on the fleet's list (data/scaffolding/tools.json). A server that is in neither place (one that arrived in a cloned repo, or a
        # client project's own) is not approved: the seat stops at that dialog, the blocked alert tells Riley once, and a person decides (Jack, 14 Nov).
        approved = approved_project_servers(folder)
        if approved:
            out["enabledMcpjsonServers"] = approved
        if permission_mode() == "auto":       # owner's /permissions step, as a start-path setting: auto mode with a soft-allow rule, for every seat, no per-seat setup
            out["permissions"]["defaultMode"] = "auto"
            out["autoMode"] = {"allow": ["$defaults", SOFT_ALLOW_RULE, CHANNEL_MESSAGE_RULE, ROUTINE_INTERNAL_RULE]}
        return json.dumps(out)

    @staticmethod
    def _claude_transcript_has_messages(path):
        try:
            with open(path, "rb") as f:
                for line in f:
                    if b'"type":"user"' in line or b'"type":"assistant"' in line or b'"type": "user"' in line or b'"type": "assistant"' in line:
                        return True
        except OSError:
            return False
        return False

    @classmethod
    def _find_claude_transcript(cls, p, cwd, session):
        """Return the path to a non-empty Claude transcript `.jsonl` for `session`, or None."""
        from .transcript import project_dir
        isolated = user_isolation.should_isolate(p.get("agent"), explicit=p.get("isolate_user"))
        folders = []
        for candidate in (
            p.get("claude_transcript_dir"),
            p.get("transcript_dir"),
            os.path.dirname(p["seed_transcript"]) if p.get("seed_transcript") else None,
        ):
            if isinstance(candidate, str) and candidate and candidate not in folders:
                folders.append(candidate)
        if cwd and os.path.basename(os.path.normpath(cwd)).startswith("agent-"):
            sibling_mem = os.path.join(os.path.dirname(os.path.normpath(cwd)), "mem-" + os.path.basename(os.path.normpath(cwd))[len("agent-"):])
            if sibling_mem not in folders:
                folders.append(sibling_mem)
        if cwd and not p.get("launch_wrapper"):
            proj = project_dir(cwd, home=user_isolation.agent_home() if isolated else None)
            if proj not in folders:
                folders.append(proj)
        for folder in folders:
            path = os.path.join(folder, session + ".jsonl")
            if os.path.isfile(path) and cls._claude_transcript_has_messages(path):
                return path
        return None

    def _migrate_claude_transcript_for_adapter(self, p, claude_path):
        """Hydrate a stopped Claude seat's JSONL transcript into the portable context archive for a non-Claude adapter start."""
        claude_sid = p["resume"]
        logical = self._logical_for(p, claude_sid) or ulid()
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical):
            logical = ulid()
        ctx_dir = os.path.join(self.dir, "context", logical)
        marker = {}
        try:
            cap = ContextCapture(ctx_dir, marker)
        except BlockingIOError:
            logical = ulid()
            ctx_dir = os.path.join(self.dir, "context", logical)
            marker = {}
            cap = ContextCapture(ctx_dir, marker)
        origin = "switch-" + ulid()
        try:
            cap.bind("claude", self._credential_id("claude"), claude_sid)

            def records():
                history = Follower(claude_path, from_start=True)
                idx = 0
                for batch in history.iter_with_offsets():
                    for record, _end in batch:
                        idx += 1
                        if isinstance(record, dict) and not record.get("uuid") and record.get("type") in ("user", "assistant"):
                            record = {**record, "uuid": f"migrated-{claude_sid}-{idx}"}
                        yield record

            cap.finish_claude(records())
            cap.store.snapshot(os.path.join(ctx_dir, origin))
        finally:
            cap.close()
        return {
            "from_session_ref": claude_sid,
            "logical_session_id": logical,
            "history_origin": origin,
            "records": int(marker.get("sequence") or 0),
            "context": dict(marker, complete=False),
        }

    @classmethod
    def _has_conversation(cls, p, cwd, session):
        """(ok, why not). A session can be resumed only when its transcript holds at least one user or assistant message. Where the transcript lives is
        not known (a seat inside a view without a transcript folder) it is assumed to be there, as before."""
        from .transcript import project_dir
        isolated = user_isolation.should_isolate(p.get("agent"), explicit=p.get("isolate_user"))
        folder = p.get("transcript_dir") or (os.path.dirname(p["seed_transcript"]) if p.get("seed_transcript") else None) or (
            None if p.get("launch_wrapper") else project_dir(cwd, home=user_isolation.agent_home() if isolated else None))
        if not folder:
            return True, ""
        path = os.path.join(folder, session + ".jsonl")
        if not os.path.exists(path):
            return False, "has no transcript here"
        if cls._claude_transcript_has_messages(path):
            return True, ""
        return False, "has no messages in its transcript"

    async def _local_wrapper_owner(self, params):
        agent, channel, cwd = params.get("agent"), params.get("channel_id"), params.get("cwd")
        if not isinstance(agent, str) or not isinstance(channel, str):
            raise Refused("wrapper ownership requires an agent and channel")
        rows = await asyncio.to_thread(wrapper_processes.live_wrappers)
        return {"wrapper": wrapper_processes.matching_wrapper(rows, agent, channel, cwd=cwd), "host": self.host}

    async def _refuse_live_wrapper(self, agent, channel, cwd=None):
        query = {"agent": agent, "channel_id": channel}
        if cwd:
            query["cwd"] = os.path.realpath(cwd)
        scans = await asyncio.gather(
            self._local_wrapper_owner(query),
            *(asyncio.wait_for(peer.call("host.wrapper_owner", query), timeout=2.0)
              for peer in list(self.peer_sessions.values())),
            return_exceptions=True,
        )
        for result in scans:
            if isinstance(result, dict) and result.get("wrapper"):
                row = result["wrapper"]
                live_ch = row.get("channel_id") or "another channel"
                if live_ch == channel:
                    raise Refused(f"{agent} has a live legacy wrapper in this channel on {result['host']} "
                                  f"(PID {row['pid']}); stop that wrapper before starting a manager seat")
                raise Refused(f"{agent} cannot start here: {row.get('agent') or agent} has a live legacy wrapper "
                              f"for this folder in channel {live_ch} on {result['host']} (PID {row['pid']}); "
                              f"stop that wrapper before starting a manager seat")

    async def seat_start_new(self, p):
        """A new roster writer must have no live legacy owner."""
        channel = (p.get("bridge") or {}).get("channel_id")
        if channel and not any(seat.rec.get("start_id") == p.get("id") for seat in self.seats.values()):
            await self._refuse_live_wrapper(p.get("agent") or "agent", channel, cwd=p.get("cwd"))
        return await self.seat_start(p)

    def _bind_conversation(self, p, recovering):
        """B12 (19 Nov 2026): the caller names the native conversation an Antigravity seat resumes, for a seat adopted from another runtime whose history lives under another
        folder. A path cannot say which agent owns a conversation, so the id is bound explicitly. Only that conversation will do: when it is missing or another seat's, the start
        is refused before anything runs, so no new conversation is created and the seat's incoming messages stay queued. Returns the start parameters with `resume` set."""
        bind = p["bind_conversation"]
        if (p.get("runtime") or "claude") != "antigravity":
            raise Refused("bind_conversation is for Antigravity seats; Claude and Codex seats take `resume`")
        if not isinstance(bind, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", bind):
            raise Refused("bind_conversation must be an Antigravity conversation id")
        if p.get("resume") not in (None, bind):
            raise Refused("resume and bind_conversation name different conversations")
        me = self._owner_key(p.get("agent") or "agent", p.get("channel") or (p.get("bridge") or {}).get("channel_id"), p.get("cwd"))
        for other in self.seats.values():
            if other is recovering:
                continue
            orec = other.rec
            theirs = self._owner_key(orec.get("agent"), orec.get("home_channel") or ((orec.get("bridge") or {}).get("channel_id")), orec.get("cwd"))
            live = orec.get("state") != "ended"
            if self._same_owner(me, theirs):
                continue
            if bind == orec.get("bound_conversation") or (live and bind in (orec.get("session_ref"), (orec.get("antigravity") or {}).get("thread_id"))):
                raise Refused(f"conversation {bind[:8]} belongs to {orec.get('agent')}'s seat; nothing was started and no new conversation was created")
        held = self.bind_reservations.get(bind)
        if held and held[0] != p.get("_bind_token") and not self._same_owner(me, held[1]):
            raise Refused(f"conversation {bind[:8]} is being bound by another start right now; nothing was started and no new conversation was created")
        isolated_bind = user_isolation.should_isolate(p.get("agent"), explicit=p.get("isolate_user"))
        from .antigravity_adapter import conversation_store
        folder = AntigravityAdapter.conversation_store_dir or conversation_store(user_isolation.agent_home() if isolated_bind else None)
        if (not isolated_bind or (os.path.isdir(folder) and os.access(folder, os.R_OK | os.X_OK))) and not os.path.exists(os.path.join(folder, bind + ".db")):
            raise Refused(f"conversation {bind[:8]} is not in agy's store on this machine; nothing was started and no new conversation was created, so the seat's messages stay queued")
        self.bind_reservations[bind] = (p.get("_bind_token"), me)         # taken in the same step as the check, so two starts that interleave at an await cannot both pass
        return {**p, "resume": bind}

    async def _isolated_file_exists(self, path):
        try:
            proc = await asyncio.create_subprocess_exec(
                "sudo", "-n", "-u", user_isolation.AGENT_USER, "test", "-f", path,
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
            )
            await asyncio.wait_for(proc.wait(), timeout=5.0)
            return proc.returncode == 0
        except Exception:
            return False

    async def conversation_check(self, p):
        """B12b (20 Nov 2026): is a native conversation present on this machine, and does another seat hold it? Read-only: it opens nothing and creates nothing, and it answers from the same
        store the bound start reads (`conversation_store`), so DevFlow's wake proof and the start can never disagree. Only Antigravity conversations are asked here; a Claude seat is proved by its transcript."""
        runtime, cid = str(p.get("runtime") or ""), p.get("id")
        if runtime != "antigravity":
            raise Refused("conversation.check answers for Antigravity conversations only; a Claude or Codex seat is proved by its transcript")
        if not isinstance(cid, str) or not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", cid):
            raise Refused("id must be an Antigravity conversation id")
        from .antigravity_adapter import conversation_store
        folder = AntigravityAdapter.conversation_store_dir or conversation_store()
        exists = os.path.isfile(os.path.join(folder, cid + ".db"))
        if not exists and not AntigravityAdapter.conversation_store_dir:
            iso_folder = conversation_store(user_isolation.agent_home())
            if iso_folder != folder:
                iso_path = os.path.join(iso_folder, cid + ".db")
                if os.path.isfile(iso_path):
                    exists = True
                elif user_isolation.read_agent_user_config():
                    exists = await self._isolated_file_exists(iso_path)
        held = None
        for seat in self.seats.values():
            rec = seat.rec
            if rec.get("state") != "ended" and cid in (rec.get("session_ref"), rec.get("bound_conversation"), (rec.get("antigravity") or {}).get("thread_id")):
                held = {"agent": rec.get("agent"), "seat_id": seat.id}
                break
        return {"runtime": runtime, "id": cid, "exists": exists, "host": self.host, **({"held_by": held} if held else {})}

    def _prior_seat_of_conversation(self, p):
        """The newest ended seat of the same agent (same channel, or same folder when there is no channel) whose conversation is the one being resumed, or None."""
        resume = p.get("resume")
        if not resume:
            return None
        me = self._owner_key(p.get("agent") or "agent", p.get("channel") or (p.get("bridge") or {}).get("channel_id"), p.get("cwd"))
        best = None
        for seat in self.seats.values():
            rec = seat.rec
            if rec.get("state") != "ended" or rec.get("session_ref") != resume:
                continue
            theirs = self._owner_key(rec.get("agent"), rec.get("home_channel") or ((rec.get("bridge") or {}).get("channel_id")), rec.get("cwd"))
            if not self._same_owner(me, theirs):
                continue
            if best is None or (rec.get("started_at") or 0) > (best.rec.get("started_at") or 0):
                best = seat
        return best

    def _prior_interrupted_seat(self, p):
        """Newest ended seat of the same owner that died or stopped with unanswered in-flight requests (ENGI-GLDHK-0078)."""
        me = self._owner_key(p.get("agent") or "agent", p.get("home_channel") or ((p.get("bridge") or {}).get("channel_id")), p.get("cwd"))
        best = None
        for seat in self.seats.values():
            rec = seat.rec
            if rec.get("state") != "ended":
                continue
            owed = rec.get("interrupted_owed") or {}
            if not owed.get("items"):
                continue
            theirs = self._owner_key(rec.get("agent"), rec.get("home_channel") or ((rec.get("bridge") or {}).get("channel_id")), rec.get("cwd"))
            if not self._same_owner(me, theirs):
                continue
            if best is None or (rec.get("started_at") or 0) > (best.rec.get("started_at") or 0):
                best = seat
        return best

    @staticmethod
    def _collect_interrupted_owed(seat):
        """Collect unanswered in-flight or owed requests from a seat that is ending before finishing its turn (ENGI-GLDHK-0078)."""
        items = {}
        deferred = seat.rec.get("deferred_reply") or {}
        for i in deferred.get("items", []):
            if isinstance(i, dict) and i.get("id"):
                items[i["id"]] = dict(i)
        turn = getattr(seat, "turn", None) or {}
        if not turn.get("posted"):
            channels = turn.get("channels") or {}
            timestamps = turn.get("timestamps") or {}
            for mid, who in list(turn.get("expects") or []):
                if mid and mid not in items:
                    items[mid] = {"id": mid, "who": who, "channel": channels.get(mid), "timestamp": timestamps.get(mid)}
        for mid, who in (getattr(seat, "pending_replies", None) or {}).items():
            if mid and mid not in items:
                items[mid] = {"id": mid, "who": who, "channel": (getattr(seat, "reply_channel", None) or {}).get(mid),
                              "timestamp": (seat.__dict__.get("pending_reply_times") or {}).get(mid)}
        return list(items.values())

    @staticmethod
    def _owner_key(agent, channel, cwd):
        return (agent, channel or None, os.path.realpath(cwd) if cwd else None)

    @staticmethod
    def _same_owner(a, b):
        """The same agent in the same channel, or, when either has no channel, in the same working folder. A name alone is not an identity: every project channel has its own Jack."""
        if a[0] != b[0]:
            return False
        if a[1] and b[1]:
            return a[1] == b[1]
        return bool(a[2]) and a[2] == b[2]

    async def seat_start(self, p, service=None, switch_source=None, recovering=None, portable_recovery=None):
        if p.get("bind_conversation") is None:
            return await self._seat_start(p, service, switch_source, recovering, portable_recovery)
        token = ulid()
        try:
            return await self._seat_start(dict(p, _bind_token=token), service, switch_source, recovering, portable_recovery)
        finally:           # the seat is registered (and now holds the binding itself) or the start failed: either way the reservation is over
            if (self.bind_reservations.get(p["bind_conversation"]) or (None,))[0] == token:
                del self.bind_reservations[p["bind_conversation"]]

    async def _seat_start(self, p, service=None, switch_source=None, recovering=None, portable_recovery=None):
        """Internal launch for services, jobs and continuations of an already-owned native seat."""
        if service is None and "_codex_service_options" in p:
            raise Refused("private Codex voice options are supplied by service.start")
        start_id = p.get("id") or ulid()
        for s in self.seats.values():
            if s is not recovering and s.rec.get("start_id") == start_id:  # idempotent by id
                return {"seat": s.rec, "existing": True}
        # One live seat per agent and channel, including writers outside the roster.
        want_ch = (p.get("bridge") or {}).get("channel_id")
        if want_ch:
            for other in self.seats.values():
                ob = other.rec.get("bridge") or {}
                if other is not recovering and other.rec["state"] != "ended" and other.rec.get("agent") == (p.get("agent") or "agent") and ob.get("channel_id") == want_ch:
                    raise Refused(f"{other.rec['agent']} already has a live seat in this channel; stop it before starting another")
        returning = None if (service or switch_source or recovering) else self._returning_arrived_seat(p)
        if returning:
            view = returning.rec["portable_history_view"]
            p = dict(p, logical_session_id=returning.rec["logical_session_id"], **{field: view[field] for field in self.SWITCH_VIEW_FIELDS if field in view})
        cwd = p.get("cwd")
        wrapper = p.get("launch_wrapper")  # DevFlow's sandbox view for an agent whose folders live on another machine: the folder exists only inside it
        if wrapper is not None and (not isinstance(wrapper, str) or wrapper.count("@@SCRIPT@@") != 1):
            raise Refused("launch_wrapper must be a command with @@SCRIPT@@ in it exactly once")
        if not cwd or (not wrapper and not os.path.isdir(cwd)):
            raise Refused("cwd is missing or is not a folder")
        # One live seat per canonical working folder across channels (3801bb7e), while allowing same-name seats in different folders.
        if not service and not p.get("job") and not p.get("observe"):
            want_cwd = os.path.realpath(cwd)
            for other in self.seats.values():
                if (other is recovering or other.id == switch_source or other.rec["state"] == "ended"
                        or other.rec.get("service") or other.rec.get("job") or other.rec.get("observe")):
                    continue
                other_cwd = other.rec.get("cwd")
                if other_cwd and os.path.realpath(other_cwd) == want_cwd:
                    live_ch = other.rec.get("home_channel") or (other.rec.get("bridge") or {}).get("channel_id") or "another session"
                    raise Refused(f"{other.rec.get('agent') or 'agent'} already has a live seat for this folder in {live_ch}; stop it before starting another")
        agent = p.get("agent") or "agent"
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,40}", agent):
            raise Refused("agent name may use letters, digits, dot, dash and underscore only")
        walled = wall_rules.is_walled_agent(agent)
        if walled:
            p = dict(p, env={**(p.get("env") or {}), **wall_rules.LAUNCH_ENV})       # set first: the check runs with what the seat will get
            await self._require_wall(dict(p, cwd=cwd, agent=agent), service)
        if p.get("bind_conversation") is not None:
            p = self._bind_conversation(p, recovering)
        resume_skipped = None
        claude_migration = None
        seed = self._checked_seed(p, switch_source)
        if p.get("resume") and (p.get("runtime") or "claude") == "claude" and not p.get("argv"):
            ok, why = self._has_conversation(p, cwd, p["resume"])
            if not ok:   # Claude exits at once when asked to resume a session that has no conversation.
                if recovering:
                    raise Refused(f"the saved native conversation {p['resume'][:8]} {why}")
                resume_skipped = f"session {p['resume'][:8]} {why}, so the seat started a new conversation"
                p = {k: v for k, v in p.items() if k != "resume"}
        elif p.get("resume") and (p.get("runtime") or "claude") == "antigravity" and p.get("bind_conversation") is None and not recovering:
            # A roster entry switched from Claude to Antigravity can still pass its legacy lastClaudeSessionId as `resume`.
            # If that id is missing from agy's store AND exists as a Claude transcript (on desktop or in the server's mem-<id>
            # share), migrate that transcript into the portable context archive instead of crashing or wiping history.
            from .antigravity_adapter import conversation_store, find_conversation
            isolated_probe = user_isolation.should_isolate(agent, explicit=p.get("isolate_user"))
            agy_folder = AntigravityAdapter.conversation_store_dir or conversation_store(user_isolation.agent_home() if isolated_probe else None)
            agy_db = os.path.join(agy_folder, f"{p['resume']}.db")
            if not os.path.isfile(agy_db):
                claude_path = self._find_claude_transcript(p, cwd, p["resume"])
                if claude_path:
                    claude_migration = await asyncio.to_thread(self._migrate_claude_transcript_for_adapter, p, claude_path)
                    p = {k: v for k, v in p.items() if k != "resume"}
                    p["logical_session_id"] = claude_migration["logical_session_id"]
                elif (prior := self._prior_seat_of_conversation(p)) and prior.rec.get("unrecoverable_conversation") == p["resume"]:
                    # A prior start already proved this Antigravity conversation is gone and unrecoverable.
                    # Unless a usable conversation has since appeared for this folder, clear the saved id and start fresh
                    # so DevFlow's respawn does not burn retries on the same dead session.
                    lookup_cwd = cwd if wrapper else os.path.realpath(cwd)
                    if not find_conversation(lookup_cwd, agy_folder, exclude=(p["resume"],)):
                        lost_id = p["resume"]
                        resume_skipped = (
                            f"Antigravity conversation {lost_id[:8]} was lost and could not be restored, "
                            "so the seat started a fresh conversation"
                        )
                        prior.rec["session_ref"] = None
                        prior.rec.pop("unrecoverable_conversation", None)
                        if isinstance(prior.rec.get("antigravity"), dict):
                            prior.rec["antigravity"].pop("thread_id", None)
                        p = {k: v for k, v in p.items() if k != "resume"}
        session_id = p.get("resume") or str(uuid.uuid4())
        seat_id = recovering.id if recovering else ulid()
        name = recovering.rec["tmux"] if recovering else f"agentd-{agent}-{seat_id[-6:].lower()}"
        rt = p.get("runtime") or "claude"
        is_codex = rt == "codex"
        is_adapter = rt in ADAPTER_RUNTIMES
        source = self.seats.get(switch_source) if switch_source else None
        arrives_by_archive = (self.SWITCH_RUNTIMES.get(rt) or {}).get("arrive") == "archive"
        archive_target = (arrives_by_archive and source and source.rec.get("runtime") != rt             # the same runtime again is a rollback putting the old seat back, not an arrival
                          and source.rec.get("logical_session_id") == p.get("logical_session_id"))
        archive_recovery = bool(arrives_by_archive and recovering and recovering.rec.get("portable_history_tool"))
        carried_from = returning or source             # an arrived seat coming back in its own view: a failed switch putting it back, or DevFlow starting it again after it ended
        own_view = (self._arrived_view(carried_from.rec) if carried_from and carried_from.rec.get("runtime") == rt
                    and carried_from.rec.get("logical_session_id") == p.get("logical_session_id") else None)
        view_restore = bool(own_view and wrapper and own_view.get("launch_wrapper") == wrapper)
        isolated = (not service) and (user_isolation.should_isolate(agent, explicit=p.get("isolate_user"))
                                      or bool(recovering and recovering.rec.get("isolated_user"))
                                      or bool(source and source.rec.get("isolated_user")))
        harness = await self._sync_harness(p, agent, cwd) if p.get("harness") and not wrapper else None
        if is_adapter:
            # Codex's native server can run inside DevFlow's checked folder view. The manager still builds its argv;
            # the wrapper only supplies the mount namespace and canonical cwd. Dedicated-user isolation wraps all four runtimes.
            if p.get("argv"):
                raise Refused(f"a {rt} seat starts its own server: no custom argv")
            if wrapper and not (is_codex or archive_target or archive_recovery or view_restore or isolated):
                raise Refused(f"a {rt} seat starts its own server: no launch wrapper or argv")
            if not os.access(getattr(self, rt), os.X_OK):
                raise Refused(f"the {rt} program is not installed here")
            if rt == "antigravity" and not service:    # agy asks about folder trust unless the folder is already in its trusted list (a service seat runs in its own settings folder, with an empty scratch folder)
                self._trust_agy_folder(os.path.realpath(cwd) if not wrapper else cwd)
                hooks_cwd = os.path.dirname(p["inbox_dir"]) if wrapper else os.path.realpath(cwd)
                self._prepare_agy_hooks(hooks_cwd, agent)   # the wrapper used to write .agents/hooks.json; a manager seat starts agy itself
            if rt == "grok":     # the role (Grok does not expand @ imports), folder trust and the privacy keys, before the program starts
                self._prepare_grok_seat(os.path.realpath(cwd))
            if is_codex and p.get("trust_folder"):   # trust the canonical path seen by the native server, including in its view
                self._trust_codex_folder(cwd if wrapper else os.path.realpath(cwd))
            with socket.socket() as sk:
                sk.bind(("127.0.0.1", 0))
                p = dict(p, _port=sk.getsockname()[1])
        if rt == "grok" and p.get("native_terminal", True):
            os.makedirs(os.path.join(self.dir, "grok"), mode=0o700, exist_ok=True)
            p = dict(p, _leader_socket=os.path.join(self.dir, "grok", seat_id + ".sock"))
        if not is_adapter and not p.get("extra_settings_file"):
            skills = self._skill_settings(seat_id)
            if skills:
                p = dict(p, extra_settings_file=skills)
        add_dirs = self._add_dirs(p, seat_id) if self._supports_add_dirs(p) else []
        if (not is_adapter) and not p.get("argv") and self._provider_id(p.get("model")) == "deepseek":
            existing_env = dict(p.get("env") or {})
            base_url = str(existing_env.get("ANTHROPIC_BASE_URL") or "").strip().lower()
            agent_tag = str(p.get("agent") or "").strip()
            ch_tag = str((p.get("bridge") or {}).get("channel_name") or (p.get("bridge") or {}).get("channel") or "").strip()
            if not base_url or "api.deepseek.com" in base_url or base_url.rstrip("/") == self._openrouter_proxy_url().lower():
                ds_env = self._deepseek_switch_env(agent=agent_tag, channel=ch_tag)
                if ds_env is None:
                    raise Refused("OpenRouter (nebius/fp4) proxy is unavailable or unconfigured on this host, so DeepSeek cannot start. Direct DeepSeek fallback is disabled. Nothing changed.")
                p = dict(p, env={**existing_env, **ds_env}, channels=False)
        argv = self._build_argv(p, session_id, seat_id, add_dirs=add_dirs)
        if p.get("resume") and not is_adapter:
            if "--session-id" in argv:  # drop the flag AND its value (a leftover id would be read as the first prompt)
                i = argv.index("--session-id")
                argv = argv[:i] + argv[i + 2:]
            if "--resume" not in argv:
                argv += ["--resume", session_id]
        history_cleaned = []
        if p.get("resume") and not is_adapter:
            # B11 (19 Nov 2026): a conversation that began on Anthropic holds tool definitions that DeepSeek rejects with HTTP 422 when it is resumed there.
            # transcript_compat empties just those, keeps the original beside the file, and does nothing at all for Anthropic. It never stops a start.
            try:
                import transcript_compat
                history_cleaned = [r for r in transcript_compat.prepare_resume(dict(p.get("env") or {}), session_id) if r.get("changed")]
            except Exception as e:      # noqa: BLE001
                print("agentd: history clean-up skipped: %r" % (e,), file=sys.stderr)
        if wrapper and not isolated:  # the agent program goes in a launcher script that DevFlow's wrapper command runs inside its view
            launch_dir = os.path.join(self.dir, "launch")
            os.makedirs(launch_dir, mode=0o700, exist_ok=True)
            script = os.path.join(launch_dir, seat_id + ".sh")
            with open(script, "w") as f:
                f.write("#!/bin/bash\nexec " + shlex.join(argv) + "\n")
            os.chmod(script, 0o700)
            if not re.fullmatch(r"[A-Za-z0-9_./-]+", script):
                raise Refused("the state folder path has characters the launcher cannot carry")
            argv = ["/bin/bash", "-c", wrapper.replace("@@SCRIPT@@", script)]
            self._save_view_wrapper(seat_id, wrapper)
        if recovering:
            self._drop_seat_token(seat_id)
        env = {"AGENTD_SEAT": seat_id, "AGENTD_SOCKET": self.sock_path, "AGENTD_STATE": self.dir, "AGENTD_SEAT_TOKEN_FILE": self._issue_seat_token(seat_id)}
        if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,39}", agent):
            env["DEVFLOW_AGENT_NAME"] = agent      # the `devflow-gateway` command sends this as X-DevFlow-Agent, so a seat without MCP (Grok) is named in the gateway's call log too (R39)
        if not is_adapter and not wrapper:      # PC guard process fence (6cc33b57): a Claude seat's shell is the guard's wrapper, so the command Claude checks is the one the seat typed
            try:
                import pc_guard
                env.update(pc_guard.shell_env())
            except Exception:
                pass      # the guard's own fault must never stop a seat from starting
        if not is_adapter and "MCP_TIMEOUT" not in (p.get("env") or {}):
            env["MCP_TIMEOUT"] = "120000"      # Claude gives a tool server 30 s to connect and then drops it for the whole session; a busy machine needs longer (10 Nov)
        if not is_adapter and not shutil.which("node"):   # a Claude seat's tool servers run on node, which a service's PATH may lack (nvm)
            node = self._nvm_default_node() or self._find_program("node")
            if os.access(node, os.X_OK):
                env["PATH"] = os.path.dirname(node) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin")
        if is_adapter:   # the program is a script that starts node from its own folder, which a service's PATH does not hold
            env["PATH"] = os.path.dirname(os.path.abspath(getattr(self, rt))) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin")
        if rt in ("grok", "antigravity"):                         # the server's secret: made here, kept 0600 for a later re-attach, never in the record
            secret = secrets.token_hex(16)
            os.makedirs(os.path.join(self.dir, "grok"), mode=0o700, exist_ok=True)
            with open(os.open(os.path.join(self.dir, "grok", seat_id + ".secret"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                f.write(secret)
            env["GROK_AGENT_SECRET" if rt == "grok" else "AGENTD_BRIDGE_SECRET"] = secret
        if rt == "grok":
            key = self._grok_launch_key(p.get("env"))
            if recovering:
                self._require_grok_restart_account(recovering.rec, key)
            if key:
                env["XAI_API_KEY"] = key
        seat_secrets = {} if is_adapter or walled else load_seat_secrets(cwd)      # only the variables the seat's own tool config refers to; under everything this manager sets and under the launch's own env. A walled seat gets none
        for k, v in seat_secrets.items():
            env.setdefault(k, v)
        for k, v in (p.get("env") or {}).items():  # the variables DevFlow's own launch sets (DEVFLOW_*, the memory folder, and so on)
            if re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", str(k)) and not str(k).startswith("AGENTD_") and (isinstance(v, str) or v is None):
                env[k] = v          # None removes the variable from the program's environment
        if walled:
            # The program would also inherit any copy this manager or its terminal server already holds, so those are removed too. What this start itself sets stays.
            for name in (secret_file_names() | set(WALLED_ACCOUNT_ENV)) & (set(os.environ) | self.holder.environment_names()):
                env.setdefault(name, None)
            env.update(wall_rules.LAUNCH_ENV, AGENTD_WALLED="1")      # AGENTD_WALLED tells the seat's tool server which tools to offer; the manager enforces the limit itself
        try:
            tools = self._seat_tools_dir()
            env["PATH"] = tools + os.pathsep + (env.get("PATH") or os.environ.get("PATH") or "/usr/bin:/bin")      # the commands the reminders name, before anything else on the seat's PATH
        except OSError as error:
            print(f"agentd: seat commands folder not made: {error!r}", file=sys.stderr, flush=True)      # a seat still starts: only the bare command names are missing
        fenced = seat_fenced(p.get("env"))
        rec = {"seat_id": seat_id, "start_id": start_id, "agent": agent, "runtime": rt if is_adapter else "claude", "model": (successor_model(p.get("model")) if is_adapter else None) or p.get("model"),
               "effort": p.get("effort"), "home_channel": p.get("channel"), "host": self.host, "state": "starting",
               "owner": "manager", "session_ref": session_id, "workspaces": p.get("workspaces", []), "add_dirs": list(add_dirs), "harness_ref": p.get("harness_ref"), **({"harness": harness} if harness else {}),
               **({"resume_skipped": resume_skipped} if resume_skipped else {}),
               **({"bound_conversation": p["bind_conversation"]} if p.get("bind_conversation") else {}),
               "started_at": now_ms(), "tmux": name, "cwd": cwd if wrapper else os.path.realpath(cwd), "observe": False, "permission_mode": expected_permission_mode(p), "trust_folder": bool(p.get("trust_folder")), "manager_posts": bool(p.get("manager_posts")), **({"sprint_driver": True} if SPRINT_DRIVER_DEFAULT and not p.get("job_id") and not service else {}), "route": "adapter" if is_adapter else "typing" if (p.get("route") == "typing" or (p.get("channels") is False and p.get("route") is None)) else "channel", "replay_safe": not is_adapter, "inbox_dir": p.get("inbox_dir"),
               "transcript": os.path.join(self.dir, rt, seat_id + ".jsonl") if is_adapter else os.path.join(p["transcript_dir"] if p.get("transcript_dir") else (os.path.join(self.dir, "seat-views", seat_id, "claude-transcript") if isolated else project_dir(cwd)), session_id + ".jsonl"), "published_offset": 0,
               **({rt: {"port": p["_port"], "thread_id": p.get("resume"), "bypass": unattended(p), **({"api_key": True} if rt == "grok" and env.get("XAI_API_KEY") else {}), **({"bound": True} if rt == "antigravity" and p.get("bind_conversation") else {}),
                                                       **({"leader_socket": p["_leader_socket"]} if rt == "grok" and p.get("_leader_socket") else {}),
                                                       **({"system_prompt_file": str(p["system_prompt_file"])} if rt == "antigravity" and p.get("system_prompt_file") else {})}} if is_adapter else {}),
               **({"job": p["job_id"]} if p.get("job_id") else {}),
               **({"service": {"client": service["client"], "name": service["name"]}} if service else {}),
               "account": self._start_account(rt if is_adapter else "claude", env if rt == "grok" else p.get("env")),
               **({"logical_session_id": self._logical_for(p, session_id)} if self._logical_for(p, session_id) else {}),
               **({"context": {"hydrated_offset": int(p["context_hydrated_offset"])}} if p.get("context_hydrated_offset") else {}),
               "fenced": fenced,
               **({"allowed_targets": [str(x) for x in p["allowed_targets"]]} if isinstance(p.get("allowed_targets"), list) else {}),
               "start": self._portable_start(p, cwd),
               **({"share_devs": self._share_devs_for_wrapper(wrapper)} if wrapper else {}),
               **({"isolated_user": user_isolation.AGENT_USER} if isolated else {}),
               **({"walled": True} if walled else {}),
               **({"switch_source": switch_source} if switch_source else {})}
        if not is_adapter and p.get("resume"):
            snapshots = [await self.goal_snapshot({"session_ref": session_id})]
            for peer in list(self.peer_sessions.values()):
                try:
                    snapshots.append(await peer.call("goal.snapshot", {"session_ref": session_id}, timeout=5))
                except Exception:
                    pass
            latest = max((s for s in snapshots if s), key=lambda e: (e.get("ts", 0), e.get("event_id", "")), default={})
            if latest:
                rec["goal_saved_at"] = latest["ts"]
            for key in ("goal_control", "parked_goal"):
                if latest.get(key):
                    rec[key] = json.loads(json.dumps(latest[key]))
        if view_restore:                       # it arrived by a switch: without these it would come back knowing nothing from before it arrived
            for key in ("portable_history_tool", "portable_history_view", "portable_history_delivered"):
                if key in carried_from.rec:
                    rec[key] = json.loads(json.dumps(carried_from.rec[key]))
            rec["history_origin"] = carried_from.rec.get("history_origin") or carried_from.rec.get("start_id")
        if archive_target:
            rec["portable_history_tool"] = True
            if wrapper:
                rec["portable_history_view"] = {field: p[field] for field in self.SWITCH_VIEW_FIELDS if field in p}
        if claude_migration:
            rec["portable_history_tool"] = True
            rec["history_origin"] = claude_migration["history_origin"]
            rec["migrated_from_claude"] = claude_migration["from_session_ref"]
            rec["context"] = claude_migration["context"]
        if not recovering and p.get("resume"):
            # S3 (20 Nov 2026): a seat that comes back after a sleep is a NEW seat in the same conversation, so nothing was copied and the pin vanished silently. The pin is a person's
            # choice about where this agent lives, so the newest ended seat of the same agent that held this conversation hands it on.
            prior = self._prior_seat_of_conversation(p)
            if prior is not None and "pinned" in prior.rec:
                rec["pinned"] = bool(prior.rec["pinned"])
        carried_interrupted = None
        carried_interrupted_from = None
        if not recovering and not switch_source and not service:
            prior_int = self._prior_interrupted_seat(p)
            if prior_int is not None:
                carried_interrupted = prior_int.rec.pop("interrupted_owed", None)
                carried_interrupted_from = prior_int.id
        if recovering:
            for key in ("started_at", "context", "portable_history_tool", "portable_history_view", "portable_history_delivered", "history_origin", "pending_switch", "switch_source", "switch_intent", "switch_queue",
                        "pinned", "sprint_driver", "failover", "failover_attempt", "last_switch", "last_switch_restore", "closing_owed", "restart_marker", "deferred_reply", "refresh_night", "isolated_user",
                        "approved_continuations", "drive_receipts", "delivered_handovers",
                        "drive_goal_operations", "goal_control", "goal_saved_at", "cleared_goal", "pending_goal", "parked_goal"):
                if key in recovering.rec:
                    rec[key] = json.loads(json.dumps(recovering.rec[key]))
        if portable_recovery:
            rec["portable_recovery"] = portable_recovery
            rec["context"]["hydrated_offset"] = portable_recovery["hydrated_bytes"]
        seat = Seat(rec)
        if recovering:
            seat.cold_native_id = p["resume"]
        seat.probe_env = {**seat_secrets, **(p.get("env") or {})}      # the tool check sees the same variables the program has
        if service:
            seat.service = service            # in memory only: the tool servers it carries hold a token, so a service seat is not carried over a manager restart (see seat_adopt)
        self.seats[seat_id] = seat
        if carried_interrupted and carried_interrupted.get("items"):
            self._carry_owed(seat, carried_interrupted["items"], blocked=None, reason=carried_interrupted.get("reason") or "seat_ended")
            self.publish({
                "event_id": ulid(), "seat_id": seat_id, "kind": "seat.interrupted_owed_carried",
                "ts": now_ms(), "host": self.host, "from_seat_id": carried_interrupted_from,
                "reason": carried_interrupted.get("reason") or "seat_ended",
                "items": [i["id"] for i in carried_interrupted["items"]],
            })
        if recovering:
            old_watch = getattr(recovering, "channel_watch_task", None)
            if old_watch is not None and old_watch is not asyncio.current_task() and not old_watch.done():
                old_watch.cancel()
        for q in list(recovering.channels) if recovering else ():
            q.put_nowait(None)                # a stream belongs to the object it attached to: end it, and its channel server attaches to this one
        self.channel_asked.discard(seat_id)   # from here on, only the new program's channel server counts (see _channel_watch)
        # A seat that RESUMES an old session starts at the end of its transcript: what is in it is history, not something that just happened. Reading it
        # from the start published every old record again, so the reply poster re-posted the session's old closing words and old alerts
        # (Thorne's restore re-sent "go for hop 1" and a stale "cannot run" notice, 11 Nov).
        # A seeded seat's history is copied into its private view a few lines below, so the file is not there yet: the seed says it will be. Read as new, the history looked like a turn
        # that never ended and the switched seat never reached idle (the first live isolated switch, 25 Nov, SG-2-AB9VN-0034).
        resumed_history = bool(p.get("resume")) and (not is_adapter or recovering is not None) and (os.path.isfile(rec["transcript"]) or bool(seed and isolated))
        launch_argv, launch_env, launch_cwd = argv, env, ("/" if wrapper else rec["cwd"])
        if isolated:
            try:
                seat_token = open(env["AGENTD_SEAT_TOKEN_FILE"], encoding="utf-8").read().strip()
                copy_files = [p[k] for k in ("system_prompt_file",) if isinstance(p.get(k), str) and os.path.isfile(p[k])]
                claude_transcript_rel = (
                    os.path.join(".claude", "projects", project_dir_name(cwd), session_id + ".jsonl")
                    if rec["runtime"] == "claude" and not p.get("transcript_dir")
                    else None
                )
                view = user_isolation.prepare_seat_view(
                    self.dir, seat_id, argv, env,
                    runtime=rec["runtime"], seat_token=seat_token,
                    agent_gid=user_isolation.agent_group_gid(), copy_files=copy_files,
                    claude_transcript_rel=claude_transcript_rel,
                )
                if seed:
                    host = view.get("claude_transcript_host")
                    if not host:
                        raise RuntimeError("the new seat has no private transcript folder to put the history in")
                    shutil.copyfile(seed, host)
                    os.chmod(host, 0o660)
                    user_isolation._chgrp_if_possible(host, user_isolation.agent_group_gid())
                    self._drop_switch_history(os.path.dirname(seed))                         # the seat has its own copy: no second copy of the conversation is left behind
                if rec["runtime"] == "grok" and view["grok_socket_host"] and "grok" in rec:
                    rec["grok"]["leader_socket"] = view["grok_socket_host"]
                shares = user_isolation.extract_share_ids(wrapper)
                launch_argv = user_isolation.build_isolated_argv(seat_id, rec["cwd"], shares=shares)
                launch_env = user_isolation.minimal_host_env()
                launch_cwd = "/"
            except Exception as e:
                user_isolation.cleanup_seat_view(self.dir, seat_id)
                if recovering:
                    self.seats[seat_id] = recovering
                    self._close_context(seat)
                else:
                    del self.seats[seat_id]
                raise Refused(f"could not prepare isolated seat launch: {e}")
        self._attach_tracking(seat, from_start=not resumed_history)
        if is_adapter:       # the pane holds a program nobody types to (a server the manager talks to over a socket): the tty must not echo what a viewer sends, or viewer arrow keys appear as ^[[A in it (14 Nov)
            launch_argv = list(ADAPTER_PANE_PREFIX) + list(launch_argv)
        try:
            self.holder.new_session(name, launch_cwd, launch_argv, launch_env)
        except Exception as e:
            if isolated:
                user_isolation.cleanup_seat_view(self.dir, seat_id)
            if recovering:
                self.seats[seat_id] = recovering
                self._close_context(seat)
            else:
                del self.seats[seat_id]
            raise Refused(str(e))
        self._save()
        self._set_closed_hook()  # the tmux server exists only now, so the hook can only be set now
        if recovering:
            if getattr(recovering, "crashed_antigravity", False):
                self._apply(seat, [seat.tracker._event("seat.state", state="starting",
                                                       detail="reopening the same Antigravity conversation", seq=0)])
            self._restore_holds(seat)
        if p.get("bridge"):
            await self._join_bridge(seat, p["bridge"], agent)
        if not is_adapter and not service:
            self._tell_unlisted_servers(seat, agent, self._seat_folder(p))
        self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "seat.started", "ts": now_ms(), "host": self.host,
                      "agent": agent, "runtime": rec["runtime"], "tmux": name, "fenced": fenced})
        if claude_migration:
            self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "seat.claude_history_migrated", "ts": now_ms(), "host": self.host,
                          "from_session_ref": claude_migration["from_session_ref"],
                          "logical_session_id": claude_migration["logical_session_id"],
                          "records": claude_migration["records"]})
        if resume_skipped:
            self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "seat.resume_skipped", "ts": now_ms(), "host": self.host, "why": resume_skipped})
            if seat.bridge and seat.bridge.joined:
                self._bg(seat.bridge.escalate, "driver-notice", f"agent {agent} (seat {seat_id})",
                         f"{agent}'s previous conversation could not be restored ({resume_skipped}).",
                         f"resume-skipped:{seat_id}", "")
        if history_cleaned:
            self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "seat.history_cleaned", "ts": now_ms(), "host": self.host,
                          "files": len(history_cleaned), "definitions": sum(r.get("definitions", 0) for r in history_cleaned),
                          "reason": "the history held tool definitions the model provider rejects; the original is kept beside it"})
        if not service:
            self._kick_model_discovery()
        if is_adapter:
            asyncio.get_running_loop().create_task(self._adapter_boot(seat))
        else:
            asyncio.get_running_loop().create_task(self._await_ready(seat))
            if rec["route"] == "channel":
                seat.channel_watch_task = asyncio.get_running_loop().create_task(self._channel_watch(seat))
        if not p.get("argv") and not is_adapter:                                         # a real claude program: look at its tool servers and version too
            asyncio.get_running_loop().create_task(self._probe_tools(seat))
            asyncio.get_running_loop().create_task(self._note_program_version(seat))
        if p.get("first_message"):  # for a restarted agent: the resume notice, held until the seat can take it, once
            await self.seat_message({"seat_id": seat_id, "id": f"first-{start_id}", "from": "DevFlow", "kind": "system", "expects_reply": False,
                                     "text": str(p["first_message"]), "channel": p.get("channel") or "", "wait_for_route": True})
        return {"seat": rec, "existing": False}

    def _kick_model_discovery(self):
        """A real seat start asks scripts/model_discovery.py to look for new or retired models. The script gates itself (it works only when a wrapper
        CLI version changed, or the four-hour scan is due), locks so ten starts run it once, and writes through the DevFlow API. Fire and forget: a fault here must never
        touch a seat start. AGENTD_MODEL_DISCOVERY=0 turns it off."""
        if os.environ.get("AGENTD_MODEL_DISCOVERY") == "0":
            return
        try:
            script = os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), "scripts", "model_discovery.py")
            if os.path.isfile(script):
                subprocess.Popen([sys.executable, script, "--trigger", "seat-start", "--apply"], stdin=subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        except Exception:
            pass

    async def _sync_harness(self, p, agent, cwd):
        """The channel harness (role, rules, tools) is rendered by the scaffolding sync that already knows every runtime's format. Run it for
        this seat's folder before the program starts, so a changed harness shows after a restart. The sync's own verify pass is skipped: it audits
        the agent's canonical folder, not this seat's, and drift there (a live agent's files) must not refuse an unrelated start. A failure is reported, and refuses the
        start only when the caller said `harness: {"required": true}`."""
        sync = os.environ.get("AGENTD_SYNC_PY") or os.path.join(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), "data", "scaffolding", "sync.py")
        runtime = p.get("runtime") if p.get("runtime") in ("codex",) else "claude"      # sync knows claude and codex formats
        t0 = time.time()
        err = None
        try:
            proc = await asyncio.create_subprocess_exec(sys.executable, sync, "--agent", agent, "--target-dir", cwd, "--agent-type", runtime, "--no-verify",
                                                        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
            try:
                _, e = await asyncio.wait_for(proc.communicate(), 30)
                if proc.returncode != 0:
                    err = (e.decode("utf-8", "replace").strip().splitlines() or ["the sync exited with an error"])[-1][:200]
            except asyncio.TimeoutError:
                proc.kill()
                err = "the sync took longer than 30 s"
        except OSError as ex:
            err = str(ex)[:200]
        res = {"ok": err is None, "ms": int((time.time() - t0) * 1000), **({"error": err} if err else {})}
        if err and isinstance(p["harness"], dict) and p["harness"].get("required"):
            raise Refused(f"the agent's harness could not be prepared: {err}")
        return res

    @staticmethod
    def _portable_start(p, cwd):
        """What a seat needs to be started again elsewhere. Nothing that belongs to one machine (launch wrapper, folders of the share, a prompt
        file) and no environment (it can hold secrets): a seat that needs those is moved through DevFlow, not by the manager alone."""
        if p.get("launch_wrapper") or p.get("argv") or p.get("env") or p.get("system_prompt_file") or p.get("transcript_dir") or p.get("inbox_dir"):
            return None
        keep = ("runtime", "profile", "harness", "agent", "model", "effort", "channel", "trust_folder", "bypass_permissions", "manager_posts", "channels", "route", "allowed_tools",
                "args", "bridge", "workspaces", "harness_ref", "allowed_targets", "add_dirs", "project_path")
        out = {k: p[k] for k in keep if k in p}
        out["cwd"] = cwd
        return out

    # How long the manager keeps asking DevFlow to take a seat back when DevFlow does not answer (a restart, a locked roster, a network drop).
    # An answer that says no (a duplicate, a refusal) is not retried. A test shortens this.
    BRIDGE_RETRY_DELAYS_S = (2, 5, 10, 20, 30, 60, 60, 60, 60, 60, 60, 60, 60, 60, 60)

    async def _join_bridge(self, seat, cfg, agent):
        """Make the seat exist in DevFlow: join the channel and write the files collab_helper.py reads.
        DevFlow not answering is not the end of the seat (20 Nov 2026: Jack's seat was ended after one dropped join while DevFlow was busy,
        and its saved conversation was never reopened). The seat keeps running and the join is retried in the background."""
        res, b = await self._try_join_bridge(seat, cfg, agent)
        if res["ok"]:
            self._bridge_joined(seat, b, cfg, res)
            return
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "bridge.failed", "ts": now_ms(), "host": self.host, "reason": res["reason"],
                      "duplicate": bool(res.get("duplicate"))})
        if res.get("transport") and not res.get("duplicate"):
            seat.rec["bridge"] = {"joined": False, "reason": res["reason"], "retrying": True}
            self._save()
            if not getattr(seat, "bridge_retry", None):
                seat.bridge_retry = asyncio.get_running_loop().create_task(self._retry_bridge_join(seat, cfg, agent))
            return
        seat.rec["bridge"] = {"joined": False, "reason": res["reason"]}
        if res.get("duplicate"):  # two live copies of one agent must never run: end this one
            self.holder.kill(seat.rec["tmux"])
            self._end(seat, "DevFlow already has a live copy of this agent")
        self._save()

    async def _try_join_bridge(self, seat, cfg, agent):
        pid = self.holder.pane_pid(seat.rec["tmux"])
        b = Bridge(base=cfg.get("devflow_url"), session_dir=cfg.get("session_dir") or os.environ.get("AGENTD_SESSION_DIR", "/tmp"))
        res = await asyncio.get_running_loop().run_in_executor(
            None, lambda: b.join(cfg["channel_id"], cfg.get("name") or agent, pid, seat.rec["cwd"], cfg.get("channel_name"), seat.rec["tmux"], seat.rec.get("model"), bool(cfg.get("force"))))
        return res, b

    def _bridge_joined(self, seat, b, cfg, res):
        pid = self.holder.pane_pid(seat.rec["tmux"])
        self._wall_bridge(seat, b)
        seat.bridge = b
        lead = cfg.get("team_lead") or getattr(b, "channel_team_lead", None) or b.team_lead
        seat.rec["bridge"] = {"joined": True, "channel_id": cfg["channel_id"], "channel_name": cfg.get("channel_name"), "name": b.name,
                              "participant_id": b.participant_id, "pid": pid, "devflow_url": cfg.get("devflow_url"), "session_dir": b.session_dir,
                              **({"team_lead": str(lead)[:60]} if lead else {})}
        self._save()
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "bridge.joined", "ts": now_ms(), "host": self.host,
                      "participant_id": b.participant_id, "cursor": res.get("cursor")})
        if cfg.get("incoming", True):
            self._start_incoming(seat, res.get("cursor"))
        try:
            asyncio.get_running_loop().create_task(self._rearm_seat_wait_untils(seat))
        except RuntimeError:
            pass

    async def _retry_bridge_join(self, seat, cfg, agent):
        """Ask again, with growing pauses, until DevFlow answers. Stops when the seat ends, is replaced, or DevFlow gives a real answer."""
        try:
            for delay in self.BRIDGE_RETRY_DELAYS_S:
                await asyncio.sleep(delay)
                if seat.rec["state"] == "ended" or self.seats.get(seat.id) is not seat or (seat.rec.get("bridge") or {}).get("joined"):
                    return
                res, b = await self._try_join_bridge(seat, cfg, agent)
                if res["ok"]:
                    self._bridge_joined(seat, b, cfg, res)
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "bridge.recovered", "ts": now_ms(), "host": self.host})
                    return
                if not res.get("transport") or res.get("duplicate"):
                    seat.rec["bridge"] = {"joined": False, "reason": res["reason"]}
                    self._save()
                    if res.get("duplicate"):
                        self.holder.kill(seat.rec["tmux"])
                        self._end(seat, "DevFlow already has a live copy of this agent")
                    return
                seat.rec["bridge"] = {"joined": False, "reason": res["reason"], "retrying": True}
            seat.rec["bridge"] = {"joined": False, "reason": (seat.rec.get("bridge") or {}).get("reason") or "DevFlow did not answer"}
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "bridge.gave_up", "ts": now_ms(), "host": self.host,
                          "reason": seat.rec["bridge"]["reason"]})
        finally:
            seat.bridge_retry = None

    def _start_incoming(self, seat, cursor):
        """Listen to the channel for this seat and hand each message that passes the wrapper's rule to seat.message."""
        b, loop = seat.bridge, asyncio.get_running_loop()
        hints = SkillHintClient(b.api.rsplit("/api/collab", 1)[0], b.participant_id, log=lambda s: print(f"agentd: {s}", file=sys.stderr, flush=True))

        def deliver(msg):
            try:
                # Runs in the stream's own thread, so the client's wait (at most about 2 s, then paused after failures) never holds the manager's loop.
                if (msg.get("id"), seat.id) in self.seen_ids:
                    return                          # a second leg of a message the seat already took: no second pointer file, no second hint request
                # A seat in a view sees its folder at its desktop path, but the manager (outside the view) reaches the same files through the share's mount,
                # whose `.claude` folder is `inbox_dir`. A long message is written through the mount and named by the path the seat sees (S2, 11 Nov).
                inbox = seat.rec.get("inbox_dir")
                text, addressed = format_message(msg, b.participant_id, b.name, b.channel_name or b.channel_id, seat.rec["cwd"], hint=hints.hint_for(msg.get("id")),
                                                 write_folder=os.path.dirname(inbox.rstrip("/")) if inbox else None,
                                                 inline_limit=wall_rules.MAX_INLINE_MESSAGE if seat.rec.get("walled") else None)
                sender = msg.get("from") or {}
                client_kind = ((msg.get("metadata") or {}).get("client") or {}).get("kind")
                params = {"seat_id": seat.id, "id": msg.get("id"), "from": sender.get("name") or "", "channel": b.channel_name or "",
                          "text": text, "expects_reply": asks_reply(msg, addressed), "message_timestamp": msg.get("timestamp"), "wait_for_route": True,
                          "source_channel_id": reply_channel(msg), "reply_participant_id": sender.get("id"),
                          "sender_kind": "person" if sender.get("type") in ("user", "human") else "agent",
                          "addressed": bool(addressed)}
                if isinstance(client_kind, str) and client_kind:
                    params["client_kind"] = client_kind
                asyncio.run_coroutine_threadsafe(self._deliver_incoming(seat, params), loop)
            except Exception as e:
                loop.call_soon_threadsafe(self._fault, seat, "incoming message", e)

        seat.incoming = Incoming(b.api.rsplit("/api/collab", 1)[0], b.channel_id, b.participant_id, deliver, cursor=cursor,
                                 log=lambda s: print(f"agentd: incoming {seat.id[-6:]}: {s}", file=sys.stderr, flush=True),
                                 own_name=seat.rec.get("agent")).start()

    async def _deliver_incoming(self, seat, params):
        try:
            await self.seat_message(params)
        except Refused as e:  # for example: the channel server has not connected yet. It is retried by DevFlow's own catch-up.
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.failed", "ts": now_ms(), "host": self.host,
                          "id": params.get("id"), "reason": str(e)})
            self._delivery_failed(seat, params.get("id"), str(e))

    def _delivery_failed(self, seat, mid, why):
        """A message that did not get through goes to DevFlow's delivery stats and stability alerts, the same place the wrappers report to (plan 5g C)."""
        if seat.bridge and seat.bridge.joined:
            self._bg(seat.bridge.delivery_failure, mid, why)

    def _restore_bridge(self, seat, incoming=True):
        cfg = seat.rec.get("bridge") or {}
        if not cfg.get("joined"):
            return
        b = Bridge(base=cfg.get("devflow_url"), session_dir=cfg.get("session_dir") or "/tmp")
        b.channel_id, b.channel_name, b.name, b.participant_id = cfg["channel_id"], cfg.get("channel_name"), cfg["name"], cfg["participant_id"]
        b.pid, b.cwd, b.joined = cfg["pid"], seat.rec["cwd"], True
        lead = cfg.get("team_lead")
        # Refresh from DevFlow when reachable so a corrected channel teamLeadId clears stale cached names (SG-1-PSS7M-0269).
        found = b.lookup_team_lead()
        if found:
            found_clean = str(found)[:60]
            if found_clean != lead:
                lead = found_clean
                seat.rec["bridge"]["team_lead"] = lead
                self._save()
        if lead:
            lead = str(lead)[:60]
            b.channel_team_lead = lead
            b.team_lead = lead if lead.casefold() != str(b.name or "").casefold() else None
        self._wall_bridge(seat, b)
        seat.bridge = b  # joined already: a manager restart must not join twice
        if incoming and cfg.get("incoming", True):
            self._start_incoming(seat, cfg.get("cursor"))

    def _restore_incoming(self, seat):
        cfg = seat.rec.get("bridge") or {}
        if seat.bridge and cfg.get("joined") and cfg.get("incoming", True):
            self._start_incoming(seat, cfg.get("cursor"))

    CHANNEL_WAIT_S = 120
    CHANNEL_RECOVER_MAX = 1

    async def _channel_watch(self, seat):
        """A seat that talks over its channel server and never gets one has no way to receive a message: Claude drops a tool server that is
        slow to connect, for the whole session, and nothing restarts it. When a live seat still has no delivery stream after CHANNEL_WAIT_S,
        try one automatic in-place restart (seat_restart) so the channel server rebuilds its stream and _restore_holds delivers every held
        message once each (SG-1-PSS7M-0264). If that retry still gets no stream (or restart is refused), say so once to the Team Lead and
        as an event instead of looping. A superseded seat object (replaced by an in-place restart) exits silently without raising a false alert."""
        if self._ready is not None:
            await self._ready.wait()
        await asyncio.sleep(self.CHANNEL_WAIT_S)
        if (self._stopping or self.seats.get(seat.id) is not seat or seat.rec["state"] == "ended"
                or seat.channels or seat.rec.get("route") != "channel" or seat.rec.get("observe")):
            return
        asked = (seat.id in self.channel_asked) or (seat.id in self._channel_recovery_asked)
        agent = seat.rec["agent"]
        attempts = self._channel_recovery_attempts.get(seat.id, 0)
        if attempts < self.CHANNEL_RECOVER_MAX and seat.rec.get("session_ref"):
            self._channel_recovery_attempts[seat.id] = attempts + 1
            if asked:
                self._channel_recovery_asked.add(seat.id)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.channel_recovering", "ts": now_ms(), "host": self.host,
                          "attempt": attempts + 1, "asked": asked,
                          "why": (f"the channel server reached the session manager but has no delivery stream after {self.CHANNEL_WAIT_S} s; restarting seat to rebuild stream"
                                  if asked else f"the channel server did not connect within {self.CHANNEL_WAIT_S} s; restarting seat to rebuild stream")})
            for _ in range(60):
                if (self._stopping or self.seats.get(seat.id) is not seat or seat.rec["state"] == "ended"
                        or seat.channels or seat.rec.get("route") != "channel" or seat.rec.get("observe")):
                    return
                if seat.rec.get("state") == "idle":
                    break
                await asyncio.sleep(0.5)
            if (self._stopping or self.seats.get(seat.id) is not seat or seat.rec["state"] == "ended"
                    or seat.channels or seat.rec.get("route") != "channel" or seat.rec.get("observe")):
                return
            if seat.rec.get("state") == "idle":
                try:
                    await self.seat_restart({"seat_id": seat.id, "intent": "restart"})
                    return
                except Exception:
                    pass
        self._channel_recovery_asked.discard(seat.id)
        why = (f"the channel server reached the session manager but has no delivery stream after {self.CHANNEL_WAIT_S} s" if asked
               else f"the channel server did not connect within {self.CHANNEL_WAIT_S} s")
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.channel_missing", "ts": now_ms(), "host": self.host,
                      "why": why + ", so messages to this seat are held"})
        lead = (seat.rec.get("bridge") or {}).get("team_lead")
        if seat.bridge and seat.bridge.joined and lead:
            self._bg(seat.bridge.post,
                     f"@{lead} {agent}'s channel server reached the session manager but has no delivery stream, so messages to {agent} are held. "
                     f"This is a delivery fault, not a failed start. Check the session manager before you restart the seat." if asked else
                     f"@{lead} {agent}'s channel connection did not start, so messages to {agent} are held. "
                     f"The seat needs a restart (kill, autoResume true, spawn).")

    @staticmethod
    def _acfg(rec):
        return rec.get("codex") or rec.get("grok") or rec.get("antigravity") or {}

    def _program_of(self, runtime):
        return {"claude": self.claude, "codex": self.codex, "grok": self.grok, "antigravity": self.antigravity}.get(runtime or "claude")

    async def _note_program_version(self, seat):
        """R25+ (11 Nov 2026): record the version of the program a seat runs. The plain reasons for a usage limit or a failed login come from
        error texts recorded on one version (Codex 0.160.0), and the programs update on their own, so a new version publishes ONE note per change
        (the event program.version_changed, and a line to the seat's Team Lead) asking for the error-text probe to be run again. The first
        version seen on a machine is recorded and compared with nothing. Never blocks or fails a seat start."""
        runtime = seat.rec.get("runtime") or "claude"
        prog = self._program_of(runtime)
        if not prog:
            return
        try:
            try:
                real_prog = os.path.realpath(prog)
                st = os.stat(real_prog)
                sig = (real_prog, st.st_mtime_ns, st.st_size)
            except OSError:
                sig = (prog, None, None)
            cached = self.version_cache.get(runtime)
            if isinstance(cached, tuple) and len(cached) == 2:
                ver = cached[1] if cached[0] == sig else None
            else:
                ver = cached
            if ver is None:
                from .runtime_versions import subprocess_env as _runtime_subprocess_env
                proc = await asyncio.create_subprocess_exec(prog, "--version", env=_runtime_subprocess_env(prog), stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
                try:
                    out, _ = await asyncio.wait_for(proc.communicate(), 25)
                except asyncio.TimeoutError:
                    proc.kill()
                    raise
                ver = (out.decode("utf-8", "replace").strip().splitlines() or [""])[0][:80]
                if not ver:
                    return
                self.version_cache[runtime] = (sig, ver)
            old_seat_ver = seat.rec.get("program_version")
            seat.rec["program_version"] = ver
            prev = (self.versions.get(runtime) or {}).get("version")
            if prev == ver:
                if old_seat_ver != ver:
                    self._save()
                return
            self.versions[runtime] = {"version": ver, "seen_at": now_ms()}
            store.atomic_write_json(self.versions_path, self.versions)
            self._save()
            if prev is None:
                return
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "program.version_changed", "ts": now_ms(), "host": self.host,
                          "runtime": runtime, "from": prev, "to": ver})
            # SG-1-PSS7M-0267: route the version-change notice to SG-1 (which owns unavailable.py), never to whichever seat's channel started first.
            target_channel = VERSION_CHANGE_ALERT_CHANNEL
            target_to = VERSION_CHANGE_ALERT_TO
            text = (
                f"@{target_to} {runtime} changed from \"{prev}\" to \"{ver}\" on {self.host}. "
                f"The error texts the manager reads for usage limits and failed logins (scripts/agentd/unavailable.py) "
                f"were recorded on an older version, so the error-text probe needs to be run again."
            )
            sg1_bridge = next(
                (s.bridge for s in self.seats.values()
                 if s.bridge and s.bridge.joined and s.rec.get("state") != "ended"
                 and s.bridge.channel_id == target_channel),
                None,
            )
            if sg1_bridge is not None:
                self._bg(sg1_bridge.post, text)
            else:
                candidates = [seat.bridge] + [
                    s.bridge for s in self.seats.values()
                    if s is not seat and s.rec.get("state") != "ended"
                ]
                carrier = next(
                    (br for br in candidates if br and br.joined and not getattr(br, "wall", None)),
                    None,
                )
                if carrier is not None:
                    if carrier.channel_id == target_channel:
                        self._bg(carrier.post, text)
                    elif hasattr(carrier, "post_cross_channel"):
                        self._bg(carrier.post_cross_channel, target_channel, text, [target_to])
        except (OSError, asyncio.TimeoutError, ValueError) as e:
            print(f"agentd: could not read the {runtime} version: {e!r}", file=sys.stderr, flush=True)

    # ---- a running background command is WORKING, not idle (task d905164d) ---------------------------------------------------------------------
    # The seat's own events say it: a tool call that starts a background command, a monitor or a wake (taskwatch.WAIT_TOOLS, run_in_background) marks the seat as
    # waiting on it; a turn that no message started (the finished command's notice, the wake firing), a stop of the command, or the end of the seat clears it. While
    # it is set the seat reads `working` everywhere (fleet view, Sprint health, the driver, the idle and empty-board events), because they all read the state. The
    # one-shot expiry only covers a completion notice that never comes, so a seat is never hidden for good.
    BG_EXPIRE_S = 6 * 3600

    def _bg_active(self, seat):
        return bool(getattr(seat, "bg", None))

    def _bg_clear(self, seat, why):
        if not getattr(seat, "bg", None):
            return []
        seat.bg = {}
        seat.bg_tasks = {}
        t = getattr(seat, "bg_timer", None)
        if t is not None:
            t.cancel()
        seat.bg_timer = None
        return [why]

    def _bg_event(self, seat, ev):
        k = ev["kind"]
        if k == "tool.call":
            name, summ = str(ev.get("name") or ""), str(ev.get("input_summary") or "")
            if name in taskwatch.WAIT_TOOLS or (name == "Bash" and "run_in_background" in summ):
                bg = seat.__dict__.setdefault("bg", {})
                bg[ev.get("id") or ulid()] = now_ms()
                t = getattr(seat, "bg_timer", None)
                if t is not None:
                    t.cancel()
                try:
                    seat.bg_timer = asyncio.get_running_loop().call_later(getattr(self, "bg_expire_s", self.BG_EXPIRE_S), self._bg_expired, seat)
                except RuntimeError:
                    pass
            elif name in ("TaskStop", "KillShell", "CronDelete"):
                # A stop that names its task ends only that task; one that does not name it ends them all (as before).
                named = next((tid for tid in getattr(seat, "bg_tasks", {}) if tid in summ), None)
                if named:
                    self._bg_task_done(seat, named)
                else:
                    self._bg_clear(seat, "stopped")
        elif k == "tool.result" and ev.get("id") in (getattr(seat, "bg", None) or {}):
            # The answer to the call that started a background task names it ("Monitor started (task b3x...)", "running in background with ID: bg1..."), so its end can be told
            # apart from every other task's: a finished one is cleared by name when its notice appears, not left to a turn that may never start.
            m = self._BG_TASK_NAMED.search(str(ev.get("summary") or ""))
            if m:
                seat.__dict__.setdefault("bg_tasks", {})[m.group(1)] = ev["id"]
        elif k == "task.notice" and ev.get("terminal"):
            self._bg_task_done(seat, str(ev.get("task_id") or ""))
        elif k == "turn.started" and not ev.get("message_id"):
            self._bg_clear(seat, "a turn no message started (the command's notice or a wake)")
        elif k == "seat.state" and ev.get("state") == "idle" and self._bg_active(seat):
            ev["state"], ev["detail"] = "working", "background command"
        elif k == "seat.state" and ev.get("state") == "ended":
            self._bg_clear(seat, "ended")

    _BG_TASK_NAMED = re.compile(r"(?:\btask\s+|\bID:?\s+)([A-Za-z0-9_-]{4,40})\b")

    def _bg_task_done(self, seat, task_id):
        """One background task is over. The others keep the seat working. When it was the last, the seat reads idle again by event (if its turn is already over)."""
        call_id = (getattr(seat, "bg_tasks", None) or {}).pop(task_id, None)
        if call_id is None or not getattr(seat, "bg", None) or call_id not in seat.bg:
            return
        seat.bg.pop(call_id, None)
        if not seat.bg:
            try:
                asyncio.get_running_loop().call_soon(self._bg_released, seat)       # not from inside the event that is being applied
            except RuntimeError:
                self._bg_released(seat)

    def _bg_released(self, seat):
        if getattr(seat, "bg", None):
            return
        t = getattr(seat, "bg_timer", None)
        if t is not None:
            t.cancel()
        seat.bg_timer = None
        if seat.rec["state"] != "ended" and seat.rec.get("state") == "working" and seat.tracker is not None and seat.tracker.state == "idle":
            self._apply(seat, [seat.tracker._event("seat.state", None, state="idle", detail=None, seq=seat.tracker.state_seq)])
            self._arm_refresh(seat)

    def _bg_expired(self, seat):
        seat.bg_timer = None
        if self._bg_clear(seat, "expired") and seat.rec["state"] != "ended" and seat.rec.get("state") == "working" and seat.tracker is not None and seat.tracker.state == "idle":
            self._apply(seat, [seat.tracker._event("seat.state", None, state="idle", detail=None, seq=seat.tracker.state_seq)])
            self._arm_refresh(seat)

    # ---- U4: the overnight refresh of a seat on an older program version (overnight.py has the rules) -------------------------------------------------
    def _installed_version(self, runtime, agent=None):
        st = overnight.settings_for(self.overnight_path, agent)
        # A fake installed version in the settings file is honoured only when the file names the throwaway seats it may touch: with no seat named it is ignored (14 Nov).
        ov = getattr(self, "installed_override", None) or (st.get("installed_override") if st.get("only_agents") else None) or {}
        if ov and (runtime in ov or {"antigravity": "agy"}.get(runtime) in ov):
            return ov.get(runtime) or ov.get({"antigravity": "agy"}.get(runtime))
        from .runtime_versions import extract_version
        rt = {"antigravity": "agy"}.get(runtime, runtime)
        if self.runtime_updater is not None:
            try:
                v = ((self.runtime_updater.registry.read().get("runtimes") or {}).get(rt) or {}).get("installedVersion")
                if v:
                    return v
            except Exception:
                pass
        return extract_version((self.versions.get(runtime) or {}).get("version"))

    def _cancel_refresh_timer(self, seat):
        t = getattr(seat, "refresh_timer", None)
        if t is not None:
            t.cancel()
        seat.refresh_timer = None

    def _arm_refresh(self, seat, delay_s=None):
        """The seat is idle (a turn ended): ONE one-shot timer for the idle threshold, cancelled by its next turn. Nothing polls."""
        self._cancel_refresh_timer(seat)
        st = overnight.settings_for(self.overnight_path, seat.rec["agent"])
        if not st["enabled"] or seat.rec["state"] == "ended" or seat.rec.get("owner") != "manager" or seat.rec.get("observe") or seat.rec.get("service") or seat.rec.get("job"):
            return
        if st.get("only_agents") and seat.rec["agent"] not in st["only_agents"]:
            return                                              # a recorded test names the throwaway seats it may touch: no other seat is asked
        if self._bg_active(seat):
            return
        delay = float(st["idle_minutes"]) * 60 if delay_s is None else delay_s
        try:
            seat.refresh_timer = asyncio.get_running_loop().call_later(min(delay, 86400), lambda: asyncio.ensure_future(self._refresh_due(seat)))
        except RuntimeError:
            pass

    def _refresh_event(self, seat, ev):
        if ev["kind"] == "turn.started":
            self._cancel_refresh_timer(seat)
        elif ev["kind"] == "turn.ended":
            self._arm_refresh(seat)

    async def _refresh_due(self, seat):
        seat.refresh_timer = None
        rt = seat.rec.get("runtime") or "claude"
        if seat.rec["state"] != "idle" or seat.unconfirmed or seat.hold:
            return                                              # busy again: the next turn end arms a new timer
        st0 = overnight.settings_for(self.overnight_path, seat.rec["agent"])
        if st0.get("only_agents") and seat.rec["agent"] not in st0["only_agents"]:
            return                                              # a test file that appeared after this timer was armed names other seats: this one is not asked (Thorne, 14 Nov)
        from .runtime_versions import behind, extract_version
        installed, mine = self._installed_version(rt, seat.rec["agent"]), extract_version(seat.rec.get("program_version"))
        if not behind(mine, installed):
            return
        st, now = overnight.settings_for(self.overnight_path, seat.rec["agent"]), now_ms()
        if not overnight.in_window(now, st):
            self._arm_refresh(seat, delay_s=overnight.seconds_until_window(now, st))      # idle already; wait for the window to open (one timer, never the day)
            return
        night = overnight.night_of(now, st)
        if seat.rec.get("refresh_night") == night:
            return                                              # asked once tonight already
        pending = seat.rec.get("pending_card_at")
        if (pending and now - pending < 24 * 3600 * 1000) or getattr(seat, "pending_replies", None):
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "refresh.skipped", "ts": now, "host": self.host, "why": "the seat is waiting on a person or owes a reply"})
            return
        seat.rec["refresh_night"] = night
        self._save()
        try:
            try:
                result = await self.seat_restart({"seat_id": seat.id, "intent": "restart"})
            except Refused as error:
                if str(error) != "the saved native launch descriptor is missing" or seat.bridge is None:
                    raise
                answer = await asyncio.to_thread(seat.bridge.refresh_restart)
                result = answer.get("recovery") or {}
                if not answer.get("success") or result.get("seat_id") != seat.id or result.get("outcome") != "restarted":
                    raise Refused(answer.get("error") or "DevFlow could not verify restart of the saved workspace") from error
            recovered = self.seats[seat.id]
            await self._note_program_version(recovered)
            version = extract_version(recovered.rec.get("program_version"))
            if not version or behind(version, installed):
                raise Refused(f"the resumed process reports {version or 'no runtime version'}, expected {installed}")
        except (OSError, Refused) as error:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "refresh.failed", "ts": now_ms(),
                          "host": self.host, "why": str(error)})
            return
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "refresh.done", "ts": now_ms(), "host": self.host,
                      "from": mine, "to": version, "session": result["session_ref"], "context": result["context"]})

    def _conversation_recovered(self, seat, ad, info):
        """Publish a verified native continuation or stop before an empty thread can accept work."""
        if not info or seat.rec.get("conv_recovered") == info.get("from"):
            return
        if not info.get("to"):
            ad.close()
            reason = "the saved Antigravity conversation is missing and this runtime cannot load the portable journal"
            seat.rec["start_problem"] = reason
            if info.get("from"):
                seat.rec["unrecoverable_conversation"] = info["from"]
            self._report_cold_recovery_failure(seat, reason)
            return
        seat.rec["conv_recovered"] = info.get("from")
        new_id = getattr(ad, "thread_id", None) or info["to"]
        seat.rec["session_ref"] = new_id
        self._acfg(seat.rec)["thread_id"] = new_id
        self._save()
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.conversation_recovered", "ts": now_ms(),
                      "host": self.host, "from": info.get("from"), "to": new_id, "new_conversation": False})
        if seat.bridge and seat.bridge.joined:
            agent = seat.rec["agent"]
            what = (f"{agent}'s recorded conversation id ({str(info.get('from'))[:8]}) no longer exists in agy's store; "
                    f"its real conversation ({str(new_id)[:8]}) was found and resumed.")
            self._bg(seat.bridge.escalate, "driver-notice", f"agent {agent} (seat {seat.id})", what,
                     f"conv-recovered:{seat.id}:{info.get('from')}", "")

    def _portable_history_server(self, seat_id, *, isolated=False):
        if isolated:
            values = {"AGENTD_STATE": user_isolation.SEAT_VIEW_MOUNT, "AGENTD_SEAT": seat_id,
                      "AGENTD_SEAT_TOKEN_FILE": f"{user_isolation.SEAT_VIEW_MOUNT}/seat/seat.token"}
        else:
            values = {"AGENTD_STATE": self.dir, "AGENTD_SEAT": seat_id,
                      "AGENTD_SEAT_TOKEN_FILE": os.path.join(self._seat_token_dir(), seat_id)}
        return {"name": "devflow_history", "command": sys.executable,
                "args": [os.path.join(os.path.dirname(__file__), "channel_server.py"), "--context-only"],
                "env": [{"name": name, "value": value} for name, value in values.items()]}

    def _switch_history_snapshot(self, record):
        logical, origin = record.get("logical_session_id"), record.get("history_origin") or record.get("start_id")
        if (not isinstance(logical, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical)
                or not isinstance(origin, str) or not re.fullmatch(r"switch-[0-9A-HJKMNP-TV-Z]{26}", origin)):
            raise Refused("The switch history snapshot does not match this seat")
        directory = os.path.join(self.dir, "context", logical, origin)
        return directory, os.stat(os.path.join(directory, "conversation.jsonl")).st_size

    async def _bind_first_prompt_history(self, seat, adapter):
        from .context_archive import first_prompt_history

        record = seat.rec
        if record.get("portable_history_delivered") == adapter.thread_id:
            return
        directory, offset = self._switch_history_snapshot(record)
        budget = min(self._history_budget(record.get("model")) or 96_000, 96_000)
        history, facts = await asyncio.to_thread(first_prompt_history, directory, offset, budget)
        adapter.first_prompt_history = history

        def delivered(native):
            record["portable_history_delivered"] = native
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "context.direct_history_delivered",
                          "ts": now_ms(), "host": self.host, "history": facts})

        adapter.on_history_delivered = delivered

    async def _adapter_boot(self, seat, reattach=False):
        """Connect to the seat's server (Codex app-server, Grok agent), open (or reopen) its thread, and mark it ready. Nothing is typed."""
        if not reattach or not seat.rec.get("program_version"):
            asyncio.ensure_future(self._note_program_version(seat))
        c = self._acfg(seat.rec)
        fresh_context = not c.get("thread_id")
        retired_to = successor_model(seat.rec.get("model"))      # a seat reattached after its model was retired starts on the successor
        if retired_to:
            seat.rec["model"] = retired_to
        common = dict(model=seat.rec.get("model"), effort=seat.rec.get("effort"), bypass=c.get("bypass", True),
                      on_blocked=lambda m: self._codex_blocked(seat, m), on_closed=lambda: self._adapter_closed(seat, ad))
        if seat.rec["runtime"] in ("grok", "antigravity"):
            try:
                with open(os.path.join(self.dir, "grok", seat.id + ".secret")) as f:
                    secret = f.read().strip()
            except OSError:
                secret = ""
            ad = (AntigravityAdapter if seat.rec["runtime"] == "antigravity" else GrokAdapter)(c["port"], secret, seat.rec["cwd"], seat.rec["transcript"], **common, **({"api_key": bool(c.get("api_key")), "leader_socket": c.get("leader_socket")} if seat.rec["runtime"] == "grok" else {}),
                             on_error=lambda text: asyncio.ensure_future(self.seat_runtime_error({"seat_id": seat.id, "runtime": seat.rec["runtime"], "text": text})),
                             on_ok=lambda: asyncio.ensure_future(self.seat_runtime_ok({"seat_id": seat.id})) if self._unavailable(seat) else None)
            svc = getattr(seat, "service", None)
            if svc:                  # a service seat: its own tools only, refuses the rest, streams its reply text; it has no hooks file to check
                ad.mcp_override = svc["mcp"]
                ad.service_tool_prefix = tuple(svc["prefixes"])
                ad.on_text = lambda text: self._service_text(seat, text)
                ad.on_refused = lambda name: self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "service.refused", "ts": now_ms(), "host": self.host, "tool": str(name)[:80]})
            elif seat.rec["runtime"] == "grok" and seat.rec.get("portable_history_tool"):       # a Grok seat that arrived by a switch is given the earlier conversation
                ad.history_server = self._portable_history_server(seat.id, isolated=bool(seat.rec.get("isolated_user")))
            elif seat.rec["runtime"] == "antigravity":
                if seat.rec.get("isolated_user"):
                    ad.conversation_store_home = user_isolation.agent_home(seat.rec["isolated_user"])
                if seat.rec.get("inbox_dir"):
                    # Desktop-mounted seats run inside a namespace view whose manager-visible folder is the share mount, not the stale server-local cwd.
                    ad.workspace_config_cwd = self._seat_folder(seat.rec)
                if seat.rec.get("portable_history_tool"):
                    ad.history_server = self._portable_history_server(seat.id, isolated=bool(seat.rec.get("isolated_user")))
                ad.on_hooks_failed = lambda problem: self._hooks_blocked(seat, problem)
            if seat.rec["runtime"] == "antigravity" and c.get("system_prompt_file"):
                try:
                    with open(c["system_prompt_file"], encoding="utf-8") as f:
                        ad.system_append = f.read()[:200_000]
                except OSError as e:
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host, "blocked_kind": "human",
                                  "why": "the seat's role file could not be read", "prompt_text": str(e)[:200]})
                    return
        else:
            ad = CodexAdapter(c["port"], seat.rec["cwd"], seat.rec["transcript"], **common)
            ad.on_mcp = lambda states: self._codex_mcp(seat, states)
            svc = getattr(seat, "service", None)
            if svc:
                ad.service_config = codex_service.thread_config(svc["mcp"], seat.rec["effort"])
                ad.developer_instructions = svc["role"]
                ad.on_text = lambda text: self._service_text(seat, text)
        ad.on_context = lambda event: self._context_event(seat, ad, event)
        if seat.rec["runtime"] in ("grok", "antigravity"):
            ad.on_context_phase = lambda phase, native: self._context_phase(seat, phase, native)
        try:
            await ad.connect()
            if seat.rec["runtime"] == "codex" and getattr(ad, "service_config", None) is not None:
                await codex_service.verify_config(ad)
            if seat.rec["runtime"] == "antigravity":
                ad.bound = bool(c.get("bound") or getattr(seat, "cold_native_id", None))
                ad.on_recovered = lambda info: self._conversation_recovered(seat, ad, info)
            if reattach and c.get("thread_id"):
                await ad.reattach(c["thread_id"])
                c["thread_id"] = ad.thread_id or c["thread_id"]
                if getattr(ad, "config_problem", None):
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.config_problem", "ts": now_ms(), "host": self.host, "why": ad.config_problem})
                self._maybe_respawn_stale_share(seat)
            else:
                c["thread_id"] = await ad.start_thread(resume=c.get("thread_id"))
                if seat.rec["runtime"] == "codex" and getattr(ad, "service_config", None) is not None:
                    await codex_service.verify_thread(ad, seat.service["mcp"], seat.rec["effort"])
                    seat.service["model_confirmed"] = True
                    seat.service["resumed"] = ad.thread_id == seat.service["resume_id"] and not ad.resume_skipped
                    self._save_codex_service(seat, ad.thread_id)
                if getattr(ad, "resume_skipped", None):          # the id was not one Codex knows: a new conversation, said out loud (as for Claude's resume_skipped)
                    seat.rec["resume_skipped"] = ad.resume_skipped
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.resume_skipped", "ts": now_ms(), "host": self.host, "why": ad.resume_skipped})
                if getattr(ad, "service_tool_prefix", None) is not None:
                    seat.rec["config_problem"] = getattr(ad, "config_problem", None)          # a service seat's owner asked for this model and effort: it reads whether they took
                if getattr(ad, "config_problem", None):         # the program took the seat but refused its model or effort: it runs on the program's own default, and that is said
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.config_problem", "ts": now_ms(), "host": self.host, "why": ad.config_problem})
            if seat.rec.get("runtime") in ("antigravity", "grok") and seat.rec.get("portable_history_tool"):
                await self._bind_first_prompt_history(seat, ad)
        except Exception as e:
            ad.close()
            previous = c.get("previous_tmux")
            if seat.rec["runtime"] == "grok" and previous and c.get("upgrade_tmux") == previous + "-native" and self.holder.has(previous):
                # Keep tracking the original process until its replacement is verified, including across a manager restart.
                self.holder.kill(c.pop("upgrade_tmux"))
                seat.rec["tmux"] = previous
                c.pop("leader_socket", None)
                c.pop("previous_tmux", None)
                self._save()
                return await self._adapter_boot(seat, reattach=True)
            if seat.rec["state"] != "ended":
                seat.rec["start_problem"] = (str(e).strip() or type(e).__name__)[:200]     # DevFlow's spawn reads this to tell the caller why the seat never got ready
                self._save()
                runtime = seat.rec["runtime"]
                if runtime == "codex":
                    why = "the Codex app-server did not start"
                else:   # the adapters' own messages are plain English ("Grok did not answer the sign-in: no API key in its environment ...")
                    why = (str(e).strip()[:200] if isinstance(e, ConnectionError) and str(e).strip() else f"the {runtime.capitalize()} agent did not start")
                info = classify_runtime_text(runtime, str(e), self._credential_id(runtime)) if runtime in ("antigravity", "codex") else None   # Grok's own start message is already plain
                if info and info["reason"] in ("login_expired", "usage_limit", "credit"):
                    # A start that fails for a login or a limit is that outage, in plain words with the sign-in button (R25, 13 Nov 2026), not "did not start".
                    self._apply(seat, seat.tracker.report_runtime_error(runtime, str(e), self._credential_id(runtime)))
                    if seat.tracker.unavailable:
                        why = plain_sentence(seat.rec["agent"], seat.tracker.unavailable, self._provider_name(seat))
                        seat.rec["start_problem"] = why[:200]
                        self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host, "blocked_kind": "human",
                              "why": why, "prompt_text": str(e)[:300]})
            return
        if seat.rec["runtime"] == "antigravity" and getattr(ad, "recovered", None) and not ad.recovered.get("to"):
            self._conversation_recovered(seat, ad, ad.recovered)
            return
        if (native := getattr(seat, "cold_native_id", None)) and (
                ad.thread_id != native or getattr(ad, "resume_skipped", None) or getattr(ad, "recovered", None)):
            if seat.rec["runtime"] != "codex" or not getattr(ad, "resume_skipped", None) or not ad.thread_id or ad.thread_id == native:
                ad.close()
                self._report_cold_recovery_failure(seat, "the runtime did not reopen the saved native conversation")
                return
            seat.rec["portable_recovery_pending"] = {"from_session_ref": native, "session_ref": ad.thread_id}
            self._save()
            try:
                recovery, items = await self._prepare_cold_portable(seat, native, ad.thread_id)
                await ad.inject_items(items)
            except Exception as exc:
                ad.close()
                self._report_cold_recovery_failure(seat, f"the portable conversation could not be restored ({str(exc)[:140]})")
                return
            seat.rec["portable_recovery"] = recovery
            seat.rec.pop("portable_recovery_pending", None)
            seat.rec.pop("resume_skipped", None)
            seat.rec["session_ref"] = ad.thread_id
            self._save()
            fresh_context = True  # the injected rows already exist in the portable journal
        if getattr(ad, "bootstrap_info", None):
            seat.rec["bootstrap_context"] = ad.bootstrap_info
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.bootstrap_loaded", "ts": now_ms(), "host": self.host,
                          "sha256": ad.bootstrap_info["sha256"], "bytes": ad.bootstrap_info["bytes"], "files": ad.bootstrap_info["files"]})
        if seat.rec["runtime"] == "antigravity" and seat.rec["state"] != "ended" and not getattr(seat, "service", None):
            await asyncio.sleep(0.3)                  # agy writes its hooks complaint while it opens the session
            problem = agy_hooks.hooks_problem(seat.rec["cwd"], (seat.rec.get("started_at") or now_ms()) / 1000.0)
            if problem:
                # Fail closed: the seat runs with auto-approve, so these hooks are its only gate. It is held and takes no work.
                ad.close()
                self._hooks_blocked(seat, problem)
                return
        if reattach and seat.rec["runtime"] == "antigravity":
            active = await ad.resume_activity()
            if active is None and seat.rec["state"] in ("working", "tool"):
                seat.rec["activity_problem"] = "This seat's older bridge cannot verify the interrupted turn. Restart it on its saved session at a safe moment."
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.activity_unverified", "ts": now_ms(), "host": self.host,
                              "why": seat.rec["activity_problem"]})
                if seat.bridge and seat.bridge.joined:
                    self._bg(seat.bridge.escalate, "driver-notice", f"agent {seat.rec['agent']} (seat {seat.id})", seat.rec["activity_problem"],
                             f"older-agy-bridge:{seat.id}:{ad.thread_id}", "")
            elif active is not None:
                seat.rec.pop("activity_problem", None)
            if active is False and seat.rec["state"] in ("working", "tool"):
                self._requeue_interrupted_turn(seat, seat.rec["state"])
                self._apply(seat, [seat.tracker._event("seat.activity_reconciled", None, previous=seat.rec["state"], reason="surviving transport has no pending prompt"),
                                   *seat.tracker._set_state("idle")])
            elif active is True and seat.rec["state"] == "idle":
                self._apply(seat, seat.tracker._set_state("working"))
        elif reattach and seat.rec["runtime"] in ("codex", "grok"):
            active = bool(getattr(ad, "turn_id", None)) if seat.rec["runtime"] == "codex" else bool(getattr(ad, "running", False))
            if not active and seat.rec["state"] in ("working", "tool"):
                self._requeue_interrupted_turn(seat, seat.rec["state"])
                self._apply(seat, [seat.tracker._event("seat.activity_reconciled", None, previous=seat.rec["state"], reason="reattached adapter has no running turn"),
                                   *seat.tracker._set_state("idle")])
            elif active and seat.rec["state"] == "idle":
                self._apply(seat, seat.tracker._set_state("working"))
        self.adapters[seat.id] = ad
        await self._context_adapter_ready(seat, ad, fresh=fresh_context)
        if seat.rec["runtime"] == "grok" and c.get("previous_tmux") and c.get("upgrade_tmux") == c["previous_tmux"] + "-native":
            seat.rec["tmux"] = c.pop("upgrade_tmux")
            self.holder.kill(c.pop("previous_tmux"))  # verified new connection, before any held message is released
        if seat.rec["runtime"] in ("antigravity", "codex", "grok") and not getattr(seat, "service", None) and getattr(ad, "thread_id", None):
            # Codex too (17 Nov 2026, Dixon's history-without-a-turn proof): a resume by the manager's own id failed with "no rollout found for thread id", Codex files its rollouts by its own thread id.
            # Grok too (18 Nov 2026, Dixon's live Grok check on a real seat: session_ref was the manager's own id 55e459e6 while Grok's thread was 01a1ee38, and a plain restart's session/load
            # answered FS_NOT_FOUND). The roster, a wake and a respawn all resume a seat by `session_ref`, so it must be the id the program can load.
            # agy's own conversation id, not the manager's: the roster, a wake and a respawn all resume the seat by `session_ref`, and a manager-made id is one agy has no file for
            # (15 Nov 2026: 4 of 6 live Antigravity seats recorded such an id, which is how a restart came to resume "3d5d5e62" and fail with "trajectory not found").
            seat.rec["session_ref"] = ad.thread_id
        self._record_live_config(seat, ad)
        self._save()
        if getattr(ad, "recovered", None):
            self._conversation_recovered(seat, ad, ad.recovered)
        if seat.rec["state"] == "starting":
            self._apply(seat, seat.tracker.mark_ready())
        # Adoption may already have replayed the seat's last idle state before its
        # adapter connected. Restoring the route is then the event that releases
        # messages held during reconnect: no further idle event will arrive.
        self._flush_hold(seat)

    def _record_live_config(self, seat, ad):
        """What the program SAYS it runs on, after the model and effort were set (15 Nov 2026, Zelenka: a resumed Hydrogen seat ran on Carbon while fleet showed the saved
        setting). `status` is what DevFlow's fleet and switch calls read, so it holds the program's own answer, and a seat whose answer differs from what was asked says so
        (`config_problem`, one event) instead of showing the request as the truth."""
        live = getattr(ad, "live_config", None) or {}
        if not live or seat.rec.get("runtime") not in ADAPTER_RUNTIMES:
            return
        effort_id = getattr(ad, "EFFORT_OPTION", None)
        st = dict(seat.rec.get("status") or {})
        if live.get("model") is not None:
            st["model"] = live["model"]
        if effort_id and live.get(effort_id) is not None:
            st["effort"] = live[effort_id]
        seat.rec["status"] = st
        problem = getattr(ad, "config_problem", None)
        if problem != seat.rec.get("config_problem"):
            seat.rec["config_problem"] = problem

    def _hooks_blocked(self, seat, problem):
        """An Antigravity seat's hooks file did not load (agy's own log says so): hold the seat, say why in plain words, and keep it held after a finished turn."""
        why = "its safety hooks did not load: " + problem
        seat.rec["start_problem"] = why[:200]
        self._save()
        self._apply(seat, seat.tracker.mark_hooks_blocked(why, "Fix .agents/hooks.json in the seat's folder, then restart the seat."))

    def _codex_blocked(self, seat, msg):
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host, "blocked_kind": "permission",
                      "why": f"{ {'codex': 'Codex', 'grok': 'Grok', 'antigravity': 'Antigravity'}.get(seat.rec.get('runtime'), 'The program') } asked for an approval", "prompt_text": str(msg.get("method"))[:120]})

    def _adapter_closed(self, seat, adapter):
        if self.adapters.get(seat.id) is adapter:
            self.adapters.pop(seat.id)

    async def _await_ready(self, seat):
        seat.trusted_now = False
        await self._await_ready_inner(seat)
        if seat.trusted_now and seat.rec.get("runtime", "claude") == "claude":
            # `claude mcp list` skips a folder's own servers until the folder is trusted, and the check made at start ran before the answer: check
            # again so a new folder's servers are reported too (a failure already told is not told twice).
            await self._probe_tools(seat)

    async def _await_ready_inner(self, seat):
        """Startup only: wait for the first prompt, and deal with start-up dialogs. (After this, state comes from the
        transcript, with no polling.) A dialog is never mistaken for the prompt. The folder-trust question is a security
        decision, so it is answered only when the start request said `trust_folder`; otherwise it is reported as a human
        question and left alone."""
        # A question that waits for a person has no deadline of its own: the wait ends when the question is gone. Other screens
        # still get the normal time limit.
        timeout = max(self.ready_timeout, self.SWITCH_IDLE_TIMEOUT_S) if getattr(seat, "cold_native_id", None) else self.ready_timeout
        deadline = time.time() + timeout
        answered = reported = dev_answered = False
        skipped_mcp = set()
        while seat.rec["state"] == "starting":
            name = seat.rec["tmux"]
            if not self.holder.has(name):
                return
            pane = self.holder.capture(name, 0)
            if time.time() >= deadline and not DIALOG_MARKER.search(pane) and not READY_MARKER.search(pane):
                break
            if DEV_CHANNEL_DIALOG.search(pane):  # our own flag: option 1 ("I am using this for local development") is already highlighted
                if not dev_answered:
                    self.holder.send_keys(name, "Enter")
                    dev_answered = True
            elif DIALOG_MARKER.search(pane):
                mcp_match = NEW_MCP_SERVER_DIALOG.search(pane)
                if mcp_match:
                    server = mcp_match.group(1)
                    if self._mcp_server_allowed_for_seat(seat, server):
                        if re.search(r"❯\s*(\d+\.\s*)?Use this MCP server\b", pane, re.I):
                            self.holder.send_keys(name, "Enter")
                        else:
                            self.holder.send_keys(name, "Up")
                    else:
                        if re.search(r"❯\s*(\d+\.\s*)?Continue without using this MCP server\b", pane, re.I):
                            self.holder.send_keys(name, "Enter")
                            if server not in skipped_mcp:
                                skipped_mcp.add(server)
                                msg = f"skipped unrecorded or disallowed MCP server {server!r} at start"
                                print(f"agentd: {seat.rec.get('agent', seat.id)}: {msg}", file=sys.stderr, flush=True)
                                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.mcp_skipped", "ts": now_ms(), "host": self.host, "server": server, "why": msg})
                        else:
                            self.holder.send_keys(name, "Down")
                elif self._approved_add_dir_dialog(pane, seat.rec):
                    # Only a directory already validated into this seat's launch is covered by its explicit trust request.
                    if re.search(r"❯\s*(\d+\.\s*)?Yes,? add it", pane):
                        self.holder.send_keys(name, "Enter")
                        seat.trusted_now = True
                    elif re.search(r"❯\s*(\d+\.\s*)?No\b", pane) and re.search(r"Yes,? add it", pane):
                        self.holder.send_keys(name, "Down")
                elif IMPORTS_DIALOG.search(pane) and seat.rec.get("trust_folder") and self._imports_are_ours(pane):
                    # Every role file imports from DevFlow's own roles folder, so each new agent asks this. The highlighted answer is
                    # "No, disable external imports" (seen on real Claude Code, 9 Nov), so step to "Yes" by what the screen shows and then
                    # confirm. Answered only when every file listed is inside DevFlow's own folder; anything else is a question for a person.
                    if re.search(r"❯\s*(\d+\.\s*)?Yes", pane):
                        self.holder.send_keys(name, "Enter")
                    elif re.search(r"Yes,? allow external imports", pane):
                        self.holder.send_keys(name, "Down")
                elif TRUST_DIALOG.search(pane) and seat.rec.get("trust_folder"):
                    # The highlighted answer is "No, exit". Step by what the screen shows, not blind: Enter sent before the list is
                    # ready would pick "No, exit" and close the seat (seen on the server, 9 Nov). Move down until the arrow is on
                    # "Yes", then confirm.
                    if re.search(r"❯\s*(\d+\.\s*)?Yes", pane):
                        self.holder.send_keys(name, "Enter")
                        seat.trusted_now = True
                    elif re.search(r"Yes,? I trust", pane):
                        self.holder.send_keys(name, "Down")
                elif not reported:
                    reported = True
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host,
                                  "blocked_kind": "human", "why": "a start-up question is waiting for a person",
                                  "prompt_text": " ".join(pane.split())[:300]})
            elif READY_MARKER.search(pane):
                self._apply(seat, seat.tracker.mark_ready())
                return
            await asyncio.sleep(0.3)
        if seat.rec["state"] == "starting" and self.holder.has(seat.rec["tmux"]) and not reported:
            # never silent: a screen we do not recognise is shown to a person instead of waiting forever
            pane = self.holder.capture(seat.rec["tmux"], 0)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host,
                          "blocked_kind": "human", "why": "the seat did not reach its prompt", "prompt_text": " ".join(pane.split())[:300]})

    def _answer_approved_add_dir_prompt(self, seat):
        """One step of the approved add-dir answer for a seat that is no longer starting. The start-up loop only runs while a seat is "starting", but Claude can
        show "Adding a new directory" after the seat reads idle (17 Nov 2026: seats sat on it, no message was ever confirmed, and the notices read as
        "no credit"). Same rule as the start-up loop: only a folder already in this seat's own launch (add_dirs, with its trust request) is answered, one key per call.
        True when a key was sent."""
        name = seat.rec.get("tmux")
        if not name or not self.holder.has(name):
            return False
        pane = self.holder.capture(name, 0)
        if not self._approved_add_dir_dialog(pane, seat.rec):          # the screen names the folder itself: DIALOG_MARKER's words are not on this dialog
            return False
        if re.search(r"❯\s*(\d+\.\s*)?Yes,? add it", pane):
            self.holder.send_keys(name, "Enter")
            seat.trusted_now = True
            return True
        if re.search(r"❯\s*(\d+\.\s*)?No\b", pane) and re.search(r"Yes,? add it", pane):
            self.holder.send_keys(name, "Down")
            return True
        return False

    def _answer_dev_channel_prompt(self, seat):
        """Answer Claude Code's 'Loading development channels' prompt if a resumed seat already read idle before the dialog appeared."""
        name = seat.rec.get("tmux")
        if not name or not self.holder.has(name):
            return False
        pane = self.holder.capture(name, 0)
        if DEV_CHANNEL_DIALOG.search(pane) and re.search(r"❯\s*(\d+\.\s*)?I am using this for local development", pane, re.I):
            self.holder.send_keys(name, "Enter")
            return True
        return False

    def _block_on_dialog(self, seat, trigger, screen=None):
        """A Claude seat that reads idle or working but has a modal dialog open in its terminal (18 Nov 2026: "You already have auto-mode entries - add to them, or start fresh?";
        20 Nov 2026: "Review proposed auto-mode setup" held a working seat indefinitely). The transcript shows nothing, so the tracker keeps "idle" or "working". A dialog marks
        the seat blocked through the same event a permission request uses, so Riley gets the one seat-blocked alert. The dialog is never answered. True when the seat was marked blocked."""
        t = getattr(seat, "tracker", None)
        name = seat.rec.get("tmux")
        if t is None or (seat.rec.get("runtime") or "claude") != "claude" or seat.rec.get("observe") or seat.rec["state"] not in ("idle", "working") or not name or not self.holder.has(name):
            return False
        question = goal.dialog(self.holder.capture(name, 0) if screen is None else screen)
        if not question:
            return False
        if getattr(seat, "_switching_model", False) and ("Switch model?" in question or "Select model" in question):
            # The manager's own /model confirmation loop (_await_reply with confirm_switch=True) is actively answering this dialog.
            return False
        events = t.mark_dialog(question)
        if not events:
            return False
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.dialog_open", "ts": now_ms(), "host": self.host, "question": question, "trigger": trigger})
        self._apply(seat, events)
        return True

    def _dialog_recheck(self, seat):
        """Is the dialog that blocked this seat still on the screen? Asked on the events that can have closed it: a message arriving for the seat, and the manager's own
        interrupt (Escape). Gone: the seat is idle again, which releases held messages and a queued goal exactly as any idle event does. One look, no timer."""
        try:
            t = getattr(seat, "tracker", None)
            name = seat.rec.get("tmux")
            if t is None or not t.dialog or seat.rec["state"] != "blocked" or not name or not self.holder.has(name):
                return False
            if goal.dialog(self.holder.capture(name, 0)):
                return False
            events = t.clear_dialog()
            if events:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.dialog_closed", "ts": now_ms(), "host": self.host})
                self._apply(seat, events)
            return bool(events)
        except Exception as e:
            self._fault(seat, "dialog recheck", e)
            return False

    def _permission_recheck(self, seat):
        """Is the permission prompt that blocked this seat still on the screen after input was sent? Gone: leave `blocked` (to `tool`) without waiting for a slow tool_result."""
        try:
            t = getattr(seat, "tracker", None)
            name = seat.rec.get("tmux")
            if (t is None or not getattr(t, "permission_tool", None) or getattr(t, "hooks_blocked", None)
                    or seat.rec["state"] != "blocked" or not name or not self.holder.has(name)):
                return False
            pane = self.holder.capture(name, 0)
            if PERMISSION_PROMPT.search(pane) or goal.dialog(pane):
                return False
            tool = t.permission_tool
            events = t.clear_permission("tool")
            if events:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.permission_cleared", "ts": now_ms(), "host": self.host, "tool": tool})
                self._apply(seat, events)
            return bool(events)
        except Exception as e:
            self._fault(seat, "permission recheck", e)
            return False

    def _schedule_blocked_recheck(self, seat):
        """After interactive keys/input on a blocked Claude seat, check once whether the blocking dialog or permission prompt disappeared."""
        t = getattr(seat, "tracker", None)
        if t is None or seat.rec.get("state") != "blocked":
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if getattr(t, "dialog", None):
            loop.call_later(1.0, self._dialog_recheck, seat)
        if getattr(t, "permission_tool", None):
            loop.call_later(1.0, self._permission_recheck, seat)

    OPTIONAL_PROMPTS = re.compile(r"Teach auto mode about your environment\?")

    def _dismiss_optional_prompt(self, seat):
        """Decline an optional Claude feature prompt that blocks the input box (17 Nov 2026: Jack's seat sat on "Teach auto mode about your environment?"
        while it read idle, so every message typed to it went into the prompt and no delivery was ever confirmed). Escape declines it: nothing is scanned or
        shared, which is also what its own default ("off") says. True when the key was sent."""
        name = seat.rec.get("tmux")
        if not name or not self.holder.has(name):
            return False
        if not self.OPTIONAL_PROMPTS.search(self.holder.capture(name, 0)):
            return False
        self.holder.send_keys(name, "Escape")
        return True

    def _mcp_server_allowed_for_seat(self, seat, server_name):
        """True only when `server_name` is in data/scaffolding/tools.json and allowed for this seat's machine and role (8aaee43c)."""
        fleet_path = getattr(self, "fleet_tools_file", None) or os.path.join(
            os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"), "data", "scaffolding", "tools.json"
        )
        try:
            with open(fleet_path, encoding="utf-8") as f:
                servers = (json.load(f) or {}).get("servers") or {}
        except (OSError, ValueError, AttributeError):
            return False
        entry = servers.get(server_name)
        if not isinstance(entry, dict):
            return False
        machines = entry.get("machines")
        if isinstance(machines, list) and machines:
            machine = "desktop" if (os.path.isdir("/mnt/c/Windows") or str(self.host or "").lower() == "desktop") else "server"
            if machine not in machines:
                return False
        if entry.get("roleOnly"):
            cwd = seat.rec.get("cwd")
            if not cwd:
                return False
            try:
                with open(os.path.join(str(cwd), ".mcp.json"), encoding="utf-8") as f:
                    own = (json.load(f) or {}).get("mcpServers") or {}
            except (OSError, ValueError, AttributeError):
                return False
            if server_name not in own:
                return False
        return True

    @staticmethod
    def _approved_add_dir_dialog(pane, rec):
        if not rec.get("trust_folder"):
            return False
        match = re.search(r"Adding a new directory:\s*(/[^\r\n]+)", pane, re.I)
        if not match:
            return False
        folder = os.path.normpath(match.group(1).strip())
        return folder in rec.get("add_dirs", [])

    @staticmethod
    def _imports_are_ours(pane):
        """The paths the "external imports" question lists, all inside DevFlow's own folder (the roles). An import from anywhere else is not ours to approve."""
        home = os.path.realpath(os.environ.get("DEVFLOW_HOME") or os.path.expanduser("~/DevFlow"))
        block = re.search(r"External imports:?(.*?)(?:Important:|$)", pane, re.S)          # only the files the question lists, not the warning's link
        listed = re.findall(r"(?<![\w.:/])(/[\w@%+=:,.\-/]+)", block.group(1)) if block else []
        files = [x for x in listed if x.count("/") >= 2]
        return bool(files) and all(os.path.realpath(x).startswith(home + os.sep) for x in files)

    def _not_quiet(self, seat):
        """Why a seat may not be stopped quietly for a sleep right now, or None when it is at rest (H14). Decided here, in one step with the stop and
        with no await between, so a message cannot slip in after the check: DevFlow's own check of the seat's idleness is a few seconds old."""
        rec = seat.rec
        if rec.get("state") != "idle":
            # Antigravity hibernation (22 Nov 2026, standing rule): a seat holding a live tool or an approval is never put to sleep. Say which, in plain words.
            tracker = seat.tracker
            if rec.get("state") == "tool":
                held = getattr(tracker, "state_detail", None)
                return "it is holding a live tool call" + (f" ({held})" if held else "")
            if rec.get("state") == "blocked":
                held = getattr(tracker, "permission_tool", None)
                return "it is waiting on an approval" + (f" for {held}" if held else "")
            return f"it is {rec.get('state')}"
        if seat.hold:
            return "messages are waiting for a decision"
        if seat.unconfirmed or getattr(seat, "pending_replies", None):
            return "a message was just delivered to it"
        if rec.get("job"):
            return "a job is running in it"
        return None

    async def _owns_open_task(self, seat):
        """Why a seat may not sleep because its agent owns a task that is in progress (P4, task 3b157f11), or None. The owner is working it between
        turns, so an idle seat is not a resting seat. Read BEFORE the synchronous
        quiet check, so that check still has no await in it. A board that could not be read is not a "no": the seat stays up. A seat with no channel
        identity has no board to own a task on."""
        b = seat.bridge
        if not b or not b.joined or not b.participant_id:
            return None
        board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
        if board is None:
            return "DevFlow could not say whether it owns a task in progress"
        if b.paused:
            return None                                    # a paused channel is left alone, nobody is waiting on its tasks
        now_ms = int(time.time() * 1000)
        fresh_ms = 60 * 60 * 1000
        mine = []
        for t in board[0]:
            if t.get("assigneeId") != b.participant_id or t.get("status") != "in_progress":
                continue
            if taskwatch.blocked_on(t):
                continue
            ts = taskwatch._task_ts_ms(t.get("updatedAt") or t.get("createdAt"))
            if ts is not None and (now_ms - ts) >= fresh_ms:
                continue
            mine.append(t)
        return "it owns a task that is in progress" if mine else None

    async def seat_stop(self, p):
        seat = self._seat(p)
        if p.get("only_if_idle") and not seat.rec.get("observe"):
            why = await self._owns_open_task(seat) or self._not_quiet(seat)
            if why:
                raise Refused(f"busy: {why}")          # the seat keeps running, untouched
        if seat.rec.get("observe"):
            self._end(seat, "observer removed")
        else:
            self.holder.kill(seat.rec["tmux"])
            self._end(seat, "sleep" if p.get("only_if_idle") else "stopped")      # a sleep says so in its leave, so DevFlow does not read it as a stop
        return {"seat_id": seat.id}

    def _end(self, seat, reason, **cause):
        if seat.rec["state"] == "ended":
            return
        if watch := getattr(seat, "continuation_draft_watch", None):
            watch.cancel()
        pending_goal = seat.rec.pop("pending_goal", None)  # a queued goal is bound to this exact seat
        if pending_goal:
            operation = seat.rec.get("drive_goal_operations", {}).get(pending_goal.get("drive_operation_id"))
            if operation:
                self._drive_goal_outcome(seat, operation, "failed", reason="the bound seat ended before the Drive goal was issued")
        seat.rec.pop("pending_switch", None)               # so does a model switch waiting for idle: the seat it was for is gone
        if not seat.switch_active:                          # (a seat ended BY its own switch finishes its attempt when the switch lands or fails)
            self._failover_attempt_over(seat, (seat.rec.get("failover_attempt") or {}).get("id"), "ended")
        if not seat.switch_active and reason != "sleep":
            # ENGI-GLDHK-0078: preserve unanswered in-flight turns (including scheduled reminders and broken-history
            # turns) so the replacement seat automatically resumes/re-delivers them instead of dropping them silently.
            interrupted = self._collect_interrupted_owed(seat)
            if interrupted:
                int_reason = "history_broken" if (seat.rec.get("state") == "blocked" and seat.rec.get("state_detail") == "history") else f"seat_{reason}"
                seat.rec["interrupted_owed"] = {"items": interrupted, "reason": int_reason, "at": now_ms()}
        if seat.tracker is None:
            seat.tracker = SeatTracker(seat.id, self.host, credential_id=self._credential_id())
            seat.tracker.state = seat.rec["state"]
        self._apply(seat, seat.tracker.mark_ended(reason, **cause), persist=False)
        seat.follower = None      # an ended seat reads nothing more: a resumed session writes the SAME transcript file, and every ended seat that kept following it
                                  # reported each later turn again under its own id (S3, 11 Nov), and each ghost posted its own copy of the reply
        self._drop_viewer(seat)
        self._cancel_reset_timer(seat)
        self._cancel_card_timer(seat)
        self._clear_pending_card(seat)
        self._cancel_refresh_timer(seat)
        seat.long_turn_open = False
        seat.long_turn_noted = False
        seat.long_turn_msg_id = None
        self._cancel_long_turn(seat)
        if seat.incoming:
            seat.incoming.close()
        if seat.bridge and seat.rec.get("switch_source"):
            # Until the switch commits, the candidate does not own the roster or channel presence.
            seat.bridge.leave(notify=False)
        elif seat.bridge:
            self._bg(self._leave_noting_open_tasks, seat, reason, asyncio.get_running_loop(), {"reason": reason, "crashed": bool(cause), "onPurpose": reason == "stopped",
                                                                   "exitStatus": cause.get("exit_status"), "signal": cause.get("signal"),
                                                                   **({"sleeping": True} if reason == "sleep" else {})})
        self._drop_seat_token(seat.id)
        ad = self.adapters.pop(seat.id, None)
        if ad:
            ad.close()
        if seat.rec.get("runtime") == "codex":
            codex_port = (seat.rec.get("codex") or {}).get("port")
            if codex_port:
                try:
                    reap_codex_port(codex_port)
                except Exception:
                    pass
        if seat.context_refresh:
            seat.context_refresh.cancel()
        self._close_context(seat)
        if seat.rec.get("runtime") in ("grok", "antigravity"):
            try:
                os.unlink(os.path.join(self.dir, "grok", seat.id + ".secret"))      # its server is gone: so is the key to it
            except OSError:
                pass
        self._save()
        if not self._prune_queued:
            self._prune_queued = True
            asyncio.get_running_loop().call_soon(self._prune_ended)  # after the caller's seat iteration, never a timer/poll
        if seat.rec.get("job"):
            self._job_finish(seat.rec["job"], "failed", error=reason if reason != "job finished" else None, reason="session_ended")
        if seat.rec.get("service"):
            self._service_cleanup(seat)

    async def seat_list(self, _p):
        return {"seats": [dict(s.rec, held=[e["id"] for e in s.hold], takes_keys=s.rec.get("runtime") not in ADAPTER_RUNTIMES) for s in self.seats.values() if _p.get("include_jobs") or not (s.rec.get("job") or s.rec.get("service"))]}

    def _announce_adopted(self, seat):
        """A seat that lived through a manager restart says what state it is in, as an event: an idle seat otherwise emits nothing, and everything that waits for a seat to be
        ready (a drive-mode goal queued while the manager was away, the fleet view) never hears it is back until its next state change (Zelenka's restart test, 15 Nov)."""
        if seat.rec["state"] == "ended" or seat.rec.get("observe") or seat.rec.get("service") or seat.rec.get("job"):
            return
        for operation in seat.rec.get("drive_goal_operations", {}).values():
            if operation["state"] in ("reserved", "issuing"):
                self._recover_drive_goal(seat, operation)
        self._settle_drive_goal_turn(seat)
        if (seat.rec.get("pending_goal") or {}).get("drive_operation_id") and seat.rec.get("state") == "idle":
            asyncio.get_running_loop().create_task(self._run_pending_goal(seat))
        seat.idle_seeded = True
        self._seed_idle(seat)                                # a restart forgot every idle timer in memory
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.state", "ts": now_ms(), "host": self.host, "state": seat.rec["state"], "detail": "adopted after a manager restart",
                      "seq": getattr(seat.tracker, "state_seq", 0)})

    async def _prepare_cold_portable(self, seat, old_native, new_native, start=None):
        rec = seat.rec
        ctx = rec["context"]
        start = start or self._restart_launch(seat)[0]
        cwd, logical = start["cwd"], rec["logical_session_id"]
        if not ctx.get("complete"):
            raise Refused("durable conversation capture is incomplete")
        if self._start_account(rec["runtime"], start.get("env")) != self._account_of(seat):
            raise Refused("the saved provider account cannot be reconstructed on this host")
        if rec["runtime"] == "claude" and start.get("launch_wrapper") and not start.get("transcript_dir"):
            raise Refused("the saved Claude launch has no accessible transcript folder")
        folder = start.get("transcript_dir") or project_dir(cwd)
        launch = self._model_api_id(rec.get("model")) if rec["runtime"] == "claude" else rec.get("model")
        def load():
            directory = os.path.join(self.dir, "context", logical)
            options = dict(runtime=rec["runtime"], model=rec.get("model"), launch=launch, cwd=cwd,
                           folder=folder, new_sid=new_native, logical=logical)
            if seat.context_capture is None:
                return self._prepare_portable_history(directory, ctx["offset"], **options)
            # A running seat holds the journal writer lock. Read a private
            # snapshot so validation cannot close the live capture or its lock.
            with tempfile.TemporaryDirectory(prefix="restart-", dir=directory) as snapshot:
                seat.context_capture.store.snapshot(snapshot)
                return self._prepare_portable_history(snapshot, ctx["offset"], **options)

        try:
            size, _, items, selected = await asyncio.to_thread(load)
        except (OSError, RuntimeError, ValueError) as exc:
            raise Refused(f"the portable conversation could not be read ({mask_text(str(exc))[:140]})") from exc
        return {"from_session_ref": old_native, "session_ref": new_native,
                "hydrated_bytes": size, "history": selected}, items

    def _shared_adapter_restart_start(self, seat):
        """Rebuild the server roster launch from the manager's saved paths and join receipt."""
        rec = seat.rec
        label = {"antigravity": "Antigravity", "grok": "Grok"}[rec["runtime"]]
        bridge = rec.get("bridge") or {}
        participant = bridge.get("participant_id")
        if (rec.get("route") != "adapter" or not bridge.get("joined") or not participant
                or not bridge.get("channel_id") or bridge.get("name") != rec.get("agent")):
            raise Refused(f"the saved {label} roster channel and participant could not be verified")
        current = seat.bridge
        if current and (current.name, current.channel_id, current.participant_id) != (
                bridge["name"], bridge["channel_id"], participant):
            raise Refused(f"the saved {label} roster receipt does not match this seat's channel and participant")
        cwd, inbox = rec.get("cwd"), rec.get("inbox_dir")
        wrapper = self._load_view_wrapper(seat.id)
        if rec.get("share_devs") and not wrapper:
            raise Refused(f"the saved {label} launch wrapper is missing, so the seat cannot be restarted safely with its shares bound")
        if wrapper is not None:
            if not isinstance(wrapper, str) or wrapper.count("@@SCRIPT@@") != 1:
                raise Refused(f"the saved {label} launch wrapper is invalid")
            if not isinstance(cwd, str) or not os.path.isabs(cwd):
                raise Refused(f"the saved {label} working folder is missing or no longer the same folder")
            shares_root = os.path.realpath(self._shares_dir())
            allowed_inboxes = {os.path.join(shares_root, sid, ".claude") for sid in user_isolation.extract_share_ids(wrapper)}
            if not isinstance(inbox, str) or inbox not in allowed_inboxes or os.path.realpath(inbox) != inbox or not os.path.isdir(inbox):
                raise Refused(f"the saved {label} inbox is missing or no longer matches its bound share")
        else:
            if (not isinstance(cwd, str) or not os.path.isabs(cwd)
                    or os.path.realpath(cwd) != cwd or not os.path.isdir(cwd)):
                raise Refused(f"the saved {label} working folder is missing or no longer the same folder")
            if inbox is not None:
                if inbox != os.path.join(cwd, ".claude") or os.path.realpath(inbox) != inbox or not os.path.isdir(inbox):
                    raise Refused(f"the saved {label} inbox is missing or no longer matches its working folder")
            elif rec["runtime"] != "antigravity":
                raise Refused(f"the saved {label} inbox is missing or no longer matches its working folder")
        role = self._acfg(rec).get("system_prompt_file")
        if role and not self._verified_local_role(role, participant):
            match = re.fullmatch(r"roster-([0-9a-f]{8})(?:-[0-9a-f-]+)?", participant)
            server_role = match and re.fullmatch(
                r"/tmp/role-prompt-" + match[1] + r"(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md", role)
            try:
                info = os.stat(role, follow_symlinks=False) if server_role else None
            except OSError:
                info = None
            if not info or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022 or not info.st_size:
                raise Refused("the saved Antigravity role prompt is missing or could not be verified")
        start = {"cwd": cwd, "agent": rec["agent"], "channel": rec["home_channel"],
                 "bridge": dict(bridge, force=True), "trust_folder": rec.get("trust_folder"),
                 "manager_posts": rec.get("manager_posts"), "add_dirs": rec.get("add_dirs", []),
                 "workspaces": rec.get("workspaces", []), "allowed_targets": rec.get("allowed_targets")}
        if inbox is not None:
            start["inbox_dir"] = inbox
        if wrapper is not None:
            start["launch_wrapper"] = wrapper
        if unattended(start) != self._acfg(rec).get("bypass"):
            raise Refused(f"the saved {label} permission mode cannot be reconstructed")
        if role:
            start["system_prompt_file"] = role
        return start

    def _restart_launch(self, seat, workspace=None):
        rec = seat.rec
        if rec.get("start"):
            return rec["start"], {}
        saved = (rec.get("restart_marker") or {}).get("launch") or {}
        runtime, model = rec["runtime"], rec.get("model")
        arrived = rec.get("portable_history_view")              # set when a Grok or Antigravity seat ARRIVED by a switch: it runs in the folders it arrived in, not the shared ones
        if runtime == "grok" and rec.get("inbox_dir") and not arrived:
            return self._shared_adapter_restart_start(seat), {}
        # Pass the seat's agent and channel so the DeepSeek proxy tags this seat's usage.
        # Without them the restart path fell through to _deepseek_switch_env() with no
        # arguments, so every restarted seat reported as "Untagged / External" and the
        # Team Lead metric could never be built (SG-1-PSS7M-0212). The fresh-launch path
        # at :5062 already passes both; this makes restart agree with it.
        env, account = self._switch_launch_account(runtime, model,
                                                   agent=rec.get("agent") or "",
                                                   channel=self._seat_channel(seat) or "")
        if account != self._account_of(seat):
            raise Refused("the saved provider account cannot be reconstructed on this host")
        if runtime in ("antigravity", "grok") and (view := arrived):
            bridge = rec.get("bridge") or {}
            if not bridge.get("joined") or view.get("cwd") != rec["cwd"] or view.get("inbox_dir") != rec.get("inbox_dir"):
                raise Refused(f"the saved {'Grok' if runtime == 'grok' else 'Antigravity'} workspace view does not match this seat")
            start = {**view, "runtime": runtime, "agent": rec["agent"], "channel": rec.get("home_channel"),
                     "bridge": dict(bridge, force=True), "trust_folder": rec.get("trust_folder"),
                     "manager_posts": rec.get("manager_posts"), "add_dirs": rec.get("add_dirs", []),
                     "workspaces": rec.get("workspaces", []), "allowed_targets": rec.get("allowed_targets"),
                     "bypass_permissions": self._acfg(rec).get("bypass", True)}
            return start, {}
        if runtime == "antigravity" and (rec.get("inbox_dir") or (rec.get("route") == "adapter" and (rec.get("bridge") or {}).get("joined"))):
            return self._shared_adapter_restart_start(seat), {}
        resolved_workspace = workspace or saved.get("workspace")
        saved_wrapper = self._load_view_wrapper(seat.id) if (resolved_workspace is None and rec.get("share_devs") and rec.get("inbox_dir")) else None
        if resolved_workspace is None and saved_wrapper and rec.get("inbox_dir"):
            resolved_workspace = {
                "cwd": rec["cwd"],
                "launch_wrapper": saved_wrapper,
                "inbox_dir": rec["inbox_dir"],
                **({"transcript_dir": os.path.dirname(rec["transcript"])} if rec.get("transcript") else {}),
            }
        start = self._switch_start(seat, resolved_workspace, env, saved_local_role=saved.get("role_file"))
        if not start:
            raise Refused("the saved native launch descriptor is missing")
        if start.get("launch_wrapper"):
            recipe = {"workspace": {key: start[key] for key in self.SWITCH_VIEW_FIELDS if key in start}}
        elif start.get("system_prompt_file"):
            recipe = {"role_file": start["system_prompt_file"]}
        else:
            recipe = {}
        return start, recipe

    async def _prepare_native_resume(self, seat, *, restarting=False, materialize=True, workspace=None, dead_antigravity=False):
        """Verify the resume marker and prepare an exact native or portable restore."""
        rec = seat.rec
        if not dead_antigravity and not (rec.get("context") or {}).get("complete"):
            raise Refused("durable conversation capture is incomplete")
        parked = restarting and rec["state"] == "ended" and (rec.get("restart_marker") or {}).get("parked")
        if rec["state"] != "idle" and not (parked or dead_antigravity):
            raise Refused(f"the last recorded state was {rec['state']}; an unfinished turn cannot be replayed safely")
        deferred = rec.get("deferred_reply") or {}
        if deferred and not (restarting and (deferred.get("blocked") or {}).get("nothing_ran") is True):
            raise Refused("an unfinished reply may have started work before shutdown")
        start, recipe = self._restart_launch(seat, workspace)
        logical = rec.get("logical_session_id")
        if not rec.get("session_ref") or not logical or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical):
            raise Refused("the native or logical session identifier is missing or invalid")
        journal = os.path.join(self.dir, "context", logical, "conversation.jsonl")
        offset = rec["context"].get("offset")
        if not isinstance(offset, int) or offset < 0 or not os.path.isfile(journal) or os.path.getsize(journal) < offset:
            raise Refused("the saved conversation journal is missing acknowledged history")
        if rec.get("switch_source"):
            source = self.seats.get(rec["switch_source"])
            if not source or (source.rec.get("switch_intent") or {}).get("destination") != seat.id:
                raise Refused("this model-switch target was never committed")
        runtime = rec["runtime"]
        if dead_antigravity:
            from .antigravity_adapter import conversation_store
            home = user_isolation.agent_home(rec["isolated_user"]) if rec.get("isolated_user") else None
            root = AntigravityAdapter.conversation_store_dir or conversation_store(home)
            native = rec["session_ref"]
            if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", native):
                raise Refused("the exact Antigravity conversation is missing from the native store")
            if (not rec.get("isolated_user") or (os.path.isdir(root) and os.access(root, os.R_OK | os.X_OK))) and not os.path.isfile(os.path.join(root, native + ".db")):
                raise Refused("the exact Antigravity conversation is missing from the native store")
        checked_folder = start.get("inbox_dir") if start.get("launch_wrapper") else start.get("cwd")
        if not checked_folder or not os.path.isdir(checked_folder):
            raise Refused("the seat's saved working folder is unavailable")
        if not start.get("argv") and not os.access(getattr(self, runtime, ""), os.X_OK):
            raise Refused(f"the saved {runtime} program is unavailable on this host")
        if runtime == "claude" and rec.get("permission_mode") != expected_permission_mode(start):
            raise Refused("the saved Claude permission mode cannot be reconstructed")
        if runtime == "grok":
            self._require_grok_restart_account(rec, self._grok_launch_key(start.get("env")))
        elif self._start_account(runtime, start.get("env")) != self._account_of(seat):
            raise Refused("the saved provider account cannot be reconstructed on this host")
        channel = (start.get("bridge") or {}).get("channel_id")
        if channel:
            await self._refuse_live_wrapper(rec["agent"], channel)
            actual = rec.get("bridge") or {}
            if actual.get("joined") and actual.get("channel_id") == channel and actual.get("participant_id"):
                start = dict(start, bridge=dict(start["bridge"], force=True))
        params = dict(start, id=rec["start_id"], resume=rec["session_ref"], runtime=runtime, model=rec.get("model"),
                      logical_session_id=rec["logical_session_id"], effort=rec.get("effort"))
        if runtime == "grok":
            params["native_terminal"] = bool(self._acfg(rec).get("leader_socket"))
        if dead_antigravity and rec.get("bound_conversation") == rec["session_ref"]:
            params["bind_conversation"] = rec["session_ref"]
        portable = None
        if runtime == "claude" and not params.get("argv") and not self._has_conversation(params, start["cwd"], rec["session_ref"])[0]:
            original = rec["session_ref"]
            params["resume"] = str(uuid.uuid4())
            if materialize:
                portable, _ = await self._prepare_cold_portable(seat, original, params["resume"], start)
            else:
                portable = {"from_session_ref": original}
        return params, portable, recipe

    async def _recover_missing_holder(self, seat):
        params, portable, _ = await self._prepare_native_resume(seat)
        await self.seat_start(params, recovering=seat, portable_recovery=portable)
        return self.seats[seat.id]

    def _can_recover_antigravity_crash(self, seat):
        rec = seat.rec
        return (rec.get("runtime") == "antigravity" and rec.get("owner") == "manager"
                and rec["state"] in ("working", "tool")
                and not (rec.get("service") or rec.get("job") or rec.get("pending_card")
                         or rec.get("switch_source") or rec.get("switch_intent") or seat.switch_active
                         or (rec.get("restart_marker") or {}).get("parked"))
                and not getattr(seat, "cold_native_id", None))

    async def _recover_antigravity_crash(self, seat, info=None):
        """Only called for a gone holder or a dead pane. Reopen its native store before trusting a new capture."""
        if not self._can_recover_antigravity_crash(seat):
            return False
        rec = seat.rec
        native = rec.get("session_ref")
        if not native:
            return False
        previous = rec["state"]
        seat.cold_native_id = native
        seat.crashed_antigravity = True
        try:
            params, portable, _ = await self._prepare_native_resume(seat, dead_antigravity=True)
            if self.seats.get(seat.id) is not seat or rec["state"] == "ended":
                return True  # an explicit stop won the race
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.recovery_started",
                          "ts": now_ms(), "host": self.host, "previous_state": previous,
                          "session_ref": native, "context_problem": (rec.get("context") or {}).get("problem"),
                          "reason": self._cause_text(info) if info else "the terminal that held Antigravity closed"})
            if seat.incoming:
                seat.incoming.close()
            self._cancel_refresh_timer(seat)
            self._cancel_reset_timer(seat)
            self._cancel_card_timer(seat)
            self._cancel_long_turn(seat)
            if seat.context_refresh:
                seat.context_refresh.cancel()
            self._close_context(seat)
            seat.follower = None
            if adapter := self.adapters.pop(seat.id, None):
                adapter.on_context = adapter.on_context_phase = None
                adapter.close()
            self.holder.kill(rec["tmux"])
            await self.seat_start(params, recovering=seat, portable_recovery=portable)
            await self._verify_cold_recovery(self.seats[seat.id], native, require_capture=True)
        except (OSError, Refused) as exc:
            self._report_cold_recovery_failure(self.seats[seat.id], exc)
        finally:
            seat.cold_native_id = None
            current = self.seats.get(seat.id)
            if current is not None and current is not seat:
                current.cold_native_id = None
        return True

    @staticmethod
    def _clear_pending_card(seat):
        cleared = False
        for key in ("pending_card", "pending_card_at", "question_not_posted_at"):
            if seat.rec.pop(key, None) is not None:
                cleared = True
        return cleared

    async def _card_cleared_in_devflow(self, seat):
        """True only when DevFlow answers /api/ask-owner/pending and has no open card for this seat/agent."""
        bridge = seat.bridge
        if not bridge or not bridge.channel_id:
            return False
        questions = await asyncio.to_thread(bridge.pending_cards)
        if questions is None:
            return False
        pid = bridge.participant_id or (seat.rec.get("bridge") or {}).get("participant_id")
        agent = seat.rec.get("agent")
        for q in questions:
            if not isinstance(q, dict) or q.get("status", "pending") != "pending":
                continue
            asked_by = q.get("askedBy") if isinstance(q.get("askedBy"), dict) else {}
            q_pid = asked_by.get("participantId")
            q_name = asked_by.get("name")
            if (pid and q_pid == pid) or (agent and q_name == agent):
                return False
        return True

    @staticmethod
    def _without_stream(seat):
        """A seat that hears only through its channel server and has none: no receipt can come, and the confirm timer does not run for it."""
        return seat.rec.get("runtime") not in ADAPTER_RUNTIMES and seat.rec.get("route") == "channel" and not seat.channels

    def _delivery_blocks_restart(self, seat, deaf=None):
        """A delivery in flight blocks a restart, so the restart cannot cut across it. A seat with no stream is the exception (SG-2-AB9VN-0067):
        nothing there will ever settle, and the restart is the cure. It goes ahead only when the journal holds every waiting message unseen,
        because _restore_holds then gives each one to the new program."""
        waiting = set(seat.unconfirmed) | set(getattr(seat, "pending_replies", None) or {})
        if not waiting:
            return False
        if not (self._without_stream(seat) and deaf is not False):
            return True
        return not waiting <= self._unseen_in_journal(seat)

    async def seat_restart(self, p):
        seat = self._seat(p)
        self._owned(seat)
        rec = seat.rec
        intent = p.get("intent", "restart")
        if intent not in ("check", "restart", "stop"):
            raise Refused("restart intent must be check, restart or stop")
        if rec.get("service") or rec.get("job") or rec.get("pending_switch"):
            if rec.get("state") == "ended":
                for key in ("service", "job", "pending_switch"):
                    rec.pop(key, None)
                self._save()
            else:
                raise Refused("the seat has an active job, model switch or approval")
        if rec.get("pending_card"):
            if rec.get("state") == "ended" or await self._card_cleared_in_devflow(seat):
                self._cancel_card_timer(seat)
                self._clear_pending_card(seat)
                self._save()
            else:
                raise Refused("the seat has an active job, model switch or approval")
        if self._delivery_blocks_restart(seat):
            raise Refused("the seat has an unconfirmed delivery or an outstanding reply; no restart was attempted")
        capture = seat.context_capture
        if capture is not None and not capture.quiescent:
            raise Refused("the conversation capture has not caught up; no restart was attempted")
        native = rec.get("session_ref")
        if not native:
            raise Refused("the native conversation identifier is missing")
        if rec.get("state") in ("working", "tool"):
            probe = self._long_turn_probe(seat)
            if probe.get("decision") == "reconcile_idle":
                # Live runtime is demonstrably sitting idle at its prompt (orphaned working state, e.g. post-reboot <task-notification>):
                # reconcile to idle so an explicit restart is never permanently wedged by a phantom turn (29 Nov 2026).
                seat.long_turn_open = False
                seat.long_turn_noted = False
                if seat.tracker:
                    seat.tracker.state = "idle"
                    seat.tracker.state_seq += 1
                    seq = seat.tracker.state_seq
                else:
                    seq = 0
                rec["state"] = "idle"
                self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.state", "ts": now_ms(), "host": self.host,
                              "state": "idle", "detail": probe.get("reconcile_detail") or "reconciled idle before restart", "seq": seq})
        state, checkpoint = rec["state"], dict(rec.get("context") or {})
        deaf = self._without_stream(seat)   # read before the cold mark below, which stops every push while we look
        seat.cold_native_id = native
        try:
            params, portable, recipe = await self._prepare_native_resume(
                seat, restarting=True, materialize=intent == "restart", workspace=p.get("workspace"))
            if (rec["state"] != state or rec.get("context") != checkpoint or rec.get("session_ref") != native
                    or self._delivery_blocks_restart(seat, deaf)
                    or rec.get("pending_card") or rec.get("pending_switch")
                    or (capture is not None and not capture.quiescent)
                    or getattr(seat, "pending_model_change", False)):
                raise Refused("the seat changed while validating its checkpoint; no restart was attempted")
            result = {"seat_id": seat.id, "session_ref": native, "logical_session_id": rec["logical_session_id"],
                      "outcome": "ready", "context": "portable" if portable else "native"}
            if intent == "check":
                return result
            rec["restart_marker"] = {"at": now_ms(), "session_ref": native, "parked": intent == "stop", "launch": recipe}
            self._save()
            if intent == "stop":
                self.holder.kill(rec["tmux"])
                self._end(seat, "stopped")
                return dict(result, outcome="stopped")
            # The archive and delivery journal keep the same owner and seat ID.
            # Avoid publishing an ordinary stop before its replacement is ready.
            if seat.incoming:
                seat.incoming.close()
            self._cancel_refresh_timer(seat)
            self._cancel_reset_timer(seat)
            self._close_context(seat)
            seat.follower = None
            adapter = self.adapters.pop(seat.id, None)
            if adapter:
                adapter.close()
            self.holder.kill(rec["tmux"])
            try:
                await self.seat_start(params, recovering=seat, portable_recovery=portable)
                recovered = self.seats[seat.id]
                reason = await self._verify_cold_recovery(recovered, native)
            except (OSError, Refused) as exc:
                self._report_cold_recovery_failure(self.seats[seat.id], exc)
                raise Refused(f"could not restart the saved conversation: {exc}") from exc
            if reason:
                raise Refused(reason)
            result.update(outcome="restarted", session_ref=recovered.rec["session_ref"])
            proof = recovered.rec.get("portable_recovery") or {}
            if proof.get("from_session_ref") == native and proof.get("session_ref") == result["session_ref"]:
                result.update(context="portable", history=proof.get("history"))
            recovered.rec["restart_marker"] = {"at": now_ms(), "session_ref": result["session_ref"], "parked": False, "launch": recipe}
            self._save()
            return result
        finally:
            seat.cold_native_id = None
            current = self.seats.get(seat.id)
            if current is not None and current is not seat:
                current.cold_native_id = None
            if current is seat and rec["state"] == "idle" and self.holder.has(rec["tmux"]):
                self._flush_hold(seat)

    async def _verify_cold_recovery(self, seat, native_id, *, require_capture=False):
        ready = await self._wait_state(seat.id, "idle", self.SWITCH_IDLE_TIMEOUT_S)
        portable = seat.rec.get("portable_recovery") or {}
        rebuilt = portable.get("from_session_ref") == native_id and portable.get("session_ref") == seat.rec["session_ref"]
        if ready and rebuilt and seat.context_backfill:
            await asyncio.shield(seat.context_backfill)
        if not ready:
            reason = seat.rec.get("start_problem") or f"the saved runtime returned to {seat.rec['state']}, not idle"
        elif (rebuilt or require_capture) and not (seat.rec.get("context") or {}).get("complete"):
            reason = (seat.rec.get("context") or {}).get("problem") or "the rebuilt conversation is incomplete"
        elif not rebuilt and (seat.rec.get("resume_skipped") or seat.rec["session_ref"] != native_id):
            reason = "the runtime did not reopen the saved native conversation"
        elif ((seat.rec.get("start") or {}).get("bridge") and not (seat.rec.get("bridge") or {}).get("joined")
              and not (seat.rec.get("bridge") or {}).get("retrying")):
            reason = (seat.rec.get("bridge") or {}).get("reason") or "the saved DevFlow channel could not be reached"
        else:
            stamp = now_ms()
            history = portable.get("history") if rebuilt else None
            cut = (history or {}).get("cut")
            outcome = {"status": "reduced" if cut else "exact", "at": stamp, "session_ref": seat.rec["session_ref"]}
            if cut:
                outcome.update(affected=cut["records"], loaded=history["loaded"], total=history["total"])
            seat.rec["recovery_outcome"] = outcome
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id,
                          "kind": "seat.recovered_from_context" if rebuilt else "seat.recovered", "ts": stamp,
                          "host": self.host, "session_ref": seat.rec["session_ref"], "logical_session_id": seat.rec["logical_session_id"],
                          "outcome": outcome["status"],
                          **({"from_session_ref": native_id, "history": history} if rebuilt else {})})
            seat.cold_native_id = None
            self._flush_hold(seat)
            self._wake_approved_continuation(seat)
            return
        self._report_cold_recovery_failure(seat, reason)
        return reason

    def _report_cold_recovery_failure(self, seat, reason):
        if getattr(seat, "cold_recovery_failed", False):
            seat.cold_native_id = None
            return
        seat.cold_recovery_failed = True
        seat.cold_native_id = None
        if seat.rec.get("runtime") == "antigravity" and seat.rec.get("session_ref") and not seat.rec.get("unrecoverable_conversation"):
            seat.rec["unrecoverable_conversation"] = seat.rec["session_ref"]
        reason = f"could not restore after the terminal was lost: {mask_text(str(reason))[:240]}"
        if seat.rec["state"] != "ended":
            self.holder.kill(seat.rec["tmux"])
            self._end(seat, reason)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.recovery_failed",
                      "ts": now_ms(), "host": self.host, "reason": reason})

    async def seat_adopt(self, p):
        adopted, gone = [], []
        for s in list(self.seats.values()):
            if s.rec.get("service") and s.rec["state"] != "ended":      # nor does a service seat: its owner starts it again (its tool servers were held in memory only)
                self.holder.kill(s.rec["tmux"])
                self._end(s, "the manager restarted: a service seat is started again by its owner")
                gone.append(s.id)
            if s.rec.get("job") and s.rec["state"] != "ended":      # a job does not survive the manager: end it, with the reason
                self.holder.kill(s.rec["tmux"])
                self._end(s, "the manager restarted while the job was running")
                gone.append(s.id)
        for s in list(self.seats.values()):
            if s.rec["state"] == "ended" or (p.get("agent") and s.rec["agent"] != p["agent"]):
                continue
            if s.tracker is not None:
                continue
            if (s.rec.get("restart_marker") or {}).get("parked"):
                self.holder.kill(s.rec["tmux"])
                self._end(s, "stopped")
                gone.append(s.id)
                continue
            if s.rec.get("portable_recovery_pending"):
                # An interrupted injection may have reached the old fresh thread.
                # Never reuse it or inject twice into it. Rebuild from the original
                # durable journal, without starting any model turn.
                self.holder.kill(s.rec["tmux"])
                s.rec["state"] = "idle"
            if not s.rec.get("observe") and self.holder.has(s.rec["tmux"]) and (info := self.holder.dead_info(s.rec["tmux"])):
                if not await self._recover_antigravity_crash(s, info):
                    self._end_crashed(s, info)
                (gone if self.seats[s.id].rec["state"] == "ended" else adopted).append(s.id)
            elif s.rec.get("observe") or self.holder.has(s.rec["tmux"]):
                if not s.rec.get("observe"):
                    try:
                        self._restore_turn(s)      # before the catch-up events below are published: the turn's end may be among them
                    except Exception as e:
                        self._fault(s, "restoring the reply watch", e)
                # The channel link comes BEFORE the catch-up: a turn that ended while the manager was down ends inside it, and its closing words are
                # posted through the bridge. With no bridge yet the reply was marked missing and dropped (17 Nov 2026: an answer to the owner was lost at a restart).
                # Messages are only taken in AFTER the catch-up, as before.
                self._restore_bridge(s, incoming=False)
                self._attach_tracking(s, from_start=False, publish_from_offset=s.rec.get("published_offset", 0))
                self._restore_incoming(s)
                if not s.rec.get("observe") and not s.rec.get("program_version") and s.rec.get("runtime") not in ADAPTER_RUNTIMES:
                    asyncio.get_running_loop().create_task(self._note_program_version(s))
                if s.rec.get("runtime") in ADAPTER_RUNTIMES:     # the server kept running in its terminal: connect to it again, no new thread
                    asyncio.get_running_loop().create_task(self._adapter_boot(s, reattach=True))
                    if not s.rec.get("observe"):
                        self._restore_holds(s)
                    self._announce_adopted(s)
                    adopted.append(s.id)
                    continue
                pane = "" if s.rec.get("observe") else self.holder.capture(s.rec["tmux"], 0)
                was_starting = s.rec["state"] == "starting"
                if s.rec["state"] == "starting" and READY_MARKER.search(pane) and not DIALOG_MARKER.search(pane):
                    self._apply(s, s.tracker.mark_ready())  # it was running before we restarted: do not leave it "starting" for ever
                elif s.rec["state"] == "starting" and not s.rec.get("observe"):
                    # still on a start-up question (or not yet at the prompt): keep looking at the screen until the question is gone
                    asyncio.get_running_loop().create_task(self._await_ready(s))
                elif s.rec["state"] in ("working", "tool") and self._claude_prompt_is_idle(s):
                    # A Claude seat whose transcript ended without a turn_duration record (for example a model-switched
                    # seat, or an orphaned turn from before a restart) but whose live pane is cleanly at the idle prompt
                    # must settle back to idle instead of staying stuck in "Thinking..." after adoption.
                    s.tracker.state = "idle"
                    s.rec["state"] = "idle"
                    self._save()
                if pane and PERMISSION_PROMPT.search(pane):
                    # the permission question is only known from a hook, which does not survive a manager restart: look at the screen
                    self._apply(s, s.tracker.feed_hook("PermissionRequest", {"tool_name": "a tool (found open after a restart)"}))
                elif pane and s.rec["state"] in ("idle", "working"):
                    if not (s.rec["state"] == "idle" and self._dismiss_optional_prompt(s)):
                        self._block_on_dialog(s, "a Claude Code dialog was open after a manager restart", screen=pane)
                if not s.rec.get("observe"):
                    self._restore_holds(s)
                    if s.hold:
                        self._flush_hold(s)     # an idle seat has no state change to release them: do it now (a seat not yet routed is released when its channel connects)
                if not (was_starting and s.rec["state"] != "starting"):      # mark_ready() just published the seat's state: one event per adoption, not two
                    self._announce_adopted(s)
                adopted.append(s.id)
            else:
                if await self._recover_antigravity_crash(s):
                    (gone if self.seats[s.id].rec["state"] == "ended" else adopted).append(s.id)
                    continue
                try:
                    rebuilt = await self._recover_missing_holder(s)
                except (OSError, Refused) as exc:
                    self._report_cold_recovery_failure(self.seats[s.id], exc)
                    gone.append(s.id)
                else:
                    rebuilt.cold_recovery_task = asyncio.get_running_loop().create_task(
                        self._verify_cold_recovery(rebuilt, s.rec["session_ref"]))
                    adopted.append(s.id)
        live = {name for x in self.seats.values() if x.rec["state"] != "ended" for name in (self._viewer_name(x), self.VIEWER_PREFIX + str(x.id).lower())}
        for name in self.holder.list():                  # a live view whose seat is gone (the manager died before the seat ended) would run for ever
            if name.startswith((self.VIEWER_PREFIX, self.NATIVE_VIEWER_PREFIX)) and name not in live:
                self.holder.kill(name)
        for source in list(self.seats.values()):
            if source.rec.get("switch_intent") and not source.switch_active:
                source.switch_active = True
                asyncio.get_running_loop().create_task(self._recover_switch_intent(source))
        await self._recover_switch_queues()
        await self._recover_pending_switches()
        return {"adopted": adopted, "ended": gone}

    async def seat_attach(self, p):
        seat = self._seat(p)
        if seat.rec.get("observe"):
            raise Refused("an observed seat has no terminal of ours")
        ro = p.get("mode", "control") != "control"
        return {"host": self.host, "kind": "tmux", "command": self.holder.attach_command(seat.rec["tmux"], ro), "readonly": ro}

    async def seat_observe(self, p):
        path = p.get("transcript")
        if not path and p.get("cwd"):
            d = project_dir(p["cwd"])
            files = sorted((os.path.join(d, f) for f in os.listdir(d) if f.endswith(".jsonl")), key=os.path.getmtime) if os.path.isdir(d) else []
            path = files[-1] if files else None
        if not path:
            raise Refused("no transcript found to observe")
        if not os.path.isfile(path) and not (p.get("transcript") and os.path.isdir(os.path.dirname(os.path.abspath(path)))):
            raise Refused("no transcript found to observe")  # an explicit path may not exist yet: Claude writes it with the first message
        seat_id = ulid()
        rec = {"seat_id": seat_id, "start_id": p.get("id") or seat_id, "agent": p.get("agent") or "observed", "runtime": "claude",
               "host": self.host, "state": "idle", "owner": "wrapper", "observe": True, "transcript": os.path.abspath(path) if not os.path.isfile(path) else os.path.realpath(path),
               "started_at": now_ms(), "published_offset": os.path.getsize(path) if os.path.isfile(path) else 0}
        seat = Seat(rec)
        self.seats[seat_id] = seat
        self._attach_tracking(seat, from_start=not os.path.isfile(path), publish_from_offset=rec["published_offset"] if os.path.isfile(path) else None)
        self._save()
        return {"seat": rec}

    async def _require_wall(self, p, service):
        """A walled seat starts only with its fixed limits: the request may add nothing, and Claude, started the way the seat will be, must report exactly the
        expected tools. Anything else, or any doubt, starts nothing."""
        if service is not None or p.get("job_id") or (p.get("runtime") or "claude") != "claude":
            raise Refused("the walled trip PA is a Claude seat with no folder view, service or job. Nothing was started.")
        problem = wall_rules.start_problem(p)
        if problem:
            raise Refused(f"the walled trip PA was not started: {problem}. Nothing was started.")
        try:
            report = await asyncio.wait_for(self.wall(p), self.WALL_CHECK_S)
        except Exception as e:      # noqa: BLE001 - a check that cannot run is a refusal, whatever stopped it
            raise Refused(f"the walled trip PA was not started: its tool check could not run ({type(e).__name__}). Nothing was started.") from None
        problem = wall_rules.tool_problem(report)
        if problem:
            raise Refused(f"the walled trip PA was not started: {problem}. Nothing was started.")

    WALL_CHECK_S = 90

    def _walled_probe_argv(self, p, seat_id, session_id=None):
        """The seat's own command, turned into one that says what it has, sends one small request and is then stopped."""
        argv = self._build_argv(p, session_id or str(uuid.uuid4()), seat_id)
        out, i = [], 0
        while i < len(argv):
            if argv[i] == "--dangerously-load-development-channels":
                i += 2                                  # no push channel in a run that only lists
                continue
            out.append(argv[i])
            i += 1
        return out + ["-p", "Reply OK.", "--output-format", "stream-json", "--verbose"]

    @staticmethod
    def _request_tools(path):
        """The tool list of the first request recorded in a conversation file, or None while there is none."""
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    if '"api-request-shape"' not in line:
                        continue
                    try:
                        got = json.loads(line)
                    except ValueError:
                        return None                     # half written: look again
                    if got.get("type") == "api-request-shape":
                        return [{"name": t.get("name"), "type": t.get("type")} for t in (got.get("shape") or {}).get("tools") or []]
        except OSError:
            pass
        return None

    WALL_REQUEST_S = 45

    async def _probe_walled_tools(self, p):
        """Ask Claude, started with the walled seat's own flags, folder and settings, what it has. Its first output line lists its tools and tool servers. A server
        tool does not appear there, so the run goes on until the conversation file records the tool list of the request itself. Then the program is stopped and
        that one-line conversation is removed."""
        seat_id, session_id = "wallcheck" + ulid()[-10:], str(uuid.uuid4())
        withheld = secret_file_names() | set(WALLED_ACCOUNT_ENV)      # the check runs with no more than the seat will get
        env = {k: v for k, v in os.environ.items() if not k.startswith("AGENTD_") and k not in withheld}
        for k, v in (p.get("env") or {}).items():
            if re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", str(k)) and not str(k).startswith("AGENTD_"):
                env.pop(k, None) if v is None else env.__setitem__(k, str(v))
        env.update(wall_rules.LAUNCH_ENV, AGENTD_WALLED="1")
        records = os.path.join(env.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude"), "projects", "*", session_id + ".jsonl")
        proc = await asyncio.create_subprocess_exec(*self._walled_probe_argv(p, seat_id, session_id), cwd=os.path.realpath(p["cwd"]), env=env,
                                                    stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                                                    start_new_session=True, limit=4 * 1024 * 1024)

        async def drain():
            while await proc.stdout.readline():
                pass
        draining = None
        try:
            while True:
                line = await proc.stdout.readline()
                if not line:
                    raise RuntimeError("the program ended without saying what tools it has")
                try:
                    got = json.loads(line)
                except ValueError:
                    continue
                if got.get("type") == "system" and got.get("subtype") == "init":
                    break
            report = {"tools": got.get("tools"), "mcp_servers": [s.get("name") for s in got.get("mcp_servers") or []], "request_tools": None}
            draining = asyncio.get_running_loop().create_task(drain())
            until = time.monotonic() + self.WALL_REQUEST_S
            while report["request_tools"] is None:
                ended = proc.returncode is not None or draining.done()
                for path in glob.glob(records):
                    report["request_tools"] = self._request_tools(path)
                if ended or time.monotonic() > until:
                    break                               # still None: the check reads that as a refusal
                await asyncio.sleep(0.2)
            return report
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            if draining is not None:
                draining.cancel()
            await proc.wait()
            for path in glob.glob(records):
                try:
                    os.unlink(path)
                except OSError:
                    pass

    def _wall_bridge(self, seat, bridge):
        """Everything posted under a walled seat's name may @mention only the owner and the people who have written to it."""
        if seat.rec.get("walled"):
            bridge.wall = lambda: {wall_rules.OWNER_NAME, bridge.channel_owner, *seat.rec.get("wall_senders", [])}

    def _view_wrapper_path(self, seat_id):
        return os.path.join(self.dir, "launch", seat_id + ".view")

    def _save_view_wrapper(self, seat_id, wrapper):
        """Keep the command that opens a seat's folder view, so its tool check can run inside the view, also after a manager restart. A private file, not the seat record:
        the record is sent to DevFlow."""
        os.makedirs(os.path.join(self.dir, "launch"), mode=0o700, exist_ok=True)
        fd = os.open(self._view_wrapper_path(seat_id), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(wrapper)

    def _load_view_wrapper(self, seat_id):
        try:
            with open(self._view_wrapper_path(seat_id), encoding="utf-8") as f:
                return f.read() or None
        except OSError:
            return None

    def _view_probe_argv(self, seat_id, argv):
        try:
            with open(self._view_wrapper_path(seat_id), encoding="utf-8") as f:
                wrapper = f.read()
        except OSError:
            wrapper = ""
        script = os.path.join(self.dir, "launch", seat_id + ".probe.sh")
        if wrapper.count("@@SCRIPT@@") != 1 or not re.fullmatch(r"[A-Za-z0-9_./-]+", script):
            # This machine's own copy of the folder can list different servers, and a wrong list is worse than none (SG-2-AB9VN-0073).
            raise RuntimeError("this seat runs in a folder view the tool check cannot enter, so its tools are not listed")
        with open(script, "w", encoding="utf-8") as f:
            f.write("#!/bin/bash\nexec " + shlex.join(argv) + "\n")
        os.chmod(script, 0o700)
        return ["/bin/bash", "-c", wrapper.replace("@@SCRIPT@@", script)]

    async def _probe_tools_raw(self, seat):
        """Run `claude mcp list` with the seat's approved `.mcp.json` servers enabled so project MCP servers (outlook, qdrant, gateway) are probed instead of skipped as pending approval."""
        async with self._probe_lock:
            env = probe_subprocess_env(getattr(seat, "probe_env", {}))
            in_view = bool(seat.rec.get("inbox_dir"))      # the seat's folders are another machine's: only its own view shows what its program has
            cwd = seat.rec["cwd"] if os.path.isdir(seat.rec["cwd"]) else None
            argv = [self.claude]
            folder = self._seat_folder(seat.rec) if in_view else cwd
            approved = approved_project_servers(folder) if folder else []
            if approved:
                argv += ["--settings", json.dumps({"enabledMcpjsonServers": approved})]
            argv += ["mcp", "list"]
            if in_view:
                argv, cwd = self._view_probe_argv(seat.id, argv), "/"
            proc = await asyncio.create_subprocess_exec(*argv, cwd=cwd, env=env,
                                                        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
            try:
                raw, _ = await asyncio.wait_for(proc.communicate(), self.probe_timeout)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.wait()
                raise RuntimeError("the tool check took too long")
            servers = parse_mcp_list(raw.decode(errors="replace"))
            if not servers and proc.returncode:
                raise RuntimeError(f"the tool check ended with code {proc.returncode}")
            return servers

    async def _probe_tools(self, seat, tell=True):
        """Tool health at start: ask `claude mcp list` (the program's own health check) which servers the seat would load, publish one
        `seat.tools` event, and tell the owner once when a server newly fails. Runs beside the start, never in front of it."""
        if seat.rec.get("walled"):      # `claude mcp list` runs without the walled flags and would name servers the seat never gets. The start check proved this one
            await self._tools_report(seat, [{"name": "devflow", "status": "connected", "detail": "the walled seat's only tool server (start check)"}], tell)
            return
        try:
            servers = await self._probe_tools_raw(seat)
        except Exception as e:  # never silent, and never the seat's problem
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.tools", "ts": now_ms(), "host": self.host, "servers": [], "error": str(e)[:200]})
            return
        await self._tools_report(seat, servers, tell)

    async def _tools_report(self, seat, servers, tell=True):
        """One `seat.tools` event for the servers the seat has, and the owner told once when a server newly fails (Claude: from `claude mcp list` at start;
        Codex: from the app-server's own startup reports)."""
        fenced = bool(seat.rec.get("fenced"))
        servers = apply_fenced_tools(servers, fenced=fenced)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.tools", "ts": now_ms(), "host": self.host, "servers": servers, "fenced": fenced})
        tools_changed = servers != seat.rec.get("tools")
        seat.rec["tools"] = servers
        sig = failed_signature(servers)
        for _ in range(60):                                   # the channel join can still be in flight at start
            if seat.bridge is None or seat.bridge.joined:
                break
            await asyncio.sleep(0.5)
        if tell and sig and sig != seat.rec.get("tools_told") and seat.bridge and seat.bridge.joined and not seat.rec.get("observe") and not seat.rec.get("walled"):
            # Escalation channel, not the owner (14 Nov rule for agent-health events): one plain line per distinct failure set per host. DevFlow keeps the key, so the same
            # set seen again from another seat on this host (or after a restart) is not said twice.
            bad = [x for x in servers if x["status"] == "failed"]
            names = ", ".join(x["name"] for x in bad[:6])
            reasons = "; ".join(f'{x["name"]}: {x["detail"][:120] or "failed"}' for x in bad[:6])
            set_key = hashlib.sha1("\n".join(sig).encode()).hexdigest()[:12]
            self._bg(seat.bridge.escalate, "tool-health", f"{self.host}: tool servers failing at agent start",
                     f"On {self.host} agents start with {len(bad)} tool server{'s' if len(bad) != 1 else ''} not working ({names}). First seen on {seat.rec['agent']}.",
                     f"tool-health:{self.host}:{set_key}", reasons)
        if sig != seat.rec.get("tools_told") and (seat.bridge is None or seat.bridge.joined or not sig):
            seat.rec["tools_told"] = sig
            self._save()
        elif tools_changed:
            self._save()
        if sig and seat.rec.get("runtime", "claude") == "claude" and not seat.rec.get("observe") and not seat.rec.get("walled") and seat.rec.get("state") != "ended":
            failed_names = sorted({x["name"] for x in servers if x["status"] == "failed"})
            self._ensure_mcp_recovery(seat, failed_names)

    def _ensure_mcp_recovery(self, seat, failed_names):
        """Start a bounded background watcher that reconnects a Claude seat (via clean `--resume` restart when idle) once its failed MCP servers come back online."""
        if not failed_names:
            return
        task = getattr(seat, "mcp_recovery_task", None)
        if task is not None and not task.done():
            return
        seat.mcp_recovery_task = asyncio.get_running_loop().create_task(self._watch_mcp_recovery(seat, list(failed_names)))

    async def _watch_mcp_recovery(self, seat, failed_names):
        want = set(failed_names)
        for _ in range(self.mcp_recovery_attempts):
            await asyncio.sleep(self.mcp_recovery_interval)
            if seat.rec.get("state") == "ended" or seat.id not in self.seats:
                return
            try:
                servers = await self._probe_tools_raw(seat)
            except Exception:
                continue
            connected = {x["name"] for x in servers if x["status"] == "connected"}
            if not want.issubset(connected):
                continue
            for _ in range(60):
                if seat.rec.get("state") == "ended" or seat.id not in self.seats:
                    return
                if seat.rec.get("state") == "idle":
                    break
                await asyncio.sleep(1.0)
            if seat.rec.get("state") != "idle":
                return
            last = getattr(seat, "mcp_reconnected_at", 0.0)
            if time.monotonic() - last < self.mcp_reconnect_cooldown:
                return
            try:
                res = await self.seat_restart({"seat_id": seat.id, "intent": "restart"})
            except Exception as e:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.mcp_reconnect_deferred", "ts": now_ms(), "host": self.host, "servers": sorted(want), "reason": str(e)[:200]})
                continue
            seat.mcp_reconnected_at = time.monotonic()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.mcp_reconnected", "ts": now_ms(), "host": self.host, "servers": sorted(want), "result": res})
            return

    def _codex_mcp(self, seat, states):
        """Codex reported a tool server starting, ready or failed. Once none is still starting (or after 20 s), say what the seat has: nothing polls."""
        seat.codex_mcp = states
        task = getattr(seat, "codex_mcp_task", None)
        if task is not None and not task.done():
            return

        async def settle():
            for _ in range(40):
                await asyncio.sleep(0.5)
                if not any((s or {}).get("state") == "starting" for s in seat.codex_mcp.values()):
                    break
            if seat.rec["state"] != "ended":
                await self._tools_report(seat, codex_servers(seat.codex_mcp))
        seat.codex_mcp_task = asyncio.get_running_loop().create_task(settle())

    async def usage_stats(self, p):
        """Tokens used, worked out from the event stream (the `usage` events every runtime's transcript yields): per seat, how many model answers, tokens in, out,
        read from cache and spent thinking. Like tool.stats nothing is stored, so a figure agrees with the transcript. Optional filters: seat_id, agent,
        runtime, since (epoch ms). Each manager reports its own seats."""
        since = p.get("since") or 0
        rows = {}
        for ev in self.log.records:
            if ev.get("kind") != "usage" or ev.get("ts", 0) < since or ev.get("peer_origin"):
                continue
            if not (ev.get("input") or ev.get("output")):
                continue                                       # a status-line reading carries context numbers only, and an answer logged before the runtime reported tokens (all zero) is not a count
            sid = ev.get("seat_id")
            if p.get("seat_id") and sid != p["seat_id"]:
                continue
            seat = self.seats.get(sid)
            agent = seat.rec["agent"] if seat else (ev.get("agent") or "?")
            runtime = seat.rec.get("runtime", "claude") if seat else (ev.get("runtime") or "?")
            if p.get("agent") and agent.lower() != str(p["agent"]).lower():
                continue
            if p.get("runtime") and runtime != p["runtime"]:
                continue
            r = rows.setdefault(sid, {"seat_id": sid, "agent": agent, "runtime": runtime, "model": (seat.rec.get("model") if seat else None),
                                      "answers": 0, "input": 0, "output": 0, "cache_read": 0, "thinking": 0})
            r["answers"] += 1
            r["input"] += int(ev.get("input") or 0)
            r["output"] += int(ev.get("output") or 0)
            r["cache_read"] += int(ev.get("cache_read") or 0)
            r["thinking"] += int(ev.get("thinking") or 0)
        out = sorted(rows.values(), key=lambda r: (r["agent"].lower(), r["seat_id"]))
        total = {k: sum(r[k] for r in out) for k in ("answers", "input", "output", "cache_read", "thinking")}
        return {"seats": out, "total": total, "since": since or None, "host": self.host}

    async def usage_quota(self, _p):
        """What is left of the Gemini plan behind Antigravity on this machine (gemini_quota.py): the account's weekly and five-hour buckets per model group.
        Read off the event loop, and cached for a minute."""
        if not self.antigravity:
            return {"ok": False, "reason": "agy is not installed on this machine", "host": self.host}
        if self.quota_reader is None or self.quota_reader.program != self.antigravity:
            self.quota_reader = QuotaReader(self.antigravity)
        r = await asyncio.get_running_loop().run_in_executor(None, self.quota_reader.read)
        return dict(r, host=self.host)

    async def model_select(self, p):
        """Choose a model by role or attribute (Runtime and Model Manager). Read-only, and no choosing happens here: the selector is forwarded to DevFlow's
        GET /api/models/select, the one implementation, and its answer comes back unchanged (see model_select.py)."""
        from . import model_select as ms
        sel = p.get("selector")
        if not sel:
            raise Refused("model.select needs a selector, for example anthropic:cheapest?effort=medium")
        try:
            return await asyncio.get_running_loop().run_in_executor(None, ms.fetch, ms.selector_query(sel, p.get("save")))
        except ms.SelectRefused as e:
            raise Refused(str(e))

    async def tool_stats(self, p):
        """Tool use, worked out from the event stream (tool.call and tool.result): per seat, model and tool, how many calls, how many failed,
        and how long they took. Nothing is stored apart from the log, so a figure always agrees with the transcript the events came from.
        Optional filters: seat_id, agent, since (epoch ms)."""
        calls, rows = {}, {}
        since = p.get("since") or 0
        for ev in self.log.records:
            kind = ev.get("kind")
            if kind not in ("tool.call", "tool.result") or ev.get("ts", 0) < since or ev.get("peer_origin"):
                continue                                              # each manager reports its own seats
            sid = ev.get("seat_id")
            if p.get("seat_id") and sid != p["seat_id"]:
                continue
            seat = self.seats.get(sid)
            agent = seat.rec["agent"] if seat else (ev.get("agent") or "?")
            if p.get("agent") and agent.lower() != str(p["agent"]).lower():
                continue
            at = ev.get("source_ts") or ev.get("ts")
            if kind == "tool.call":
                calls[(sid, ev.get("id"))] = (ev.get("name") or "?", at)
                key = (sid, ev.get("name") or "?")
                r = rows.setdefault(key, {"seat_id": sid, "agent": agent, "model": (seat.rec.get("model") if seat else None), "tool": key[1],
                                          "calls": 0, "ok": 0, "failed": 0, "unanswered": 0, "timed": 0, "total_ms": 0, "max_ms": 0})
                r["calls"] += 1
                r["unanswered"] += 1
            else:
                name_at = calls.pop((sid, ev.get("id")), None)
                if name_at is None:
                    continue                                   # a result whose call is older than the log
                r = rows[(sid, name_at[0])]
                r["unanswered"] -= 1
                r["ok" if ev.get("ok") else "failed"] += 1
                if name_at[1] and at and at >= name_at[1]:
                    ms = at - name_at[1]
                    r["timed"] += 1
                    r["total_ms"] += ms
                    r["max_ms"] = max(r["max_ms"], ms)
        out = []
        for r in rows.values():
            r["avg_ms"] = round(r["total_ms"] / r["timed"]) if r["timed"] else None
            r["failure_rate"] = round(r["failed"] / (r["ok"] + r["failed"]), 3) if (r["ok"] + r["failed"]) else None
            del r["timed"], r["total_ms"]
            out.append(r)
        out.sort(key=lambda r: (-r["calls"], r["agent"], r["tool"]))
        return {"rows": out}

    async def seat_tools_check(self, p):
        seat = self._seat(p)
        await self._probe_tools(seat)
        return {"seat_id": seat.id, "servers": seat.rec.get("tools", [])}

    # ---- service seats (14 Nov 2026): a seat a registered client drives directly --------------------------------------------------------------------
    # Riley Voice's Gemini route keeps one `agy acp` session and serves its own tools to it over a local MCP endpoint, so the tools (and every safeguard behind
    # them) stay in the voice. The voice sends a turn, reads the reply as it arrives, and can cut it off. That is not a channel seat: no channel, no delivery
    # tracking or reminder, no reply watch, no sprint driver or idle watch, no goal, no bridge. The seat belongs to the client that started it and nobody else
    # sees it (not `who`, not `seat.list`, not another client's stream). Its events go only to the stream its owner opened with `events.subscribe {seat_id}` and
    # to an admin stream, and are not kept in the log: they are a live conversation. It does not survive a manager restart (its tool servers carry a token that
    # is held in memory only), so the owner starts it again. A turn is `turn.started`, any `text.delta` (each piece of the reply as agy sends it), then `text`
    # (the whole block) and `turn.ended`, all carrying the `turn_id` the client gave.
    SERVICE_LIMIT = 4                                         # live service seats for one client (the voice has two: its own and the route test's)
    SERVICE_NAME = re.compile(r"[a-z0-9][a-z0-9._-]{1,39}")
    SERVICE_TURN = re.compile(r"[A-Za-z0-9_-]{8,64}")
    SERVICE_SERVER = re.compile(r"[a-z][a-z0-9]{0,23}")
    SERVICE_URL = re.compile(r"http://(127\.0\.0\.1|localhost):\d{2,5}(/[A-Za-z0-9._~/-]*)?")

    def _service_owner(self, ev):
        seat = self.seats.get(ev.get("seat_id"))
        svc = seat.rec.get("service") if seat else None
        return svc["client"] if svc else None

    def _service_owned(self, seat_id, client):
        seat = self.seats.get(seat_id) if isinstance(seat_id, str) else None
        return bool(client and seat and (seat.rec.get("service") or {}).get("client") == client)

    def _service_seat(self, p):
        seat = self._seat(p)
        if not self._service_owned(seat.id, p.get("client_id")):
            raise Refused("that is not your service seat")
        return seat

    def _service_event(self, seat, ev):
        """Called for each event of a service seat before it is published. Stamps the open turn's id on it, and says False for the second end of a turn
        (an interrupted turn writes two) so a stale end never closes the next turn."""
        svc = getattr(seat, "service", None)
        if svc is None:
            return True
        kind = ev["kind"]
        if (kind == "seat.state" and ev.get("state") in ("idle", "blocked", "ended")) or kind == "blocked":
            svc["ready"].set()
        turn = svc.get("turn")
        if kind == "text" and svc.get("runtime") == "codex" and svc.get("streamed"):
            return False
        if kind == "turn.started" and turn:
            svc["started"] = True
        if kind == "turn.ended":
            if not turn or not svc.get("started"):
                return False                                  # the second end of a cut-off turn, read after the next turn was sent but before that turn began
            ev["turn_id"], svc["turn"], svc["started"] = turn, None, False
            return True
        if turn and not kind.startswith("seat."):
            ev["turn_id"] = turn
        return True

    def _service_text(self, seat, text):
        svc = getattr(seat, "service", None) or {}
        if svc.get("runtime") == "codex":
            if not svc.get("turn"):
                return
            svc["streamed"] = True
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "text.delta", "ts": now_ms(), "host": self.host, "text": text,
                      **({"turn_id": svc["turn"]} if svc.get("turn") else {})})

    def _service_servers(self, given):
        """The tool servers a service seat is given, as ACP wants them, and the prefixes agy shows for their tools. Local HTTP servers only."""
        if not isinstance(given, list) or len(given) > 8:
            raise Refused("mcp is a list of up to eight local tool servers: {name, url, headers}")
        out, prefixes = [], []
        for d in given:
            name, url, headers = (d.get("name"), d.get("url"), d.get("headers") or {}) if isinstance(d, dict) else (None, None, None)
            if not isinstance(name, str) or not self.SERVICE_SERVER.fullmatch(name) or not isinstance(url, str) or not self.SERVICE_URL.fullmatch(url) \
                    or not isinstance(headers, dict) or any(not isinstance(k, str) or not isinstance(v, str) or len(v) > 4096 for k, v in headers.items()):
                raise Refused("a tool server is {name: letters and digits, url: http://127.0.0.1:PORT/path, headers: text to text}")
            out.append({"type": "http", "name": name, "url": url, "headers": [{"name": k, "value": v} for k, v in headers.items()]})
            prefixes.append(f"mcp_{name}_")
        return out, prefixes

    def _service_view(self, seat, *, existing=False):
        view = {"seat_id": seat.id, "state": seat.rec["state"], "model": seat.rec.get("model"), "config_problem": seat.rec.get("config_problem")}
        svc = getattr(seat, "service", None) or {}
        if svc.get("runtime") == "codex":
            confirmed = bool(svc.get("model_confirmed"))
            view.update(runtime="codex", effort=seat.rec.get("effort"), model_confirmed=confirmed,
                        resumed=confirmed and (existing or bool(svc.get("resumed"))))
        return view

    def _save_codex_service(self, seat, thread_id):
        svc = seat.service
        self.codex_services.setdefault(svc["client"], {})[svc["name"]] = {
            "thread_id": thread_id, "policy": svc["policy"], "effort": seat.rec["effort"],
            "at": now_ms(), "submitted": list(svc.get("submitted", ()))[-64:],
        }
        store.atomic_write_json(self.codex_services_path, self.codex_services)

    def _forget_codex_service(self, client, name):
        records = self.codex_services.get(client)
        if records is not None and name in records:
            del records[name]
            if not records:
                del self.codex_services[client]
            store.atomic_write_json(self.codex_services_path, self.codex_services)

    def _service_retire(self, seat):
        self.holder.kill(seat.rec["tmux"])
        self._end(seat, "stopped")

    async def service_start(self, p):
        """Start (or find, or change) the calling client's service seat of this name, and wait until its program has opened a session.
        {name, mcp: [{name, url, headers}], model?, system_prompt?, new_conversation?} -> {seat_id, state, model, config_problem}.
        The seat is the client's own: the same name from the same client is the same seat, and asking again with another model changes it, with
        `new_conversation` opens a new session in it (the program keeps running), and with other tool servers (a restarted voice has a new endpoint and token)
        replaces it. The program runs in its own settings folder with an empty scratch folder and only these tools."""
        cid, name = p.get("client_id"), p.get("name")
        if cid not in self.clients:
            raise Refused("a service seat belongs to a registered client")
        if not isinstance(name, str) or not self.SERVICE_NAME.fullmatch(name):
            raise Refused("a service seat needs a name of 2 to 40 lowercase letters, digits, dot, dash or underscore")
        mcp, prefixes = self._service_servers(p.get("mcp"))
        runtime = p.get("runtime", "antigravity")
        if runtime not in ("antigravity", "codex"):
            raise Refused("service runtime must be antigravity or codex")
        model = p.get("model")
        if model is not None and (not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9._\[\]-]{1,60}", model)):
            raise Refused("that is not a model name")
        role = p.get("system_prompt")
        if role is not None and not isinstance(role, str):
            raise Refused("system_prompt is text")
        policy = None
        effort = p.get("effort")
        if runtime == "codex":
            if model != codex_service.MODEL:
                raise Refused("this Codex service supports gpt-6.2-sol")
            if not isinstance(effort, str) or effort not in codex_service.EFFORTS:
                raise Refused("choose a supported Codex service effort")
            if len(mcp) > 1:
                raise Refused("the Codex voice service accepts only its own tool endpoint")
            policy = codex_service.fingerprint(mcp, role)
        for seat in list(self.seats.values()):
            if seat.rec["state"] != "ended" and seat.rec.get("service") == {"client": cid, "name": name}:
                svc = getattr(seat, "service", None)
                if seat.rec["runtime"] != runtime:
                    raise Refused("use a different service name to choose another runtime")
                if runtime == "codex" and svc:
                    if svc.get("turn"):
                        raise Refused("a turn is running in this seat: interrupt it, and wait for its end, first")
                    if p.get("new_conversation") or svc["policy"] != policy or seat.rec.get("effort") != effort:
                        self._forget_codex_service(cid, name)
                        self._service_retire(seat)
                        break
                if svc is None or svc["mcp"] != mcp:
                    self._service_retire(seat)               # other tool servers: the old program would call an endpoint that is gone
                    break
                if not svc["ready"].is_set():                # a second ask while the first is still opening the session: wait for the same one
                    try:
                        await asyncio.wait_for(svc["ready"].wait(), self.ready_timeout + 15)
                    except asyncio.TimeoutError:
                        pass
                if seat.rec["state"] == "ended":
                    break
                if runtime == "codex":
                    if not svc.get("model_confirmed"):
                        raise Refused(seat.rec.get("start_problem") or "the Codex voice service is not ready")
                    return self._service_view(seat, existing=True)
                return await self._service_update(seat, svc, model, bool(p.get("new_conversation")))
        if sum(1 for x in self.seats.values() if x.rec["state"] != "ended" and (x.rec.get("service") or {}).get("client") == cid) >= self.SERVICE_LIMIT:
            raise Refused(f"a client may have {self.SERVICE_LIMIT} service seats at once: stop one first")
        codex_options = None
        resume = None
        submitted = []
        if runtime == "codex":
            try:
                codex_options = codex_service.app_server_options()
            except (ValueError, OSError) as error:
                raise Refused("the Codex voice configuration could not be isolated") from error
            record = self.codex_services.get(cid, {}).get(name)
            if p.get("new_conversation"):
                self._forget_codex_service(cid, name)
            elif record and record.get("effort") == effort and record.get("policy") == policy and now_ms() - record.get("at", 0) <= 12 * 60 * 60 * 1000:
                resume, submitted = record.get("thread_id"), list(record.get("submitted", ()))
        start_id = "svc-" + ulid()
        base = os.path.join(self.dir, "service", start_id)
        work = os.path.join(base, "work")
        os.makedirs(work, mode=0o700, exist_ok=True)
        params = {"id": start_id, "agent": name, "cwd": work, "runtime": runtime, "model": model, "bypass_permissions": False}
        if runtime == "codex":
            params.update(effort=effort, resume=resume, _codex_service_options=codex_options)
        else:
            params["_gemini_dir"] = prepare_service_home(os.path.join(base, "gemini"), os.environ.get("AGENTD_TRUST_HOME") or os.path.expanduser("~"))
        if role:
            rfile = os.path.join(base, "role.md")
            with open(os.open(rfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
                f.write(role[:200_000])
            params["system_prompt_file"] = rfile
        svc = {"client": cid, "name": name, "mcp": mcp, "prefixes": prefixes, "ready": asyncio.Event(), "turn": None,
               "runtime": runtime, "role": role, "policy": policy, "resume_id": resume, "submitted": submitted}
        try:
            seat = self.seats[(await self.seat_start(params, service=svc))["seat"]["seat_id"]]
        except Refused:
            shutil.rmtree(base, ignore_errors=True)
            raise
        try:
            await asyncio.wait_for(svc["ready"].wait(), self.ready_timeout + 15)
        except asyncio.TimeoutError:
            pass
        down = self._unavailable(seat)
        if seat.rec["state"] != "idle" or seat.rec.get("start_problem"):
            why = plain_sentence(seat.rec["agent"], down, self._provider_name(seat)) if down else seat.rec.get("start_problem") or "the program did not open a session"
            if seat.rec["state"] != "ended":
                self._service_retire(seat)
            raise Refused(why)
        return self._service_view(seat)

    async def _service_update(self, seat, svc, model, new_conversation):
        if (model or new_conversation) and svc.get("turn"):
            raise Refused("a turn is running in this seat: interrupt it, and wait for its end, first")
        ad = self.adapters.get(seat.id)
        if (model or new_conversation) and ad is None:
            raise Refused("this seat is not connected to its program right now")
        if model and model != seat.rec.get("model"):
            await self._change_setting(seat, "model", model, "")
        if new_conversation:
            ad.model, ad.effort = seat.rec.get("model"), seat.rec.get("effort")
            try:
                self._acfg(seat.rec)["thread_id"] = await ad.start_thread()
            except (RuntimeError, ConnectionError, asyncio.TimeoutError) as e:
                raise Refused(f"the program did not open a new session: {e}")
            seat.rec["config_problem"] = getattr(ad, "config_problem", None)
            self._save()
        return self._service_view(seat)

    async def service_prompt(self, p):
        """One turn: {seat_id, text, turn_id} -> {turn_id}. The text goes to the program as it is: no channel line, no receipt tracking. The reply comes on the owner's
        event stream. One turn at a time: a second is refused until the first has ended."""
        seat = self._service_seat(p)
        svc = getattr(seat, "service", None)
        text, tid = p.get("text"), p.get("turn_id")
        if svc is None or seat.rec["state"] == "ended":
            raise Refused("this seat has ended")
        if not isinstance(text, str) or not text.strip() or len(text) > 400_000:
            raise Refused("a turn needs text")
        if not isinstance(tid, str) or not self.SERVICE_TURN.fullmatch(tid):
            raise Refused("a turn needs a turn_id of 8 to 64 letters, digits, dash or underscore")
        if svc.get("runtime") == "codex" and tid in svc.get("submitted", ()):
            raise Refused("this turn ID was already submitted; inspect its outcome instead of sending it again")
        ad = self.adapters.get(seat.id)
        if ad is None or seat.rec["state"] != "idle":
            raise Refused("this seat is not ready for a turn" if seat.rec["state"] in ("starting", "blocked") else "a turn is already running in this seat")
        if svc.get("turn"):
            raise Refused("a turn is already running in this seat")
        down = self._live_unavailable(seat)
        if down:
            raise Refused(plain_sentence(seat.rec["agent"], down, self._provider_name(seat)))
        svc["turn"], svc["started"] = tid, False
        svc["streamed"] = False
        if svc.get("runtime") == "codex":
            svc["submitted"] = [*svc["submitted"][-63:], tid]
            self._save_codex_service(seat, ad.thread_id)
        try:
            await ad.deliver(text)
        except Exception:
            svc["turn"] = None
            raise
        return {"turn_id": tid}

    async def service_interrupt(self, p):
        """Cut the running turn off at once ({seat_id}). The turn's own end event follows."""
        seat = self._service_seat(p)
        ad = self.adapters.get(seat.id)
        return {"sent": bool(ad and await ad.interrupt())}

    async def service_stop(self, p):
        seat = self._service_seat(p)
        if seat.rec["runtime"] == "codex":
            self._forget_codex_service(p.get("client_id"), seat.rec["service"]["name"])
        if seat.rec["state"] != "ended":
            self._service_retire(seat)
        return {"seat_id": seat.id}

    def _service_cleanup(self, seat):
        svc = getattr(seat, "service", None)
        if svc:
            svc["mcp"] = []                                   # the token goes with the seat
            svc["ready"].set()
        shutil.rmtree(os.path.join(self.dir, "service", str(seat.rec.get("start_id"))), ignore_errors=True)
        asyncio.get_running_loop().call_later(3, self._remove_quietly, seat.rec.get("transcript"))       # the conversation is in the transcript: gone with the seat

    # ---- one-shot jobs (contract section 4; benchmark: 3 s against 29 s for a Terminal Task) -----------------------
    TOOLS_FLAG = {"none": "", "read": "Read,Grep,Glob"}

    def _save_jobs(self):
        store.atomic_write_json(self.jobs_path, self.jobs)

    def _job_view(self, j):
        return {k: v for k, v in j.items() if not k.startswith("_")}

    async def job_run(self, p):
        jid = p.get("id")
        if not isinstance(jid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", jid):
            raise Refused("a job needs an id of 8 to 64 letters, digits, dash or underscore")
        if jid in self.jobs:
            return {"job": self._job_view(self.jobs[jid]), "existing": True}                  # the same id is one job
        prompt = p.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise Refused("a job needs a prompt")
        if p.get("runtime", "claude") != "claude":
            raise Refused("only the claude runtime can run a job here yet")
        tools = p.get("tools", "none")
        if tools not in ("none", "read", "full"):
            raise Refused("tools is none, read or full")
        auth = p.get("auth", "max")
        if auth not in ("max", "api"):
            raise Refused("auth is max (the subscription login) or api (an API key)")
        if auth == "api" and not os.environ.get("ANTHROPIC_API_KEY"):
            raise Refused("this job asks for an API key and the manager has none")
        extra_env = p.get("env") or {}
        if not isinstance(extra_env, dict) or any(not re.fullmatch(r"[A-Z][A-Z0-9_]{1,63}", str(k)) or str(k).startswith("AGENTD_") or not isinstance(v, str) or len(v) > 4096
                                                 for k, v in extra_env.items()):
            raise Refused("env is a map of NAMES in capitals to text values, and none starts with AGENTD_")
        timeout_s = p.get("timeout_s", 300)
        if not isinstance(timeout_s, (int, float)) or not 5 <= timeout_s <= 3600:
            raise Refused("timeout_s is 5 to 3600")
        if sum(1 for j in self.jobs.values() if j["status"] == "running") >= self.job_cap:
            raise Refused(f"{self.job_cap} jobs are already running on this machine. Try again when one has finished.")
        if p.get("cwd"):
            reached = self._reachable_folder(p["cwd"])
            if not reached:
                raise Refused("the working folder does not exist")              # refused before anything is written
            p = dict(p, cwd=reached)
        jdir = os.path.join(self.dir, "jobs")
        os.makedirs(jdir, mode=0o700, exist_ok=True)
        pfile = os.path.join(jdir, jid + ".prompt")
        with open(os.open(pfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
            f.write(prompt)
        args = [] if tools == "full" else ["--tools", self.TOOLS_FLAG[tools]]
        params = {"id": "job-" + jid, "agent": "job-" + jid[:12], "cwd": p.get("cwd") or jdir, "model": p.get("model"), "effort": p.get("effort"),
                  "channels": False, "trust_folder": True, "bypass_permissions": True, "args": args, "job_id": jid,
                  "env": dict({"ANTHROPIC_API_KEY": None, "ANTHROPIC_AUTH_TOKEN": None} if auth == "max" else {}, **extra_env)}
        if p.get("system_prompt"):
            sfile = os.path.join(jdir, jid + ".system")
            with open(os.open(sfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                f.write(str(p["system_prompt"]))
            params["system_prompt_file"] = sfile
        j = {"id": jid, "title": str(p.get("title") or "")[:120], "status": "running", "started_at": now_ms(), "runtime": "claude", "model": p.get("model"),
             "tools": tools, "auth": auth, "timeout_s": timeout_s, "prompt_chars": len(prompt), "seat_id": None, "result": None, "error": None,
             "reason": None, "usage": {"input": 0, "output": 0}, "_text": None}
        self.jobs[jid] = j
        self._save_jobs()
        try:
            seat = (await self.seat_start(params))["seat"]
        except Refused:
            del self.jobs[jid]
            self._save_jobs()
            self._job_files_remove(jid)                                          # a refused job leaves nothing on disk
            raise
        j["seat_id"] = seat["seat_id"]
        j["_keep_transcript"] = bool(p.get("keep_transcript"))
        s = self.seats[seat["seat_id"]]
        s.ready_evt = asyncio.Event()
        asyncio.get_running_loop().create_task(self._run_job(s, j, pfile))
        return {"job": self._job_view(j), "existing": False}

    async def _run_job(self, seat, j, pfile):
        """Wait for the prompt, hand over the job's prompt, and let events finish it (a real turn end), or the time limit."""
        try:
            await asyncio.wait_for(seat.ready_evt.wait(), self.ready_timeout + 15)
        except asyncio.TimeoutError:
            self._job_finish(j["id"], "failed", error="the program did not reach its prompt", reason="no_prompt")
            return
        if j["status"] != "running":
            return
        buf = "agentd-job-" + j["id"][:20]
        name = seat.rec["tmux"]
        with open(pfile) as f:
            text = f.read()
        if "\n" not in text.strip() and len(text.strip().encode("utf-8")) <= self.TYPE_LIMIT:    # short one line: type it, as the typing route does (reliable on the server)
            for attempt in range(8):                            # tmux sometimes answers "no current client" for a session that has only just drawn
                rc, _o, err = self.holder._t("send-keys", "-t", name, "-l", text.strip())
                ok = rc == 0
                if ok:
                    break
                await asyncio.sleep(0.25)
            if not ok:
                print(f"agentd: job {j['id']}: typing the prompt failed: {err.strip()[:200]}", file=sys.stderr, flush=True)
        else:                                                 # several lines: a typed newline would submit half of it, so paste
            ok = self.holder._t("load-buffer", "-b", buf, pfile)[0] == 0 and self.holder._t("paste-buffer", "-p", "-r", "-d", "-b", buf, "-t", name)[0] == 0
        try:
            os.unlink(pfile)
        except OSError:
            pass
        if not ok:
            self._job_finish(j["id"], "failed", error="the prompt could not be typed into the terminal", reason="typing_failed")
            return
        await asyncio.sleep(0.2)
        self.holder.send_keys(name, "Enter")
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "job.started", "ts": now_ms(), "host": self.host, "id": j["id"]})
        asyncio.get_running_loop().create_task(self._job_enter_again(seat, j))
        try:
            await asyncio.sleep(j["timeout_s"])
        except asyncio.CancelledError:
            return
        if j["status"] == "running":
            self._job_finish(j["id"], "timeout", error=f"the job did not finish in {int(j['timeout_s'])} s", reason="timeout")

    async def _job_enter_again(self, seat, j):
        """The same lost-Enter case as the typing route: if no turn began, press Enter again (an empty box ignores it)."""
        for _ in range(20):                                   # on the server about 4 in 10 first Enters were lost: keep asking for up to 20 s
            await asyncio.sleep(1.0)
            if j["status"] != "running" or j.get("_turn_started"):
                return
            self.holder.send_keys(seat.rec["tmux"], "Enter")
        if j["status"] == "running" and not j.get("_turn_started"):
            self._job_finish(j["id"], "failed", error="the program did not take the prompt", reason="prompt_not_accepted")

    def _watch_job(self, seat, ev):
        jid = seat.rec.get("job")
        j = self.jobs.get(jid) if jid else None
        if not j or j["status"] != "running":
            return
        kind = ev["kind"]
        if kind == "seat.state" and ev.get("state") == "idle" and seat.ready_evt is not None:
            seat.ready_evt.set()
        elif kind == "turn.started":
            j["_turn_started"] = True
        elif kind == "text" and j.get("_turn_started"):
            j["_text"] = str(ev.get("text") or "")                          # the closing words of the turn are the result
        elif kind == "usage" and ev.get("input") is not None:
            j["usage"]["input"] += int(ev.get("input") or 0)
            j["usage"]["output"] += int(ev.get("output") or 0)
        elif kind == "turn.ended" and j.get("_turn_started"):
            if ev.get("interrupted"):
                self._job_finish(jid, "cancelled" if j.get("_cancelling") else "failed", error=None if j.get("_cancelling") else "the turn was interrupted", reason="interrupted")
            else:
                self._job_finish(jid, "succeeded", result=j.get("_text") or "")
        elif kind == "seat.unavailable":
            self._job_finish(jid, "failed", error=plain_sentence(seat.rec["agent"], ev, self._provider_name(seat)), reason=ev.get("reason"))     # a limit is a failure, never a success
        elif kind == "blocked":
            self._job_finish(jid, "failed", error="the program stopped to ask a person a question, and a job cannot wait for one", reason="needs_person")

    def _job_finish(self, jid, status, result=None, error=None, reason=None):
        j = self.jobs.get(jid)
        if not j or j["status"] != "running":
            return
        j.update(status=status, result=result, error=error, reason=reason, finished_at=now_ms())
        j["duration_ms"] = j["finished_at"] - j["started_at"]
        self._save_jobs()
        self.publish({"event_id": ulid(), "seat_id": j.get("seat_id"), "kind": "job.finished", "ts": now_ms(), "host": self.host, "id": jid, "status": status,
                      "result": result, "error": error, "reason": reason, "duration_ms": j["duration_ms"], "usage": j["usage"]})
        seat = self.seats.get(j.get("seat_id"))
        if seat and seat.rec["state"] != "ended":                              # cleaned up after every outcome
            self.holder.kill(seat.rec["tmux"])
            self._end(seat, "job finished")
        self._job_files_remove(jid)
        if seat and not j.get("_keep_transcript"):                                # the prompt and answer are in Claude's own transcript: remove it too
            asyncio.get_running_loop().call_later(3, self._remove_quietly, seat.rec.get("transcript"))
        done = sorted((x for x in self.jobs.values() if x["status"] != "running"), key=lambda x: x["started_at"])
        for old in done[:-200]:                                                  # the record list stays short: the newest 200 finished jobs
            del self.jobs[old["id"]]
        self._save_jobs()

    def _job_files_remove(self, jid):
        for ext in (".prompt", ".system"):
            self._remove_quietly(os.path.join(self.dir, "jobs", jid + ext))

    @staticmethod
    def _remove_quietly(path):
        try:
            if path:
                os.unlink(path)
        except OSError:
            pass

    async def job_get(self, p):
        j = self.jobs.get(p.get("id"))
        if j is None:
            raise Refused("no such job")
        return {"job": self._job_view(j)}

    async def job_list(self, p):
        rows = sorted((self._job_view(j) for j in self.jobs.values()), key=lambda j: -j["started_at"])
        if p.get("status"):
            rows = [r for r in rows if r["status"] == p["status"]]
        return {"jobs": rows[: int(p.get("limit") or 50)]}

    async def job_cancel(self, p):
        j = self.jobs.get(p.get("id"))
        if j is None:
            raise Refused("no such job")
        if j["status"] != "running":
            return {"id": j["id"], "already_finished": {"status": j["status"]}}
        j["_cancelling"] = True
        seat = self.seats.get(j.get("seat_id"))
        if seat:
            self._interrupt_seat(seat)
        self._job_finish(j["id"], "cancelled", reason="cancelled")
        return {"id": j["id"], "cancelled": True}

    # ---- moving an agent between machines (plan 5a) ---------------------------------------------------------------------
    def _map_path(self, path, direction="out"):
        """The same folder as the other machine sees it, from `path_map` in peers.json ([{"here", "there"}]). No entry means the same path."""
        for m in (self.peer_cfg or {}).get("path_map", []):
            src, dst = (m["here"], m["there"]) if direction == "out" else (m["there"], m["here"])
            if path == src or path.startswith(src.rstrip("/") + "/"):
                return dst.rstrip("/") + path[len(src.rstrip("/")):]
        return path

    async def seat_pin(self, p):
        seat = self._seat(p)
        seat.rec["pinned"] = bool(p.get("pin", True))
        self._save()
        return {"seat_id": seat.id, "pinned": seat.rec["pinned"]}

    async def seat_move(self, p):
        """Move a seat to the peer machine. The running program cannot move, the session can: stop here at an idle moment (through the same path as
        any stop, so there is one owner at each moment), carry the saved conversation across, start there with resume. If the start there fails
        the seat is started again here from the same conversation. Never mid-turn, never a pinned seat."""
        seat = self._seat(p)
        sess = self.peer_sessions.get(p.get("to"))
        if sess is None:
            raise Refused(f"the link to {p.get('to')!r} is not up, so nothing can be moved there")
        if seat.rec.get("owner") != "manager" or seat.rec.get("observe") or seat.rec.get("job") or seat.rec.get("service"):
            raise Refused("only a seat the manager runs can be moved")
        if seat.rec.get("pinned") and not p.get("force"):
            raise Refused("this agent is pinned to this machine (someone chose that); unpin it or move it with force")
        if seat.rec["state"] != "idle" or seat.unconfirmed:
            raise Refused(f"a seat moves only when it is idle and has nothing waiting to be confirmed (it is {seat.rec['state']}). Try again at the next idle moment.")
        start = seat.rec.get("start")
        if not start:
            raise Refused("this seat depends on this machine (a launch wrapper, a prompt file or an environment), so the manager cannot move it alone. Move it through DevFlow.")
        session_id, src = seat.rec["session_ref"], seat.rec.get("transcript")
        if not src or not os.path.isfile(src):
            raise Refused("this seat has no saved conversation yet (nothing was said), so there is nothing to carry. Start it on the other machine instead.")
        move_id = ulid()
        there_cwd = self._map_path(start["cwd"], "out")
        held = [e for e in seat.hold]
        try:                                                        # 1. the conversation goes first: the source is untouched until it arrived whole
            sha = hashlib.sha256()
            seq = 0
            with open(src, "rb") as f:
                while True:
                    chunk = f.read(256 * 1024)
                    if not chunk:
                        break
                    sha.update(chunk)
                    await sess.call("move.put", {"move_id": move_id, "seq": seq, "data": base64.b64encode(chunk).decode(), "session_id": session_id, "cwd": there_cwd}, timeout=30)
                    seq += 1
        except peerlink.PeerError as e:
            raise Refused(f"the conversation could not be carried over: {e}. Nothing changed here.")
        self.holder.kill(seat.rec["tmux"])                          # 2. stop here, the one-owner way, and wait for it
        self._end(seat, f"moved to {sess.name}")
        try:                                                        # 3. start there with resume
            there_start = dict(start, cwd=there_cwd)
            if there_start.get("project_path"):
                there_start["project_path"] = self._map_path(str(there_start["project_path"]), "out")
            res = await sess.call("move.start", {"move_id": move_id, "chunks": seq, "sha256": sha.hexdigest(), "session_id": session_id,
                                                 "start": there_start, "held": held}, timeout=60)
        except (peerlink.PeerError, Refused) as e:
            back = await self.seat_start(dict(start, id=f"moveback-{move_id}", resume=session_id))      # 4. it failed there: back here, same conversation
            for env in held:
                try:
                    await self.seat_message(dict(env, seat_id=back["seat"]["seat_id"]))
                except Refused:
                    pass
            self.publish({"event_id": ulid(), "seat_id": back["seat"]["seat_id"], "kind": "seat.move_failed", "ts": now_ms(), "host": self.host,
                          "to": sess.name, "reason": str(e), "restarted_here": True})
            raise Refused(f"the move to {sess.name} failed ({e}). The agent was started again here from the same conversation.")
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.moved", "ts": now_ms(), "host": self.host, "to": sess.name,
                      "new_seat_id": res.get("seat_id"), "session_id": session_id})
        return dict(res, moved_to=sess.name, from_seat_id=seat.id)

    SWITCH_IDLE_TIMEOUT_S = 90
    SWITCH_MODEL_WAIT_S = 8

    SWITCH_VIEW_FIELDS = ("cwd", "launch_wrapper", "transcript_dir", "inbox_dir", "project_path")

    # The one list of what a seat switch can do (SG-2-AB9VN-0030). Each runtime answers two questions. `leave`: a seat on it can be restarted from its record, so it can be
    # the source. `arrive`: how its history reaches the new seat, or None when this runtime cannot receive one yet. A pair is supported when the source can leave and the
    # destination can receive. A runtime that is not here cannot be switched at all. Grok is None on both sides until its own cards are done (it replays a saved session by id).
    SWITCH_RUNTIMES = {
        "claude": {"leave": True, "arrive": "transcript"},
        "codex": {"leave": True, "arrive": "items"},
        "antigravity": {"leave": True, "arrive": "archive"},
        "grok": {"leave": True, "arrive": "archive"},
    }

    def _switch_pair_problem(self, src_rt, dst_rt):
        """Why a seat on `src_rt` cannot be switched onto `dst_rt`, or None when the list allows the pair."""
        src, dst = self.SWITCH_RUNTIMES.get(src_rt), self.SWITCH_RUNTIMES.get(dst_rt)
        if src is None or not src["leave"]:
            return f"a {src_rt} seat cannot leave its runtime yet"
        if dst is None or dst["arrive"] is None:
            return f"{dst_rt} cannot receive a conversation yet"
        if src_rt == dst_rt == "grok":
            # The same limit as Antigravity to Antigravity below: the archive hand-over cannot tell this from a rollback.
            return "a Grok seat changes model with seat.set_model, and a switch from Grok to Grok is not built"
        if src_rt == dst_rt == "antigravity":
            # Both ends are Antigravity: the archive hand-over cannot tell this from a rollback and leaves the new seat stuck on "starting" (found 23 Nov, SG-2-AB9VN-0030). A model change
            # on the same program is seat.set_model; moving to another Antigravity seat is not built.
            return "an Antigravity seat changes model with seat.set_model, and a switch from Antigravity to Antigravity is not built"
        return None

    DEFAULT_OPENROUTER_PROXY_URL = "http://127.0.0.1:18417"

    @classmethod
    def _openrouter_proxy_url(cls):
        url = (os.environ.get("DEVFLOW_OPENROUTER_PROXY_URL") or cls.DEFAULT_OPENROUTER_PROXY_URL).strip().rstrip("/")
        return url or cls.DEFAULT_OPENROUTER_PROXY_URL

    @classmethod
    def _deepseek_switch_env(cls, agent="", channel=""):
        # Always route DeepSeek via the local OpenRouter Anthropic-Messages proxy
        # (nebius/fp4). Never fall back to ~/.secrets or direct DEEPSEEK_API_KEY.
        url = cls._openrouter_proxy_url()
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            return None
        try:
            with urllib.request.urlopen(url + "/health", timeout=1.5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except Exception:
            return None
        if isinstance(data, dict) and data.get("ok") is True and data.get("openrouterConfigured") is True:
            tagged_url = url
            if agent:
                tagged_url = f"{url}/caller/agent/{urllib.parse.quote(agent, safe='')}"
                if channel:
                    tagged_url += f"/{urllib.parse.quote(channel, safe='')}"
            return {
                "ANTHROPIC_BASE_URL": tagged_url,
                "ANTHROPIC_AUTH_TOKEN": "devflow-openrouter-proxy",
                "ANTHROPIC_API_KEY": "",
            }
        return None

    def _live_legacy_deepseek_env(self, seat):
        """Read the active provider env from an already-running pre-cutover DeepSeek PID so it can be migrated onto OpenRouter."""
        pid = self.holder.pane_pid(seat.rec.get("tmux") or "") if seat.rec.get("tmux") and seat.rec.get("state") != "ended" else None
        if not pid:
            return None
        try:
            with open(f"/proc/{pid}/environ", "rb") as f:
                raw = dict(i.split(b"=", 1) for i in f.read().split(b"\0") if b"=" in i)
            env = {k.decode(): v.decode() for k, v in raw.items() if k.decode() in ("ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN")}
        except (OSError, ValueError):
            return None
        if "api.deepseek.com" in env.get("ANTHROPIC_BASE_URL", "").lower() and env.get("ANTHROPIC_AUTH_TOKEN"):
            return {"ANTHROPIC_BASE_URL": env["ANTHROPIC_BASE_URL"], "ANTHROPIC_AUTH_TOKEN": env["ANTHROPIC_AUTH_TOKEN"], "ANTHROPIC_API_KEY": ""}
        return None

    def _switch_launch_account(self, runtime, model, agent="", channel=""):
        provider = self._provider_id(model)
        if runtime == "claude" and provider == "deepseek":
            # agent/channel tag the DeepSeek proxy so this seat's token usage is attributed
            # instead of landing in "Untagged / External" (SG-1-PSS7M-0212).
            env = self._deepseek_switch_env(agent=agent, channel=channel)
            if env is None:
                raise Refused("OpenRouter (nebius/fp4) proxy is unavailable or unconfigured on this host, so DeepSeek cannot start. Direct DeepSeek fallback is disabled. Nothing changed.")
            return env, self._start_account(runtime, env)
        if runtime == "claude" and str(model or "").lower().startswith("deepseek"):
            raise Refused("This DeepSeek model has no verified provider binding in the registry. Nothing changed.")
        if runtime == "claude" and provider not in (None, "anthropic"):
            raise Refused(f"The {provider} account for this Claude Code model cannot be reconstructed. Nothing changed.")
        if runtime == "grok":
            # Grok signs in with a key (or the program's own login), so it has no Logins row. A Grok seat is started with whatever this host would start a new one with: the same
            # key, or the program's own login. The caller then checks that this is the account the running seat is on (SG-2-AB9VN-0032).
            key = self._grok_launch_key()
            env = {"XAI_API_KEY": key} if key else None
            return env, self._start_account("grok", env)
        account = self._credential_id(runtime)
        if self._start_account(runtime, None) != account:
            raise Refused("The configured local login cannot be used for this model without changing its account binding. Nothing changed.")
        return None, account

    LOCAL_ROLE_DIRECTORY = "/tmp/devflow-remote"

    def _verified_local_role(self, path, participant_id):
        prefix = re.fullmatch(r"roster-([0-9a-f]{8})(?:-[0-9a-f-]+)?", participant_id or "")
        if not prefix or not isinstance(path, str) or os.path.dirname(path) != self.LOCAL_ROLE_DIRECTORY:
            return False
        filename = os.path.basename(path)
        if not re.fullmatch(r"manager-" + prefix[1] + r"(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-role\.md", filename):
            return False
        try:
            directory = os.stat(self.LOCAL_ROLE_DIRECTORY, follow_symlinks=False)
            st = os.stat(path, follow_symlinks=False)
        except OSError:
            return False
        return (stat.S_ISDIR(directory.st_mode) and directory.st_uid == os.getuid() and not directory.st_mode & 0o022
                and stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and st.st_mode & 0o400
                and not st.st_mode & 0o077 and st.st_size > 0)

    def _local_role_switch_start(self, seat, bridge, saved_role=None):
        """Recognize the standard desktop roster launch that only depends on its pushed role file."""
        rec = seat.rec
        if rec.get("runtime") == "antigravity" and rec.get("route") == "adapter" and not rec.get("inbox_dir") and not rec.get("share_devs"):
            cwd = rec.get("cwd")
            if not cwd or not os.path.isabs(cwd) or os.path.realpath(cwd) != cwd or not os.path.isdir(cwd):
                return None
            role = saved_role or self._acfg(rec).get("system_prompt_file")
            if not role:
                return None
            if not self._verified_local_role(role, bridge.get("participant_id")):
                raise Refused("The desktop role prompt path, ownership or file mode could not be verified for this roster seat. Nothing changed.")
            return {"cwd": cwd, "system_prompt_file": role, "bypass_permissions": self._acfg(rec).get("bypass", True)}
        if rec.get("runtime") != "claude" or rec.get("route") != "channel" or rec.get("inbox_dir"):
            return None
        cwd = rec.get("cwd")
        if not cwd or not os.path.isdir(cwd) or os.path.dirname(rec.get("transcript") or "") != project_dir(cwd):
            return None
        participant = bridge.get("participant_id")
        if saved_role:
            role = saved_role  # the manager recorded this recipe before killing the source
        else:
            pid = self.holder.pane_pid(rec["tmux"])
            if not pid or pid != bridge.get("pid"):
                return None
            proc = f"/proc/{pid}"
            try:
                if os.path.realpath(os.readlink(os.path.join(proc, "cwd"))) != os.path.realpath(cwd):
                    return None
                with open(os.path.join(proc, "cmdline"), "rb") as stream:
                    argv = [arg.decode() for arg in stream.read().split(b"\0") if arg]
                if not argv or os.path.basename(argv[0]) != "claude":
                    return None
                args = iter(argv[1:])
                known = {"--session-id", "--resume", "--settings", "--mcp-config",
                         "--dangerously-load-development-channels", "--model", "--effort",
                         "--append-system-prompt-file", "--disallowedTools", "--add-dir", "--permission-mode"}
                values = {}
                for flag in args:
                    if flag == "--dangerously-skip-permissions":
                        if flag in values:
                            return None
                        values[flag] = [True]
                    elif flag not in known or flag in values and flag != "--add-dir":
                        return None
                    else:
                        values.setdefault(flag, []).append(next(args))
                if values.get("--session-id", values.get("--resume")) != [rec.get("session_ref")]:
                    return None
                if values.get("--session-id") and values.get("--resume"):
                    return None
                if values.get("--dangerously-load-development-channels") != ["server:devflow"]:
                    return None
                if values.get("--disallowedTools") != [",".join(DENIED_ARTIFACT_TOOLS)]:
                    return None
                if sorted(values.get("--add-dir", [])) != sorted(rec.get("add_dirs") or []):
                    return None
                if values.get("--permission-mode") != [rec.get("permission_mode")] and not (
                        rec.get("permission_mode") == "bypassPermissions" and values.get("--dangerously-skip-permissions")):
                    return None
                mcp = json.loads(values["--mcp-config"][0])["mcpServers"]
                managed = mcp.get("devflow", {}).get("env", {})
                if set(mcp) != {"devflow"} or managed.get("AGENTD_SEAT") != seat.id or managed.get("AGENTD_STATE") != self.dir:
                    return None
                role = values["--append-system-prompt-file"][0]
            except (OSError, UnicodeError, ValueError, KeyError, TypeError, AttributeError, StopIteration):
                return None
        if not self._verified_local_role(role, participant):
            raise Refused("The desktop role prompt path, ownership or file mode could not be verified for this roster seat. Nothing changed.")
        return {"cwd": cwd, "system_prompt_file": role}

    def _switch_history_folder(self, isolated, start, dest_view, cwd, switch_id):
        """The folder a switch writes the Claude history into. A named destination folder wins. A seat that runs as the separate agent user does not read the manager's own Claude
        folder, it reads its private view, which does not exist until the new seat is prepared: its history is written to the manager's own staging folder and copied into the view when
        the seat starts (seed_transcript). Everything else reads the program's own project folder, as before (SG-2-AB9VN-0034)."""
        named = (dest_view or {}).get("transcript_dir") or start.get("transcript_dir")
        if named:
            return named
        if isolated:
            return os.path.join(self.dir, "switch-history", switch_id)
        return project_dir(cwd)

    def _drop_switch_history(self, folder):
        """Remove one switch's staging folder. Only ever a folder directly inside the manager's own switch-history."""
        if os.path.dirname(os.path.realpath(folder)) == os.path.realpath(os.path.join(self.dir, "switch-history")):
            shutil.rmtree(folder, ignore_errors=True)

    def _checked_seed(self, p, switch_source):
        """The history file a switch hands a new isolated seat, or None. Only a file this manager's own switch wrote is accepted: anything else would copy a file the manager can
        read into a seat that cannot read it."""
        seed = p.get("seed_transcript")
        if seed is None:
            return None
        root = os.path.realpath(os.path.join(self.dir, "switch-history"))
        if (switch_source is None or not isinstance(seed, str) or not os.path.realpath(seed).startswith(root + os.sep)
                or os.path.basename(seed) != f"{p.get('resume')}.jsonl" or not os.path.isfile(seed)):
            raise Refused("a transcript seed is only the history file a switch wrote for the seat it is starting")
        return os.path.realpath(seed)

    def _returning_arrived_seat(self, p):
        """The ended Grok or Antigravity seat that had ARRIVED by a switch and is now being started again on its own conversation, or None. After a crash DevFlow does not use seat.restart:
        it starts the agent afresh, resuming its last session, and describes it as a program that works in the shared folder with no wrapper. Only the manager knows this one runs in the
        folders it arrived in (SG-2-AB9VN-0042). A start that brings its own wrapper (the separate agent user) is described correctly already."""
        runtime, session = p.get("runtime"), p.get("resume") or p.get("bind_conversation")
        if runtime not in ("grok", "antigravity") or not session or p.get("launch_wrapper"):
            return None
        prior = self._prior_seat_of_conversation(dict(p, resume=session))
        if prior is None or prior.rec.get("runtime") != runtime or not prior.rec.get("logical_session_id"):
            return None
        view = self._arrived_view(prior.rec)
        return prior if view and view.get("inbox_dir") == p.get("inbox_dir") else None

    @staticmethod
    def _arrived_view(rec):
        """The wrapper view a Grok or Antigravity seat was started in when it arrived by a switch, or None. (A seat of the separate agent user is described correctly by DevFlow.)"""
        view = rec.get("portable_history_view") or {}
        if rec.get("runtime") in ADAPTER_RUNTIMES and rec.get("runtime") != "codex" and not rec.get("isolated_user") and view.get("launch_wrapper") and view.get("cwd") == rec.get("cwd"):
            return view
        return None

    def _switch_dest_view(self, view, rec, dst_rt):
        """The view the NEW program starts in, when DevFlow sends one apart from the seat's own (SG-2-AB9VN-0030). An Antigravity seat works in the shared folder with no wrapper, a Claude
        seat needs a wrapper and a transcript folder, so one view cannot serve both ends of a switch. None when none was sent: the seat's own view is used, as before."""
        if view is None:
            return None
        if not isinstance(view, dict):
            raise Refused("the target workspace must be an object")
        out = {field: view[field] for field in self.SWITCH_VIEW_FIELDS if isinstance(view.get(field), str)}
        for field in ("cwd", "inbox_dir", "transcript_dir"):
            if field in out and not os.path.isabs(out[field]):
                raise Refused(f"{dst_rt} target workspace {field} must be an absolute path")
        wrapper = out.get("launch_wrapper")
        if wrapper is not None and wrapper.count("@@SCRIPT@@") != 1:
            raise Refused(f"{dst_rt} target workspace launch_wrapper must contain exactly one @@SCRIPT@@")
        if dst_rt == "claude" and not out.get("transcript_dir"):
            raise Refused("claude target workspace transcript_dir must be an absolute path")
        return out

    def _switch_start(self, seat, workspace, source_env=None, *, saved_local_role=None):
        """Reconstruct a managed DevFlow workspace view and its verified account."""
        rec = seat.rec
        if rec.get("start"):
            return dict(rec["start"], **({"env": source_env} if source_env else {}))
        runtime = rec["runtime"]
        bridge = rec.get("bridge") or {}
        if not self.SWITCH_RUNTIMES.get(runtime, {}).get("leave") or not bridge.get("joined"):
            return None
        if runtime == "claude" and rec.get("route") != ("typing" if source_env else "channel"):
            return None
        arrived = self._arrived_view(rec)
        if isinstance(workspace, dict) and arrived:
            # A seat that ARRIVED on this program by a switch runs in the view and folder it arrived in, which the manager recorded. DevFlow describes a seat of this program as one
            # that started in the shared folder, which this one did not, so its description is not what restarts it (SG-2-AB9VN-0039: "cwd does not match the saved seat" on the way
            # back to Claude). The inbox folder still has to match: it says DevFlow means this same seat's shares.
            if rec.get("inbox_dir") != workspace.get("inbox_dir"):
                raise Refused(f"{runtime} workspace inbox_dir does not match the saved seat")
            view = {field: arrived[field] for field in self.SWITCH_VIEW_FIELDS if isinstance(arrived.get(field), str)}
        elif isinstance(workspace, dict):
            cwd, wrapper = workspace.get("cwd"), workspace.get("launch_wrapper")
            transcript_dir, inbox_dir = workspace.get("transcript_dir"), workspace.get("inbox_dir")
            if cwd != rec["cwd"]:
                raise Refused(f"{runtime} workspace cwd does not match the saved seat")
            wrapperless = runtime in ADAPTER_RUNTIMES and runtime != "codex" and not rec.get("isolated_user")      # starts its own server in the shared folder: no wrapper to give
            if wrapperless and wrapper is None:
                pass
            elif not isinstance(wrapper, str) or wrapper.count("@@SCRIPT@@") != 1:
                raise Refused(f"{runtime} workspace launch_wrapper must contain exactly one @@SCRIPT@@")
            if not isinstance(inbox_dir, str) or not os.path.isabs(inbox_dir):
                raise Refused(f"{runtime} workspace inbox_dir must be an absolute path")
            if rec.get("inbox_dir") != inbox_dir:
                raise Refused(f"{runtime} workspace inbox_dir does not match the saved seat")
            if runtime == "claude":
                if not isinstance(transcript_dir, str) or not os.path.isabs(transcript_dir):
                    raise Refused("claude workspace transcript_dir must be an absolute path")
                if os.path.dirname(rec["transcript"]) != transcript_dir:
                    raise Refused("claude workspace transcript_dir does not match the saved seat")
            elif transcript_dir is not None and (not isinstance(transcript_dir, str) or not os.path.isabs(transcript_dir)):
                raise Refused("codex workspace transcript_dir, when supplied, must be an absolute path")
            view = {field: workspace[field] for field in self.SWITCH_VIEW_FIELDS if isinstance(workspace.get(field), str)}
        elif source_env and not rec.get("inbox_dir") and os.path.dirname(rec["transcript"]) == project_dir(rec["cwd"]):
            # A managed desktop DeepSeek start has no wrapper. Its nonportable
            # field is the credential environment; resolve it on this host.
            view = {"cwd": rec["cwd"]}
        elif not source_env:
            view = self._local_role_switch_start(seat, bridge, saved_local_role)
            if view is None:
                return None
        else:
            return None
        start = {"runtime": runtime, "agent": rec["agent"], "channel": rec.get("home_channel"),
                 "model": rec.get("model"), "effort": rec.get("effort"), "trust_folder": rec.get("trust_folder"),
                 "manager_posts": rec.get("manager_posts"), "bridge": dict(bridge, force=True),
                 "add_dirs": rec.get("add_dirs", []), "workspaces": rec.get("workspaces", []),
                 "allowed_targets": rec.get("allowed_targets"),
                 **({"isolate_user": True} if rec.get("isolated_user") else {}), **view}
        if source_env:
            start.update(env=source_env, channels=False)
        if runtime == "claude" and rec.get("permission_mode") != expected_permission_mode(start):
            return None
        return start

    async def seat_switch(self, p):
        """One switch, and for a failover attempt: while it runs the attempt is `started` (so its deadline cannot expire it), and when it ends without landing the attempt goes back
        to `unknown` (a fault: the outcome is not proven) or to `refused` (the manager said no and nothing was switched)."""
        ctx = {}
        try:
            res = await self._seat_switch(p, ctx)
        except BaseException as e:
            if ctx.get("attempt"):
                self._failover_attempt_over(self._seat(p), ctx["attempt"], "refused" if isinstance(e, Refused) else "unknown", was=("started",))
                self._arm_failover_attempt(self._seat(p))
            raise
        if ctx.get("attempt") and res.get("queued"):
            self._failover_attempt_over(self._seat(p), ctx["attempt"], "queued", was=("started",))
        return res

    async def _seat_switch(self, p, ctx):
        """Switch a seat to another model without losing its conversation (Cross Model Context, step 3: Claude to Claude).

        The seat's history is the manager's own conversation file, not the program's session. Order, one owner at every moment: refuse unless the seat is at
        rest and its history is complete; fence it (new messages wait, in order); snapshot the file; write the history as a native transcript under a new session
        id; stop the old program; start the target on that transcript; check it comes up idle with no model turn; commit. If anything fails the old
        conversation (untouched on disk) is started again and the fence is released into it. A message is never typed into a seat that is about to be replaced."""
        seat = self._seat(p)
        rec = seat.rec
        target = str(p.get("model") or "").strip()
        if not target:
            raise Refused("a switch needs the model to switch to")
        if rec.get("owner") != "manager" or rec.get("observe") or rec.get("job") or rec.get("service"):
            raise Refused("only a seat the manager runs can be switched")
        fo_in = p.get("failover") if isinstance(p.get("failover"), dict) else None
        attempt = fo_in.get("attempt") if fo_in else None
        if attempt:
            # One attempt, one switch. A request that arrives twice (DevFlow's retry, a late delivery after a timeout, a restart) finds its own receipt and is answered with it; a
            # request this seat is not waiting for any more (refused, expired, or never registered) is refused as stale.
            receipt = self._failover_receipt(attempt)
            if receipt:
                s, how = receipt
                return ({"seat_id": s.id, "unchanged": True, "receipt": attempt, "model": target} if how == "switched"
                        else {"seat_id": seat.id, "queued": True, "receipt": attempt, "model": target, "reason": "this attempt is already waiting for the seat to be idle"})
            if p.get("background"):
                raise Refused("a failover switch is not run in the background: its outcome must be known to settle the attempt.")
            a = rec.get("failover_attempt") or {}
            if a.get("id") != attempt or a.get("state") not in ("sent", "unknown", "queued"):
                raise Refused("this failover attempt is no longer current, so nothing was switched.")
            if seat.switch_queue is None and not rec.get("switch_intent") and not rec.get("switch_source"):
                a["state"] = "started"                                   # accepted: from here the deadline does not apply. Written before any await, so no moment exists where it is accepted and not marked
                ctx["attempt"] = attempt
                self._save()
        if seat.switch_queue is not None or rec.get("switch_intent") or rec.get("switch_source"):
            raise Refused("this seat is already being switched")
        if hasattr(self, "compaction") and self.compaction.is_compacting(seat):
            raise Refused("a native compaction is in progress on this seat; try switching after it settles")
        src_rt, dst_rt = rec.get("runtime", "claude"), str(p.get("runtime") or rec.get("runtime", "claude"))
        req_effort = str(p.get("effort") or "").strip() or None
        if req_effort:
            if req_effort == "ultra" and dst_rt != "codex":
                raise Refused("effort ultra is available only on Codex")
            if req_effort not in ("low", "medium", "high", "xhigh", "max", "ultra"):
                raise Refused("effort is low, medium, high, xhigh or max, with ultra available on Codex")
        archive_switch = (self.SWITCH_RUNTIMES.get(dst_rt) or {}).get("arrive") == "archive"
        pair_problem = self._switch_pair_problem(src_rt, dst_rt)
        if pair_problem:
            raise Refused(f"switching from {src_rt} to {dst_rt} is not built yet: {pair_problem}. Nothing changed.")
        if rec.get("model") == target and src_rt == dst_rt and not p.get("force"):
            cancelled = seat.rec.pop("pending_switch", None)                # asking for what it already runs withdraws a switch that was waiting for idle
            if cancelled:
                self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.switch_cancelled", "ts": now_ms(), "host": self.host, "to": cancelled.get("model"), "reason": "the same model as it runs now was asked for"})
            return {"seat_id": seat.id, "unchanged": True, "model": target, **({"cancelled_queued": True} if cancelled else {})}
        unknown = self._model_unknown_to(dst_rt, target)
        if unknown:
            # Before anything is touched: a model the program takes at start-up and rejects on its first turn (Codex does) would leave the seat abandoned (live case 5, 18 Nov).
            raise Refused(f"{unknown}. Nothing was changed.")
        source_env, source_account = self._switch_launch_account(src_rt, rec.get("model"),
                                                                 agent=rec.get("agent") or "",
                                                                 channel=self._seat_channel(seat) or "")
        if self._account_of(seat) != source_account:
            legacy_env = self._live_legacy_deepseek_env(seat) if (src_rt == "claude" and self._provider_id(rec.get("model")) == "deepseek") else None
            if legacy_env is not None and self._start_account(src_rt, legacy_env) == self._account_of(seat):
                source_env, source_account = legacy_env, self._account_of(seat)
            else:
                raise Refused("The running seat's provider account cannot be reconstructed on this host. Nothing changed.")
        target_env, target_account = self._switch_launch_account(dst_rt, target,
                                                                 agent=rec.get("agent") or "",
                                                                 channel=self._seat_channel(seat) or "")
        # A seat the provider has stopped (usage limit or credit) is exactly the seat a failover has to move, and it always has work waiting: every message sent to it is held, and the
        # turn that hit the limit still owes its answers. Those do not make it busy. They go with it (958c432b, F1).
        down = self._outage_switchable(seat)
        busy = rec["state"] != "idle" or (not down and (seat.unconfirmed or getattr(seat, "pending_replies", None) or seat.hold))
        if busy and not p.get("when_idle"):
            raise SwitchBusy(f"a seat is switched only when it is idle with nothing waiting to be confirmed or decided (it is {rec['state']}). Try again at the next idle moment.")
        start = self._switch_start(seat, p.get("workspace"), source_env)
        if not start:
            raise Refused("this seat depends on this machine (a launch wrapper, a prompt file or an environment), so the manager cannot restart it alone. Switch it through DevFlow.")
        workspace = ({field: start[field] for field in self.SWITCH_VIEW_FIELDS if field in start}
                     if not rec.get("start") and (start.get("launch_wrapper") or isinstance(p.get("workspace"), dict)) else None)
        dest_view = self._switch_dest_view(p.get("target_workspace"), rec, dst_rt)
        if dst_rt == "claude" and workspace is not None and not (dest_view or workspace).get("transcript_dir"):
            raise Refused("claude target workspace transcript_dir must be an absolute path")
        if archive_switch and dst_rt == "antigravity":                          # Grok reads its own start-up files: there is no DevFlow guidance to verify for it
            bootstrap_cwd = os.path.dirname(start["inbox_dir"]) if workspace else start["cwd"]
            try:
                AntigravityAdapter.workspace_bootstrap(bootstrap_cwd, portable=True)
            except ConnectionError as error:
                raise Refused(f"The Antigravity startup guidance could not be verified: {error}. Nothing changed.") from error
        if busy:
            return self._queue_switch(seat, target, dst_rt, str(p.get("by") or ""), want=self._want(p), workspace=workspace, failover=p.get("failover") if isinstance(p.get("failover"), dict) else None, effort=req_effort, target_workspace=dest_view)
        seat.rec.pop("pending_switch", None)                                   # a switch asked for now replaces one that was waiting
        capture, ctx = seat.context_capture, rec.get("context") or {}
        if capture is None or capture.loading or not ctx.get("complete"):
            why = ctx.get("problem") or ("its history is still being read" if capture is not None else "its history is not being captured")
            raise Refused(f"the conversation file is not complete ({why}), so a switch could lose history. Nothing changed.")
        logical = rec.get("logical_session_id")
        if not logical:
            raise Refused("this seat has no logical session recorded, so there is no history to carry. Nothing changed.")
        loop = asyncio.get_running_loop()
        switch_id = ulid()
        cwd = start["cwd"]
        isolated_target = bool(rec.get("isolated_user")) or user_isolation.should_isolate(rec.get("agent"), explicit=start.get("isolate_user"))
        folder = self._switch_history_folder(isolated_target, start, dest_view, cwd, switch_id)
        items = []                                                          # for a Codex target: the history as Responses API items, injected after it starts
        # The name Claude Code is started with. A registry id such as haiku-5-5 is DevFlow's name for a model, not one Claude Code accepts: it answers "There's an issue with the selected model"
        # on its first turn, after the old seat is gone (found on a real Codex-to-Claude failover, 18 Nov). The registry's own launch id (claude-haiku-5-5) or a bare family name is accepted.
        launch = self._model_api_id(target) if dst_rt == "claude" else target
        seat.switch_queue = []                                              # the fence: from here on nothing is typed into this seat
        owed, held_ids = [], []
        if down:
            # What the stopped seat was holding goes to the front of the fence, ahead of anything that arrives from now on: the fence is stored with the intent, so a manager that
            # dies mid-switch still has these messages, and the fence's own delivery gives them to whichever seat the switch ends with, in order.
            held, owed = self._outage_work(seat)
            held_ids = [e["id"] for e in held]
            seat.switch_queue = held
            seat.rec["switch_queue"] = [dict(q) for q in held]
        seat.switch_active = True
        want = self._want(p)
        local_role = start.get("system_prompt_file") if not rec.get("start") and not workspace else None
        seat.rec["switch_intent"] = {"id": switch_id, "want": want, **({"failover": dict(fo_in)} if attempt else {}), **({"workspace": workspace} if workspace else {}),
                                     **({"local_role": local_role} if local_role else {})}
        self._save()
        if p.get("background"):
            self._publish_switch_progress(seat, target, dst_rt, "migrating_context", want=want)
            coro = self._execute_switch(
                seat, start=start, target=target, dst_rt=dst_rt, archive_switch=archive_switch,
                source_env=source_env, target_env=target_env, target_account=target_account,
                down=down, owed=owed, held_ids=held_ids, capture=capture, logical=logical,
                switch_id=switch_id, cwd=cwd, folder=folder, launch=launch, want=want,
                requested_effort=req_effort, initial_progress_sent=True, fo_in=fo_in, dest_view=dest_view)
            loop.create_task(self._run_background_switch(seat, target, dst_rt, want, coro))
            return {"seat_id": seat.id, "accepted": True, "in_progress": True, "model": target,
                    "runtime": dst_rt, "phase": "migrating_context", "logical_session_id": logical}
        return await self._execute_switch(
            seat, start=start, target=target, dst_rt=dst_rt, archive_switch=archive_switch,
            source_env=source_env, target_env=target_env, target_account=target_account,
            down=down, owed=owed, held_ids=held_ids, capture=capture, logical=logical,
            switch_id=switch_id, cwd=cwd, folder=folder, launch=launch, want=want,
            requested_effort=req_effort, queued_origin=bool(p.get("_from_pending")), fo_in=fo_in, dest_view=dest_view)

    async def _run_background_switch(self, seat, target, dst_rt, want, coro):
        try:
            await coro
        except Refused as e:
            if not getattr(e, "_switch_refused_published", False):
                self._publish_switch_refused(seat, target, dst_rt, str(e), want=want)
        except Exception as e:                                               # noqa: BLE001 - a background switch fault must still settle the card
            self._fault(seat, "background_switch", e)
            seat.switch_active = False
            self._publish_switch_refused(seat, target, dst_rt, f"the switch failed unexpectedly ({str(e)[:160]})", want=want)

    async def _execute_switch(self, seat, *, start, target, dst_rt, archive_switch, source_env, target_env, target_account,
                              down, owed, held_ids, capture, logical, switch_id, cwd, folder, launch, want=None,
                              requested_effort=None, initial_progress_sent=False, queued_origin=False, fo_in=None, dest_view=None):
        attempt = fo_in.get("attempt") if fo_in else None
        rec = seat.rec
        loop = asyncio.get_running_loop()
        new_sid = str(uuid.uuid4())
        if not initial_progress_sent:
            self._publish_switch_progress(seat, target, dst_rt, "migrating_context", want=want)
        try:
            snap_dir = os.path.join(self.dir, "context", logical, "switch-" + switch_id)
            snap = await loop.run_in_executor(None, capture.store.snapshot, snap_dir)

            size, count, items, history = await asyncio.to_thread(
                self._prepare_portable_history, snap_dir, snap["offset"], runtime=dst_rt, model=target,
                launch=launch, cwd=cwd, folder=folder, new_sid=new_sid, logical=logical)
            if dst_rt == "codex":
                count = len(items)
        except Exception as e:
            try:
                await self._commit_switch_delivery(seat, seat)
            finally:
                seat.switch_active = False
            reason = f"the conversation could not be prepared for the new model ({str(e)[:200]}). Nothing changed."
            self._publish_switch_refused(seat, target, dst_rt, reason, want=want, queued=queued_origin)
            err = Refused(reason)
            err._switch_refused_published = True
            raise err
        self._publish_switch_progress(seat, target, dst_rt, "starting_model", want=want)
        self.holder.kill(rec["tmux"])                                       # the old program goes first: one owner at each moment
        self._end(seat, "switching model")
        result, failure, confirmed, confirmed_by_list = None, None, False, False
        effort = requested_effort if requested_effort is not None else rec.get("effort")
        target_start = dict(start, **(dest_view or {}), effort=None if dst_rt != "codex" and effort == "ultra" else effort)
        if archive_switch and dst_rt == "antigravity":
            # Codex and Antigravity use different effort settings. The target
            # registry ID carries the Antigravity effort selected in the cog.
            target_start["effort"] = split_family_effort(target)[1]
        if source_env:
            target_start.pop("env", None)
            target_start.pop("channels", None)
            target_start.pop("route", None)
        if target_env:
            target_start.update(env=target_env, channels=False)
            target_start.pop("route", None)
        try:
            if dst_rt == "claude":
                seeded = os.path.dirname(os.path.dirname(os.path.join(folder, new_sid))) == os.path.join(self.dir, "switch-history")
                try:
                    r = await self.seat_start(dict(target_start, runtime="claude", model=launch, id=f"switch-{switch_id}", resume=new_sid, logical_session_id=logical, context_hydrated_offset=size,
                                                   **({"seed_transcript": os.path.join(folder, new_sid + ".jsonl")} if seeded else {})), switch_source=seat.id)
                finally:
                    if seeded:
                        self._drop_switch_history(folder)
            else:
                r = await self.seat_start(dict(target_start, runtime=dst_rt, model=target, id=f"switch-{switch_id}", logical_session_id=logical), switch_source=seat.id)
            new = r["seat"]["seat_id"]
            ready = await self._wait_state(new, "idle", self.SWITCH_IDLE_TIMEOUT_S)
            if not ready:
                raise Refused(f"the new model did not come up idle ({self.seats[new].rec['state']})")
            if self._account_of(self.seats[new]) != target_account:
                raise Refused("the new seat did not start with the intended provider account")
            if self.seats[new].rec.get("resume_skipped"):
                raise Refused(self.seats[new].rec["resume_skipped"])
            self._publish_switch_progress(seat, target, dst_rt, "restoring_context", want=want)
            if dst_rt == "codex":
                adapter = self.adapters.get(new)
                if adapter is None:
                    raise Refused("the new Codex seat has no connection to inject history into")
                # Codex takes any model name at start-up and rejects an unusable one on its first turn. Its own list for THIS account tells before anything is committed: a model the account
                # cannot use rolls the switch back (the old conversation restarts), and a model on the list is a confirmation that is not the request echoed back.
                listed = await adapter.available_models()
                if listed is not None and str(target).lower() not in listed:
                    raise Refused(f"the Codex account cannot use {target} (Codex's own model list for this account does not include it)")
                if listed is not None:
                    confirmed_by_list = True
                try:
                    await adapter.inject_items(items)
                except Exception as e:
                    raise Refused(f"Codex did not take the history ({str(e)[:160]})")
            running = await self._running_model(new, self.SWITCH_MODEL_WAIT_S if dst_rt != "codex" else 0)
            expected = target
            if archive_switch:
                expected, target_effort = split_family_effort(target) if dst_rt == "antigravity" else (target, None)
                adapter = self.adapters.get(new)
                config = getattr(adapter, "live_config", None) or {}
                if (not getattr(adapter, "history_server", None) or not running or getattr(adapter, "config_problem", None)
                        or (target_effort and config.get("thought_level") != target_effort)
                        or not (self.seats[new].rec.get("context") or {}).get("complete")):
                    raise Refused(f"{self.PROGRAMS.get(dst_rt, dst_rt)} did not confirm the selected settings and portable conversation")
            if running and not self._same_model(running, expected):
                raise Refused(f"the new seat reports it runs {running}, not {target}")
            confirmed = bool(running) or confirmed_by_list
            result = new
        except Exception as e:
            failure = str(e)[:300]
            if result is None:
                for other in list(self.seats.values()):
                    if other.rec.get("start_id") == f"switch-{switch_id}" and other.rec["state"] != "ended":
                        self.holder.kill(other.rec["tmux"])
                        self._end(other, "switching model")
        try:
            if result is None:
                back = await self._restart_switch_source(seat, start=start)
                if down:                                         # the old seat is still stopped by its provider: what it held stays held, and answers it owed are still owed
                    back.tracker.unavailable = dict(down)
                    self._arm_reset_timer(back)
                    self._carry_owed(back, owed, blocked=down)
                await self._commit_switch_delivery(seat, back)
                self._publish_switch_restore(seat, back)
                self.publish({"event_id": ulid(), "seat_id": back.id, "kind": "seat.switch_failed", "ts": now_ms(), "host": self.host, "to": target, "reason": failure,
                              "restarted_old": True})
                reason = f"the switch to {target} failed ({failure}). The agent was started again on its old model from the same conversation."
                self._publish_switch_refused(seat, target, dst_rt, reason, want=want, queued=queued_origin, restored_seat_id=back.id)
                err = Refused(reason)
                err._switch_refused_published = True
                raise err
            if owed:
                self._carry_owed(self.seats[result], owed)
            if attempt:
                self.seats[result].rec["failover"] = dict(fo_in, at=now_ms())      # the receipt lands with the commit, before anything else can fail or any answer is sent
            await self._commit_switch_delivery(seat, self.seats[result])
            if owed:
                self._flush_hold(self.seats[result])             # the new seat is already idle: nothing else would wake the "continue the interrupted requests" message
            if down:
                self.publish({"event_id": ulid(), "seat_id": result, "kind": "seat.outage_carried", "ts": now_ms(), "host": self.host, "from_seat_id": seat.id,
                              "reason": down.get("reason"), "held": held_ids, "owed": [i["id"] for i in owed]})
        finally:
            seat.switch_active = False
        if attempt:
            self._failover_landed(seat, self.seats[result], fo_in)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.switched", "ts": now_ms(), "host": self.host, "new_seat_id": result, "model": target,
                      "model_confirmed": confirmed, "logical_session_id": logical, "records": count, "history": history})
        effort_change = None
        if requested_effort:
            live_effort = (self.seats[result].rec.get("status") or {}).get("effort") or self.seats[result].rec.get("effort")
            effort_change = {"requested": requested_effort, "applied": live_effort == requested_effort, "confirmed": live_effort == requested_effort}
        self._publish_switch_applied(seat, self.seats[result], "failover" if attempt else "switch", target, dst_rt, want=want, effort_change=effort_change)     # the one applied event; a failover says so
        if fo_in and fo_in.get("return") and not attempt:
            self._failover_announce_return(seat, self.seats[result], fo_in)      # the way home is said here: the asker may be DevFlow, whose answer can be lost after the seat moved
        return {"seat_id": result, "from_seat_id": seat.id, "model": target, "runtime": dst_rt, "model_confirmed": confirmed, "session_id": self.seats[result].rec["session_ref"], "logical_session_id": logical, "records": count, "history": history, **({"effort_change": effort_change} if effort_change else {})}

    def _prepare_portable_history(self, directory, offset, *, runtime, model, launch, cwd, folder, new_sid, logical):
        """Choose and materialize portable history without starting a model turn."""
        new_path = os.path.join(folder, new_sid + ".jsonl")
        store = ContextFile(directory, committed_offset=offset)
        try:
            records = list(store.records())
            if (self.SWITCH_RUNTIMES.get(runtime) or {}).get("arrive") == "archive":
                # ACP has no historical-turn import. The target opens a native
                # session and accesses these committed records on demand.
                return 0, len(records), [], {"method": "context_archive", "loaded": 0, "total": len(records)}
            # What to load: the latest checkpoint (the seat's own compaction summary) plus what came after, cut to the target's budget if that is still too much. A switch never
            # needs the source seat to say anything (it may be out of credit), so nothing is asked of it. When something is cut, a readable copy of the FULL history goes into the
            # seat's workspace, because the conversation file itself lives in the manager's state folder and a seat may not be able to read that.
            budget = self._history_budget(model)
            chosen, facts = select_history(records, budget)
            if facts["cut"]:
                export = os.path.join(cwd, ".session-scratch", "context", logical + ".jsonl")
                folder_x = os.path.dirname(export)
                os.makedirs(folder_x, mode=0o700, exist_ok=True)
                # The export holds the full history with its tool results, so the folder protects itself: its own .gitignore ignores everything in it (whatever the project's rules are,
                # an `git add -A` cannot commit it), and copies older than 14 days are removed each time a new one is written. The same session's next cut overwrites its own.
                gi = os.path.join(folder_x, ".gitignore")
                if not os.path.exists(gi):
                    with open(os.open(gi, os.O_WRONLY | os.O_CREAT, 0o600), "w") as f:
                        f.write("*\n")
                for old_name in os.listdir(folder_x):
                    old_path = os.path.join(folder_x, old_name)
                    if old_name.endswith(".jsonl") and old_path != export and time.time() - os.path.getmtime(old_path) > 14 * 86400:
                        try:
                            os.unlink(old_path)
                        except OSError:
                            pass
                with open(os.open(export, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
                    for r in records:
                        f.write(json.dumps(r, ensure_ascii=False) + "\n")
                chosen, facts = select_history(records, budget, conversation_path=export)
            facts["loaded"] = len(chosen)
            if runtime == "codex":
                return 0, len(chosen), codex_items(chosen, read_blob=store.read_blob), facts
            lines = claude_transcript(chosen, session_id=new_sid, cwd=cwd, model=launch, read_blob=store.read_blob)
        finally:
            store.close()
        os.makedirs(folder, exist_ok=True)
        tmp = new_path + ".part"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            for line in lines:
                f.write(json.dumps(line, ensure_ascii=False, separators=(",", ":")) + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, new_path)                                   # in place only once whole
        return os.path.getsize(new_path), len(lines), [], facts

    async def _wait_state(self, seat_id, state, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            s = self.seats.get(seat_id)
            if s is None or s.rec["state"] == "ended":
                return False
            if s.rec["state"] == state:
                return True
            await asyncio.sleep(0.1)
        return False

    async def _allowance_evidence(self, runtime):
        """The provider's OWN proof that a runtime has allowance, or None. Claude: the statusline reading a live seat reported recently. Codex: its own
        `account/rateLimits/read` through a live Codex seat's connection. No live seat of that runtime means no proof, so it is not a candidate (never a guess)."""
        from . import failover
        max_used = failover.read_settings()["maxUsedPercent"]
        if runtime == "claude":
            best = None
            for s in self.seats.values():
                if s.rec.get("runtime", "claude") == "claude" and s.rec["state"] != "ended" and not self._unavailable(s):
                    proof = failover.claude_proof(s.rate_limits, s.rate_at, now_ms(), max_used=max_used)
                    if proof and (best is None or proof["ageMs"] < best["ageMs"]):
                        best = proof
            return best
        if runtime == "codex":
            for sid, ad in list(self.adapters.items()):
                s = self.seats.get(sid)
                if s and s.rec.get("runtime") == "codex" and s.rec["state"] != "ended" and not self._unavailable(s):
                    try:
                        return failover.codex_proof(await ad.request("account/rateLimits/read", {}, timeout=15.0), max_used)
                    except Exception:
                        continue
        return None

    async def _failover_lookup(self, selector):
        if self.failover_select is not None:
            out = self.failover_select(selector)
            return await out if asyncio.iscoroutine(out) else out
        from . import model_select as ms
        try:
            return await asyncio.get_running_loop().run_in_executor(None, ms.fetch, ms.selector_query(selector))
        except ms.SelectRefused as e:
            return {"ok": False, "reason": str(e)}

    async def _failover_decide(self, home, runtime, tried, counts):
        from . import failover
        return await failover.decide(home, runtime, self._failover_lookup, self._allowance_evidence, tried, counts)

    async def _failover(self, seat, ev):
        """The provider said this seat's usage or credit ran out. Decide, once per seat per outage, where its conversation should go, record the decision, and in `on` mode
        carry it out through seat.switch (which keeps the conversation, the waiting messages and the answers owed). Any other reason, a short wait, a seat that is not
        the manager's, or a runtime seat.switch cannot carry does nothing here and the seat holds exactly as it did before."""
        from . import failover
        try:
            settings = failover.read_settings()
            down = self._unavailable(seat)
            if not failover.applies_to(settings, seat.rec.get("agent")) or not down or not failover.long_enough(down):
                return
            if seat.rec.get("owner") != "manager" or seat.rec.get("observe") or seat.rec.get("job") or seat.rec.get("service"):
                return
            if (seat.rec.get("failover_attempt") or {}).get("state") in ("sent", "unknown", "queued", "started"):
                return                                                  # a switch for this seat is still unresolved: never a second one, whatever the in-memory ledger says (a restart empties it)
            if self.failover_ledger is None:
                self.failover_ledger = failover.Ledger()
            key = (self._account_of(seat), self._outage_key(down))
            entry = self.failover_ledger.claim(key, seat.id)
            if entry is None:
                return                                                  # this seat was already decided for this outage
            orig = seat.rec.get("failover") or {}               # a seat already on a fallback: its history of where it has been travels in its own record (review, 18 Nov)
            tried = list(orig.get("tried") or [])
            if orig.get("home_model") and self._reset_in_future(orig.get("resets_at")) and orig["home_model"] not in tried:
                tried.append(orig["home_model"])                # never back to the model whose limit is still running, however much allowance another seat reports
            home = seat.rec.get("model")
            decision = await self._failover_decide(home, seat.rec.get("runtime", "claude"), tried, entry["counts"])
            base = {"seat_id": seat.id, "agent": seat.rec.get("agent"), "home": {"model": home, "runtime": seat.rec.get("runtime", "claude")}, "mode": settings["mode"],
                    "reason": down.get("reason"), "resets_at": down.get("resets_at")}
            if decision["action"] != "switch":
                self.publish(dict(base, event_id=ulid(), kind="failover.held", ts=now_ms(), host=self.host, why=decision["why"], attempts=decision["attempts"]))
                if settings["mode"] == "on" and decision.get("kind") == "no_candidate" and seat.rec.get("runtime", "claude") == "claude":
                    await self._failover_api_key(seat, base)     # the last choice, after every subscription model has been ruled out
                return
            target = decision["target"]
            self.publish(dict(base, event_id=ulid(), kind="failover.decided", ts=now_ms(), host=self.host, target=target, evidence=decision["evidence"], attempts=decision["attempts"]))
            if settings["mode"] != "on":
                return
            self.failover_ledger.sent(key, target["id"])
            # a seat that is working when the limit is decided (another message was already in flight) is queued and switches at its own idle event: never refused for being busy
            orig = seat.rec.get("failover") or {}               # a seat already on a fallback keeps its ORIGINAL home: the way back is to where it started
            record = {"tried": tried + [target["id"]], "home_model": orig.get("home_model", home), "home_runtime": orig.get("home_runtime", seat.rec.get("runtime", "claude")),
                      "home_account": orig.get("home_account", self._account_of(seat)), "outage": orig.get("outage", list(key[1])),
                      "resets_at": orig.get("resets_at", down.get("resets_at")), "at": now_ms(), "from_seat_id": seat.id, "to_model": target["id"],
                      "reason": orig.get("reason", down.get("reason"))}
            # The attempt is written to the seat BEFORE anything is sent, so a request that is lost, late or overtaken by a restart can still be matched to its one receipt, and
            # can never be sent a second time (F8, review).
            attempt = ulid()
            record["attempt"] = attempt
            seat.rec["failover_attempt"] = {"id": attempt, "state": "sent", "at": now_ms(), "to": target["id"]}
            self._save()
            self._arm_failover_attempt(seat)
            try:
                if seat.rec.get("start"):
                    res = await self.seat_switch({"seat_id": seat.id, "model": target["id"], "runtime": target["runtime"], "by": "failover", "when_idle": True, "failover": record})
                else:
                    # A seat DevFlow launched in a desktop-share sandbox view has no portable start: only DevFlow can build its workspace, so DevFlow carries out the switch (F8)
                    res = await self._failover_via_devflow(seat, target, record)
            except FailoverUnknown as e:
                if (seat.rec.get("failover_attempt") or {}).get("id") == attempt and seat.rec["failover_attempt"]["state"] == "sent":
                    seat.rec["failover_attempt"]["state"] = "unknown"
                    self._save()
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "failover.unknown", "ts": now_ms(), "host": self.host, "attempt": attempt, "reason": str(e)[:300],
                              "why": "the outcome is not known yet: the seat is checked again when the switch arrives or when the attempt runs out, and it is never sent twice"})
                return
            except Refused:
                self._failover_attempt_over(seat, attempt, "refused")     # a refusal that names its stage: nothing was switched, and this attempt cannot be revived
                raise
            if res.get("queued"):
                a = seat.rec.get("failover_attempt")
                if a and a.get("id") == attempt and a.get("state") in ("sent", "unknown"):
                    a["state"] = "queued"                                # it waits for the seat to be idle, which is the seat's own event, not a deadline
                    t = getattr(seat, "failover_attempt_timer", None)
                    if t:
                        t.cancel()
                        seat.failover_attempt_timer = None
                    self._save()
                self.publish(dict(base, event_id=ulid(), kind="failover.queued", ts=now_ms(), host=self.host, target=target, why=res.get("reason")))
                return
            self.publish(dict(base, event_id=ulid(), kind="failover.switched", ts=now_ms(), host=self.host, target=target, new_seat_id=res.get("seat_id")))
        except Refused as e:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "failover.refused", "ts": now_ms(), "host": self.host, "reason": str(e)[:300]})
        except Exception as e:
            self._fault(seat, "failover", e)

    def _model_name(self, model):
        """A model as a person reads it: the registry's label without its decoration (Haiku 5.5), else the name it was given."""
        from . import failover
        entry = _find_model_entry(_registry_models(), model or "")
        return failover.plain_name((entry or {}).get("label")) if entry and entry.get("label") else str(model or "")

    def _registry_model_id(self, model):
        """The registry's own id for a model (what the roster stores), from its id, an alias or the api id the program reports; else the name as given."""
        models = _registry_models()
        entry = _find_model_entry(models, model or "")
        if entry is None and model:
            same = [m for m in models if m.get("apiId") == model and not m.get("deprecated")]
            if same:                                                  # two entries can share one api id ("opus" and "opus-5-5"): the roster stores the full name
                entry = max(same, key=lambda m: len(str(m.get("id") or "")))
        return (entry or {}).get("id") or model

    def _is_model(self, running, recorded):
        """Do two names, each a registry id, an alias or an api id, mean the very same model? Compared by the id the program takes, which two entries may share.
        Exact on purpose, unlike _same_model: "claude-opus-5" and "claude-opus-5-5" are different choices, and a choice made by hand must stand."""
        return bool(running and recorded) and self._model_api_id(running) == self._model_api_id(recorded)

    def _failover_say(self, seat, text):
        """One line to the seat's channel, as a notice. A seat with no channel (a throwaway) says nothing."""
        b = getattr(seat, "bridge", None)
        if b and getattr(b, "joined", False):
            self._bg(b.post, text, None, None, DELIVERY_NOTICE)
            return True
        return False

    def _failover_announce_switch(self, old, new, record, publish=True):
        """The roster follows the seat (the same event a queued change uses) and the channel hears it once."""
        from . import failover
        if publish:
            self._publish_switch_applied(old, new, "failover", self._registry_model_id(record["to_model"]), new.rec.get("runtime"))
        provider = self.PROVIDER_NAMES.get(self._provider_id(record["home_model"]) or "") or self.RUNTIME_PROVIDERS.get(record["home_runtime"], record["home_runtime"])
        stored = new.rec.get("failover") or record              # the record the return timer reads: its `at` is when the seat actually moved
        self._failover_say(new, failover.switch_line(new.rec.get("agent"), provider, record.get("reason"), record.get("resets_at"), self._model_name(record["to_model"]),
                                                     self.PROGRAMS.get(new.rec.get("runtime"), new.rec.get("runtime")), self._model_name(record["home_model"]),
                                                     earliest_return=self._failover_due(stored), moved_at=(stored.get("at") or now_ms()) / 1000.0))

    def _failover_announce_return(self, old, back, record, publish=True):
        from . import failover
        if publish:
            self._publish_switch_applied(old, back, "failover-return", self._registry_model_id(record["home_model"]), record["home_runtime"])
        self._failover_say(back, failover.return_line(back.rec.get("agent"), self._model_name(record["home_model"])))

    async def _failover_via_devflow(self, seat, target, record):
        """Ask DevFlow to switch a seat the manager cannot rebuild alone. DevFlow builds the workspace the way the roster save does and calls seat.switch back on this manager. Any failure
        is a Refused whose words say WHICH kind it was, and the seat holds exactly as it did: nothing here moves a seat by any other path."""
        import urllib.error
        import urllib.request
        from .dfbridge import devflow_auth
        body = {"seatId": seat.id, "model": target["id"], "runtime": target["runtime"], "failover": record}   # the record carries the attempt id

        def post():
            req = urllib.request.Request((os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/") + "/api/agentd/failover-switch", data=json.dumps(body).encode(),
                                         headers=dict(devflow_auth.agentd_token_headers(), **{"Content-Type": "application/json"}), method="POST")
            with urllib.request.urlopen(req, timeout=150) as r:
                return json.load(r)
        try:
            out = await asyncio.get_running_loop().run_in_executor(None, post)
        except urllib.error.HTTPError as e:
            try:
                err = json.load(e)
            except ValueError:
                err = {}
            stage = err.get("stage")
            reason = str(err.get("error") or f"DevFlow answered {e.code}")
            # Only an answer that names the stage it stopped at is a refusal we can stand behind: DevFlow built nothing, or built it and the manager refused. Any other
            # failure (a crash, a gateway error, an answer with no stage) may have come after the switch was sent, so it is unknown, not a refusal.
            if stage == "workspace":
                raise Refused(f"DevFlow could not build this seat's workspace, so nothing was tried. {reason}")
            if stage == "roster":
                raise Refused(f"DevFlow has no roster entry for this seat, so nothing was tried. {reason}")
            if stage == "switch":
                raise Refused(f"DevFlow built the workspace but the switch was refused. {reason}")
            raise FailoverUnknown(f"DevFlow answered {e.code} without saying where it stopped. {reason}")
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise FailoverUnknown(f"DevFlow's answer was lost ({type(e).__name__}).")
        if not isinstance(out, dict) or not out.get("ok") or not isinstance(out.get("result"), dict):
            raise FailoverUnknown("DevFlow gave no usable answer to the failover switch.")
        return out["result"]

    def _failover_receipt(self, attempt):
        """The one receipt of an attempt: the seat that carries it (a switch that was applied) or the seat whose queue holds it (one waiting for idle), else None."""
        for s in self.seats.values():
            if (s.rec.get("failover") or {}).get("attempt") == attempt:
                return s, "switched"
            if ((s.rec.get("pending_switch") or {}).get("failover") or {}).get("attempt") == attempt:
                return s, "queued"
        return None

    def _failover_attempt_over(self, seat, attempt, state, *, was=("sent", "unknown", "queued")):
        a = seat.rec.get("failover_attempt")
        if a and a.get("id") == attempt and a.get("state") in was:
            a["state"] = state
            t = getattr(seat, "failover_attempt_timer", None)
            if t:
                t.cancel()
                seat.failover_attempt_timer = None
            self._save()

    FAILOVER_ATTEMPT_RECHECK_S = 30

    def _failover_in_progress(self, seat, attempt):
        """True while seat.switch is carrying this attempt out: it holds the fence and wrote its intent (durable), so a manager restart sees it too."""
        a = seat.rec.get("failover_attempt") or {}
        intent = seat.rec.get("switch_intent") or {}
        return a.get("id") == attempt and a.get("state") == "started" and (bool(seat.switch_active) or (intent.get("failover") or {}).get("attempt") == attempt)

    def _arm_failover_attempt(self, seat, wait=None):
        """An unresolved attempt ends at its deadline: from then on the manager refuses it as stale, so 'it did not happen' is true and the seat is not left waiting for ever. A
        manager that restarted re-arms it from the stored time (the attempt survives the restart; the timer does not)."""
        t = getattr(seat, "failover_attempt_timer", None)
        if t:
            t.cancel()
            seat.failover_attempt_timer = None
        a = seat.rec.get("failover_attempt")
        if a and a.get("state") == "started" and not self._failover_in_progress(seat, a["id"]):
            a["state"] = "unknown"                                       # a manager that died between accepting the request and writing the intent: nothing is in progress, so the deadline applies again
            self._save()
        if not a or a.get("state") not in ("sent", "unknown", "started"):
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        left = wait if wait is not None else max(0.0, a["at"] / 1000.0 + self.FAILOVER_ATTEMPT_S - time.time())
        seat.failover_attempt_timer = loop.call_later(left, lambda: loop.create_task(self._failover_attempt_expired(seat, a["id"])))

    async def _failover_attempt_expired(self, seat, attempt):
        seat.failover_attempt_timer = None
        a = seat.rec.get("failover_attempt")
        if not a or a.get("id") != attempt or a.get("state") not in ("sent", "unknown", "started"):
            return
        if self._failover_receipt(attempt):
            return                                                       # it arrived; the receipt path has already closed it
        if self._failover_in_progress(seat, attempt):
            self._arm_failover_attempt(seat, wait=self.FAILOVER_ATTEMPT_RECHECK_S)    # accepted before the deadline and still inside seat.switch: the deadline does not apply to it, it ends as switched or as a failure
            return
        self._failover_attempt_over(seat, attempt, "expired")
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "failover.attempt_expired", "ts": now_ms(), "host": self.host, "attempt": attempt,
                      "why": "no switch arrived for this attempt in time, so it did not happen and cannot now. The seat holds."})

    def _failover_landed(self, old, new, record):
        """A failover switch has been applied, whoever asked and whenever it arrived: the old seat's attempt is closed, the way home is armed, the roster follows and the channel hears
        it once. The new seat already carries the receipt (its `failover` record, written with the commit). This runs inside seat.switch itself, so an answer that never reached the
        asker changes nothing here. Once only: a recovered switch and a late duplicate both come through here."""
        if new.id == old.id:
            return
        a = old.rec.get("failover_attempt")
        if a and a.get("id") == record.get("attempt"):
            if a.get("state") == "switched":
                return
            self._failover_attempt_over(old, record["attempt"], "switched", was=("sent", "unknown", "queued", "started"))
            a["state"] = "switched"
            a["to_seat_id"] = new.id
        self._save()
        self._arm_failover_return(new)
        self._failover_announce_switch(old, new, new.rec.get("failover") or record, publish=False)      # the applied event was published by the switch itself

    async def _failover_api_key(self, seat, base):
        """The last choice: DevFlow's existing automatic switch onto the saved Anthropic API key (restart, same Claude session, same model), asked for by the manager instead of by
        a health report. Every guard that switch has still applies, in DevFlow: the toggle the owner set, a saved key, Claude Code's route check, the model guard, once an hour per agent
        and the spend cap (190 dollars). The manager adds none of its own and bypasses none."""
        b = seat.rec.get("bridge") or {}
        if not b.get("joined") or not b.get("channel_id"):
            return
        import urllib.request
        from .dfbridge import devflow_auth
        body = {"action": "failover-api-key", "channelId": b["channel_id"], "participantId": getattr(seat.bridge, "participant_id", None) or b.get("participant_id"),
                "name": seat.rec.get("agent"), "runtimeModel": seat.rec.get("model"), "resetsAt": base.get("resets_at")}
        if not body["participantId"]:
            return

        def post():
            req = urllib.request.Request((os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/") + "/api/system/claude-auth", data=json.dumps(body).encode(),
                                         headers=dict(devflow_auth.agentd_token_headers(), **{"Content-Type": "application/json"}), method="POST")
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        try:
            out = await asyncio.get_running_loop().run_in_executor(None, post)
        except Exception as e:
            self.publish(dict(base, event_id=ulid(), kind="failover.api_key_failed", ts=now_ms(), host=self.host, reason=repr(e)[:200]))
            return
        self.publish(dict(base, event_id=ulid(), kind="failover.api_key", ts=now_ms(), host=self.host, switched=out.get("switched") or []))

    FAILOVER_RETURN_TRIES = 3
    FAILOVER_ATTEMPT_S = 600                 # a failover request DevFlow may still be carrying out: past this it is refused as stale, so 'did not happen' is a fact, not a hope
    FAILOVER_MIN_ON_FALLBACK_S = 1800       # a seat stays on its fallback at least this long, so an allowance that flickers cannot make it bounce

    def _failover_due(self, record):
        """When a seat on a fallback can first go home (epoch seconds): the later of the provider's stated reset and the minimum stay on the fallback. None when no reset
        time was stated. The return timer and the channel line both read this, so the line cannot promise a time the timer will not keep."""
        if not record.get("resets_at"):
            return None
        try:
            reset = datetime.datetime.fromisoformat(str(record["resets_at"]).replace("Z", "+00:00")).timestamp()
        except (ValueError, TypeError):
            return None
        return max(reset + self.RESET_SLACK_S, (record.get("at") or 0) / 1000.0 + self.FAILOVER_MIN_ON_FALLBACK_S)

    def _arm_failover_return(self, seat, not_before_s=0.0):
        """A seat on a fallback model goes home when the provider's own stated reset time for the limit that moved it has passed (never earlier than the minimum time on the
        fallback). The same kind of timer as _arm_reset_timer, and for the same reason: no runtime announces the end of a usage limit, but each states when it resets. A credit
        outage states no time, so it has no timer: funding it is a person's step, and the seat can be moved back by hand with seat.switch."""
        t = getattr(seat, "failover_timer", None)
        if t:
            t.cancel()
            seat.failover_timer = None
        f = seat.rec.get("failover")
        if not f or seat.rec.get("state") == "ended":
            return
        due = self._failover_due(f)
        if due is None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        due = max(due, time.time() + not_before_s)
        seat.failover_timer = loop.call_later(max(0.0, due - time.time()), lambda: loop.create_task(self._failover_return(seat)))

    async def _failover_return(self, seat):
        """The limit that moved this seat has reset. Switch it back to its home model through seat.switch, when it is idle (a busy seat is queued and goes at its idle event),
        with its whole conversation. Only in `on` mode. A seat someone has moved by hand since is left where it is."""
        from . import failover
        seat.failover_timer = None
        f = seat.rec.get("failover")
        if not f or seat.rec.get("state") == "ended":
            return
        try:
            settings = failover.read_settings()
            base = {"seat_id": seat.id, "agent": seat.rec.get("agent"), "home": {"model": f["home_model"], "runtime": f["home_runtime"]}, "mode": settings["mode"]}
            if settings["mode"] != "on" or not failover.applies_to(settings, seat.rec.get("agent")):
                return
            if not self._is_model(seat.rec.get("model"), f.get("to_model")):      # the program reports its api id, the record holds the registry's name (SG-2-AB9VN-0044)
                seat.rec.pop("failover", None)                           # someone chose a model for it since: manual choice wins, and it is no longer managed
                self._save()
                self.publish(dict(base, event_id=ulid(), kind="failover.released", ts=now_ms(), host=self.host, why=f"it runs {seat.rec.get('model')} now, not {f.get('to_model')}"))
                return
            record = {"return": True, "home_model": f["home_model"], "home_runtime": f["home_runtime"]}
            if seat.rec.get("start"):
                res = await self.seat_switch({"seat_id": seat.id, "model": f["home_model"], "runtime": f["home_runtime"], "when_idle": True, "by": "failover-return", "failover": record})
            else:
                # the same rule as the switch out (F8): a seat DevFlow launched in a desktop-share view has no portable start, so only DevFlow can build its way home (SG-2-AB9VN-0045)
                res = await self._failover_via_devflow(seat, {"id": f["home_model"], "runtime": f["home_runtime"]}, record)
            if res.get("queued"):
                self.publish(dict(base, event_id=ulid(), kind="failover.return_queued", ts=now_ms(), host=self.host))
            else:
                self.publish(dict(base, event_id=ulid(), kind="failover.returned", ts=now_ms(), host=self.host, new_seat_id=res.get("seat_id")))
        except Refused as e:
            holder = self._failover_holder(seat)
            if holder is None:                                  # no live seat is still on the fallback: it got home (and that was said as it happened), or it has ended
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "failover.return_unanswered", "ts": now_ms(), "host": self.host, "reason": str(e)[:300]})
                return
            f = holder.rec["failover"]
            f["return_tries"] = f.get("return_tries", 0) + 1
            self.publish({"event_id": ulid(), "seat_id": holder.id, "kind": "failover.return_refused", "ts": now_ms(), "host": self.host, "reason": str(e)[:300], "tries": f["return_tries"]})
            if f["return_tries"] >= self.FAILOVER_RETURN_TRIES:
                holder.rec.pop("failover", None)                # three refusals: stop trying. A person can still move it with seat.switch, and the seat is no longer managed
                self._cancel_failover_return(holder)
                self.publish({"event_id": ulid(), "seat_id": holder.id, "kind": "failover.released", "ts": now_ms(), "host": self.host, "why": "the way home was refused three times"})
            else:
                self._arm_failover_return(holder, not_before_s=self.FAILOVER_MIN_ON_FALLBACK_S)
            self._save()
        except Exception as e:
            self._fault(seat, "failover return", e)

    def _failover_holder(self, seat):
        """The live seat that still carries this seat's way home: itself, or the seat a failed switch started again in its place. None when there is none."""
        if seat.rec.get("state") != "ended":
            return seat if seat.rec.get("failover") else None
        logical = seat.rec.get("logical_session_id")
        return next((s for s in self.seats.values() if logical and s.rec.get("state") != "ended" and s.rec.get("logical_session_id") == logical and s.rec.get("failover")), None)

    @staticmethod
    def _cancel_failover_return(seat):
        t = getattr(seat, "failover_timer", None)
        if t:
            t.cancel()
            seat.failover_timer = None

    OUTAGE_SWITCHABLE = ("usage_limit", "credit")

    def _outage_switchable(self, seat):
        """The provider's own record when this seat is stopped because its usage or credit ran out, else None. A short rate limit, an expired sign-in, a gateway block and an
        unknown failure are not this: they clear by themselves or need a person, so a seat in one of those is still refused a switch while it has work waiting."""
        u = self._unavailable(seat)
        return u if u and u.get("reason") in self.OUTAGE_SWITCHABLE else None

    @staticmethod
    def _outage_work(seat):
        """What a seat stopped by its provider is holding, as (messages, owed answers). Nothing is taken from the seat: the seat ends with the switch.
        Messages are what senders sent and the seat never took in (held, or pushed and never confirmed: those go again, marked redelivered, as after a restart), oldest first.
        Owed answers are the requests the seat HAD taken in when the limit hit: the new seat is told to continue them from the history, not sent them again."""
        held = [dict(e) for e in seat.hold]
        ids = {e["id"] for e in held}
        for mid, u in list(seat.unconfirmed.items()):
            if mid not in ids:
                held.append(dict(u["env"], redelivered=True))
                ids.add(mid)
        deferred = seat.rec.get("deferred_reply") or {}
        items = {i["id"]: dict(i) for i in deferred.get("items", [])}
        for mid, who in (getattr(seat, "pending_replies", None) or {}).items():
            if mid not in ids and mid not in items:
                items[mid] = {"id": mid, "who": who, "channel": (getattr(seat, "reply_channel", None) or {}).get(mid),
                              "timestamp": (seat.__dict__.get("pending_reply_times") or {}).get(mid)}
        return held, list(items.values())

    def _carry_owed(self, seat, items, blocked=None, reason=None):
        """Answers the stopped seat still owed, now owed by `seat`. Its own idle event sends the one "continue the interrupted requests" message (_resume_deferred_reply), so the
        new model finishes them from the carried history instead of the senders being asked again. `blocked` keeps them waiting while the provider still stops the seat."""
        if not items:
            return
        old = seat.rec.get("deferred_reply") or {}
        merged = {i["id"]: dict(i) for i in old.get("items", []) if isinstance(i, dict) and i.get("id")}
        for i in items:
            if isinstance(i, dict) and i.get("id"):
                merged[i["id"]] = dict(i)
        seat.rec["deferred_reply"] = {
            "resume_id": ulid(), "items": list(merged.values()),
            "blocked": dict(blocked) if blocked else None,
            **({"reason": reason} if reason else {}),
            "at": now_ms(),
        }
        self._save()

    def _requeue_interrupted_turn(self, seat, previous_state):
        """When a manager restart reconciles a working/tool seat back to idle because the surviving transport dropped its in-flight prompt,
        preserve any unanswered requests from that turn into `deferred_reply` so `_flush_hold` resumes them automatically instead of silently dropping them."""
        turn = getattr(seat, "turn", None) or {}
        if turn.get("posted"):
            return []
        expects = list(turn.get("expects") or [])
        if not expects:
            return []
        channels = turn.get("channels") or {}
        timestamps = turn.get("timestamps") or {}
        items = [
            {"id": mid, "who": who, "channel": channels.get(mid), "timestamp": timestamps.get(mid)}
            for mid, who in expects if mid
        ]
        if not items:
            return []
        self._carry_owed(seat, items, blocked=None, reason="manager_restart")
        seat.turn = new_turn()
        self.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "seat.turn_interrupted_requeued",
            "ts": now_ms(), "host": self.host, "previous": previous_state,
            "items": [i["id"] for i in items],
            "reason": "surviving transport dropped in-flight prompt on manager restart",
        })
        return items

    @staticmethod
    def _want(p):
        """What the caller wants the roster to say once the change is applied (the cog's harness and model NAMES, which differ from the ids the program takes). The manager
        only carries it back in the event and in `last_switch`; it never reads it."""
        w = p.get("want")
        if not isinstance(w, dict):
            return None
        return {k: str(w[k])[:80] for k in ("agent_type", "model") if isinstance(w.get(k), str) and w[k]} or None

    async def _revalidate_antigravity_quota(self, seat, target_model):
        """Revalidate a stored Antigravity usage_limit against a fresh host/login/bucket /usage reading before blocking a switch (6d824c90).
        Separate from Claude's _live_allowance. Never falls back to cached quota and never retries the same stored outage in a loop."""
        down = self._unavailable(seat)
        if seat.rec.get("runtime") != "antigravity" or not down or down.get("reason") != "usage_limit":
            return ("none", None)
        if getattr(seat, "quota_revalidating", False):
            return ("busy", None)
        if self._guarded(seat, down):
            return ("exhausted", "already retried after a fresh quota check")
        family = split_family_effort(target_model)[0] if target_model else ""
        if not family:
            return ("unverified", "target model family is unknown")
        seat.quota_revalidating = True
        try:
            self.quota_reader = self.quota_reader or QuotaReader(self.antigravity)
            reading = await asyncio.get_running_loop().run_in_executor(None, self.quota_reader.read_fresh)
            verdict = model_quota(reading, (family,), time.time())
            if verdict == "available":
                # Re-check that the same stored outage is still active after the async read.
                current = self._unavailable(seat)
                if not current or current.get("reason") != "usage_limit" or self._outage_key(current) != self._outage_key(down):
                    return ("none", None)
                already_holding = getattr(seat, "pending_model_change", False)
                seat.pending_model_change = True
                try:
                    self._clear_outage(
                        seat,
                        f"usage limit cleared for {seat.rec['agent']}: fresh Antigravity quota shows {family} available",
                        cleared_by="antigravity_quota",
                    )
                finally:
                    seat.pending_model_change = already_holding
                return ("available", None)
            if verdict == "unverified":
                detail = reading.get("reason") or f"no current weekly and 5h quota bucket for {family}"
                return ("unverified", detail)
            return ("exhausted", None)
        finally:
            seat.quota_revalidating = False

    def _queue_switch(self, seat, target, dst_rt, by, kind="switch", want=None, workspace=None, failover=None, effort=None, unverified=None, target_workspace=None):
        """The seat is busy: remember the switch and let the seat's own idle event run it (the same trigger a queued goal uses; no timer, no retry button). The checks that do
        not depend on the seat's state already passed, so a switch that could never work was refused before it got here. The latest request wins."""
        replaced = seat.rec.get("pending_switch")
        seat.rec["pending_switch"] = {"kind": kind, "model": target, "runtime": dst_rt, "at": now_ms(), "by": by[:80],
                                      **({"want": want} if want else {}), **({"workspace": workspace} if workspace else {}), **({"target_workspace": target_workspace} if target_workspace else {}),
                                      **({"failover": failover} if failover else {}), **({"effort": effort} if effort else {})}
        self._save()
        agent = seat.rec["agent"]
        outage = self._unavailable(seat) or {}
        if unverified:
            reason = f"{agent}'s Antigravity quota availability is unverified ({unverified}). The change is queued and will retry when availability is confirmed."
        elif outage.get("reason") == "usage_limit":
            reason = f"{agent} has reached its provider usage limit. The change will be retried when the limit clears."
        elif outage:
            reason = f"{agent} cannot take work right now. The change will be retried when the provider is available."
        elif seat.rec["state"] == "idle":
            reason = f"{agent} is idle with messages waiting. The change will be retried when it is safe to switch."
        else:
            reason = f"{agent} is busy. The change will be retried when the current work and deliveries settle."
        extra = {"availability_unverified": True} if unverified else {}
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.switch_queued", "ts": now_ms(), "host": self.host, "to": target, "runtime": dst_rt, "reason": reason, "how": kind,
                      **({"replaced": replaced.get("model")} if replaced else {}), **extra})
        return {"seat_id": seat.id, "queued": True, "model": target, "runtime": dst_rt, "how": kind, "reason": reason, "queued_at": seat.rec["pending_switch"]["at"],
                **({"replaced": replaced.get("model")} if replaced else {}), **({"queued_effort": effort} if effort else {}), **extra}

    def _model_change_waits(self, seat):
        disconnected = seat.rec.get("runtime") in ADAPTER_RUNTIMES and not self._routed(seat)
        return seat.rec["state"] != "idle" or bool(seat.unconfirmed or self._unavailable(seat) or disconnected)

    @staticmethod
    def _model_change_queued(seat):
        return (seat.rec.get("pending_switch") or {}).get("kind") == "set_model"

    def _wake_queued_model(self, seat):
        if self._model_change_queued(seat) and not self._model_change_waits(seat):
            asyncio.get_running_loop().create_task(self._run_pending_switch(seat))

    async def _run_pending_switch(self, seat):
        """A switch waited for this seat to be idle and it is idle now. The queue entry is taken out BEFORE the switch runs, so it applies once and only once (a second idle event, a
        restart or a retry finds nothing). A seat that is idle but still has a message waiting to be confirmed keeps its switch queued for its next idle event. Any other refusal is
        published with its reason, never swallowed."""
        if getattr(seat, "pending_switch_running", False):
            return
        pending = seat.rec.get("pending_switch")
        if not pending or seat.rec["state"] != "idle":
            return
        if pending.get("kind") == "set_model" and self._model_change_waits(seat):
            return
        seat.pending_switch_running = True
        seat.pending_model_change = pending.get("kind") == "set_model"
        try:
            seat.rec.pop("pending_switch", None)
            self._save()
            try:
                if pending.get("kind") == "set_model":
                    parameters = {"seat_id": seat.id, "model": pending["model"]}
                    if "effort" in pending:
                        parameters["effort"] = pending["effort"]
                    done = await self.seat_set_model(parameters)
                    live = seat
                    self._publish_switch_applied(seat, live, "set_model", pending["model"], pending["runtime"], pending.get("want"), done.get("effort_change"))
                else:
                    sw_params = {"seat_id": seat.id, "model": pending["model"], "runtime": pending["runtime"],
                                 "want": pending.get("want"), "workspace": pending.get("workspace"), "target_workspace": pending.get("target_workspace"), "_from_pending": True}
                    if pending.get("effort"):
                        sw_params["effort"] = pending["effort"]
                    if (pending.get("failover") or {}).get("attempt"):
                        sw_params["failover"] = pending["failover"]
                    done = await self.seat_switch(sw_params)
                    live = self.seats.get(done.get("seat_id")) or seat
                    if done.get("unchanged") and not done.get("receipt"):
                        self._publish_switch_applied(seat, live, "switch", pending["model"], pending["runtime"], pending.get("want"))
                if pending.get("failover") and live is not seat and not pending["failover"].get("attempt"):    # an attempt is recorded and announced inside seat.switch itself
                    fo = pending["failover"]
                    if fo.get("return"):
                        self._failover_announce_return(seat, live, fo, publish=False)       # the applied event for this switch was just published above
                    else:
                        live.rec["failover"] = dict(fo, at=now_ms())      # a failover that waited for the seat to be idle: the new seat still remembers its home and goes back at its time
                        self._save()
                        self._arm_failover_return(live)
                        self._failover_announce_switch(seat, live, live.rec["failover"], publish=False)
            except SwitchBusy:
                if seat.rec["state"] != "ended" and "pending_switch" not in seat.rec:
                    seat.rec["pending_switch"] = pending                       # not at rest after all: the next idle event tries again
                    self._save()
            except Refused as e:
                if not getattr(e, "_switch_refused_published", False):
                    self._publish_switch_refused(seat, pending["model"], pending.get("runtime"), str(e), want=pending.get("want"), queued=True)
            except Exception as e:                                             # noqa: BLE001 - a fault in the switch must not stop the seat's events
                self._fault(seat, "pending_switch", e)
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.switch_refused", "ts": now_ms(), "host": self.host, "to": pending["model"], "queued": True,
                              "reason": f"the switch failed unexpectedly ({str(e)[:160]})"})
        finally:
            seat.pending_switch_running = False
            if seat.pending_model_change:
                seat.pending_model_change = False
                self._flush_hold(seat)

    def _publish_switch_progress(self, source, model, runtime, phase, want=None):
        self.publish({"event_id": ulid(), "seat_id": source.id, "kind": "seat.switch_progress", "ts": now_ms(),
                      "host": self.host, "model": model, "runtime": runtime, "phase": phase,
                      **({"want": want} if want else {})})

    def _publish_switch_refused(self, source, model, runtime, reason, *, want=None, queued=False, restored_seat_id=None):
        self.publish({"event_id": ulid(), "seat_id": source.id, "kind": "seat.switch_refused", "ts": now_ms(),
                      "host": self.host, "to": model, "model": model, "reason": reason,
                      **({"runtime": runtime} if runtime else {}),
                      **({"want": want} if want else {}),
                      **({"queued": True} if queued else {}),
                      **({"restored_seat_id": restored_seat_id} if restored_seat_id else {})})

    def _publish_switch_applied(self, source, live, how, model, runtime, want=None, effort_change=None):
        record = {"at": now_ms(), "how": how, "from_seat_id": source.id, "model": model, "runtime": runtime,
                  **({"want": want} if want else {}),
                  **({"effort_change": effort_change} if effort_change else {})}
        live.rec["last_switch"] = record
        self._save()
        self.publish({"event_id": ulid(), "seat_id": source.id, "kind": "seat.switch_applied", "ts": now_ms(),
                      "host": self.host, "new_seat_id": live.id, "session_ref": live.rec.get("session_ref"), **record})

    def _publish_switch_restore(self, source, restored):
        """A rejected target can replace the terminal without changing the saved model or conversation."""
        self.publish({"event_id": ulid(), "seat_id": source.id, "kind": "seat.switch_restored",
                      "ts": now_ms(), "host": self.host, "new_seat_id": restored.id,
                      "session_ref": restored.rec["session_ref"]})

    async def _recover_pending_switches(self):
        """After a manager restart a queued switch is still on the seat's record. A seat that is already idle runs it now; a busy one runs it at its next idle event."""
        for s in list(self.seats.values()):
            if s.rec.get("pending_switch") and s.rec["state"] == "idle":
                asyncio.get_running_loop().create_task(self._run_pending_switch(s))

    async def _restart_switch_source(self, source, start=None):
        intent = source.rec["switch_intent"]
        rollback_prefix = f"switchback-{intent['id']}-"
        back = next((s for s in self.seats.values() if (s.rec.get("start_id") or "").startswith(rollback_prefix) and s.rec["state"] != "ended"), None)
        if back is None:
            if start is None:
                source_env, source_account = self._switch_launch_account(source.rec["runtime"], source.rec.get("model"),
                                                                         agent=source.rec.get("agent") or "",
                                                                         channel=self._seat_channel(source) or "")
                if self._account_of(source) != source_account:
                    raise Refused("the prior provider account cannot be reconstructed; its pending messages are still saved")
                start = self._switch_start(source, intent.get("workspace"), source_env, saved_local_role=intent.get("local_role"))
            if not start:
                raise Refused("the prior launch could not be re-created; its pending messages are still saved")
            params = dict(start, id=rollback_prefix + ulid(), resume=source.rec["session_ref"],
                          logical_session_id=source.rec["logical_session_id"], model=source.rec["model"],
                          effort=source.rec.get("effort"))
            if source.rec["runtime"] in ADAPTER_RUNTIMES and source.rec["runtime"] != "codex" and not source.rec.get("isolated_user") and not self._arrived_view(source.rec):
                # DevFlow's workspace carries a launch wrapper for the destination. A program that starts its own server (Antigravity, Grok) refuses one, so the seat is put back the way
                # it was started, without it. Left in, the restore was refused and a failed switch ended the seat (Jack's live run, 23 Nov, SG-2-AB9VN-0030).
                params.pop("launch_wrapper", None)
            offset = (source.rec.get("context") or {}).get("hydrated_offset")
            if offset:
                params["context_hydrated_offset"] = offset
            result = await self.seat_start(params, switch_source=source.id)
            back = self.seats[result["seat"]["seat_id"]]
        if not await self._wait_state(back.id, "idle", self.SWITCH_IDLE_TIMEOUT_S):
            raise Refused("the prior conversation could not be reopened; its pending messages are still saved")
        if back.rec.get("resume_skipped") or back.rec["session_ref"] != source.rec["session_ref"]:
            self.holder.kill(back.rec["tmux"])
            self._end(back, "interrupted switch recovery opened a different conversation")
            raise Refused("the runtime opened a different native session; its pending messages are still saved")
        if source.rec.get("failover") and back is not source and not back.rec.get("failover"):
            # it was on a fallback: the seat that takes its place still knows its way home, and waits at least the minimum before it goes (SG-2-AB9VN-0045)
            back.rec["failover"] = json.loads(json.dumps(source.rec["failover"]))
            self._save()
            self._arm_failover_return(back, not_before_s=self.FAILOVER_MIN_ON_FALLBACK_S)
        return back

    async def _commit_switch_delivery(self, source, target):
        intent = source.rec["switch_intent"]
        intent["destination"] = target.id
        if target.id != source.id and str(target.rec.get("start_id") or "").startswith(f"switchback-{intent['id']}-"):
            target.rec["last_switch_restore"] = {"from_seat_id": source.id, "at": now_ms(),
                                                 "session_ref": target.rec["session_ref"]}
        if source.rec.get("closing_owed"):
            target.rec["closing_owed"] = dict(source.rec["closing_owed"])
        self._save()                                # target identity and reply obligations precede queued input
        if target.id != source.id:
            # A direct request (the voice route) is bound to the seat it was sent to, and only that seat's finished turn completes it. The seat has been replaced, by the new model or
            # by the old conversation started again after a failed switch, so every request still running moves with it (found in review, 18 Nov: a request sent to a stopped
            # seat stayed "running" on the ended one for ever). Both the success and the rollback path come through here, and so does restart recovery.
            moved = [r for r in self.requests.values() if r.get("seat_id") == source.id and r.get("status") == "running"]
            for r in moved:
                r["seat_id"] = target.id
            if moved:
                self._save_requests()
        queue = source.switch_queue
        if queue is None:
            queue = source.switch_queue = list(source.rec.get("switch_queue") or [])
        while queue:
            env = queue[0]
            await self.seat_message(dict(env, seat_id=target.id, wait_for_route=True), releasing_switch=True)
            queue.pop(0)                            # seat.message durably accepted this ID, or had accepted it earlier
            source.rec["switch_queue"] = list(queue)
            self._save()
        if source is not target:
            source.rec.pop("closing_owed", None)
        target.rec.pop("switch_source", None)
        source.rec.pop("switch_intent", None)
        source.rec.pop("switch_queue", None)
        source.switch_queue = None
        self._save()

    async def _recover_switch_intent(self, source):
        intent = source.rec["switch_intent"]
        candidate_id = f"switch-{intent['id']}"
        try:
            if intent.get("destination"):
                target = self.seats.get(intent["destination"])
                if recovery := getattr(target, "cold_recovery_task", None):
                    await recovery
                if not target or target.rec["state"] == "ended":
                    raise Refused("the committed destination is offline; its pending messages are still saved")
            else:
                for candidate in list(self.seats.values()):
                    if candidate.rec.get("start_id") == candidate_id and candidate.rec["state"] != "ended":
                        self.holder.kill(candidate.rec["tmux"])
                        self._end(candidate, "uncommitted model switch recovered")
                target = source if source.rec["state"] != "ended" else await self._restart_switch_source(source)
            committed = target.rec.get("start_id") == candidate_id
            fo = intent.get("failover") if isinstance(intent.get("failover"), dict) else None
            if committed and fo and fo.get("attempt") and target.id != source.id:
                target.rec["failover"] = dict(fo, at=now_ms())            # a manager that died after the new seat came up: the receipt and the way home are written now
                self._failover_landed(source, target, fo)
            elif fo and fo.get("attempt") and not committed:
                self._failover_attempt_over(source, fo["attempt"], "refused", was=("started",))     # the switch never committed and the old conversation is back: this attempt did not happen
            elif committed and intent.get("want"):
                self._publish_switch_applied(source, target, "switch", target.rec["model"], target.rec["runtime"], intent["want"])
            await self._commit_switch_delivery(source, target)
            if not committed and target.id != source.id:
                self._publish_switch_restore(source, target)
            self.publish({"event_id": ulid(), "seat_id": target.id, "kind": "seat.switch_recovered", "ts": now_ms(),
                          "host": self.host, "from_seat_id": source.id, "committed": committed})
        except (OSError, Refused) as e:
            self.publish({"event_id": ulid(), "seat_id": source.id, "kind": "seat.switch_recovery_failed", "ts": now_ms(),
                          "host": self.host, "why": str(e)[:240]})
        finally:
            source.switch_active = False

    async def _recover_switch_queues(self):
        """After a manager restart: messages stored behind a switch that did not finish. They go to the agent's live seat in the same channel (the fenced seat itself,
        if it is still alive: the restart ended the switch; or the new one). With no live seat the senders are not left guessing: one event names the message ids."""
        for s in list(self.seats.values()):
            queued = s.rec.get("switch_queue")
            if not queued or s.rec.get("switch_intent"):
                continue
            channel = (s.rec.get("bridge") or {}).get("channel_id")
            live = [s] if s.rec["state"] != "ended" else [x for x in self.seats.values() if x is not s and x.rec["state"] != "ended" and x.rec.get("agent") == s.rec.get("agent")
                                                           and (x.rec.get("bridge") or {}).get("channel_id") == channel]
            s.rec.pop("switch_queue", None)
            self._save()
            if live:
                await self._release_switch_queue(live[0], queued)
                self.publish({"event_id": ulid(), "seat_id": live[0].id, "kind": "switch.queue_recovered", "ts": now_ms(), "host": self.host, "ids": [q.get("id") for q in queued]})
            else:
                self.publish({"event_id": ulid(), "seat_id": s.id, "kind": "switch.queue_orphaned", "ts": now_ms(), "host": self.host, "ids": [q.get("id") for q in queued],
                              "reason": "the manager restarted during a model switch and the agent has no live seat to give these messages to"})

    async def _release_switch_queue(self, seat_or_id, queued):
        """Messages that waited behind a switch, in the order they arrived, to the seat the switch ended with."""
        target = seat_or_id.id if hasattr(seat_or_id, "id") else seat_or_id
        for env in queued or []:
            try:
                await self.seat_message(dict(env, seat_id=target, wait_for_route=True))
            except Refused:
                pass

    async def seat_relocate(self, p):
        """A folder move on this machine. The program cannot change its folder while it runs, so: at an idle moment, carry the saved
        conversation to where the new folder's conversations live, stop, and start again there with resume. If the start fails the seat is
        started again in the old folder. Same rules as a move to the other machine (idle, nothing unconfirmed, not pinned)."""
        seat = self._seat(p)
        new_cwd = os.path.realpath(str(p.get("cwd") or ""))
        if not p.get("cwd") or not os.path.isdir(new_cwd):
            raise Refused("the new folder does not exist")
        if seat.rec.get("owner") != "manager" or seat.rec.get("observe") or seat.rec.get("job") or seat.rec.get("service"):
            raise Refused("only a seat the manager runs can change folder")
        if seat.rec.get("pinned") and not p.get("force"):
            raise Refused("this agent is pinned (someone chose that); unpin it or use force")
        if os.path.realpath((seat.rec.get("start") or {}).get("cwd") or seat.rec["cwd"]) == new_cwd:
            return {"seat_id": seat.id, "unchanged": True}
        if seat.rec["state"] != "idle" or seat.unconfirmed:
            raise Refused(f"a seat changes folder only when it is idle and has nothing waiting to be confirmed (it is {seat.rec['state']}). Try again at the next idle moment.")
        start = seat.rec.get("start")
        if not start:
            raise Refused("this seat depends on this machine (a launch wrapper, a prompt file or an environment), so the manager cannot restart it alone. Do it through DevFlow.")
        session_id, src = seat.rec["session_ref"], seat.rec.get("transcript")
        claude = seat.rec.get("runtime", "claude") == "claude"
        if claude:
            if not src or not os.path.isfile(src):
                raise Refused("this seat has no saved conversation yet, so there is nothing to carry. Start it in the new folder instead.")
            target = os.path.join(project_dir(new_cwd), session_id + ".jsonl")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            tmp = target + ".part"
            shutil.copyfile(src, tmp)
            os.replace(tmp, target)                                 # in place only once whole; the old copy stays
        held = [e for e in seat.hold]
        resume = session_id if claude else self._acfg(seat.rec).get("thread_id")
        self.holder.kill(seat.rec["tmux"])
        self._end(seat, "changing folder")
        try:
            r = await self.seat_start(dict(start, cwd=new_cwd, id=f"reloc-{ulid()}", resume=resume))
        except Refused as e:
            r = await self.seat_start(dict(start, id=f"relocback-{ulid()}", resume=resume))
            self.publish({"event_id": ulid(), "seat_id": r["seat"]["seat_id"], "kind": "seat.relocate_failed", "ts": now_ms(), "host": self.host, "reason": str(e)})
            raise Refused(f"the folder change failed ({e}). The agent was started again in its old folder from the same conversation.")
        for env in held:
            try:
                await self.seat_message(dict(env, seat_id=r["seat"]["seat_id"], wait_for_route=True))
            except Refused:
                pass
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.relocated", "ts": now_ms(), "host": self.host,
                      "new_seat_id": r["seat"]["seat_id"], "cwd": new_cwd})
        return {"seat_id": r["seat"]["seat_id"], "from_seat_id": seat.id, "cwd": new_cwd, "session_id": r["seat"]["session_ref"]}

    async def _move_put(self, sess, p):
        d = os.path.join(self.dir, "moves")
        os.makedirs(d, mode=0o700, exist_ok=True)
        mid = str(p.get("move_id") or "")
        if not re.fullmatch(r"[A-Za-z0-9]{10,40}", mid) or not re.fullmatch(r"[0-9a-f-]{36}", str(p.get("session_id") or "")):
            raise Refused("a move needs a move id and a session id")
        part = os.path.join(d, mid + ".part")
        mode = "wb" if int(p.get("seq", 0)) == 0 else "ab"
        with open(part, mode) as f:
            f.write(base64.b64decode(p.get("data") or ""))
        return {"ok": True}

    async def _move_start(self, sess, p):
        mid, sid = str(p.get("move_id") or ""), str(p.get("session_id") or "")
        part = os.path.join(self.dir, "moves", mid + ".part")
        if not os.path.isfile(part) or not re.fullmatch(r"[A-Za-z0-9]{10,40}", mid):
            raise Refused("no conversation arrived for that move")
        h = hashlib.sha256()
        with open(part, "rb") as f:
            for block in iter(lambda: f.read(1 << 20), b""):
                h.update(block)
        if h.hexdigest() != p.get("sha256"):
            os.unlink(part)
            raise Refused("the conversation arrived damaged (the check sum differs), so nothing was started")
        start = dict(p.get("start") or {})
        if not os.path.isdir(start.get("cwd") or ""):
            os.unlink(part)
            raise Refused(f"the working folder {start.get('cwd')!r} does not exist on this machine")
        target = os.path.join(project_dir(start["cwd"]), sid + ".jsonl")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        os.replace(part, target)                                    # in place only once it is whole
        r = await self.seat_start(dict(start, id=f"moved-{mid}", resume=sid))
        new = r["seat"]
        for env in p.get("held") or []:                             # unanswered messages are replayed here (the same ids, so a repeat is dropped)
            try:
                await self.seat_message(dict(env, seat_id=new["seat_id"], wait_for_route=True))
            except Refused:
                pass
        return {"seat_id": new["seat_id"], "session_id": new["session_ref"], "transcript": new["transcript"], "agent": new["agent"], "state": new["state"]}

    async def logins_changed(self, p):
        """DevFlow says a login changed (someone signed in). Seats held for an expired login or a used-up usage limit on that login are told the
        program can run again, and what was held is released in order. If the login still does not work, the next answer fails again and the seat goes unavailable again."""
        cred = p.get("credential_id")
        freed = []
        for seat in self.seats.values():
            down = self._unavailable(seat)
            if not down or seat.rec["state"] == "ended":
                continue
            if down.get("reason") == "login_expired":
                if cred and (down.get("action") or {}).get("credential_id") not in (None, cred):
                    continue
            elif down.get("reason") == "usage_limit":          # the account's allowance may have come back with the login: try again once
                if cred and cred != self._account_of(seat):
                    continue
                seat.sibling_cleared = None
                print(f"agentd: usage limit cleared for {seat.rec['agent']}: the login {cred or '(any)'} changed", file=sys.stderr, flush=True)
            else:
                continue
            seat.tracker.unavailable = None
            self._apply(seat, [seat.tracker._event("seat.available")])
            freed.append(seat.id)
        return {"available": freed}

    async def seat_owner(self, p):
        """Who owns the seat's input: the manager, or the old wrapper. A change is published, so every subscriber learns it. While the
        wrapper owns it the manager sends no keys and takes no messages for it (the checks that read `owner` already refuse)."""
        seat = self._seat(p)
        owner = p.get("owner")
        if owner not in ("manager", "wrapper"):
            raise Refused("the owner is manager or wrapper")
        if seat.rec.get("observe"):
            raise Refused("an observed seat is always owned by the wrapper")
        if seat.rec.get("owner") != owner:
            seat.rec["owner"] = owner
            self._save()
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.owner", "ts": now_ms(), "host": self.host, "owner": owner, "agent": seat.rec["agent"]})
        return {"seat_id": seat.id, "owner": owner}

    async def seat_interrupt(self, p):
        seat = self._seat(p)
        if seat.rec.get("owner") != "manager" or seat.rec.get("observe"):
            raise Refused("this seat is not owned by the manager, so it will not be sent keys")
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            ad = self.adapters.get(seat.id)
            return {"sent": bool(ad and await ad.interrupt())}
        sent = self.holder.send_keys(seat.rec["tmux"], "Escape")
        if sent:
            self._schedule_blocked_recheck(seat)          # one look after the key: if the dialog or permission prompt is gone the seat is released
        return {"sent": sent}

    async def _observe_jev(self, seat, read_snapshot):
        """Record a local study observation using an authoritative work snapshot."""
        observer = self.jev_observation
        if observer is None:
            return None

        def binding():
            rec = seat.rec
            context = rec.get("context") or {}
            if (self.seats.get(seat.id) is not seat or rec.get("owner") != "manager"
                    or rec.get("observe") or rec.get("service") or rec.get("state") != "idle"
                    or rec.get("switch_intent") or rec.get("switch_source") or seat.switch_active
                    or getattr(seat, "pending_model_change", False)
                    or getattr(seat, "cold_native_id", None) or rec.get("deferred_reply")
                    or seat.hold or seat.unconfirmed or seat.long_turn_open):
                return None
            logical, native, offset = rec.get("logical_session_id"), rec.get("session_ref"), context.get("offset")
            if not (logical and native and context.get("complete") is True and type(offset) is int and offset >= 0):
                return None
            return logical, native, offset, rec.get("state_since")

        before = binding()
        if before is None:
            return None
        try:
            snapshot = read_snapshot()
            attempt = observer.reserve(before[0], snapshot)
        except (OSError, ValueError):
            return None
        if attempt is None:
            return None
        outcome, confidence = "stale", None
        cancelled = False
        try:
            if binding() == before and read_snapshot() == snapshot:
                outcome, confidence = await observer.consult(snapshot.evidence)
                if binding() != before or read_snapshot() != snapshot:
                    outcome, confidence = "stale", None
        except asyncio.CancelledError:
            outcome, confidence = "cancelled", None
            cancelled = True
        except Exception:
            outcome, confidence = "error", None

        event = {"event_id": ulid(), "seat_id": seat.id, "kind": "seat.jev_observation",
                 "ts": now_ms(), "host": self.host, "attempt_id": attempt["id"],
                 "logical_session_id": before[0], "native_session_id": before[1],
                 "journal_offset": before[2], "revision": attempt["revision"],
                 "milestone": attempt["milestone"], "outcome": outcome,
                 "confidence": confidence}
        self.publish(event)
        if cancelled:
            raise asyncio.CancelledError
        return event

    async def seat_compact(self, p):
        """Unified native compaction dispatch (8e451797): one admission point, durable requested/accepted/completed receipts,
        bounded reconciliation on uncertain acknowledgement, held message delivery in arrival order, and Grok resume-only refusal."""
        seat = self._seat(p)
        self._owned(seat)
        return await self.compaction.dispatch(
            seat,
            origin="manual",
            compaction_id=p.get("compaction_id"),
            refused_cls=Refused,
        )

    def _routed(self, seat):
        """Can a message reach this seat? Through its channel server, or by typing when the seat's route is "typing" (a runtime with no
        channels: DeepSeek, Claude on an API key; also the choice when the channel server cannot load)."""
        if getattr(seat, "cold_native_id", None):
            return False
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            return seat.id in self.adapters
        return bool(seat.channels) or seat.rec.get("route") == "typing"

    @staticmethod
    def _channel_line(env):
        def clean(x):
            return re.sub(r'[\x00-\x1f"<>]', " ", str(x or "")).strip()
        body = " ".join(str(env.get("text") or "").split())
        return f'<channel source="devflow" id="{clean(env.get("id"))}" from="{clean(env.get("from"))}" channel="{clean(env.get("channel"))}">{body}</channel>'

    def _codex_send(self, seat, env):
        ad = self.adapters.get(seat.id)
        if ad is None:
            return                      # not connected yet or the connection ended: the message stays unconfirmed and is handled like any other
        async def go():
            try:
                await ad.deliver(self._channel_line(env))
            except Exception as e:
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "blocked", "ts": now_ms(), "host": self.host, "blocked_kind": "human",
                              "why": "Codex did not accept the message", "prompt_text": str(e)[:300]})
        asyncio.get_running_loop().create_task(go())

    TYPE_LIMIT = 4000    # tmux refuses ONE typed argument over about 16 KB ("command too long"), so text longer than this is pasted, never typed (17 Nov 2026: a 25 KB one-line JSON prompt failed as typing_failed)

    def _may_type(self, name, text):
        """Nothing from outside is ever typed into the walled trip PA, not at delivery, redelivery, restart or recovery: a typed @path attaches a file, even for a
        seat with no tool to read one. Only the manager's own fixed commands are."""
        if not any(s.rec.get("walled") and s.rec.get("tmux") == name for s in self.seats.values()):
            return True
        return bool(re.fullmatch(wall_rules.TYPED_COMMANDS, text))

    def _put_text(self, name, text):
        """Put text into a seat's input box without pressing Enter: typed when it is short and on one line, pasted from a buffer when it is long or has line breaks.
        True when tmux took it."""
        if not self._may_type(name, text):
            return False
        if "\n" not in text and len(text.encode("utf-8")) <= self.TYPE_LIMIT:
            return self.holder._t("send-keys", "-t", name, "-l", text)[0] == 0
        path = os.path.join(self.dir, "paste-" + ulid())
        buf = "agentd-put-" + ulid()[-10:]
        try:
            with open(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as f:
                f.write(text)
            return self.holder._t("load-buffer", "-b", buf, path)[0] == 0 and self.holder._t("paste-buffer", "-p", "-r", "-d", "-b", buf, "-t", name)[0] == 0
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

    def _type_message(self, seat, env):
        """The typing route: one line in the terminal, shaped like a channel message so the prompt hook gives the same receipt."""
        line = self._channel_line(env)
        if self._put_text(seat.rec["tmux"], line):
            self.holder.send_keys(seat.rec["tmux"], "Enter")
            asyncio.get_running_loop().create_task(self._enter_again(seat, str(env.get("id"))))

    async def _enter_again(self, seat, mid):
        """An Enter sent while the program is still drawing its prompt can be lost, leaving the line sitting unsent. Look at the screen: if the
        line (or Claude Code's collapsed '[Pasted text #...' placeholder for a bracketed paste) is still in the input box and no receipt came,
        press Enter again (an Enter on an empty box does nothing, so this cannot double it)."""
        for _ in range(15):
            await asyncio.sleep(1.0)
            if mid in seat.tracker._seen or not self.holder.has(seat.rec["tmux"]):
                return
            screen = self.holder.capture(seat.rec["tmux"], 0)
            if f'id="{mid}"' in screen or "[Pasted text #" in screen:
                self.holder.send_keys(seat.rec["tmux"], "Enter")

    def _push(self, seat, env):
        if seat.rec.get("walled") and env.get("kind") != "system" and env.get("from"):
            sender, senders = str(env["from"])[:60], seat.rec.get("wall_senders", [])
            if sender not in senders:
                seat.rec["wall_senders"] = (senders + [sender])[-20:]
                self._save()
        if env.get("kind") == "system":
            seat.last_push_ms = now_ms()                  # a notice just sent to the seat (a reminder, a hand-over): the sprint driver stays quiet at this stop
        else:
            pfx = taskwatch.extract_handover_task_id(env.get("text"))
            if pfx:
                dh = seat.rec.setdefault("delivered_handovers", {})
                if isinstance(dh, dict):
                    dh[pfx] = {"at": now_ms()}
                    self._save()
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            self._codex_send(seat, env)
            return
        if not seat.channels and seat.rec.get("route") == "typing":
            self._type_message(seat, env)
            return
        for q in list(seat.channels):
            q.put_nowait(env)

    def _push_logged(self, seat, env, **extra):
        """Push, and record that it was pushed (a restart can then tell pushed from still-waiting)."""
        if env.get("message_timestamp"):
            seat.read_marks.setdefault(env["id"], env["message_timestamp"])
        if seat.tracker is not None:
            seat.tracker._seen.discard(env["id"])            # a push is a new delivery: its receipt must be reported even if this seat read the id before (held messages and retries come this way)
            seat.tracker._delivered.discard(env["id"])
        self._push(seat, env)
        self.deliveries.append({"event_id": ulid(), "kind": "message.pushed", "id": env["id"], "seat_id": seat.id, "ts": now_ms(), "host": self.host})
        self.publish(dict({"event_id": ulid(), "seat_id": seat.id, "kind": "message.pushed", "ts": now_ms(), "host": self.host, "id": env["id"]}, **extra))
        if env.get("kind", "message") == "message" or env.get("resume_replies"):
            # typing cannot be retried safely (a second line would be a second prompt), so it goes straight to "report if unconfirmed"
            seat.unconfirmed[env["id"]] = {"env": env, "idle_ms": 0, "stage": 2 if (not seat.channels and seat.rec.get("route") == "typing") else 0}

    def _enqueue_copy(self, sender, target_name, text, mid):
        """A message sent straight from one seat to another still belongs in the channel's history. DevFlow gets a copy with the same id and
        is asked again until it accepts it (a repeat is answered as a duplicate, and the target drops a second delivery of the same id)."""
        b = sender.bridge
        if not b or not b.joined:
            return
        addressed = re.search(r"@" + re.escape(target_name) + r"(?![A-Za-z0-9_-])", text, re.I)       # the closing words often name the target already: no "@Thorne @Thorne"
        self.outbox.append({"id": mid, "seat_id": sender.id, "content": text if addressed else f"@{target_name} {text}", "tries": 0, "next_at": 0, "queued_at": now_ms()})
        store.atomic_write_json(self.outbox_path, self.outbox)

    async def _outbox_loop(self):
        while True:
            await asyncio.sleep(self.outbox_tick)
            now, changed = now_ms(), False
            for item in list(self.outbox):
                if item["next_at"] > now:
                    continue
                seat = self.seats.get(item["seat_id"])
                if not seat or not seat.bridge or not seat.bridge.joined or now - item["queued_at"] > 24 * 3600 * 1000:
                    self.outbox.remove(item)           # the sender is gone, or the copy is a day old: the direct delivery stands on its own
                    changed = True
                    continue
                try:
                    res = await asyncio.get_running_loop().run_in_executor(None, lambda: seat.bridge.post(item["content"], None, item["id"]))
                except Exception:
                    res = {"success": False}
                if res.get("success"):
                    self.outbox.remove(item)
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.copied", "ts": now_ms(), "host": self.host, "id": item["id"], "tries": item["tries"] + 1})
                else:
                    item["tries"] += 1
                    item["next_at"] = now + min(300, 2 ** item["tries"]) * 1000       # 2 s, 4 s, ... at most 5 minutes
                changed = True
            if changed:
                store.atomic_write_json(self.outbox_path, self.outbox)

    async def _confirm_watch(self):
        """A pushed message that no receipt confirms is retried, then typed, then reported as failed. There is no event for "nothing happened",
        so this is the one timer in the delivery path. It counts IDLE time only: a seat that is working or waiting for a person is busy, not
        deaf, and a retry then would deliver the message twice."""
        while True:
            await asyncio.sleep(self.confirm_tick)
            for seat in list(self.seats.values()):
                if seat.rec["state"] != "idle" or not self._routed(seat) or not seat.unconfirmed:
                    continue
                for mid, u in list(seat.unconfirmed.items()):
                    u["idle_ms"] += self.confirm_tick * 1000
                    if u["idle_ms"] >= self.confirm_ms:
                        try:
                            if seat.bridge and seat.bridge.joined:
                                env = u["env"]
                                ch = env.get("reply_channel") or seat.bridge.channel_id
                                answered = await asyncio.to_thread(
                                    seat.bridge.answered_messages,
                                    [(mid, str(env.get("from") or ""), ch, env.get("message_timestamp"))],
                                )
                                if mid in answered:
                                    seat.unconfirmed.pop(mid, None)
                                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.seen",
                                                  "ts": now_ms(), "host": self.host, "id": mid, "via": "reply_confirmed"})
                                    self._wake_queued_model(seat)
                                    continue
                            self._escalate(seat, mid, u)
                        except Exception as e:
                            self._fault(seat, "delivery confirm", e)

    def _escalate(self, seat, mid, u):
        env, why = u["env"], None
        base = {"event_id": ulid(), "seat_id": seat.id, "ts": now_ms(), "host": self.host, "id": mid}
        if seat.rec.get("replay_safe", True) is False:
            why = "this runtime cannot safely be given the message again, so it was not retried"
        elif u["stage"] == 0 and self._answer_approved_add_dir_prompt(seat):
            self.publish(dict(base, kind="message.unblocked", reason="an approved add-dir prompt was answered"))
            u["idle_ms"] = 0                            # the message was waiting behind the prompt: give it the full time again, retry later
            return
        elif self._dismiss_optional_prompt(seat):      # any stage: a typing-route seat starts at stage 2, which is how Jack's seat skipped this on 17 Nov
            self.publish(dict(base, kind="message.unblocked", reason="an optional Claude prompt was declined"))
            # whatever was typed went into the prompt: deliver it again once it is gone (typing route: type it again, otherwise push it again)
            u["stage"], u["idle_ms"] = (0 if (seat.channels or seat.rec.get("route") != "typing") else 1), 0
            return
        elif self._block_on_dialog(seat, f"message {mid} was pushed and no turn started"):
            for other in seat.unconfirmed.values():
                other["idle_ms"] = 0                    # the seat is blocked now, not deaf: the messages wait for the dialog, and each gets its full time again afterwards
            return
        elif u["stage"] == 0:
            self._push(seat, env)                       # same id: the channel server and the model see one message
            self.publish(dict(base, kind="message.retried"))
            u["stage"], u["idle_ms"] = 1, 0
            return
        elif u["stage"] == 1:
            line = " ".join(str(env.get("text") or "").split())      # one line: a typed newline would submit it half way
            if line and self._put_text(seat.rec["tmux"], line):
                self.holder.send_keys(seat.rec["tmux"], "Enter")
                asyncio.get_running_loop().create_task(self._enter_again(seat, mid))
            self.publish(dict(base, kind="message.typed"))
            u["stage"], u["idle_ms"] = 2, 0
            return
        else:
            why = "the seat did not confirm it after a retry and typing it"
        seat.unconfirmed.pop(mid, None)
        getattr(seat, "pending_channel_origins", {}).pop(mid, None)
        getattr(seat, "pending_reply_participants", {}).pop(mid, None)
        self.publish(dict(base, kind="message.failed", reason=why))
        self._delivery_failed(seat, mid, why)
        self._wake_queued_model(seat)
        notice = delivery_notice_text(seat.rec["agent"], env, why)
        if seat.bridge and notice:
            sent = self.__dict__.setdefault("_notice_sent", {})
            key = (str(seat.rec["agent"]).lower(), str(env.get("from") or "").strip().lower())
            if notice_due(sent, key, time.monotonic()):
                self._bg(seat.bridge.post, notice, None, None, DELIVERY_NOTICE)
            else:
                self.publish(dict(base, kind="message.notice_suppressed", reason="a notice to this sender for this seat was posted in the last 10 minutes"))

    def _credential_id(self, runtime="claude"):
        """The Logins row a sign-in button opens (lib/harness-auth): <runtime>@<machine>. Grok and DeepSeek sign in with a key, so they have none."""
        if runtime not in ("claude", "codex", "antigravity"):
            return None
        return f"{runtime}@" + ("desktop" if (os.path.isdir("/mnt/c/Windows") or str(self.host or "").lower() == "desktop") else "server")

    def _unavailable(self, seat):
        t = getattr(seat, "tracker", None)
        return t.unavailable if t else None

    def _flush_hold(self, seat):
        if getattr(seat, "pending_model_change", False):
            return
        if hasattr(self, "compaction") and self.compaction.is_compacting(seat):
            return
        if self._model_change_queued(seat):
            self._wake_queued_model(seat)
            return
        if seat.rec["state"] in HOLD_STATES or not self._routed(seat) or self._unavailable(seat):
            return
        held, seat.hold = seat.hold, []
        for env in held:
            self._push_logged(seat, env, after_hold=True)
        if seat.rec.get("deferred_reply") and seat.rec["state"] == "idle":
            asyncio.get_running_loop().create_task(self._resume_deferred_reply(seat))

    async def _resume_deferred_reply(self, seat):
        deferred = seat.rec.get("deferred_reply")
        if not deferred or seat.rec["state"] != "idle" or self._unavailable(seat) or not self._routed(seat):
            return
        rid = deferred["resume_id"]
        if (rid, seat.id) in self.seen_ids:
            return  # accepted durably already; ordinary hold/adoption owns delivery
        deferred["blocked"] = None
        self._save()
        refs = "; ".join(f"{i['id']} from {i['who']}" + (f" in {i['channel']}" if i.get("channel") else "") for i in deferred["items"])
        if deferred.get("reason") == "manager_restart":
            lead = "The session manager restarted while your previous turn was in flight. Continue the interrupted requests in your saved conversation: "
        elif deferred.get("reason") == "history_broken" or str(deferred.get("reason") or "").startswith("seat_"):
            lead = "Your previous seat ended while a turn was still in flight. Check whether the interrupted requests were completed and finish any remaining work: "
        else:
            lead = "The provider interruption has cleared. Continue the interrupted requests in your saved conversation: "
        text = (lead + refs
                + ". Check existing results first. Do not repeat completed actions. Reply to the original senders in their original channels, "
                  "or end with NO_REPLY if the requests only needed task updates.")
        result = await self.seat_message({"seat_id": seat.id, "id": rid, "from": "session manager", "sender_kind": "system", "kind": "system",
                                         "expects_reply": False, "text": text, "resume_replies": deferred["items"], "wait_for_route": True})
        if result.get("unavailable") and seat.rec.get("deferred_reply") is deferred:
            deferred["blocked"] = dict(result["unavailable"])
            self._save()

    def _taken_in(self, seat):
        """Ids this seat has taken in: it saw the message, or a turn started on it."""
        seen = {e.get("id") for e in self.log.records if e.get("seat_id") == seat.id and e["kind"] == "message.seen"}
        return seen | {e.get("message_id") for e in self.log.records if e.get("seat_id") == seat.id and e["kind"] == "turn.started" and e.get("message_id")}

    def _journal_open(self, seat):
        """The delivery log's messages for this seat that nothing says are finished, as (still owed, unknown).

        Unknown is only possible for a message accepted before receipts were noted in the delivery log: it was pushed, and it is older than what the event
        log still holds, so its receipt may have been cut. It is not sent again, because it may be an old go-ahead the seat already acted on."""
        done = {mid for mid, sid in self.settled if sid == seat.id} | self._taken_in(seat) | {e.get("id") for e in self.log.records if e.get("seat_id") == seat.id and e["kind"] == "message.failed"}
        pushed = {r.get("id") for r in self.deliveries.records if r.get("kind") == "message.pushed" and r.get("seat_id") == seat.id}
        horizon = self.log.records[0].get("ts", 0) if self.log.records else None      # retention cuts the oldest first: nothing newer than this is gone
        owed, unknown = [], []
        for r in self.deliveries.records:
            if r.get("kind") != "message.accepted" or r.get("seat_id") != seat.id or r["id"] in done:
                continue
            cut = not r.get("receipt_kept") and r["id"] in pushed and (horizon is None or r.get("ts", 0) < horizon)
            (unknown if cut else owed).append(r)
        return owed, unknown

    def _unseen_in_journal(self, seat):
        """Ids _restore_holds would queue again."""
        return {r["id"] for r in self._journal_open(seat)[0]}

    def _restore_holds(self, seat):
        self._arm_failover_return(seat)                      # a seat that was on a fallback model when the manager stopped still goes home at its time
        self._arm_failover_attempt(seat)                     # and a failover attempt that was still unresolved keeps its deadline
        if hasattr(self, "compaction"):
            self.compaction.restore_pending(seat, refused_cls=Refused)
        """After a manager restart: anything accepted for this seat and never seen by the model goes back in the queue, marked as
        redelivered. (A message pushed in the last moments before the manager died may be redelivered once.)"""
        # A message counts as taken in once the seat saw it OR a turn started on it (message_id): before 14 Nov the receipt of a re-sent id was swallowed, and every restart then
        # redelivered the same notices again and again (Thorne, 20:50 UTC, each one waking a model turn for nothing).
        latest = next((e for e in reversed(self.log.records) if e.get("seat_id") == seat.id and e.get("kind") in ("seat.unavailable", "seat.available")), None)
        blocked = (latest if latest["kind"] == "seat.unavailable" else None) if latest else (seat.rec.get("deferred_reply") or {}).get("blocked")
        if blocked and blocked.get("reason") == "unknown":
            # A newly recognized billing response must stay held before adoption can flush any pending paid request.
            info = classify_runtime_text(seat.rec.get("runtime"), blocked.get("raw_text"))
            if info and info["reason"] == "credit":
                blocked = dict(blocked, **info)
        if blocked and (blocked.get("reason") == "credit" or self._reset_in_future(blocked.get("resets_at"))) and not self._unavailable(seat):
            seat.tracker.unavailable = dict(blocked)
            self._arm_reset_timer(seat)
        held = {e["id"] for e in seat.hold}
        # A message the manager already gave up on ("message.failed": the sender got the delivery notice) is over. Putting it back in the queue made every restart fail it again and
        # post a fresh "not confirmed" notice for a message from hours ago (18 Nov 2026: a restart replayed 17 of them, and the notices read like live failures).
        owed, unknown = self._journal_open(seat)
        if unknown:
            ids = [r["id"] for r in unknown]
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.restore_skipped", "ts": now_ms(), "host": self.host, "reason": "receipt_no_longer_kept", "ids": ids})
            for mid in ids:
                self._note_settled(mid, seat.id, "receipt_no_longer_kept")
        owed = {r["id"] for r in owed}
        for r in self.deliveries.records:
            if r.get("kind") == "message.accepted" and r.get("seat_id") == seat.id and r.get("id") in seat.rec.get("approved_continuations", {}):
                self._settle_continuation_acceptance(seat, r)
                continue
            if r.get("kind") == "message.accepted" and r.get("seat_id") == seat.id and r["id"] in owed and r["id"] not in held:
                seat.hold.append(dict(r["envelope"], redelivered=True))
                self._expect_reply(seat, r["envelope"])
        self._wake_approved_continuation(seat)

    @staticmethod
    def _allows_no_reply(env):
        """Deliberate NO_REPLY is valid silence for agent/bot messages, unaddressed human broadcasts
        (channel-communication.md), and Ask-Owner card answers (which resume work silently or clear an
        already-answered card), never for direct human mentions or scheduled reminders."""
        client_kind = env.get("client_kind")
        if client_kind == "devflow.scheduled-agent-reminder":
            return False
        if client_kind in ("ask-owner.answer", f"ask-{owner_name().lower()}.answer"):
            return True
        kind = env.get("sender_kind")
        if kind == "agent":
            return True
        if kind == "person" and env.get("addressed") is False:
            return True
        return False

    @staticmethod
    def _expect_reply(seat, env):
        """Note that this delivered message expects an answer (what seat_message does as it accepts one), from its logged envelope."""
        if env.get("resume_replies"):
            seat.__dict__.setdefault("resume_replies", {})[env["id"]] = env["resume_replies"]
        if env.get("kind", "message") == "message" and seat.bridge:
            channel = env.get("source_channel_id") or seat.bridge.channel_id
            seat.__dict__.setdefault("pending_channel_origins", {})[env["id"]] = (channel, env.get("from"))
        if env.get("expects_reply") and env.get("kind", "message") == "message" and env.get("reply_participant_id") != "system":
            seat.pending_replies = getattr(seat, "pending_replies", {})
            seat.pending_replies[env["id"]] = env.get("from") or "the sender"
            if env.get("message_timestamp"):
                seat.__dict__.setdefault("pending_reply_times", {})[env["id"]] = env["message_timestamp"]
            if env.get("source_channel_id"):
                seat.reply_channel = getattr(seat, "reply_channel", {})
                seat.reply_channel[env["id"]] = env["source_channel_id"]
            if env.get("reply_participant_id"):
                seat.__dict__.setdefault("pending_reply_participants", {})[env["id"]] = env["reply_participant_id"]
            if env.get("thread_id") and env.get("sender_kind", "agent") == "agent":
                seat.thread_of[env["id"]] = env["thread_id"]
            if Manager._allows_no_reply(env):
                seat.__dict__.setdefault("pending_no_reply_ok", set()).add(env["id"])

    def _restore_turn(self, seat):
        """After a manager restart (15 Nov 2026): the forgotten-reply watch lived only in memory, so the messages a seat had already seen in a turn that was
        still running were forgotten, and nothing answered them. The turn is rebuilt from the logs: what the seat published since its last turn.ended
        goes through the same watcher again (its messages, its posts, its words). Nothing is posted by this."""
        mine = [e for e in self.log.records if e.get("seat_id") == seat.id]
        last = max((n for n, e in enumerate(mine) if e["kind"] == "turn.ended"), default=-1)
        since_end = mine[last + 1:]
        self._restore_long_turn(seat, since_end)
        if seat.rec["state"] == "idle":
            self._arm_refresh(seat)        # the idle timer lived only in memory: a seat that stays idle across a restart must still be considered tonight (23:03 run, 14 Nov)
            if seat.rec.get("sprint_driver"):
                self._arm_idle(seat, taskwatch.TurnEvidence(), False)      # the idle watch (30 and 60 minute reminders) lived in memory too: counted again from adoption
        pc = seat.rec.get("pending_card")
        if pc and not pc.get("alerted"):                    # a card still waiting when the manager restarted: its timer carries on from the card's own time
            self._arm_card_timer(seat, pc.get("question", ""), pc["at"], getattr(self, "card_unanswered_s", CARD_UNANSWERED_S) - (now_ms() - pc["at"]) / 1000)
        tail = [e for e in since_end if e["kind"] in ("message.seen", "turn.started", "tool.call", "tool.result", "text", "seat.unavailable")]
        seen = {e["id"] for e in tail if e["kind"] == "message.seen"}
        if not seen:
            return
        for r in self.deliveries.records:
            if r.get("kind") == "message.accepted" and r.get("seat_id") == seat.id and r["id"] in seen:
                self._expect_reply(seat, r["envelope"])
        seat.turn = new_turn()
        for e in tail:
            self._watch_reply(seat, e)

    async def seat_message(self, p, *, releasing_switch=False):
        """Deliver one message to one seat. The id is the sender's. It is written to the delivery log first, a repeated id
        is a no-op, and a message is never pushed into a seat that is waiting for a human decision."""
        seat = self._seat(p)
        mid, text = p.get("id"), p.get("text")
        if not isinstance(mid, str) or not mid:
            raise Refused("a message needs an id from the sender")
        reminder = p.get("task_reminder")
        if reminder == "status":
            accepted = (mid, seat.id) in self.seen_ids
            received = next((ev.get("ts") for ev in reversed(self.log.records)
                             if ev.get("kind") in ("message.seen", "message.delivered")
                             and ev.get("id") == mid and ev.get("seat_id") == seat.id), None) if accepted else None
            return {"supported": True, "accepted": accepted, "seen_at": received}
        if not isinstance(text, str) or not text:
            raise Refused("a message needs text")
        if (mid, seat.id) in self.seen_ids:
            return {"duplicate": True, "id": mid}
        if reminder == "offer" and (seat.rec.get("state") != "idle" or seat.rec.get("switch_source")
                                    or seat.rec.get("switch_intent") or seat.switch_queue is not None):
            raise Refused("the seat is not idle for a task reminder")
        if p.get("drive_offer") is True:
            if taskwatch.card_waiting(seat.rec.get("pending_card_at"), now_ms()):
                raise Refused("the seat is waiting on an unanswered question card")
            if self._bg_active(seat):
                raise Refused("the seat has a background command running")
            if not self._continuation_composer_clear(seat):
                self._watch_continuation_draft(seat)
                raise Refused("the seat has unsent text in its prompt")
            if (seat.rec.get("pending_goal") or seat.rec.get("pending_switch")
                    or seat.unconfirmed or seat.hold):
                raise Refused("the seat is not idle for a task reminder")
        if not releasing_switch and seat.rec.get("switch_source"):
            seat = self._seat({"seat_id": seat.rec["switch_source"]})
        if not releasing_switch and seat.rec.get("switch_intent") and seat.switch_queue is None:
            seat.switch_queue = list(seat.rec.get("switch_queue") or [])
        if not releasing_switch and seat.switch_queue is not None:
            # A model switch has this seat fenced: nothing is typed into a seat that is about to be replaced. The message keeps its place in line and is
            # delivered, in order, to the seat the switch ends with (the new one, or the old one again if the switch failed).
            if not any(q.get("id") == mid for q in seat.switch_queue):
                seat.switch_queue.append(dict(p))
                seat.rec["switch_queue"] = [dict(q) for q in seat.switch_queue]        # stored before the sender is answered: a manager that dies mid-switch still has it
                self._save()
            return {"queued": True, "switching": True, "id": mid}
        if p.get("delivery") == "interrupt" and self._voice_unmatched(p):
            raise Refused("voice that was not matched to the speaker cannot interrupt work")
        if seat.rec.get("owner") != "manager" or seat.rec.get("observe"):
            raise Refused("this seat is not owned by the manager, so it will not be given messages")
        if not self._routed(seat) and not p.get("wait_for_route"):
            raise Refused("this seat has no delivery route yet (its channel server is not connected)")
        down = self._live_unavailable(seat)             # never from a stored outage alone: the newest account reading decides first
        if reminder == "offer" and (down or not self._routed(seat)):
            raise Refused("the seat is not available for a task reminder")
        if down:  # two agents must not loop on a seat that cannot run: after a few held attempts a sender is refused (nothing is logged)
            who = p.get("from") or "?"
            tries = seat.attempts = getattr(seat, "attempts", {})
            # Only agents are limited. A person is always held and answered: a message from a person is never lost.
            is_agent = p.get("sender_kind") == "agent" or (p.get("sender_kind") != "person" and any(x.rec["agent"].lower() == who.lower() for x in self.seats.values()))
            if is_agent and tries.get(who, 0) >= ATTEMPT_LIMIT:
                raise Refused(plain_sentence(seat.rec["agent"], down, self._provider_name(seat)) + " Stop retrying until it is back: no more messages from you are taken for now.")
            tries[who] = tries.get(who, 0) + 1
        if p.get("thread_id"):
            self._thread_note(p["thread_id"], p)
        env = {"id": mid, "from": p.get("from") or "", "channel": p.get("channel") or "", "thread_id": p.get("thread_id") or "",
               "visiting": bool(p.get("visiting")), "text": text,
               "expects_reply": bool(p.get("expects_reply", True)), "kind": p.get("kind") or "message"}
        if p.get("resume_replies"):
            refs = p["resume_replies"]
            if not isinstance(refs, list) or any(not isinstance(i, dict) or not isinstance(i.get("id"), str) or not isinstance(i.get("who"), str) for i in refs):
                raise Refused("resume_replies needs original message ids and senders")
            env["resume_replies"] = json.loads(json.dumps(refs))
        if p.get("message_timestamp"):
            env["message_timestamp"] = p["message_timestamp"]        # kept in the delivery log, so a restart can still move the read mark
        for k in ("thread_id", "hops", "reply_participant_id", "sender_kind", "client_kind"):
            if p.get(k):
                env[k] = p[k]
        if "addressed" in p:
            env["addressed"] = bool(p["addressed"])
        for k in ("request_id", "source", "quiet", "delivery", "redelivered"):            # recorded as sent; the manager acts on none of them but the voice rule. `redelivered` is set by a switch that carries a message the old seat may already have seen, and the channel shows it to the model
            if p.get(k):
                env[k] = p[k]
        if p.get("source_channel_id"):
            env["source_channel_id"] = p["source_channel_id"]        # kept in the log so a restart can still send the answer back to the channel that relayed it
        self.deliveries.append({"event_id": ulid(), "kind": "message.accepted", "id": mid, "seat_id": seat.id, "ts": now_ms(), "host": self.host, "receipt_kept": True, "envelope": env})
        self.seen_ids.add((mid, seat.id))
        if seat.tracker is not None:
            # A notice that DevFlow sends again keeps its id (one id per channel and key), and a seat resumed on the same conversation has read that id before. Without this the
            # seat's receipt was swallowed as "already seen", the message was reported as not confirmed, retried and typed again (20:42 UTC, Thorne's seat).
            seat.tracker._seen.discard(mid)
            seat.tracker._delivered.discard(mid)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message", "ts": now_ms(), "host": self.host, "id": mid,
                      "channel": env["channel"], "from": env["from"], "text": text,
                      **{k: env[k] for k in ("quiet", "source", "request_id") if k in env}})        # what registered clients see on the channels they follow
        if p.get("message_timestamp"):
            seat.read_marks[mid] = p["message_timestamp"]
        if "[Ask-Owner]" in text and re.search(r"\b(?:answered|withdrew)\b", text, re.I):
            self._card_answered(seat, mid)
        self._expect_reply(seat, env)
        if down:  # the program cannot run: hold it, and tell this sender why in plain words (every attempt gets an answer)
            seat.hold.append(env)
            sentence = plain_sentence(seat.rec["agent"], down, self._provider_name(seat))
            if env["from"] and env["from"] != seat.rec["agent"]:
                sentence += " Do not retry before then." if down.get("resets_at") else " Do not keep retrying."
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.queued", "ts": now_ms(), "host": self.host, "id": mid, "why": sentence, "reason": down["reason"]})
            if p.get("sender_kind") == "person" and seat.bridge and seat.bridge.joined:
                who = str(p.get("from") or owner_name())
                notes = seat.__dict__.setdefault("held_notes", {})             # sender -> when they last heard: every message a person sends gets a visible answer
                last, now = notes.get(who, 0), now_ms()
                if now - last > 600_000:
                    notes[who] = now                      # the first message of an outage (or the first in ten minutes): the full reason
                    self._bg(seat.bridge.post, f"@{who} {sentence}", None, None, DELIVERY_NOTICE)
                elif now - last > 15_000:
                    notes[who] = now                      # a later message: one short line, and never faster than once in 15 s, so a burst is not a flood
                    self._bg(seat.bridge.post, f"@{who} {short_held(seat.rec['agent'], down)}", None, None, DELIVERY_NOTICE)
            return {"queued": True, "id": mid, "unavailable": down, "reason_text": sentence}
        if hasattr(self, "compaction"):
            self.compaction.mark_work_activity(seat)
            self.compaction.bump_revision(seat, "message")
            if self.compaction.is_compacting(seat):
                seat.hold.append(env)
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.queued", "ts": now_ms(), "host": self.host,
                              "id": mid, "why": "a native compaction is in progress"})
                return {"queued": True, "id": mid}
        if self._model_change_queued(seat) or getattr(seat, "pending_model_change", False):
            seat.hold.append(env)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.queued", "ts": now_ms(), "host": self.host,
                          "id": mid, "why": "a model change is queued"})
            self._wake_queued_model(seat)
            return {"queued": True, "id": mid}
        if seat.rec["state"] == "blocked" and getattr(seat.tracker, "dialog", None):
            self._dialog_recheck(seat)                       # a message arrived for a seat held at a dialog: was the dialog dismissed meanwhile?
        if seat.rec["state"] in HOLD_STATES or not self._routed(seat):
            seat.hold.append(env)
            if seat.rec["state"] == "blocked":
                self._answer_open_dialog(seat, env)      # an answered card for the question the seat is stuck at selects that option in the terminal too
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "message.queued", "ts": now_ms(), "host": self.host, "id": mid,
                          "why": "the seat is waiting for a person" if seat.rec["state"] == "blocked" else "the seat has not reached its prompt yet" if seat.rec["state"] == "starting" else "its channel server has not connected yet"})
            return {"queued": True, "id": mid}
        if env.get("delivery") == "interrupt" and seat.rec["state"] == "working":
            self._interrupt_seat(seat)                       # an explicit choice per message: stop what is in flight first
        self._push_logged(seat, env)
        return {"pushed": True, "id": mid}

    async def _seat_context_archive(self, seat, args):
        from .context_archive import read_context_archive

        record = seat.rec
        logical = record.get("logical_session_id")
        context = record.get("context") or {}
        if (not record.get("portable_history_tool") or record.get("state") == "ended" or record.get("owner") != "manager"
                or record.get("job") or record.get("service") or record.get("observe")
                or not isinstance(logical, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", logical)):
            raise Refused("this seat has no complete portable conversation archive")
        if context.get("complete") is True:
            directory, offset = os.path.join(self.dir, "context", logical), context.get("offset")
        else:
            # The old committed history is independent of live ACP capture
            # and remains available while the replacement replays new events.
            try:
                directory, offset = self._switch_history_snapshot(record)
            except (Refused, OSError) as error:
                raise Refused("this seat has no complete portable conversation archive") from error
        return await asyncio.to_thread(read_context_archive, directory, offset, args)

    def _trip_window_pressed(self, seat_id):
        """The finished-typing button was pressed: send the walled seat that gave the person the turn one notice, over its channel. Nothing is typed. The notice
        unlocks nothing."""
        async def tell():
            mid, why = ulid(), None
            seat = self.seats.get(seat_id)
            if seat is None or not seat.rec.get("walled"):
                why = "the seat that was waiting is gone"
            else:
                try:
                    await self.seat_message({"seat_id": seat_id, "id": mid, "from": "DevFlow", "sender_kind": "system", "kind": "system",
                                             "expects_reply": False, "text": wall_rules.FINISHED_TYPING_NOTICE, "wait_for_route": True})
                except Refused as e:
                    why = str(e)[:300]
            self.publish({"event_id": ulid(), "seat_id": seat_id, "kind": "trip_window.finished_typing", "ts": now_ms(), "host": self.host,
                          **({"id": mid} if why is None else {"not_told": why})})
        self._bg_tasks_trip = getattr(self, "_bg_tasks_trip", set())
        task = asyncio.get_running_loop().create_task(tell())
        self._bg_tasks_trip.add(task)
        task.add_done_callback(self._bg_tasks_trip.discard)

    async def seat_tool(self, p):
        """The agent's own tool calls (message, reply, who). Cross-seat routing here is local to this manager for now."""
        seat = self._seat(p)
        tool, a = p.get("tool"), p.get("args") or {}
        if seat.rec.get("walled"):
            answering = tool == "reply" and (a.get("request_id") or (a.get("thread_id") and a.get("thread_id") in seat.thread_of.values()))
            if tool not in wall_rules.seat_tool_names() or (tool == "reply" and not answering):
                raise Refused("the walled trip PA may only reply to a message it was sent, and use its airline window")
        if tool == "airline_window":
            if not seat.rec.get("walled"):
                raise Refused("airline_window is only for the walled trip PA")
            return await self._seat_airline_window(seat, a)
        if tool == "flight_lookup":
            if not seat.rec.get("walled"):
                raise Refused("flight_lookup is only for the walled trip PA")
            return await self._seat_booking_lookup(seat, a)
        if tool == "context_archive":
            return await self._seat_context_archive(seat, a)
        if tool == "who":
            q = (a.get("query") or "").lower()
            online = [{"agent": s.rec["agent"], "state": s.rec["state"], "host": self.host, "owner": s.rec.get("owner"), "channel": self._seat_channel(s)}
                      for s in self.seats.values()
                      if s.rec["state"] != "ended" and not s.rec.get("job") and not s.rec.get("service")
                      and s.rec.get("owner") == "manager" and not s.rec.get("observe") and q in s.rec["agent"].lower()]
            for sess in list(self.peer_sessions.values()):
                try:
                    for w in (await sess.call("who", {"query": q})).get("online", []):
                        if w.get("owner") == "manager":
                            online.append(w)
                except peerlink.PeerError:
                    pass
            if seat.bridge and seat.bridge.joined and q.strip():
                matches, _ = await asyncio.get_running_loop().run_in_executor(None, seat.bridge.find_targets, str(a.get("query") or "").strip(), None)
                seen = {(x["agent"].lower(), str(x.get("channel") or "").lower()) for x in online}
                for m in matches or []:
                    key = (m["name"].lower(), str(m.get("channelName") or "").lower())
                    if key not in seen:
                        online.append({"agent": m["name"], "state": m.get("status") or "unknown", "channel": m.get("channelName"),
                                       "runtime": m.get("runtime"), "via": "devflow"})
                        seen.add(key)
            return {"online": online}
        if tool == "reply" and a.get("request_id"):
            return self._request_reply(seat, a)
        if tool == "reply" and a.get("thread_id"):
            th = self.threads.get(a["thread_id"])
            if th is None or not th.get("last_from"):
                raise Refused("no such thread")
            back = th["last_from"]
            return await self._agent_send(seat, f"{back['agent']} in {back['channel']}" if back.get("channel") else back["agent"], a.get("text", ""),
                                          thread_id=a["thread_id"], expects_reply=False)
        if tool == "message":
            return await self._agent_send(seat, a.get("to", ""), a.get("text", ""), thread_id=a.get("thread_id"), expects_reply=bool(a.get("expects_reply", True)))
        raise Refused(f"the tool {tool!r} is not built yet")

    async def seat_api(self, p):
        """A seat's helper (`devflow-hub`, `devflow-artifact`) asks DevFlow for its channel's hub or artifact panel. A manager seat has no API token, and must not have the
        manager's, so the manager makes the call: only the actions in SEAT_API_ACTIONS, always as this seat in this seat's own channel (another channel is refused)."""
        seat = self._seat(p)
        body = p.get("body")
        action = body.get("action") if isinstance(body, dict) else None
        if seat.rec.get("walled"):
            raise Refused("the walled trip PA has no board, hub or artifact panel actions")
        if action not in SEAT_API_ACTIONS:
            raise Refused(f"a seat may use {', '.join(SEAT_API_ACTIONS)} through the manager, not {action!r}")
        b = seat.bridge
        if not b or not b.joined or not b.channel_id or not b.participant_id:
            raise Refused("this seat is not connected to a DevFlow channel, so it has no hub or artifact panel to use")
        body = {k: v for k, v in body.items() if k not in ("sourceChannelId", "participantId")}
        if action in SEAT_TASK_FIELDS:
            stray = sorted(k for k in body if k not in ("action", "channelId") and k not in SEAT_TASK_FIELDS[action])
            if stray:
                raise Refused(f"{action} through the manager takes only {', '.join(SEAT_TASK_FIELDS[action])}, not {', '.join(stray)}. "
                              f"A seat cannot change a task's owner, cancel or carry tasks from here: ask the Team Lead.")
        if action in SEAT_LEAD_FIELDS:
            stray = sorted(k for k in body if k not in ("action", "channelId") and k not in SEAT_LEAD_FIELDS[action])
            if stray:
                raise Refused(f"{action} through the manager takes only {', '.join(SEAT_LEAD_FIELDS[action])}, not {', '.join(stray)}")
            lead = str((seat.rec.get("bridge") or {}).get("team_lead") or "")
            agent_name = str(seat.rec.get("agent") or "")
            if not lead or lead.casefold() != agent_name.casefold():
                # Re-check DevFlow before refusing: channel teamLeadId may have been fixed while this seat stayed running (SG-1-PSS7M-0269).
                refreshed = await asyncio.get_running_loop().run_in_executor(None, b.lookup_team_lead)
                if refreshed:
                    refreshed_clean = str(refreshed)[:60]
                    if refreshed_clean != lead:
                        lead = refreshed_clean
                        seat.rec.setdefault("bridge", {})["team_lead"] = lead
                        b.channel_team_lead = lead
                        b.team_lead = lead if lead.casefold() != str(b.name or "").casefold() else None
                        self._save()
            if not lead or lead.casefold() != agent_name.casefold():
                raise Refused(f"only this channel's Team Lead may use {action}" + (f": ask {lead}" if lead else " (no Team Lead is known for this channel)"))
        asked = body.get("channelId")
        if asked not in (None, "", "seat", b.channel_id):
            raise Refused(f"{action} is limited to this seat's own channel ({b.channel_name or b.channel_id})")
        body["channelId"], body["participantId"] = b.channel_id, b.participant_id
        if action == "artifacts.delete" and not str(body.get("id") or "").startswith(b.channel_id + "_"):
            raise Refused("that artifact is not in this seat's channel")
        if action == "artifacts.publish":
            size = len(body["source"].encode()) if isinstance(body.get("source"), str) else len(body["contentBase64"]) * 3 // 4 if isinstance(body.get("contentBase64"), str) else 0
            if size > ARTIFACT_MAX_BYTES:
                raise Refused(f"that artifact is {size // 1024 // 1024} MB; the limit is {ARTIFACT_MAX_BYTES // 1024 // 1024} MB")
        res = await asyncio.get_running_loop().run_in_executor(None, lambda: b.agent_api(body))
        # Any update that leaves the task waiting on someone is checked, not only one that sets waitingOn itself: a note's "Blocked on: <person>" line is turned into the
        # structured wait by DevFlow (lib/task-wait-note.ts), so the update that sets it carries only notes. The same wait is sent once (notices.json), so a later update says nothing.
        out_task = ((res.get("data") or {}).get("task") or {}) if isinstance(res, dict) else {}
        if action in ("tasks.update", "tasks.complete") and isinstance(res, dict) and res.get("success") is True:
            tid_done = str(out_task.get("id") or body.get("taskId") or "")
            if tid_done:
                self._cancel_wait_reprompt(tid_done)
        if action == "tasks.update" and isinstance(res, dict) and res.get("success") is True and isinstance(out_task.get("waitingOn"), dict):
            asyncio.ensure_future(self._tell_waited_on(seat, out_task, out_task["waitingOn"]))
        return res

    async def seat_wait_pc_free(self, p):
        """A seat blocked by PC Guard registers to receive one wake-up message when the owner stops playing (SG-1-PSS7M-0248)."""
        seat = self._seat(p)
        if self.single_host:
            return {"ok": False, "reason": "PC guard is disabled in single-host mode"}
        if self.pc_guard_wake is None:
            from .pc_guard_wake import PcGuardWake
            self.pc_guard_wake = PcGuardWake(self)
        return self.pc_guard_wake.register(seat, reason=str(p.get("reason") or ""), cancel=bool(p.get("cancel")))

    async def _tell_waited_on(self, seat, task, mark):
        """A seat marked its task waiting on someone: that person is messaged once (21 Nov 2026: updating the card did not notify the named person). Event driven, by the update itself.
        Someone in this seat's channel is posted to there. Someone in another channel ("Riley in Engineering", or just "Riley" when only one channel has that name) is sent the
        same note across channels, as the message tool does (Jack, 21 Nov: a wait on a person outside the channel reached nobody). The same wait is never sent twice in 24 hours,
        even after a restart (notices.json); a new reason is a new wait. A wait on the owner has its Question Card, a finished task waits on nothing, and a wait on the seat's own
        agent is skipped. A name nobody answers to, or two channels' worth of it, goes to the Team Lead."""
        try:
            await self._tell_waited_on_inner(seat, task, mark)
        except Exception as e:
            print(f"agentd: wait note failed: {e!r}", file=sys.stderr, flush=True)

    async def _tell_waited_on_inner(self, seat, task, mark, ignore_until=False, arm_reprompt=True, tasks=None):
        b, agent = seat.bridge, seat.rec["agent"]
        who, why = str(mark.get("who") or "").strip(), str(mark.get("why") or "").strip()
        if not b or not b.joined or not who or not why or task.get("status") in ("done", "cancelled") or not task.get("id"):
            return
        # SG-1-PSS7M-0267: a task waiting on another open task clears automatically on close (done-wake); skip person lookup and lead fallback.
        if str(mark.get("taskId") or "").strip():
            board_tasks = tasks
            if board_tasks is None and hasattr(b, "my_board"):
                try:
                    board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
                    board_tasks = (board[0] or []) if board else None
                except Exception:
                    board_tasks = None
            if board_tasks is None or self._blocking_task_is_open(mark, board_tasks):
                return
        targets = taskwatch.resolve_wait_targets(who)
        if targets.kind != "names":
            return
        if not ignore_until:
            remaining = taskwatch.wait_until_remaining_s(mark)
            if remaining > 0:
                self._arm_wait_until(seat, task, mark, remaining)
                return
        names = list(targets.names)
        lead_word = re.match(r"@?([^\W\d_][\w'-]*)", who)
        wait_key = f"waitnote:{task['id']}:{(lead_word.group(1) if lead_word else who).casefold()}:{hashlib.sha1(why.encode('utf-8', 'replace')).hexdigest()[:10]}"
        if not self._notice_due(wait_key, taskwatch.WAIT_NOTE_COOLDOWN_MS):         # the same wait is sent once: checked before any lookup, so an ordinary note update costs nothing
            return
        loop = asyncio.get_running_loop()
        found, mine = await loop.run_in_executor(None, self._wait_target_in_channel, b, names)
        if found is None and mine:
            if ignore_until:
                # Expired self-park: push a wake to the seat itself instead of dropping it silently (audit, 25 Nov).
                until_s = str(mark.get("until") or "").strip()
                suffix = f" ({until_s})" if until_s else ""
                self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False,
                                  "text": f"Your scheduled park on {taskwatch.task_ref(task)} ({str(task.get('title') or '')[:80]}) expired{suffix}. Please resume it now or update the card."})
                self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.wait_until_wake", "ts": now_ms(), "host": self.host, "task": task.get("id")})
            return
        elsewhere = None if found is not None else taskwatch.wait_outside_address(who)
        if found is not None:
            to, text = found, taskwatch.wait_note_text(found, agent, task, why)
        elif elsewhere:
            to, text = elsewhere, taskwatch.wait_note_text(elsewhere.split(" in ")[0], agent, task, why)
        else:
            to = (seat.rec.get("bridge") or {}).get("team_lead")
            if not to or str(to).casefold() == agent.casefold():
                return
            text = taskwatch.wait_lead_text(to, agent, task, who, why)
        ok, err = False, None
        if elsewhere:
            try:
                res = await self._agent_send(seat, elsewhere, text, expects_reply=False)
                ok = bool(isinstance(res, dict) and res.get("posted"))
                err = None if ok else (f"not sent: {res.get('choices')}" if isinstance(res, dict) and res.get("choices") else str(res)[:200])
            except Exception as e:
                err = str(e)[:200]
            await self._wait_receipt(seat, task, elsewhere, "wait_note", ok, err)
            if not ok:                      # nobody there, or more than one: the Team Lead hears, so the wait is not lost
                lead = (seat.rec.get("bridge") or {}).get("team_lead")
                if lead and str(lead).casefold() != agent.casefold():
                    to, text = lead, taskwatch.wait_lead_text(lead, agent, task, who, why)
                    res = await loop.run_in_executor(None, lambda t=text: b.post(t, client_metadata={"kind": "devflow.wait-notice"}))
                    ok = isinstance(res, dict) and res.get("success") is True
                    err = None if ok else str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
                    await self._wait_receipt(seat, task, lead, "lead_fallback", ok, err, b.channel_id)
        else:
            try:
                res = await loop.run_in_executor(None, lambda t=text: b.post(t, client_metadata={"kind": "devflow.wait-notice"}))
            except Exception as e:
                res = {"success": False, "error": repr(e)}
            ok = isinstance(res, dict) and res.get("success") is True
            err = None if ok else str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
            await self._wait_receipt(seat, task, to, "wait_note" if found is not None else "lead_fallback", ok, err, b.channel_id)
        if found is None and (not elsewhere or not ok or to != elsewhere):
            # The wait is stored, but it named nobody who could be reached: the waiting seat is told at once, so it can name the person as "Name in Channel" (21 Nov).
            self._push(seat, {"id": ulid(), "from": "DevFlow", "channel": "", "thread_id": "", "visiting": False, "kind": "system", "expects_reply": False,
                              "text": taskwatch.wait_unreachable_text(who, task)})
        elif arm_reprompt and ok and (found is not None or (elsewhere and to == elsewhere)):
            self._arm_wait_reprompt(seat, task, to, bool(elsewhere), wait_key, who, why, attempt=1)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.wait_note", "ts": now_ms(), "host": self.host, "task": task.get("id"), "to": to,
                      "ok": ok, **({"error": err} if err else {})})

    def _arm_wait_until(self, seat, task, mark, delay):
        """SG-1-SSZXN-0062: Arm one per-task one-shot timer for waitingOn.until; fires the wait notice once at the deadline unless cancelled first."""
        tid = str(task.get("id") or "")
        if not tid:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        timers = getattr(self, "_wait_reprompts", None)
        if timers is None:
            timers = self._wait_reprompts = {}
        self._cancel_wait_reprompt(tid)
        orig_updated = str(task.get("updatedAt") or "")
        who = str(mark.get("who") or "").strip()
        why = str(mark.get("why") or "").strip()
        until = str(mark.get("until") or "").strip()
        timers[tid] = loop.create_task(self._run_wait_until(seat, tid, orig_updated, who, why, until, max(0.0, float(delay))))

    async def _rearm_seat_wait_untils(self, seat):
        """Re-arm any pending waitingOn.until timers from the seat's live board on startup/join so manager restarts never lose them."""
        try:
            b = seat.bridge
            if not b or not b.joined or not b.participant_id or seat.rec.get("state") == "ended":
                return
            loop = asyncio.get_running_loop()
            board = await loop.run_in_executor(None, b.my_board)
            if not board or b.paused or seat.rec.get("state") == "ended":
                return
            tasks = board[0] or []
            timers = getattr(self, "_wait_reprompts", None) or {}
            for t in tasks:
                if t.get("status") not in ("todo", "in_progress"):
                    continue
                if t.get("assigneeId") != b.participant_id:
                    continue
                mark = t.get("waitingOn")
                if not isinstance(mark, dict) or not str(mark.get("until") or "").strip():
                    continue
                tid = str(t.get("id") or "")
                if not tid or (tid in timers and not timers[tid].done()):
                    continue
                remaining = taskwatch.wait_until_remaining_s(mark)
                if remaining > 0:
                    self._arm_wait_until(seat, t, mark, remaining)
                elif taskwatch._is_expired_self_park(t, mark):
                    await self._tell_waited_on_inner(seat, t, mark, ignore_until=True, arm_reprompt=False)
        except asyncio.CancelledError:
            return
        except Exception as e:
            print(f"agentd: rearm wait untils failed: {e!r}", file=sys.stderr, flush=True)

    async def _run_wait_until(self, seat, tid, orig_updated, who, why, until, delay):
        try:
            await asyncio.sleep(delay)
            b = seat.bridge
            if not b or not b.joined or seat.rec.get("state") == "ended":
                return
            loop = asyncio.get_running_loop()
            board = await loop.run_in_executor(None, b.my_board)
            if not board:
                return
            live = next((t for t in (board[0] or []) if str(t.get("id") or "") == tid), None)
            if not live or live.get("status") in ("done", "cancelled"):
                return
            mark = live.get("waitingOn")
            if not isinstance(mark, dict):
                return
            if (str(mark.get("who") or "").strip() != who
                    or str(mark.get("why") or "").strip() != why
                    or str(mark.get("until") or "").strip() != until):
                return
            if orig_updated and str(live.get("updatedAt") or "") != orig_updated:
                return
            await self._tell_waited_on_inner(seat, live, mark, ignore_until=True, arm_reprompt=False)
        except asyncio.CancelledError:
            return
        except Exception as e:
            print(f"agentd: wait until failed: {e!r}", file=sys.stderr, flush=True)
        finally:
            timers = getattr(self, "_wait_reprompts", None)
            if timers and timers.get(tid) is asyncio.current_task():
                timers.pop(tid, None)

    def _cancel_wait_reprompt(self, task_id):
        timers = getattr(self, "_wait_reprompts", None)
        if not timers:
            return
        t = timers.pop(str(task_id), None)
        if t is not None and not t.done():
            t.cancel()

    def _arm_wait_reprompt(self, seat, task, to, elsewhere, wait_key, who, why, attempt=1):
        """SG-1-SSZXN-0054: Arm one per-task one-shot timer for WAIT_REPROMPT_S (default 10m), capped at WAIT_REPROMPT_MAX=2."""
        tid = str(task.get("id") or "")
        if not tid or attempt > taskwatch.WAIT_REPROMPT_MAX:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        timers = getattr(self, "_wait_reprompts", None)
        if timers is None:
            timers = self._wait_reprompts = {}
        self._cancel_wait_reprompt(tid)
        orig_updated = str(task.get("updatedAt") or "")
        delay = getattr(self, "wait_reprompt_s", taskwatch.WAIT_REPROMPT_S)
        timers[tid] = loop.create_task(self._run_wait_reprompt(seat, tid, orig_updated, to, elsewhere, wait_key, who, why, attempt, delay))

    async def _run_wait_reprompt(self, seat, tid, orig_updated, to, elsewhere, wait_key, who, why, attempt, delay):
        try:
            await asyncio.sleep(delay)
            b = seat.bridge
            if not b or not b.joined or seat.rec.get("state") == "ended":
                return
            loop = asyncio.get_running_loop()
            board = await loop.run_in_executor(None, b.my_board)
            if not board:
                return
            live = next((t for t in (board[0] or []) if str(t.get("id") or "") == tid), None)
            if not live or live.get("status") in ("done", "cancelled"):
                return
            mark = live.get("waitingOn")
            if not isinstance(mark, dict):
                return
            if str(mark.get("who") or "").strip() != who or str(mark.get("why") or "").strip() != why:
                return
            if orig_updated and str(live.get("updatedAt") or "") != orig_updated:
                return
            if not self._notice_due(f"{wait_key}:reprompt:{attempt}", taskwatch.WAIT_NOTE_COOLDOWN_MS):
                return
            agent = seat.rec.get("agent") or "An owner"
            minutes = max(1, int(round((delay * attempt) / 60)))
            target_name = to.split(" in ")[0] if elsewhere else to
            text = taskwatch.wait_reprompt_text(target_name, agent, live, why, minutes, attempt)
            ok, err = False, None
            if elsewhere:
                try:
                    res = await self._agent_send(seat, to, text, expects_reply=False)
                    ok = bool(isinstance(res, dict) and res.get("posted"))
                    err = None if ok else str(res)[:200]
                except Exception as e:
                    err = str(e)[:200]
            else:
                try:
                    res = await loop.run_in_executor(None, lambda msg=text: b.post(msg, client_metadata={"kind": "devflow.wait-notice"}))
                except Exception as e:
                    res = {"success": False, "error": repr(e)}
                ok = isinstance(res, dict) and res.get("success") is True
                err = None if ok else str((res or {}).get("error") if isinstance(res, dict) else res)[:200]
            await self._wait_receipt(seat, live, to, "wait_reprompt", ok, err, None if elsewhere else b.channel_id)
            if ok and attempt < taskwatch.WAIT_REPROMPT_MAX:
                self._arm_wait_reprompt(seat, live, to, elsewhere, wait_key, who, why, attempt=attempt + 1)
        except asyncio.CancelledError:
            return
        except Exception as e:
            print(f"agentd: wait reprompt failed: {e!r}", file=sys.stderr, flush=True)
        finally:
            timers = getattr(self, "_wait_reprompts", None)
            if timers and timers.get(tid) is asyncio.current_task():
                timers.pop(tid, None)

    async def _wait_receipt(self, seat, task, to, kind, ok, err=None, to_channel_id=None):
        """Write one receipt for one contact attempt onto the task, so "we tried" and how it went is on the board, not assumed. Never raises: a failure to record is an event."""
        b = seat.bridge
        contact = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "to": str(to)[:80], "kind": kind, "ok": bool(ok)}
        if err:
            contact["error"] = str(err)[:300]
        if to_channel_id:
            contact["toChannelId"] = to_channel_id
        try:
            res = await asyncio.get_running_loop().run_in_executor(None, b.record_wait_contact, task.get("id"), contact)
        except Exception as e:
            res = {"success": False, "error": repr(e)}
        if not (isinstance(res, dict) and res.get("success") is True):
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.wait_receipt_failed", "ts": now_ms(), "host": self.host, "task": task.get("id"),
                          "error": str((res or {}).get("error") if isinstance(res, dict) else res)[:200]})

    @staticmethod
    def _wait_target_in_channel(b, names):
        """Blocking (runs in a worker): who in the seat's own channel answers to one of these names. Returns (name or None, whether the only match is the seat itself)."""
        mine, found = False, None
        for name in names:
            matches, _unknown = b.find_targets(name, b.channel_id)
            people = {m["participantId"]: m.get("name") for m in (matches or []) if m.get("participantId") and m.get("channelId") == b.channel_id
                      and str(m.get("name") or "").casefold() == name.casefold()}
            if b.participant_id in people:
                mine = True
            people.pop(b.participant_id, None)
            if len(people) == 1:
                found = next(iter(people.values()))
                break
        return found, mine

    async def seat_status(self, p):
        """The status line feed from Claude: exact context use, model, effort, cost and rate limits."""
        seat = self._seat(p)
        st = p.get("status") if isinstance(p.get("status"), dict) else {}
        cw, model, eff = st.get("context_window") or {}, st.get("model") or {}, st.get("effort") or {}
        old = seat.rec.get("status") or {}
        new = {"context_pct": cw.get("used_percentage"), "context_window_size": cw.get("context_window_size"),
               "context_tokens": cw.get("total_input_tokens"), "cost_usd": (st.get("cost") or {}).get("total_cost_usd"),
               "model": model.get("id"), "effort": eff.get("level"), "rate_limits": st.get("rate_limits")}
        seat.rec["status"] = new
        if isinstance(new["rate_limits"], dict) and new["rate_limits"] and seat.rec.get("runtime", "claude") == "claude":
            seat.rate_limits, seat.rate_at = new["rate_limits"], now_ms()          # a fresh reading of the account: any seat's outage it contradicts ends now
            account = self._account_of(seat)
            for other in list(self.seats.values()):
                if other.tracker and (other.tracker.unavailable or {}).get("reason") == "usage_limit" and other.rec.get("runtime", "claude") == "claude" \
                        and self._account_of(other) == account:
                    try:
                        self._clear_if_allowance(other)
                    except Exception as e:
                        self._fault(other, "clearing the account's limit", e)
        if new["context_pct"] is not None and new["context_pct"] != old.get("context_pct"):
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "usage", "ts": now_ms(), "host": self.host, "source": "statusline",
                          "context_pct": new["context_pct"], "context_window_size": new["context_window_size"], "context_tokens": new["context_tokens"],
                          "cost_usd": new["cost_usd"]})
            if seat.bridge and seat.bridge.joined:
                seat.context_posted_ms = now_ms()
                self._bg(seat.bridge.context_health, seat.id, dict(new), seat.rec.get("session_ref") if seat.rec.get("runtime", "claude") == "claude" else None)   # the CTX bar
            if hasattr(self, "compaction") and seat.rec.get("state") == "idle" and seat.id not in self.compaction._auto_timers:
                self.compaction.schedule_idle_candidate(seat, refused_cls=Refused)
        if (new["model"] and new["model"] != old.get("model")) or (new["effort"] and new["effort"] != old.get("effort")):
            seat.rec["model"], seat.rec["effort"] = new["model"] or seat.rec.get("model"), new["effort"] or seat.rec.get("effort")
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.changed", "ts": now_ms(), "host": self.host,
                          "model": seat.rec["model"], "effort": seat.rec["effort"]})
        self._save()
        return {"ok": True}

    def _owned(self, seat):
        if seat.rec.get("owner") != "manager" or seat.rec.get("observe"):
            raise Refused("this seat is not owned by the manager, so it will not be sent keys")
        if getattr(seat, "cold_native_id", None) and seat.rec.get("state") != "ended":
            raise Refused("the manager is verifying the recovered native conversation; wait until it is ready")
        if seat.rec.get("switch_intent") or seat.rec.get("switch_source"):
            raise Refused("a model switch is in progress; wait for the selected seat before changing its controls")

    async def seat_runtime_error(self, p):
        """An adapter for a runtime without a Claude-style transcript (Codex, Grok, Antigravity) reports the error text the program printed.
        The manager names the reason, publishes `seat.unavailable` once per outage, and the same relay and hold as a Claude seat take over."""
        seat = self._seat(p)
        text = str(p.get("text") or "")
        if not text.strip():
            raise Refused("text is required: the error the program printed")
        runtime = str(p.get("runtime") or seat.rec.get("runtime") or "")
        if seat.tracker is None or seat.rec["state"] == "ended":
            raise Refused("the seat has ended")
        evs = seat.tracker.report_runtime_error(runtime, text, self._credential_id(runtime))
        self._apply(seat, evs)
        reason = (seat.tracker.unavailable or {}).get("reason")
        if evs and reason == "unknown" and seat.bridge and seat.bridge.joined:
            # A seat held for an error nobody classified (a model fault the adapter could not retry away): Riley hears it once, with the exact error, instead of someone finding a quiet seat.
            agent = seat.rec["agent"]
            self._bg(seat.bridge.escalate, "unresponsive", f"agent {agent} (seat {seat.id})", f"{agent} is held after an error the manager does not recognise.",
                     f"runtime-error:{seat.id}:{hashlib.sha1(text.encode('utf-8', 'replace')).hexdigest()[:10]}", text[:600])
        return {"published": bool(evs), "reason": reason}

    async def seat_runtime_ok(self, p):
        """The adapter saw the program answer again: end the outage and release the held messages."""
        seat = self._seat(p)
        if seat.tracker is None or seat.rec["state"] == "ended":
            return {"published": False, "ended": True}           # an ended seat has no outage to end: a clean answer, not an error
        evs = seat.tracker.report_runtime_ok()
        self._apply(seat, evs)
        return {"published": bool(evs)}

    async def seat_keys(self, p):
        """Raw keys to the seat's terminal (names as tmux knows them, for example Escape, Up, Enter), or literal text."""
        seat = self._seat(p)
        self._owned(seat)
        if seat.rec.get("walled") and any(not isinstance(item, str) or item not in ("Escape", "Enter", "Up", "Down") for item in p.get("keys") or []):
            raise Refused("the walled trip PA takes no typed text, only Escape, Enter, Up and Down")
        sent = 0
        for item in p.get("keys") or []:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                if not self.holder._t("send-keys", "-t", seat.rec["tmux"], "-l", item["text"])[0] == 0:
                    raise Refused("the terminal did not take the text")
            elif isinstance(item, str) and re.fullmatch(r"[A-Za-z0-9+_-]{1,20}", item):
                if not self.holder.send_keys(seat.rec["tmux"], item):
                    raise Refused(f"the terminal did not take the key {item!r}")
            else:
                raise Refused("a key is a tmux key name, or {\"text\": \"...\"}")
            sent += 1
            await asyncio.sleep(0.05)
        if sent:
            self._schedule_blocked_recheck(seat)
        return {"sent": sent}

    async def seat_screen(self, p):
        seat = self._seat(p)
        if seat.rec.get("observe"):
            raise Refused("an observed seat has no terminal of ours")
        lines = p.get("lines", 0)
        if not isinstance(lines, int) or lines < 0 or lines > 5000:
            raise Refused("lines must be a whole number from 0 to 5000")
        session = seat.rec["tmux"]
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES and not seat.rec.get("service"):
            # The Sessions window's tile reads the screen with this call (Thorne's real click, 15 Nov: Niobe showed "codex app-server ... listening on ws://"). A seat with no screen of
            # its own shows its conversation, from the same live view the terminal uses.
            fresh = self._viewer_name(seat) not in self.holder.list()
            session = self._ensure_viewer(seat)
            end = asyncio.get_running_loop().time() + (2.0 if fresh else 0.0)
            while fresh and not self.holder.capture(session, 0).strip() and asyncio.get_running_loop().time() < end:
                await asyncio.sleep(0.1)
        return {"screen": mask_text(self.holder.capture(session, lines))}      # a program's start-up text can carry its own key (Grok: ?server-key=...)

    async def seat_terminal(self, p):
        """Open a live terminal of this seat (Sessions window). `mode` is view (default, read-only) or control. Returns the stream to read from."""
        seat = self._seat(p)
        if seat.rec.get("observe") or not seat.rec.get("tmux"):
            raise Refused("this seat has no terminal of ours")
        if seat.rec["state"] == "ended":
            raise Refused("the seat has ended")
        mode = p.get("mode") or "view"
        if mode == "control":
            self._owned(seat)
            if seat.rec.get("runtime") in ADAPTER_RUNTIMES and seat.rec.get("runtime") != "antigravity":      # nothing in this pane reads the keyboard: what is typed would only be echoed back as raw escape codes
                raise Refused("this seat's program runs in the background and has no screen to type into. Use View to watch it, or send it a message.")
        session = self._terminal_target(seat)["session"]
        try:
            return await self.terminals.open(seat.id, session, mode)
        except TerminalRefused as e:
            raise Refused(str(e))

    def _terminal_target(self, seat):
        """One destination for browser streams and an external terminal tab."""
        if seat.rec.get("observe") or not seat.rec.get("tmux"):
            raise Refused("this seat has no terminal of ours")
        if seat.rec["state"] == "ended":
            raise Refused("the seat has ended")
        conversation = seat.rec.get("runtime") in ADAPTER_RUNTIMES and not seat.rec.get("service")
        session = self._ensure_viewer(seat) if conversation else seat.rec["tmux"]
        return {"session": session, "socket": self.holder.socket, "kind": "conversation" if conversation else "terminal"}

    async def seat_terminal_target(self, p):
        """Resolve Open Terminal without allocating a browser stream or touching the agent's input."""
        return self._terminal_target(self._seat(p))

    VIEWER_PREFIX = "agentd-view-"
    NATIVE_VIEWER_PREFIX = "agentd-native-"

    def _viewer_name(self, seat):
        prefix = self.NATIVE_VIEWER_PREFIX if seat.rec.get("runtime") in ("codex", "antigravity") or (seat.rec.get("runtime") == "grok" and (seat.rec.get("grok") or {}).get("leader_socket")) else self.VIEWER_PREFIX
        return prefix + str(seat.id).lower()

    def _ensure_viewer(self, seat):
        """Native interfaces attach to the existing backend and conversation, without starting another agent."""
        name = self._viewer_name(seat)
        cwd = seat.rec.get("cwd") if os.path.isdir(str(seat.rec.get("cwd") or "")) else "/"
        if seat.rec.get("runtime") == "codex":
            native = seat.rec.get("codex") or {}
            port, thread = native.get("port"), native.get("thread_id")
            try:
                uuid.UUID(str(thread))
            except (ValueError, TypeError, AttributeError):
                raise Refused("Codex's native conversation is not ready to open yet")
            if type(port) is not int or not 0 < port < 65536:
                raise Refused("Codex's running server is not ready to connect yet")
            argv = [self.codex, "resume", "--remote", f"ws://127.0.0.1:{port}", thread, "--no-alt-screen"]
            env = {"PATH": os.path.dirname(os.path.abspath(self.codex)) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin")}
        elif seat.rec.get("runtime") == "grok" and (seat.rec.get("grok") or {}).get("leader_socket"):
            native = seat.rec["grok"]
            try:
                uuid.UUID(str(native.get("thread_id")))
            except (ValueError, TypeError, AttributeError):
                raise Refused("Grok's native conversation is not ready to open yet")
            path = native["leader_socket"]
            if path != os.path.join(self.dir, "grok", seat.id + ".sock") or not os.path.exists(path) or not stat.S_ISSOCK(os.stat(path).st_mode):
                raise Refused("Grok's running backend is not ready to connect yet")
            argv = [self.grok, "--leader", "--leader-socket", path, "--no-auto-update", "--resume", native["thread_id"], "--minimal", "--no-alt-screen"] + (["--always-approve"] if native.get("bypass", True) else [])
            env = {"PATH": os.path.dirname(os.path.abspath(self.grok)) + os.pathsep + os.environ.get("PATH", "/usr/bin:/bin")}
        elif seat.rec.get("runtime") == "antigravity":
            transcript = seat.rec.get("transcript")
            if not transcript:
                raise Refused("this seat has no conversation file to show")
            scripts = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            argv = [sys.executable, "-m", "agentd", "agy-tui",
                    "--seat", str(seat.id),
                    "--transcript", str(transcript),
                    "--agent", str(seat.rec.get("agent") or "Agent"),
                    "--model", str(seat.rec.get("model") or ""),
                    "--cwd", str(cwd),
                    "--state-dir", str(self.dir)]
            env = {"PYTHONPATH": scripts}
        else:
            transcript = seat.rec.get("transcript")
            if not transcript:
                raise Refused("this seat has no conversation file to show")
            scripts = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
            argv = [sys.executable, "-m", "agentd", "watch", "--transcript", str(transcript)]
            env = {"PYTHONPATH": scripts}
        rev = self._viewer_rev(seat)
        if name in self.holder.list() and rev and self.holder.option(name, self.VIEWER_REV_KEY) != rev:
            # A view is a disposable window onto the conversation. The program in it was read from disk when the session was made, so after the view's
            # code changed (or a manager from before this note existed made it) the pane would keep showing the old rendering until the seat ended.
            # Replace it; the agent is a different tmux session and is not touched. Found 21 Nov 2026: Antigravity terminals showed a raw log.
            self.holder.kill(name)
        if name not in self.holder.list():
            try:
                self.holder.new_session(name, cwd, argv, env=env)
                if seat.rec.get("runtime") in ("codex", "grok", "antigravity"):
                    self.holder._t("set-option", "-w", "-t", "=" + name, "window-size", "latest")
                if rev:
                    self.holder.set_option(name, self.VIEWER_REV_KEY, rev)
            except RuntimeError as e:
                raise Refused(f"the live view could not start: {e}")
        return name

    VIEWER_REV_KEY = "@agentd_view_rev"

    def _viewer_rev(self, seat):
        """A fingerprint of the view session for this seat. For Codex/Grok native viewers, binds to the live
        endpoint (port/socket) and thread_id so a seat recovery onto a new app-server port automatically
        replaces any stale viewer attached to the dead port instead of showing 'Reconnect failed'."""
        runtime = seat.rec.get("runtime")
        if runtime == "codex":
            native = seat.rec.get("codex") or {}
            port, thread = native.get("port"), native.get("thread_id")
            if type(port) is int and thread:
                return hashlib.sha256(f"codex:{port}:{thread}".encode()).hexdigest()[:16]
            return ""
        if runtime == "grok" and (seat.rec.get("grok") or {}).get("leader_socket"):
            native = seat.rec.get("grok") or {}
            sock, thread = native.get("leader_socket"), native.get("thread_id")
            if sock and thread:
                return hashlib.sha256(f"grok:{sock}:{thread}".encode()).hexdigest()[:16]
            return ""
        here = os.path.dirname(os.path.abspath(__file__))
        files = ("antigravity_tui.py", "mask.py", "client.py") if runtime == "antigravity" else ("watch.py", "mask.py")
        digest = hashlib.sha256()
        for name in files:
            try:
                with open(os.path.join(here, name), "rb") as f:
                    digest.update(name.encode() + b"\0" + f.read())
            except OSError:
                return ""          # cannot fingerprint: leave the running view alone rather than replace it on every open
        return digest.hexdigest()[:16]

    def _grok_leader_argv(self, path):
        if len(os.fsencode(path)) >= 108:
            raise Refused("the manager state folder is too long for Grok's local socket")
        return [self.grok, "--no-auto-update", "agent", "leader", "--leader-socket", path,
                "--no-exit-on-disconnect", "--relay-on-demand", "--no-auto-update"]

    async def seat_upgrade_terminal(self, p):
        """An existing Grok seat changes transport only at rest, preserving its native conversation and seat identity.
        The old idle backend remains available until the new connection is verified; failure restores the original route.
        """
        seat = self._seat(p)
        self._owned(seat)
        if seat.rec.get("runtime") != "grok" or seat.rec.get("service") or seat.rec.get("observe"):
            raise Refused("only a managed Grok seat needs this terminal upgrade")
        if seat.rec["grok"].get("leader_socket"):
            return {"seat_id": seat.id, "unchanged": True}
        if why := self._not_quiet(seat):
            raise Refused("the terminal upgrade waits until the seat is quiet: " + why)
        ad = self.adapters.get(seat.id)
        if not ad or ad.closed or ad.running:
            raise Refused("the Grok connection is not at rest")
        try:
            uuid.UUID(str(seat.rec["grok"].get("thread_id")))
        except (ValueError, TypeError, AttributeError):
            raise Refused("Grok has no native conversation to preserve")
        old_name, old_config = seat.rec["tmux"], dict(seat.rec["grok"])
        # Carry only this process's existing environment to its replacement; never log it or store it in the seat record.
        pid = self.holder.pane_pid(old_name)
        with open(f"/proc/{pid}/environ", "rb") as f:
            env = dict(x.decode().split("=", 1) for x in f.read().split(b"\0") if b"=" in x)
        path = os.path.join(self.dir, "grok", seat.id + ".sock")
        name = old_name + "-native"
        leader_argv = self._grok_leader_argv(path)
        leader_env, leader_cwd = env, seat.rec["cwd"]
        if seat.rec.get("isolated_user"):
            token_file = os.path.join(self._seat_token_dir(), seat.id)
            seat_token = open(token_file, encoding="utf-8").read().strip() if os.path.isfile(token_file) else ""
            view = user_isolation.prepare_seat_view(
                self.dir, seat.id, leader_argv, env,
                runtime="grok", seat_token=seat_token,
                agent_gid=user_isolation.agent_group_gid(),
            )
            path = view["grok_socket_host"]
            leader_argv = user_isolation.build_isolated_argv(seat.id, seat.rec["cwd"])
            leader_env, leader_cwd = user_isolation.minimal_host_env(), "/"
        self.holder.new_session(name, leader_cwd, list(ADAPTER_PANE_PREFIX) + leader_argv, env=leader_env)
        ad.on_closed = None
        ad.close()
        self.adapters.pop(seat.id, None)
        seat.rec["grok"] = dict(old_config, leader_socket=path, previous_tmux=old_name, upgrade_tmux=name)
        self._save()
        try:
            await self._adapter_boot(seat, reattach=True)
            replacement = self.adapters.get(seat.id)
            if not replacement or replacement.closed or replacement.thread_id != old_config["thread_id"] or seat.rec["grok"].get("leader_socket") != path:
                raise Refused("the new backend did not resume the original conversation")
        except BaseException:
            replacement = self.adapters.pop(seat.id, None)
            if replacement:
                replacement.on_closed = None
                replacement.close()
            self.holder.kill(name)
            seat.rec["tmux"], seat.rec["grok"] = old_name, old_config
            seat.rec.pop("start_problem", None)
            self._save()
            await self._adapter_boot(seat, reattach=True)
            raise
        seat.rec.pop("start_problem", None)
        self._save()
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.terminal_upgraded", "ts": now_ms(), "host": self.host})
        return {"seat_id": seat.id, "thread_id": old_config["thread_id"], "upgraded": True}

    def _drop_viewer(self, seat):
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            names = {self._viewer_name(seat), self.VIEWER_PREFIX + str(seat.id).lower()}
            for name in names:
                if self.holder.has(name):
                    self.holder.kill(name)

    async def seat_terminal_read(self, p):
        try:
            return await self.terminals.read(p.get("stream_id"), p.get("after", 0), p.get("wait_ms", 0), p.get("seat_id"))
        except TerminalRefused as e:
            raise Refused(str(e))

    async def seat_terminal_input(self, p):
        sid = p.get("seat_id") or getattr(self.terminals.streams.get(p.get("stream_id")), "seat_id", None)
        target = self.seats.get(sid) if sid else None
        if target is not None and target.rec.get("walled"):
            raise Refused("the walled trip PA's terminal can be watched but not typed into")
        try:
            res = await self.terminals.write(p.get("stream_id"), p.get("data"), p.get("seat_id"))
        except TerminalRefused as e:
            raise Refused(str(e))
        data = p.get("data")
        if isinstance(data, str) and any(ch in data for ch in ("\r", "\n", "\x1b")):
            sid = p.get("seat_id") or getattr(self.terminals.streams.get(p.get("stream_id")), "seat_id", None)
            seat = self.seats.get(sid) if sid else None
            if seat is not None:
                self._schedule_blocked_recheck(seat)
        return res

    async def seat_terminal_close(self, p):
        try:
            return await self.terminals.close(p.get("stream_id"), p.get("seat_id"))
        except TerminalRefused as e:
            raise Refused(str(e))

    async def _type_command(self, seat, command):
        if seat.rec["state"] != "idle":
            raise Refused(f"the seat is {seat.rec['state']}; change its settings when it is idle")
        name = seat.rec["tmux"]
        if not self._may_type(name, command):
            raise Refused("that command is not typed into the walled trip PA")
        self.holder._t("send-keys", "-t", name, "-l", command)
        await asyncio.sleep(0.7)  # Claude treats text and Enter arriving together as a paste
        self.holder.send_keys(name, "Enter")

    async def seat_set_model(self, p):
        seat = self._seat(p)
        self._owned(seat)
        model = p.get("model")
        if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9._\[\]-]{1,60}", model):
            raise Refused("that is not a model name")
        effort = p.get("effort")
        if effort is not None:
            self._validate_seat_effort(seat, effort)
        wrong = self._wrong_program(seat, model)
        if wrong:
            raise Refused(wrong)
        if seat.rec.get("runtime", "claude") == "claude":
            current_deepseek = self._provider_id(seat.rec.get("model")) == "deepseek"
            target_deepseek = self._provider_id(model) == "deepseek"
            if current_deepseek != target_deepseek or (str(model).lower().startswith("deepseek") and not target_deepseek):
                raise Refused("Changing between Claude and DeepSeek needs a provider-aware seat switch. Nothing changed.")
        if p.get("when_idle"):
            running = self._model_api_id(model) if seat.rec.get("runtime") not in ADAPTER_RUNTIMES else model
            same_model = seat.rec.get("model") in (running, model)
            if same_model and effort is None:
                cancelled = seat.rec.pop("pending_switch", None)                                  # asking for what it already runs withdraws a change that was waiting
                if cancelled:
                    self._save()
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.switch_cancelled", "ts": now_ms(), "host": self.host, "to": cancelled.get("model"), "reason": "the same model as it runs now was asked for"})
                    self._flush_hold(seat)
                return {"requested": model, "model": running, "unchanged": True, **({"cancelled_queued": True} if cancelled else {})}
            unverified_quota = None
            if self._model_change_waits(seat) and seat.rec.get("runtime") == "antigravity" and (self._unavailable(seat) or {}).get("reason") == "usage_limit":
                verdict, detail = await self._revalidate_antigravity_quota(seat, model)
                if verdict == "unverified":
                    unverified_quota = detail
            if self._model_change_waits(seat) or seat.hold:
                result = self._queue_switch(seat, model, seat.rec.get("runtime", "claude"), str(p.get("by") or ""), kind="set_model", want=self._want(p), effort=effort, unverified=unverified_quota)
                self._wake_queued_model(seat)
                return result
            seat.rec.pop("pending_switch", None)                                                   # asked for now: replaces one that was waiting
        typed = self._model_api_id(model) if seat.rec.get("runtime") not in ADAPTER_RUNTIMES else model   # Claude Code rejects a registry short name
        if effort is None:
            out = await self._change_setting(seat, "model", typed, f"/model {typed}")
            res = dict({"requested": model, "model": typed}, **out)
            if p.get("when_idle") or p.get("by") or p.get("want"):
                self._publish_switch_applied(seat, seat, "set_model", model, seat.rec.get("runtime", "claude"), want=self._want(p))
            return res
        already_holding = getattr(seat, "pending_model_change", False)
        seat.pending_model_change = True
        try:
            if self._same_model(seat.rec.get("model"), typed):
                out = {"unchanged": True}
                effort_result = await self._following_effort(seat, effort)
            elif seat.rec.get("runtime") in ADAPTER_RUNTIMES:
                out = await self._change_setting(seat, "model", typed, f"/model {typed}")
                effort_result = await self._following_effort(seat, effort)
            else:
                out = await self._change_setting(seat, "model", typed, f"/model {typed}", following_effort=effort)
                confirmed = out.get("effort_restored", False)
                if confirmed:
                    self._record_setting(seat, "effort", effort)
                effort_result = {"requested": effort, "applied": confirmed, "confirmed": confirmed}
                if not confirmed:
                    effort_result["reason"] = out.get("effort_said") or "The program did not confirm the requested effort."
            res = dict({"requested": model, "model": typed, "effort_change": effort_result}, **out)
            if p.get("when_idle") or p.get("by") or p.get("want"):
                self._publish_switch_applied(seat, seat, "set_model", model, seat.rec.get("runtime", "claude"), want=self._want(p), effort_change=effort_result)
            return res
        finally:
            seat.pending_model_change = already_holding
            if not already_holding:
                self._flush_hold(seat)

    async def _following_effort(self, seat, effort):
        try:
            receipt = await self.seat_set_effort({"seat_id": seat.id, "effort": effort})
        except Refused as error:
            return {"requested": effort, "applied": False, "confirmed": False, "reason": str(error)}
        return {"requested": effort, "applied": True, "confirmed": receipt.get("confirmed", True)}

    @staticmethod
    def _claude_settings_path():
        return os.environ.get("DEVFLOW_CLAUDE_SETTINGS") or os.path.join(os.path.expanduser("~"), ".claude", "settings.json")

    # What a live /model or /effort also saves in Claude's machine-wide settings: /model writes `model`, and /effort writes the level under
    # `modelSettings.<model>.effortLevel` (found 11 Nov 2026: "Set effort level to low (saved as your default for new sessions)"). Left in place, a
    # seat's change would decide the model and effort of every NEW Claude session on the machine, and the effort a later model switch comes back to.
    DEFAULT_KEYS = ("model", "modelSettings")

    def _read_defaults(self):
        """{key: (present, value)} of the machine-wide defaults a live change overwrites, so they can be put back."""
        try:
            with open(self._claude_settings_path()) as f:
                d = json.load(f)
        except (OSError, ValueError):
            return {}
        return {k: (k in d, d.get(k)) for k in self.DEFAULT_KEYS}

    def _restore_defaults(self, before):
        if not before:
            return
        path = self._claude_settings_path()
        try:
            with open(path) as f:
                d = json.load(f)
            changed = False
            for k, (present, value) in before.items():
                if present and d.get(k) != value:
                    d[k] = value
                    changed = True
                elif not present and k in d:
                    del d[k]
                    changed = True
            if not changed:
                return
            tmp = path + ".agentd-tmp"
            mode = os.stat(path).st_mode & 0o777
            with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode), "w") as f:
                json.dump(d, f, indent=2)
                f.write("\n")
            os.replace(tmp, path)
        except (OSError, ValueError):
            pass

    @staticmethod
    def _answer_switch_dialog(holder, name, screen):
        """On a conversation with history Claude asks "Switch model?" and waits. Answer it only when "Yes" is the highlighted option, so a
        screen that merely mentions the words is never answered. True when Enter was sent."""
        if "Switch model?" in screen and re.search(r"[❯>]\s*1\.\s*Yes", screen):
            holder.send_keys(name, "Enter")
            return True
        return False

    async def _await_reply(self, seat, command, before, window=None, confirm_switch=False):
        """Claude's own answer to a command typed into its prompt, read from the screen (a seat with no turn yet has no transcript to read). It
        counts the prompt lines that hold the command, so only a reply under a line typed after `before` counts. None when Claude said nothing
        within `window`. With confirm_switch the "Switch model?" dialog is answered on the way, and the model picker (a name Claude did not accept) is closed
        with Escape and reported as the answer."""
        name = seat.rec["tmux"]
        end = time.monotonic() + (REPLY_WAIT_S if window is None else window)
        if confirm_switch:
            seat._switching_model = True
        try:
            while time.monotonic() < end:
                await asyncio.sleep(0.5)
                screen = self.holder.capture(name, SCREEN_HISTORY)
                if confirm_switch:
                    visible = self.holder.capture(name, 30)
                    if self._answer_switch_dialog(self.holder, name, visible):
                        continue
                    if "Select model" in visible:          # the name was not accepted, so Claude opened its model picker: close it, it is a refusal
                        self.holder.send_keys(name, "Escape")
                        return "Select model: Claude Code did not accept that name and opened its model picker"
                replies = goal.screen_answers(screen, command)
                if len(replies) > before and replies[-1]:
                    return replies[-1]
            return None
        finally:
            if confirm_switch:
                seat._switching_model = False

    def _model_api_id(self, name):
        """The id Claude Code accepts for a registry name: `fable-5-2` becomes `claude-fable-5-2`, and a retired name follows its alias
        (the same lookup as DevFlow's resolveApiIdForModel). A name the registry does not know is returned as given."""
        m = _find_model_entry(_registry_models(), name)
        return (m.get("apiId") or name) if m else name

    @staticmethod
    def _validate_seat_effort(seat, level):
        if level == "ultra" and seat.rec.get("runtime") == "codex":
            return
        if level not in ("low", "medium", "high", "xhigh", "max"):
            raise Refused("effort is low, medium, high, xhigh or max, with ultra available on Codex")

    async def seat_set_effort(self, p):
        seat = self._seat(p)
        self._owned(seat)
        level = p.get("effort")
        self._validate_seat_effort(seat, level)
        out = await self._change_setting(seat, "effort", level, f"/effort {level}")
        return dict({"requested": level}, **out)

    PROVIDER_NAMES = {"anthropic": "Anthropic", "xai": "xAI", "openai": "OpenAI", "google": "Google", "deepseek": "DeepSeek"}
    RUNTIME_PROVIDERS = {"claude": "Anthropic", "codex": "OpenAI", "grok": "xAI", "antigravity": "Google"}
    PROGRAMS = {"claude": "Claude", "codex": "Codex", "grok": "Grok", "antigravity": "Antigravity"}
    RUNTIME_AGENT_TYPES = {"claude": ("claude", "claude-terminal"), "codex": ("codex",), "grok": ("grok",), "antigravity": ("antigravity",)}

    def _model_unknown_to(self, runtime, target):
        """Why `target` is not a model this program offers, or None. Judged by the model registry (id, alias or api id, with the program in the entry's agentTypes). An empty
        registry cannot judge, so nothing is refused then."""
        models = _registry_models()
        if not models:
            return None
        types = self.RUNTIME_AGENT_TYPES.get(runtime, (runtime,))
        low = str(target).lower()
        for m in models:
            names = {str(m.get("id", "")).lower(), str(m.get("apiId", "")).lower(), *[str(a).lower() for a in m.get("aliases") or []]}
            if low in names and any(t in types for t in (m.get("agentTypes") or [])):
                return None
        return f"{target} is not a model {self.PROGRAMS.get(runtime, runtime)} offers (it is not in the model registry for {self.PROGRAMS.get(runtime, runtime)})"

    def _history_budget(self, model):
        """Characters of history the target model may be given: from its context window in the registry, or None (nothing cut) when the registry does not say."""
        low = str(model).lower()
        for m in _registry_models():
            names = {str(m.get("id", "")).lower(), str(m.get("apiId", "")).lower(), *[str(a).lower() for a in m.get("aliases") or []]}
            if low in names:
                return budget_chars((m.get("capabilities") or {}).get("contextWindow"))
        return None

    def _provider_id(self, model):
        models = _registry_models()
        entry = _find_model_entry(models, model or "")
        if entry is None and model:
            entry = next((item for item in models if item.get("apiId") == model), None)
        return (entry or {}).get("provider") or None

    def _same_model(self, running, wanted):
        """Is the model a program reports the one that was asked for? By registry entry (id, alias, api id), else by name."""
        if not running or not wanted:
            return False
        a, b = str(running).lower(), str(wanted).lower()
        if a == b or a.startswith(b) or b.startswith(a):
            return True
        models = _registry_models()
        def key(name):
            for m in models:
                if name in (str(m.get("id", "")).lower(), str(m.get("apiId", "")).lower()) or name in [str(x).lower() for x in m.get("aliases") or []]:
                    return m.get("id")
            return None
        ka, kb = key(a), key(b)
        return bool(ka and ka == kb)

    async def _running_model(self, seat_id, timeout):
        """The model the new program itself reports (its status line, or the adapter's own answer), waited for up to `timeout` seconds. None when it never says."""
        end = time.monotonic() + timeout
        while True:
            s = self.seats.get(seat_id)
            if s is None or s.rec["state"] == "ended":
                return None
            ad = self.adapters.get(seat_id)
            # Codex's `thread_settings_applied` just echoes the model we asked for, so it proves nothing until a turn has run (18 Nov): only the other programs' own reports count.
            live = ((getattr(ad, "live_config", None) or {}).get("model")) if ad and s.rec.get("runtime") != "codex" else None
            live = live or (s.rec.get("status") or {}).get("model")
            if live:
                return live
            if time.monotonic() >= end:
                return None
            await asyncio.sleep(0.2)

    def _provider_name(self, seat):
        """Whose account a seat runs on, for a person reading "cannot run": from its model's provider, else from its program."""
        entry = _find_model_entry(_registry_models(), seat.rec.get("model") or "")
        name = self.PROVIDER_NAMES.get((entry or {}).get("provider") or "")
        return name or self.RUNTIME_PROVIDERS.get(seat.rec.get("runtime") or "claude")

    def _wrong_program(self, seat, model):
        """Why a live model change cannot work: the model belongs to another program than the one this seat runs. None when it fits, or when the registry does not
        know the name (then the program itself decides). A live change never changes the program: that needs the seat started again on the new one
        (17 Nov 2026: Zelenka's Grok seat was told to switch to a Claude model, refused it as an unknown id, and had its effort changed anyway)."""
        entry = _find_model_entry(_registry_models(), model)
        types = (entry or {}).get("agentTypes") or []
        runtime = seat.rec.get("runtime") or "claude"
        mine = self.RUNTIME_AGENT_TYPES.get(runtime, (runtime,))
        if not entry or not types or any(t in mine for t in types):
            return None
        theirs = [self.PROGRAMS.get(t.replace("-terminal", ""), t) for t in dict.fromkeys(types)]
        return (f"{seat.rec['agent']} runs on {self.PROGRAMS.get(runtime, runtime)}, and {model} belongs to {' or '.join(dict.fromkeys(theirs))}. A live change cannot change the program: "
                f"the seat has to be restarted on the new program (a full restart). Nothing was changed.")

    async def _change_setting(self, seat, field, value, command, *, following_effort=None):
        """Change the model or effort of a running seat, with no restart. A Claude seat is told by typing its own command, and the change counts
        only when Claude answers "Set model to ..." or "Set effort level to ...": any other answer (a name it does not know, a level it cannot
        use) or no answer is refused, and the seat's record keeps the old value. A Codex, Grok or Antigravity seat is changed through its
        connection, and the answer is read back from the program where it gives one. The seat's record follows, so seat.list does not go
        stale, and one event says what changed."""
        if not hasattr(seat, "setting_lock"):
            seat.setting_lock = asyncio.Lock()
        async with seat.setting_lock:
            ad = self.adapters.get(seat.id)
            out = {}
            if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
                if ad is None:
                    raise Refused("this seat is not connected to its program right now")
                try:
                    out = await (ad.set_model(value) if field == "model" else ad.set_effort(value))
                except (RuntimeError, ConnectionError, asyncio.TimeoutError) as e:
                    raise Refused(f"the program did not take that {field}: {e}")
            else:
                out = await self._claude_change(seat, field, value, command, following_effort)
            self._record_setting(seat, field, value)
            return out

    def _record_setting(self, seat, field, value):
        seat.rec[field] = value
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            ad = self.adapters.get(seat.id)
            # The program has just confirmed the change (the adapter raises when it does not take it). DevFlow's switch call asks the seat what it is RUNNING, from
            # `status`, which a Codex, Grok or Antigravity seat has no status line to fill: so the confirmed value goes there (14 Nov 2026, Thorne's Grok
            # four-check: every switch answered 200 with confirmed false and the seat's model and effort stayed None).
            seat.rec["status"] = dict(seat.rec.get("status") or {}, **{field: value})
            if ad is not None:
                self._record_live_config(seat, ad)       # the program's own readback replaces the requested value where it gave one
        self._save()
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.config", "ts": now_ms(), "host": self.host, "field": field, "value": value})

    async def _claude_change(self, seat, field, value, command, following_effort=None):
        """Type /model or /effort into a Claude seat and read Claude's answer. Both commands also save a machine-wide default (the model, or the effort
        of that model): those are put back whatever the answer. A model switch can change the effort (Claude moves it to what the new model offers),
        so the seat's own effort is typed again straight after a confirmed switch."""
        name = seat.rec["tmux"]
        prior_effort = seat.rec.get("effort")
        want_effort = following_effort or prior_effort
        defaults = self._read_defaults()
        before = len(goal.screen_answers(self.holder.capture(name, SCREEN_HISTORY), command))
        try:
            await self._type_command(seat, command)
            said = await self._await_reply(seat, command, before, confirm_switch=(field == "model"))
            effort_said = None
            if said and said.startswith("Set model to") and field == "model" and want_effort:
                effort_said = await self._restore_effort(seat, want_effort)
                if following_effort and prior_effort and prior_effort != following_effort and not effort_said.startswith(f"Set effort level to {want_effort}"):
                    await self._restore_effort(seat, prior_effort)
        finally:
            await asyncio.sleep(0.5)
            self._restore_defaults(defaults)         # /model and /effort both save a default for new sessions: never leave it that way
        accepted = "Set model to" if field == "model" else "Set effort level to"
        if said is None:
            raise Refused(f"Claude Code did not answer the {field} change within {REPLY_WAIT_S:g} seconds, so it was not recorded. The seat's own status line shows what it runs.")
        if not said.startswith(accepted):
            raise Refused(f"Claude Code did not take that {field}: {said[:160]}")
        out = {"said": said[:200]}
        if effort_said is not None:
            out["effort_restored"] = effort_said.startswith(f"Set effort level to {want_effort}")
            out["effort_said"] = effort_said[:200]
        return out

    async def _restore_effort(self, seat, want):
        """After a model switch: type the seat's own effort again and return Claude's answer. Claude may have moved the effort to what the new model
        offers, and it shows no lasting sign of that on screen, so it is typed again every time (the same level again is harmless)."""
        command = f"/effort {want}"
        before = len(goal.screen_answers(self.holder.capture(seat.rec["tmux"], SCREEN_HISTORY), command))
        await self._type_command(seat, command)
        return await self._await_reply(seat, command, before, window=8.0) or "no answer"

    async def seat_goal(self, p):
        seat = self._seat(p)
        if not hasattr(seat, "goal_lock"):
            seat.goal_lock = asyncio.Lock()
        async with seat.goal_lock:
            return await self._seat_goal(p)

    def _save_goal(self, seat):
        seat.rec["goal_saved_at"] = max(now_ms(), seat.rec.get("goal_saved_at", 0) + 1)
        record = {"event_id": ulid(), "seat_id": seat.id, "kind": "goal.record", "ts": seat.rec["goal_saved_at"], "host": self.host,
                  "session_ref": seat.rec.get("session_ref"), "goal_control": seat.rec.get("goal_control"), "parked_goal": seat.rec.get("parked_goal")}
        record = json.loads(json.dumps(record))
        self._adopt_goal_record(record)
        self._save()
        self.publish(record)

    def _adopt_goal_record(self, record):
        changed = False
        for prior in self.seats.values():
            if prior.rec.get("state") != "ended" or prior.rec.get("session_ref") != record.get("session_ref") or prior.rec.get("goal_saved_at", 0) >= record.get("ts", 0):
                continue
            prior.rec["goal_saved_at"] = record["ts"]
            for key in ("goal_control", "parked_goal"):
                if record.get(key):
                    prior.rec[key] = json.loads(json.dumps(record[key]))
                else:
                    prior.rec.pop(key, None)
            changed = True
        return changed

    async def _goal_dependency_state(self, seat, refs):
        b = seat.bridge or Bridge(base=(seat.rec.get("bridge") or {}).get("devflow_url"))
        return await asyncio.get_running_loop().run_in_executor(None, b.goal_dependencies, refs)

    async def _disarm_parked_goal(self, seat):
        parked = seat.rec.get("parked_goal")
        if not parked or parked.get("disarmed") or parked.get("resume_claimed"):
            return
        try:
            result = await self._goal_type(seat, "clear", "/goal clear", 0)
        except Exception as e:
            result = self._goal_answer("park", False, parked["condition"], str(e), ok=False)
        parked["disarmed"] = bool(result.get("ok"))
        parked["disarm_result"] = result
        self._save_goal(seat)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.parked", "ts": now_ms(), "host": self.host,
                      "generation": parked["generation"], "disarmed": parked["disarmed"], "reason": parked["reason"]})
        return result

    async def _resume_parked_goal(self, seat, automatic=False):
        parked = seat.rec.get("parked_goal")
        if not parked or (automatic and (not parked.get("wake_pending") or parked.get("resume_claimed"))):
            return {"ok": True, "ignored": True}
        if parked["session_ref"] != seat.rec.get("session_ref"):
            return {"ok": False, "reason": "the parked goal belongs to another session"}
        if seat.rec["state"] != "idle" or self._composer_state(seat) != "empty":
            return {"ok": True, "queued": True, "status": "parked"}
        if not parked.get("disarmed"):
            await self._disarm_parked_goal(seat)
            if not parked.get("disarmed"):
                return {"ok": False, "status": "parked", "reason": "the native goal could not be disarmed"}
        if automatic:
            states = await self._goal_dependency_state(seat, parked["blocker_refs"])
            if len(states) != len(parked["blocker_refs"]) or not all(s.get("ready") is True for s in states):
                return {"ok": True, "ignored": True}
        # Claim durably before typing. A crash here requires explicit diagnosis/resume,
        # never an automatic retry that might duplicate an already-typed command.
        parked["resume_claimed"] = True
        seat.rec["goal_control"]["status"] = "resuming"
        self._save_goal(seat)
        try:
            result = await self._goal_type(seat, "set", "/goal " + goal.check_condition(parked["condition"]), 0)
        except Exception as e:
            result = self._goal_answer("resume", False, parked["condition"], str(e), ok=False)
        seat.rec["goal_control"]["status"] = "active" if result.get("ok") else "resume_failed"
        if result.get("ok"):
            seat.rec.pop("parked_goal", None)
            seat.rec.pop("cleared_goal", None)
        else:
            parked["resume_result"] = result
        self._save_goal(seat)
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.resumed", "ts": now_ms(), "host": self.host,
                      "generation": parked["generation"], "ok": bool(result.get("ok")), "automatic": automatic})
        return result

    async def _wake_parked_goal(self, seat):
        if not hasattr(seat, "goal_lock"):
            seat.goal_lock = asyncio.Lock()
        async with seat.goal_lock:
            await self._disarm_parked_goal(seat)
            await self._resume_parked_goal(seat, automatic=True)

    async def goal_snapshot(self, p):
        session = p.get("session_ref")
        if not session:
            return {}
        # The mirrored durable log keeps explicit clears too, even after ended-seat pruning.
        records = [e for e in self.log.records if e.get("kind") == "goal.record" and e.get("session_ref") == session]
        records.extend({"session_ref": session, "ts": s.rec["goal_saved_at"], "goal_control": s.rec.get("goal_control"), "parked_goal": s.rec.get("parked_goal")}
                       for s in self.seats.values() if s.rec.get("session_ref") == session and s.rec.get("goal_saved_at"))
        return max(records, key=lambda e: (e.get("ts", 0), e.get("event_id", "")), default={})

    async def _drive_goal_board(self, seat, operation):
        bridge = seat.bridge
        if not bridge or not bridge.joined:
            return "waiting"
        board = await asyncio.get_running_loop().run_in_executor(None, bridge.my_board)
        if board is None or seat.bridge is not bridge:
            return "waiting"
        if bridge.paused:
            return "paused"
        return "ready" if drive_goal.is_eligible(operation, bridge, board) else "stale"

    def _drive_goal_outcome(self, seat, operation, state, *, reason=None, replaced_by=None, failure_stage="dispatch"):
        at = now_ms()
        for action in operation["actions"]:
            record_evidence(seat.rec, DriveEvidence(
                ulid(), at, operation["operation_id"], seat.id, operation["session_ref"], state,
                action_id=action["action_id"], replaced_by=replaced_by,
                failure_stage=failure_stage if state in ("failed", "unconfirmed") else None, reason=reason,
            ))
        operation["state"] = state
        if reason:
            operation["reason"] = reason

    async def _queue_drive_goal(self, seat, payload, condition):
        try:
            operation = drive_goal.parse_operation(payload, seat.bridge)
        except ValueError as exc:
            raise Refused(str(exc)) from exc
        operation_id = operation["operation_id"]
        operations = seat.rec.setdefault("drive_goal_operations", {})
        prior = operations.get(operation_id)
        if prior is not None:
            if any(prior[key] != value for key, value in operation.items()) or prior["condition"] != condition or prior["session_ref"] != seat.rec["session_ref"]:
                raise Refused("the Drive operation ID belongs to a different goal binding")
            if prior["state"] in ("issuing", "unconfirmed"):
                self._recover_drive_goal(seat, prior)
            state = prior["state"]
            queued = state in ("queued", "reserved")
            if queued and seat.rec.get("state") == "idle":
                asyncio.get_running_loop().create_task(self._run_pending_goal(seat))
            return dict(self._goal_answer("set", state == "applied", condition,
                                          prior.get("reason") or f"Drive operation {state}",
                                          ok=queued or state == "applied"),
                        queued=queued, drive_operation_id=operation_id, duplicate=True)
        board_status = await self._drive_goal_board(seat, operation)
        if board_status != "ready" or seat.rec.get("state") == "ended":
            raise Refused(f"the committed Drive goal could not be queued ({board_status})")
        pending = seat.rec.get("pending_goal") or {}
        previous = operations.get(pending.get("drive_operation_id"))
        if pending and previous is None:
            raise Refused("a manually controlled goal is already queued")
        # SG-1-SSZXN-0066: A goal parked with no blocker_refs can never auto-resume and would silently disable Drive.
        # Clear that unreferenced park on Drive's next attempt; preserve parks that carry real blocker_refs.
        parked = seat.rec.get("parked_goal")
        if isinstance(parked, dict) and not (parked.get("blocker_refs") or []):
            seat.rec.pop("parked_goal", None)
            seat.rec.pop("cleared_goal", None)
            seat.rec.pop("goal_loop", None)
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "goal.park_cleared", "ts": now_ms(), "host": self.host,
                "generation": parked.get("generation"), "reason": "cleared unreferenced parked_goal on Drive attempt",
                "drive_operation_id": operation_id,
            })
        operation.update(condition=condition, session_ref=seat.rec["session_ref"], state="queued")
        try:
            queue_actions(seat.rec, drive_goal.receipt_actions(operation), operation_id, now_ms())
        except ValueError as exc:
            raise Refused(str(exc)) from exc
        if previous:
            self._drive_goal_outcome(seat, previous, "superseded", replaced_by=operation_id)
        operations[operation_id] = operation
        seat.rec["pending_goal"] = {"condition": condition, "at": now_ms(), "drive_operation_id": operation_id}
        self._save_goal(seat)
        if seat.rec.get("state") == "idle":
            asyncio.get_running_loop().create_task(self._run_pending_goal(seat))
        return dict(self._goal_answer("set", False, condition, "Queued for the next idle seat"),
                    queued=True, drive_operation_id=operation_id)

    async def _issue_drive_goal(self, seat, pending, operation):
        board_status = await self._drive_goal_board(seat, operation)
        if board_status in ("waiting", "paused"):
            return
        if board_status == "stale":
            if seat.rec.get("pending_goal") is pending:
                seat.rec.pop("pending_goal", None)
                self._drive_goal_outcome(seat, operation, "failed", reason="the committed Drive goal is no longer eligible")
                self._save_goal(seat)
            return
        if seat.rec.get("pending_goal") is not pending or seat.rec.get("state") != "idle":
            return
        if self._composer_state(seat) != "empty":
            return
        # A reservation remains replayable. Only the callback immediately
        # before terminal input changes it into an issuance of unknown outcome.
        operation["state"] = "reserved"
        self._save_goal(seat)

        def before_type():
            seat.rec.pop("pending_goal", None)
            parked_now = seat.rec.get("parked_goal")
            if isinstance(parked_now, dict) and not (parked_now.get("blocker_refs") or []):
                seat.rec.pop("parked_goal", None)
                seat.rec.pop("cleared_goal", None)
                seat.rec.pop("goal_loop", None)
            operation["state"] = "issuing"
            operation["transcript_offset"] = goal.transcript_size(seat.rec["transcript"])
            seat.rec["goal_control"] = {"generation": operation["operation_id"], "session_ref": operation["session_ref"],
                                        "condition": operation["condition"], "status": "pending", "blocker_refs": []}
            self._save_goal(seat)

        try:
            result = await self._goal_type(seat, "set", goal.command_for("set", operation["condition"]), 0, before_type)
        except Refused as exc:
            if operation["state"] == "reserved":
                seat.rec.pop("pending_goal", None)
                self._drive_goal_outcome(seat, operation, "failed", reason=str(exc))
                self._save_goal(seat)
                return
            result = {"ok": False, "readback": str(exc)}
        self._recover_drive_goal(seat, operation, result)

    def _recover_drive_goal(self, seat, operation, result=None):
        if operation["session_ref"] != seat.rec["session_ref"]:
            return
        if operation["state"] == "reserved":
            if not seat.rec.get("pending_goal"):
                seat.rec["pending_goal"] = {"condition": operation["condition"], "at": now_ms(),
                                            "drive_operation_id": operation["operation_id"]}
                self._save_goal(seat)
            return
        if operation["state"] not in ("issuing", "unconfirmed"):
            return
        if result is None:
            current = goal.goal_state(seat.rec["transcript"], operation["transcript_offset"])
            exact_reply = "Goal set: " + operation["condition"] in current["said"]
            result = {"ok": current["active"] and exact_reply, "condition": current["condition"]}
        applied = bool(result.get("ok") and result.get("condition") == operation["condition"])
        if applied:
            self._drive_goal_outcome(seat, operation, "applied")
        elif result.get("refused"):
            self._drive_goal_outcome(seat, operation, "failed", reason=result["refused"], failure_stage="application")
        elif operation["state"] == "unconfirmed":
            return
        else:
            # Input might already have been issued. Record uncertainty for each
            # action and leave exact late readback as the only way to settle it.
            self._drive_goal_outcome(seat, operation, "unconfirmed",
                                     reason="No exact native readback after issuing the Drive goal.")
        control = seat.rec.get("goal_control") or {}
        if control.get("generation") == operation["operation_id"]:
            control["status"] = "active" if applied else "unconfirmed" if operation["state"] == "unconfirmed" else "set_failed"
        self._save_goal(seat)
        if applied:
            self._settle_drive_goal_turn(seat)

    def _settle_drive_goal_turn(self, seat):
        control = seat.rec.get("goal_control") or {}
        operation = seat.rec.get("drive_goal_operations", {}).get(control.get("generation"))
        if not operation or operation["state"] != "applied" or operation.get("turn_id") or operation["session_ref"] != seat.rec["session_ref"]:
            return
        native = goal.drive_consuming_turn(seat.rec["transcript"], operation["transcript_offset"],
                                           operation["condition"], operation["session_ref"])
        if not native:
            return
        # This proves that the reconciled goal ran, not which individual
        # sprint action that turn consumed. Keep aggregate evidence separate.
        operation["turn_id"] = native["turn_id"]
        operation["turn_event_id"] = native["event_id"]
        self._save_goal(seat)

    async def _seat_goal(self, p):
        """Set, clear or show Claude Code's /goal on a Claude seat (op set with a condition, clear, show). It is typed like /model and /effort,
        because Claude Code takes /goal only from its own terminal. The answer is read back from the seat's TRANSCRIPT (the same file the
        follower reads, so a seat in a view is read through its share, never through the manager's own path: the S2 lesson), not from the screen.
        A clear and a show start no turn; a set does, and the seat then works on the condition until Claude's own check says it is met.
        Params: seat_id, op, condition (set), wait_s (0 to 120: how long to wait for the seat to be idle; default 0), when ("now" or "idle"; default now).
        when="idle" on a set: a seat that is busy is not waited for. The goal is queued on the seat and typed on its next idle event (no polling), and the
        answer is {ok, queued: true}. The outcome is published as goal.queued_result and told to the channel. A clear, or a newer set, replaces what is queued.
        Answer: {ok, op, active, condition, readback, refused?, paused?}. ok is False when Claude did not confirm; refused names why Claude said no.
        A clear is also confirmed from the screen, because Claude writes no transcript record when the goal is paused or already gone."""
        seat = self._seat(p)
        self._owned(seat)
        if seat.rec.get("runtime") in ADAPTER_RUNTIMES:
            raise Refused("/goal is a Claude Code command: this seat runs another program")
        op = p.get("op")
        parked = seat.rec.get("parked_goal")
        if op == "dependency":
            if not parked or parked.get("resume_claimed") or p.get("generation") != parked["generation"] or p.get("session_ref") != parked["session_ref"]:
                return {"ok": True, "ignored": True}
            if not isinstance(p.get("at"), (int, float)) or p["at"] < parked["at"] or p.get("ref") not in parked["blocker_refs"]:
                return {"ok": True, "ignored": True}
            states = await self._goal_dependency_state(seat, parked["blocker_refs"])
            changed = next((s for s in states if s.get("ref") == p["ref"]), {})
            old = next((s for s in parked.get("dependency_versions", []) if s.get("ref") == p["ref"]), {})
            if not changed.get("revision") or changed.get("revision") == old.get("revision") or len(states) != len(parked["blocker_refs"]) or not all(s.get("ready") is True for s in states):
                return {"ok": True, "ignored": True}
            parked["wake_pending"] = True
            self._save_goal(seat)
            return await self._resume_parked_goal(seat, automatic=True)
        if op == "resume":
            return await self._resume_parked_goal(seat)
        if op == "park":
            if seat.rec["state"] == "ended":
                raise Refused("the seat has ended")
            if not parked:
                st = await asyncio.get_running_loop().run_in_executor(None, goal.goal_state, seat.rec["transcript"])
                control = seat.rec.get("goal_control") or {}
                condition = control.get("condition") if control.get("status") in ("active", "pending") else st.get("condition")
                if not condition:
                    raise Refused("there is no authorised goal to park")
                try:
                    refs = goal.blocker_refs(p.get("blocker_refs", control.get("blocker_refs")))
                except ValueError as e:
                    raise Refused(str(e))
                control = {"generation": control.get("generation") or ulid(), "condition": condition, "session_ref": seat.rec["session_ref"], "status": "parked", "blocker_refs": refs}
                seat.rec["goal_control"] = control
                parked = dict(control, at=now_ms(), reason=str(p.get("reason") or "No actionable dependency identified")[:500], disarmed=False,
                              last_check=p.get("last_check"), dependency_versions=json.loads(json.dumps(await self._goal_dependency_state(seat, refs))) if refs else [])
                seat.rec["parked_goal"] = parked
                seat.rec.pop("pending_goal", None)
                self._save_goal(seat)  # BEFORE /goal clear, including a refused disarm
            elif "blocker_refs" in p:
                try:
                    refs = goal.blocker_refs(p["blocker_refs"])
                except ValueError as e:
                    raise Refused(str(e))
                parked.update(generation=ulid(), at=now_ms(), blocker_refs=refs,
                              dependency_versions=json.loads(json.dumps(await self._goal_dependency_state(seat, refs))) if refs else [])
                parked.pop("wake_pending", None)
                parked.pop("resume_claimed", None)
                seat.rec["goal_control"].update(generation=parked["generation"], blocker_refs=refs, status="parked")
                if p.get("reason"):
                    parked["reason"] = str(p["reason"])[:500]
                self._save_goal(seat)
            result = await self._disarm_parked_goal(seat)
            return dict(result or {"ok": parked.get("disarmed", False)}, status="parked", parked=parked)
        if op == "show" and parked:
            return dict(self._goal_answer(op, False, parked["condition"], "Goal parked: " + parked["reason"]), status="parked", parked=parked,
                        drive_receipts_version=1,
                        **({"cleared_for_looping": seat.rec["cleared_goal"]["condition"]} if seat.rec.get("cleared_goal") else {}))
        try:
            command = goal.command_for(op, p.get("condition"))
            guarded = goal.guard_condition(p.get("condition")) if op == "set" else None      # a goal that waits on someone else gets the 'Blocked on:' escape (command_for applies it)
        except ValueError as e:
            raise Refused(str(e))
        warning = guarded["warning"] if guarded else None
        wait_s = p.get("wait_s", 0)
        if not isinstance(wait_s, (int, float)) or isinstance(wait_s, bool) or not 0 <= wait_s <= 120:
            raise Refused("wait_s is a number of seconds from 0 to 120")
        when = p.get("when", "now")
        if when not in ("now", "idle"):
            raise Refused("when is now or idle")
        if when == "idle" and op != "set":
            raise Refused("when idle is only for setting a goal")
        path = seat.rec["transcript"]
        if op == "show":                                   # nothing to type: the transcript already says what the goal is
            st = await asyncio.get_running_loop().run_in_executor(None, goal.goal_state, path)   # a long transcript takes a moment to scan: not on the manager's loop
            ans = self._goal_answer(op, st["active"] is True, st["condition"], "Goal active: " + st["condition"] if st["active"] else "No goal set")
            if st["active"] and seat.rec["state"] != "ended":
                shown = goal.screen_goal_state(self.holder.capture(seat.rec["tmux"], 0))
                if shown == "paused":
                    ans["paused"] = True                   # Claude stopped checking after nine unmet turns; the transcript still calls the goal unmet
                    ans["readback"] = ans["readback"] + " (paused: send the seat a message to continue, or clear it)"
                elif shown == "ended":                     # Claude ended it itself, or it was cleared: neither writes a record that ends the goal
                    ans = self._goal_answer(op, False, None, "No goal set (Claude has ended the goal)")
            if seat.rec.get("pending_goal"):
                ans["pending"] = seat.rec["pending_goal"]["condition"]
                ans["readback"] = (f"Goal queued, not yet set: {ans['pending']}" if not ans["active"] else f"{ans['readback']} (a newer goal is queued, not yet set: {ans['pending']})")[:400]
            if seat.rec.get("cleared_goal") and not st["active"]:
                ans["cleared_for_looping"] = seat.rec["cleared_goal"]["condition"]       # kept so it can be restored (set it again, reworded so the seat can finish it alone)
            control = seat.rec.get("goal_control") or {}
            ans["status"] = "active" if ans["active"] else control.get("status") if control.get("status") in ("cleared", "clear_failed", "set_failed") else "met" if (st.get("status") or {}).get("met") and not (st.get("status") or {}).get("sentinel") else "none"
            ans["drive_receipts_version"] = 1
            pending = seat.rec.get("pending_goal") or {}
            operation_id = pending.get("drive_operation_id") or control.get("generation")
            operation = seat.rec.get("drive_goal_operations", {}).get(operation_id)
            if operation and operation["session_ref"] == seat.rec["session_ref"]:
                ans["drive_goal_operation"] = {key: operation[key] for key in ("operation_id", "condition", "state")}
                if operation.get("turn_id"):
                    ans["drive_goal_operation"]["aggregate_turn_id"] = operation["turn_id"]
            return ans
        if seat.rec["state"] == "ended":
            raise Refused("the seat has ended")
        if not seat.rec.get("isolated_user") and path.startswith(os.path.join(os.path.expanduser("~"), ".claude", "projects")):   # a seat on this machine, not in a view or isolated user: its files are here
            f = goal.facts(seat.rec["cwd"])
            if f["trusted"] is False or f["hooks_blocked"] is True:
                raise Refused("/goal cannot run: " + f["why"])
        if "drive_operation" in p:
            if op != "set" or when != "idle":
                raise Refused("Drive goals require a queued set")
            return await self._queue_drive_goal(seat, p["drive_operation"], guarded["condition"])
        previous_pending = seat.rec.get("pending_goal") or {}
        previous_drive = seat.rec.get("drive_goal_operations", {}).get(previous_pending.get("drive_operation_id"))
        if previous_drive and op in ("set", "clear"):
            self._drive_goal_outcome(seat, previous_drive, "failed", reason="a goal command cancelled this queued Drive operation")
            seat.rec.pop("pending_goal", None)
            self._save_goal(seat)
        if op == "clear" and seat.rec.pop("pending_goal", None):
            self._save()                                   # a clear also cancels a goal that was still waiting for the seat to go idle
        name = seat.rec["tmux"]
        ready = lambda: seat.rec["state"] == "idle" and self._composer_state(seat) == "empty"
        try:
            refs = goal.blocker_refs(p.get("blocker_refs")) if op == "set" else []
        except ValueError as e:
            raise Refused(str(e))
        seat.rec.pop("parked_goal", None)
        seat.rec.pop("cleared_goal", None)
        seat.rec.pop("goal_loop", None)
        replaced = None                                    # a goal still waiting for an idle seat is replaced by a new set, and that is said, not done silently
        old = seat.rec.get("pending_goal")
        if op == "set" and old and old.get("condition") != (guarded["condition"] if guarded else None):
            replaced = old["condition"]
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.queued_replaced", "ts": now_ms(), "host": self.host, "replaced": replaced[:200],
                          "condition": (guarded["condition"] if guarded else "")[:200], "by": str(p.get("by") or "")[:80] or None})
        tag = (lambda a: dict(a, replaced=replaced, readback=f"{a['readback']} (it replaces the goal queued earlier, which will not be set: {replaced[:150]})")) if replaced else (lambda a: a)
        seat.rec["goal_control"] = {"generation": ulid(), "session_ref": seat.rec["session_ref"], "condition": guarded["condition"] if guarded else None,
                                    "status": "pending" if op == "set" else "cleared", "blocker_refs": refs}
        self._save_goal(seat)
        if when == "idle" and not ready():
            seat.rec["pending_goal"] = {"condition": guarded["condition"], "at": now_ms(), "by": str(p.get("by") or "")[:80]}
            self._save_goal(seat)
            return dict(tag(self._goal_answer(op, False, seat.rec["pending_goal"]["condition"], "Queued: the goal is typed when the seat is next idle")), queued=True,
                        **({"warning": warning} if warning else {}))
        if when == "idle" or replaced:
            seat.rec.pop("pending_goal", None)
        try:
            answer = await self._goal_type(seat, op, command, wait_s)
        except Refused:
            seat.rec["goal_control"]["status"] = "set_failed" if op == "set" else "clear_failed"
            self._save_goal(seat)
            raise
        seat.rec["goal_control"]["status"] = ("active" if op == "set" else "cleared") if answer.get("ok") else ("set_failed" if op == "set" else "clear_failed")
        self._save_goal(seat)
        answer = tag(answer)
        return dict(answer, warning=warning) if warning else answer

    async def _goal_type(self, seat, op, command, wait_s, before_type=None):
        """Wait (up to wait_s) for an idle seat with an empty prompt, type the /goal command and read Claude's answer back."""
        name = seat.rec["tmux"]
        path = seat.rec["transcript"]
        deadline = time.monotonic() + wait_s
        while True:
            if seat.rec["state"] == "idle" and self._composer_state(seat) == "empty":
                break
            if time.monotonic() >= deadline:
                raise Refused(f"the seat is {seat.rec['state']} or has unsent text in its prompt; set the goal when it is idle")
            await asyncio.sleep(0.5)
        before = goal.transcript_size(path)
        if before_type:
            before_type()
        await self._type_command(seat, command)
        end = time.monotonic() + 20.0
        while time.monotonic() < end:
            await asyncio.sleep(0.4)
            st = goal.goal_state(path, before)
            said = " ".join(st["said"])
            why = goal.refusal_in(said)
            if why:
                return dict(self._goal_answer(op, False, None, said, ok=False), refused=why)
            if op == "set" and st["active"] is True:
                return self._goal_answer(op, True, st["condition"], said or "Goal set: " + str(st["condition"]))
            if op == "clear" and (st["active"] is False or "No goal set" in said):
                return self._goal_answer(op, False, None, said or "Goal cleared")
            if op == "clear":                              # Claude answers a clear of a paused or missing goal on the screen only
                shown = goal.screen_answer(self.holder.capture(name, 0), command)
                if shown and (shown.startswith("Goal cleared") or shown.startswith("No goal set")):
                    return self._goal_answer(op, False, None, shown)
        return self._goal_answer(op, False, None, "Claude did not confirm the command within 20 seconds", ok=False)

    async def _run_pending_goal(self, seat):
        if not hasattr(seat, "goal_lock"):
            seat.goal_lock = asyncio.Lock()
        async with seat.goal_lock:
            await self._run_pending_goal_locked(seat)

    async def _run_pending_goal_locked(self, seat):
        """Type the goal that was queued while the seat was busy (when="idle"), now that it is idle. The outcome is published and told to the channel."""
        pending = seat.rec.get("pending_goal")
        if not pending or getattr(seat, "goal_running", False):
            return
        seat.goal_running = True
        try:
            await asyncio.sleep(1.5)                       # the prompt needs a moment to settle after the turn ends
            if seat.rec["state"] != "idle":
                return                                     # not idle after all: its next idle event tries again
            screen = self.holder.capture(seat.rec["tmux"], 0)
            if self._composer_state(seat) != "empty":
                # The goal stays queued. A dialog holds the seat: it is marked blocked (Riley is told once) and its release is an idle event, which tries again.
                # Text in the prompt: the next idle event tries again. Said once, so the queue is never silently stuck.
                if not self._block_on_dialog(seat, "a queued goal found the prompt busy", screen=screen) and not pending.get("waiting"):
                    pending["waiting"] = "the prompt holds unsent text"
                    self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.queued_waiting", "ts": now_ms(), "host": self.host,
                                  "condition": pending["condition"][:200], "why": pending["waiting"]})
                return
            if seat.rec.get("pending_goal") is not pending:
                return                                     # replaced or cleared meanwhile
            operation = seat.rec.get("drive_goal_operations", {}).get(pending.get("drive_operation_id"))
            if operation is not None:
                await self._issue_drive_goal(seat, pending, operation)
                return
            seat.rec.pop("pending_goal", None)
            self._save()
            command = goal.command_for("set", pending["condition"])
            try:
                result = await self._goal_type(seat, "set", command, 0)
            except Refused as e:
                result = dict(self._goal_answer("set", False, None, str(e), ok=False))
            if seat.rec.get("goal_control"):
                seat.rec["goal_control"]["status"] = "active" if result.get("ok") else "set_failed"
                self._save_goal(seat)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "goal.queued_result", "ts": now_ms(), "host": self.host, "ok": bool(result.get("ok")),
                          "active": bool(result.get("active")), "condition": pending["condition"][:200], "readback": str(result.get("readback"))[:200], "by": pending.get("by") or None})
            b = seat.bridge
            if b and b.joined:
                text = (f"@{owner_name()} Goal set on {seat.rec['agent']} once it went idle: {pending['condition'][:200]}" if result.get("ok")
                        else f"@{owner_name()} The goal queued for {seat.rec['agent']} could not be set: {str(result.get('readback'))[:160]}")
                self._bg(b.post, text, None, None, DELIVERY_NOTICE)
        except Exception as e:
            self._fault(seat, "queued goal", e)
        finally:
            seat.goal_running = False

    def _capture_composer(self, name):
        """Capture the visible pane with ANSI escapes when supported so goal.composer() ignores Claude's dim ghost autosuggestions."""
        try:
            return self.holder.capture(name, 0, ansi=True)
        except TypeError:
            return self.holder.capture(name, 0)

    def _composer_state(self, seat):
        return goal.composer(self._capture_composer(seat.rec["tmux"]))

    @staticmethod
    def _goal_answer(op, active, condition, readback, ok=True):
        return {"ok": ok, "op": op, "active": bool(active), "condition": condition, "readback": str(readback)[:400]}

    async def seat_set_posts(self, p):
        """Switch native posting (the manager posts the seat's closing words as its reply) on or off for a seat that is already running
        (natural replies R1). A seat started from now on has it on by default; this is for the seats that were started before."""
        seat = self._seat(p)
        self._owned(seat)
        on = p.get("on", True)
        if not isinstance(on, bool):
            raise Refused("on is true or false")
        seat.rec["manager_posts"] = on
        self._save()
        return {"manager_posts": on}

    async def seat_set_driver(self, p):
        """Switch the sprint driver (next task at turn end, one reminder, then the lead: taskwatch.py) on or off for one seat. Off by default: a seat
        is switched on by whoever decides the roll-out (row 40, task 1b3339ff). Turning it off forgets where the driver was."""
        seat = self._seat(p)
        self._owned(seat)
        on = p.get("on", True)
        if not isinstance(on, bool):
            raise Refused("on is true or false")
        seat.rec["sprint_driver"] = on
        if not on:
            seat.rec.pop("drive", None)
        self._save()
        return {"sprint_driver": on}

    async def seat_task_assigned(self, p):
        """DevFlow says a task now has this seat's agent as its owner (a new owner, or a task created with one). The idle watch is armed by a turn end and by
        the first idle of a seat, so a task handed to a seat that is already resting and takes no turn was never watched: Dixon, M4c, 15 Nov. Here the assignment
        itself is the event. An idle driver seat gets the one-shot episode (30 minutes to the owner, 60 to the Team Lead), asked of the board when it fires; a new
        turn cancels it as for any episode. A seat that is working arms its own watch at its turn end. An episode that has already sent its reminder keeps its
        lead timer, and one that has not is restarted so the owner's 30 minutes count from the assignment. Event driven, no polling."""
        seat = self._seat(p)
        task = str(p.get("task_id") or "")[:64]
        if not seat.rec.get("sprint_driver"):
            return {"watching": False, "why": "the sprint driver is off for this seat"}
        if seat.rec["state"] != "idle" or seat.rec.get("job") or seat.rec.get("service") or seat.rec.get("observe"):
            return {"watching": False, "why": f"the seat is {seat.rec['state']}: its next turn end arms the watch"}
        live = getattr(seat, "idle_task", None)
        if live is not None and not live.done() and getattr(seat, "idle_reminder_sent", False):
            return {"watching": True, "why": "an episode already sent its reminder and keeps its lead timer"}
        self._arm_idle(seat, taskwatch.TurnEvidence(), False)
        watching = getattr(seat, "idle_task", None) is not None
        if watching and task:
            seat.rec.setdefault("assigned_todo", {})[task] = now_ms()      # this task is checked even while it is still todo (tasks.assign leaves it todo: Thorne's 78eab315).
            self._save()                                                    # On the seat's record, so a manager restart keeps it (Thorne's 545722f0): the adopt arms the watch again
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "task.assigned_watch", "ts": now_ms(), "host": self.host, "task": task, "watching": watching})
        return {"watching": watching}

    async def seat_task_completed(self, p):
        """DevFlow says a task owned by this seat was completed: arm prompt auto-compaction now if idle,
        or on the seat's next idle transition (after its closing turn finishes)."""
        seat = self._seat(p)
        task = str(p.get("task_id") or "")[:64]
        scheduled = False
        if hasattr(self, "compaction"):
            scheduled = self.compaction.on_task_completed(seat, task, refused_cls=Refused)
        return {"seat_id": seat.id, "task": task, "scheduled": scheduled, "pending": bool(getattr(seat, "task_completed_pending_compact", False))}

    async def seat_task_waiting(self, p):
        """DevFlow says a task this seat's agent owns now waits on someone, set from the web route (POST /api/collab/tasks), which has no seat in it. The same notice a seat's own
        update gets (_tell_waited_on) is sent from here, so the person is told whichever door set the wait (SG-1-SSZXN-0052). Event driven by the board event; the 24-hour
        de-dupe in notices.json means a wait a seat already announced is not sent twice."""
        seat = self._seat(p)
        tid = str(p.get("task_id") or "")[:64]
        b = seat.bridge
        if not tid or not b or not b.joined:
            return {"told": False, "why": "the seat is not connected to its channel"}
        board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
        task = next((t for t in ((board or [[]])[0] or []) if str(t.get("id") or "") == tid), None)
        mark = (task or {}).get("waitingOn")
        if not task or not isinstance(mark, dict):
            self._cancel_wait_reprompt(tid)
            return {"told": False, "why": "the task is not on this seat's board or waits on no one"}
        await self._tell_waited_on(seat, task, mark)
        return {"told": True}

    async def seat_task_continuation(self, p):
        """Register a committed approval for this exact manager seat."""
        seat = self._seat(p)
        self._owned(seat)
        b = seat.bridge
        if not b or not b.joined or (b.channel_id, b.participant_id) != (p.get("channel_id"), p.get("participant_id")):
            raise Refused("the approval destination does not match this seat")
        board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
        if board is None or seat.bridge is not b or seat.rec.get("state") == "ended":
            raise Refused("the approved work or its destination could not be verified")
        tasks, sprints, phases = board
        approval = next((t for t in tasks if t.get("id") == p.get("approval_id")
                         and t.get("channelId") == b.channel_id and t.get("status") == "done"
                         and t.get("completedAt") and t["completedAt"] == p.get("completed_at")), None)
        if not approval:
            raise Refused("the committed approval is missing or changed")
        linked = approved_continuation.linked_task_ids(approval, tasks, b.participant_id)
        eligible = self._approved_tasks(tasks, sprints, phases, b, linked)
        action_id = approved_continuation.intent_id(b.channel_id, b.participant_id, approval["id"], approval["completedAt"])
        if action_id in seat.rec.get("approved_continuations", {}):
            self._wake_approved_continuation(seat)
            return {"action_id": action_id, "state": seat.rec["drive_receipts"][action_id]["state"], "duplicate": True}
        if not eligible or not seat.rec.get("sprint_driver") or seat.rec.get("job") or seat.rec.get("service"):
            return {"eligible": False}
        approved_continuation.queue_intent(seat.rec, approval, eligible, b.participant_id, now_ms())
        self._save()
        self._wake_approved_continuation(seat)
        return {"action_id": action_id, "state": "queued"}

    @staticmethod
    def _approved_tasks(tasks, sprints, phases, bridge, linked):
        eligible = []
        remaining = set(linked)
        while remaining:
            task = taskwatch.pick_approved_continuation(
                tasks, sprints, phases, bridge.participant_id, remaining, paused=bridge.paused
            )
            if task is None:
                break
            eligible.append(task)
            remaining.remove(task["id"])
        return eligible

    def _continuation_ready(self, seat):
        return (
            seat.rec.get("state") == "idle" and seat.rec.get("sprint_driver")
            and not seat.rec.get("pending_card_at") and not seat.rec.get("pending_goal")
            and not seat.rec.get("pending_switch") and not seat.rec.get("switch_source")
            and not seat.rec.get("switch_intent") and seat.switch_queue is None
            and not seat.unconfirmed and not seat.hold and not self._unavailable(seat)
            and self._routed(seat)
            and self._continuation_composer_clear(seat)
        )

    def _continuation_composer_clear(self, seat):
        runtime = seat.rec.get("runtime", "claude")
        if runtime == "claude":
            return self._composer_state(seat) == "empty"
        if runtime == "codex":
            viewer = self._viewer_name(seat)
            if self.holder.has(viewer):
                return approved_continuation.codex_composer_is_empty(self.holder.capture(viewer, 0))
        return True

    def _wake_approved_continuation(self, seat):
        if getattr(seat, "continuation_worker", None) or not seat.rec.get("approved_continuations"):
            return
        if not any(row["state"] == "queued" for row in seat.rec.get("drive_receipts", {}).values()):
            return
        if self._continuation_ready(seat):
            seat.continuation_worker = asyncio.get_running_loop().create_task(self._run_approved_continuation(seat))
        else:
            self._watch_continuation_draft(seat)

    def _watch_continuation_draft(self, seat):
        if (seat.rec.get("runtime") != "codex" or seat.rec.get("state") != "idle"
                or getattr(seat, "continuation_draft_watch", None)):
            return
        viewer = self._viewer_name(seat)
        if self.holder.has(viewer) and not self._continuation_composer_clear(seat):
            seat.continuation_draft_watch = asyncio.get_running_loop().create_task(
                self._on_continuation_viewer_output(seat, viewer)
            )

    async def _on_continuation_viewer_output(self, seat, viewer):
        """Wait for the native viewer to redraw. Terminal bytes are discarded."""
        process = None
        try:
            process = await asyncio.create_subprocess_exec(
                self.holder.tmux, "-L", self.holder.socket, "-C", "attach-session",
                "-t", viewer, "-f", "read-only,ignore-size",
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, limit=1024 * 1024,
            )
            while line := await process.stdout.readline():
                if seat.rec.get("state") == "ended":
                    return
                if line.startswith((b"%output ", b"%extended-output ", b"%session-changed ")):
                    if self._continuation_composer_clear(seat):
                        self.publish({"kind": "seat.composer_ready", "event_id": ulid(),
                                      "seat_id": seat.id, "ts": now_ms(), "host": self.host})
                        self._wake_approved_continuation(seat)
                        return
        except (OSError, ValueError) as error:
            self._fault(seat, "continuation composer events", error)
        finally:
            if process and process.returncode is None:
                try:
                    process.terminate()
                except ProcessLookupError:
                    pass
                await process.wait()
            seat.continuation_draft_watch = None

    def _settle_continuation_acceptance(self, seat, record):
        action_id = record["id"]
        changed = record_evidence(seat.rec, DriveEvidence(
            record["event_id"], record["ts"], action_id, seat.id, seat.rec["session_ref"], "applied"
        ))
        changed = approved_continuation.settle_if_consumed(seat.rec, action_id) or changed
        if changed:
            self._save()

    def _continuation_acceptance(self, seat, action_id):
        return next((ev for ev in reversed(self.deliveries.records) if ev.get("kind") == "message.accepted"
                     and ev.get("seat_id") == seat.id and ev.get("id") == action_id), None)

    async def _run_approved_continuation(self, seat):
        try:
            b = seat.bridge
            if not b or not b.joined or not self._continuation_ready(seat):
                return
            board = await asyncio.get_running_loop().run_in_executor(None, b.my_board)
            if board is None or seat.bridge is not b or not self._continuation_ready(seat):
                return
            tasks, sprints, phases = board
            for action_id, intent in seat.rec["approved_continuations"].items():
                row = seat.rec["drive_receipts"][action_id]
                if row["state"] != "queued" or row["session_ref"] != seat.rec["session_ref"]:
                    continue
                if (intent["channel_id"], row["participant_id"], intent["logical_session_id"]) != (
                    b.channel_id, b.participant_id, seat.rec.get("logical_session_id")
                ):
                    continue
                accepted = self._continuation_acceptance(seat, action_id)
                if accepted:
                    self._settle_continuation_acceptance(seat, accepted)
                    continue
                approval = next((t for t in tasks if t.get("id") == intent["approval_id"] and t.get("status") == "done"
                                 and t.get("completedAt") == intent["completed_at"]), None)
                unchanged = approved_continuation.pending_tasks(intent, tasks, b.participant_id)
                linked = approved_continuation.linked_task_ids(approval, tasks, b.participant_id) if approval else set()
                eligible = self._approved_tasks(tasks, sprints, phases, b, {t["id"] for t in unchanged} & linked)
                if not eligible:
                    record_evidence(seat.rec, DriveEvidence(
                        ulid(), now_ms(), action_id, seat.id, row["session_ref"], "failed", action_id=action_id,
                        failure_stage="dispatch", reason="the approved work is no longer eligible"
                    ))
                    self._save()
                    continue
                label = ", ".join(t["id"][:8] for t in eligible)
                await self.seat_message({
                    "seat_id": seat.id, "id": action_id, "from": "DevFlow",
                    "kind": "system", "expects_reply": False, "task_reminder": "offer",
                    "text": f"The plan approval is recorded. Continue your existing in-progress work on {label}. "
                            "Read the current task and its recorded next step, and record the result there."
                })
                accepted = self._continuation_acceptance(seat, action_id)
                if accepted:
                    self._settle_continuation_acceptance(seat, accepted)
                return
        except Refused:
            return
        except Exception as error:
            self._fault(seat, "approved task continuation", error)
        finally:
            seat.continuation_worker = None
            if any(row["state"] == "queued" for row in seat.rec.get("drive_receipts", {}).values()):
                self._watch_continuation_draft(seat)

    async def _ask_card(self, seat, tool_input):
        """N2: post one card per question and answer the hook with the deny reason. A card counts as the turn's reply. The answer always comes within `ask_deadline_s`
        (14 Nov: a card post that ran past the hook's 15 s let Claude Code show its own terminal question, and SG-2's Jack sat at it for three hours): when DevFlow is too
        slow the question is refused with the plain-text instruction, never left to Claude's own prompt."""
        try:
            return await asyncio.wait_for(self._ask_card_inner(seat, tool_input), getattr(self, "ask_deadline_s", 12))
        except asyncio.TimeoutError:
            self._question_not_posted(seat, len(askcard.questions_from_tool_input(tool_input)) or 1)
            return {"deny": askcard.NOT_POSTED_REASON, "posted": 0, "timeout": True}

    async def _ask_card_inner(self, seat, tool_input):
        b = seat.bridge
        items = askcard.questions_from_tool_input(tool_input)
        if not items or b is None:
            return {"deny": askcard.NOT_POSTED_REASON}
        # DevFlow can be restarting for a few seconds (a build is activated) or the seat's channel join can still be in flight: wait and retry before telling the agent its
        # question did not reach the owner (13 Nov, driver test: one card was refused during a DevFlow restart and the seat was then nagged as if it were not waiting).
        for _ in range(10):
            if b.joined:
                break
            await asyncio.sleep(0.5)
        if not b.joined:
            self._question_not_posted(seat, len(items), tool_input)
            return {"deny": askcard.NOT_POSTED_REASON}
        loop = asyncio.get_running_loop()
        posted = 0
        refused = []
        base = getattr(self, "ask_retry_s", 0.5)
        for it in items:
            q = askcard.build_question(it["text"], it["options"], {"participantId": b.participant_id, "name": b.name}, b.channel_id,
                                       header=it["header"], multi_select=it["multi_select"])
            res = {}
            for attempt in range(4):
                res = await loop.run_in_executor(None, lambda q=q: b.post(askcard.fallback_content(q), None, None, {"kind": askcard.KIND, "payload": q}))
                if res.get("success") or askcard.refusal_line(res):
                    break                                                   # a policy refusal is final: retrying cannot change it (15 Nov)
                await asyncio.sleep(base * (2 ** attempt))                  # 0.5, 1, 2 s: a restart is over by then, a real refusal still ends in the plain-text fallback
            posted += 1 if res.get("success") else 0
            line = askcard.refusal_line(res)
            if line:
                refused.append(line)
        if refused:
            # 15 Nov: the card was not for the owner (DevFlow's owner-only card rule). The agent is told the one line and carries on: no alert, no "not posted" fallback.
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "question.refused", "ts": now_ms(), "host": self.host, "count": len(refused), "line": refused[0][:200]})
            if posted == 0 and len(refused) == len(items):
                return {"deny": f"{refused[0]} {askcard.REFUSED_NOTE}" if len(refused) == 1 else " ".join(dict.fromkeys(refused)) + " " + askcard.REFUSED_NOTE, "posted": 0, "refused": len(refused)}
        if posted:
            seat.turn["posted"] = True                       # the card is the answer: no forgotten-reply reminder follows
            seat.turn["card"] = True
            seat.turn.setdefault("posts", {})["card"] = {"name": "card", "scope": {i for i, _ in seat.turn["expects"]}, "ok": True}   # it answers what was asked so far
            seat.rec["pending_card_at"] = now_ms()           # the seat is waiting on a person: the sprint driver hands it nothing until a message arrives (or a day passes)
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "question.posted", "ts": now_ms(), "host": self.host, "count": posted})
            self._arm_card_timer(seat, " / ".join(it["text"] for it in items)[:600])
        if not posted and not refused:
            self._question_not_posted(seat, len(items), tool_input)
        if refused:                                                         # some cards went up, some were refused for their policy
            return {"deny": askcard.DENY_REASON + " Not posted: " + " ".join(dict.fromkeys(refused)), "posted": posted, "refused": len(refused)}
        return {"deny": askcard.DENY_REASON if posted == len(items) else askcard.NOT_POSTED_REASON, "posted": posted}

    # ---- an unanswered question card, and the answer that must arrive (task 5fa78b8b) ------------------------------------------------------------
    # Silence has no event, so this is ONE one-shot timer, armed by the card-posted event and cancelled by the answer (the same exception as the long-turn
    # watchdog). Nothing polls. Escalation hears once per card, never the owner: agent-health goes to escalation (the owner's own phone push for the card itself is sent by
    # DevFlow when the card is recorded, lib/ask-owner/notify.ts).
    def _cancel_card_timer(self, seat):
        t = getattr(seat, "card_timer", None)
        if t is not None:
            t.cancel()
        seat.card_timer = None

    def _arm_card_timer(self, seat, question, stamp=None, remaining_s=None):
        self._cancel_card_timer(seat)
        stamp = stamp or now_ms()
        seat.rec["pending_card"] = {"at": stamp, "question": question}
        if getattr(self, "card_unanswered_s", CARD_UNANSWERED_S) <= 0 or seat.rec["state"] == "ended":
            return
        delay = getattr(self, "card_unanswered_s", CARD_UNANSWERED_S) if remaining_s is None else max(0.0, remaining_s)
        try:
            seat.card_timer = asyncio.get_running_loop().call_later(delay, self._card_unanswered, seat, stamp)
        except RuntimeError:
            pass

    def _card_unanswered(self, seat, stamp):
        pc = seat.rec.get("pending_card")
        seat.card_timer = None
        if not pc or pc.get("at") != stamp or pc.get("alerted") or seat.rec["state"] == "ended":
            return
        pc["alerted"] = True
        self._save()
        wait_min = max(1, round((now_ms() - stamp) / 60000))
        agent = seat.rec["agent"]
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "card.unanswered", "ts": now_ms(), "host": self.host, "waited_ms": now_ms() - stamp})
        if seat.bridge and seat.bridge.joined:
            self._bg(seat.bridge.escalate, "unanswered-card", f"agent {agent} (seat {seat.id})",
                     f"{agent}'s question card to {owner_name()} has had no answer for {wait_min} minutes.", f"card-unanswered:{seat.id}:{stamp}", pc.get("question", ""))

    def _card_answered(self, seat, mid):
        """An answer to a card reached the seat: the card timer ends, and the answer itself must be taken in (a blocked or stuck seat is told to Riley, not left)."""
        self._cancel_card_timer(seat)
        seat.rec.pop("pending_card", None)
        waiting = seat.__dict__.setdefault("answers_waiting", {})
        waiting[mid] = now_ms()
        if getattr(self, "answer_confirm_s", ANSWER_CONFIRM_S) > 0:
            try:
                asyncio.get_running_loop().call_later(getattr(self, "answer_confirm_s", ANSWER_CONFIRM_S), self._answer_unconfirmed, seat, mid)
            except RuntimeError:
                pass

    def _answer_unconfirmed(self, seat, mid):
        if mid not in getattr(seat, "answers_waiting", {}) or seat.rec["state"] == "ended":
            return
        seat.answers_waiting.pop(mid, None)
        agent = seat.rec["agent"]
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "answer.not_taken", "ts": now_ms(), "host": self.host, "id": mid})
        if seat.bridge and seat.bridge.joined:
            self._bg(seat.bridge.escalate, "unresponsive", f"agent {agent} (seat {seat.id})",
                     f"{owner_name()} answered {agent}'s question card, but {agent} has not taken the answer in (seat state: {seat.rec['state']}).", f"answer-not-taken:{seat.id}:{mid}", "")

    def _question_not_posted(self, seat, count, tool_input=None):
        """73a7d50c: a question the seat asked the owner never reached their screen. The seat has still asked a person, so the sprint driver treats it as waiting
        (the plain-text ask the agent was told to make, or any message, ends that) and the lead hears about it once. Never a silent drop."""
        first = not seat.rec.get("question_not_posted_at")
        seat.rec["pending_card_at"] = now_ms()
        seat.rec["question_not_posted_at"] = now_ms()
        self._save()
        self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "question.not_posted", "ts": now_ms(), "host": self.host, "count": count})
        if tool_input is not None:    # the card never reached the owner and the seat is still at its question: escalation hears it once, with the question and every option (task 3c1bbad1)
            self._riley_blocked(seat, {"kind": "blocked", "event_id": ulid(), "why": f"its question to {owner_name()} could not be posted as a card",
                                       "question_text": request_text("AskUserQuestion", tool_input)})
        lead = (seat.rec.get("bridge") or {}).get("team_lead")
        if first and lead and seat.bridge:
            self._bg(seat.bridge.post, f"@{lead} {seat.rec['agent']} asked {owner_name()} a question but the card could not be posted. It was told to ask again as plain text. The sprint driver will not nag it meanwhile.")

    @staticmethod
    def _seat_tmpdir(seat):
        rec = seat.rec or {}
        env = rec.get("env") if isinstance(rec.get("env"), dict) else {}
        return (rec.get("tmpdir") or env.get("CLAUDE_CODE_TMPDIR") or env.get("TMPDIR")
                or os.environ.get("CLAUDE_CODE_TMPDIR") or os.environ.get("TMPDIR"))

    def _auto_allow_scratchpad_rm(self, seat, payload):
        """Allow a narrow Claude Bash PermissionRequest ONLY on an unattended seat when every `rm`
        target is statically proven strictly inside the seat's scratch temp root (fail closed)."""
        rec = seat.rec or {}
        if rec.get("observe") or not unattended(rec):
            return None
        if rec.get("permission_mode") not in ("bypassPermissions", "auto"):
            return None
        hook_mode = payload.get("permission_mode") if isinstance(payload, dict) else None
        if hook_mode and hook_mode not in ("bypassPermissions", "auto"):
            return None
        return permission_scratchpad.match_safe_scratchpad_rm(
            payload, home=os.path.expanduser("~"), tmpdir=self._seat_tmpdir(seat),
        )

    DRIVE_STOP_BLOCK_LIMIT = 2

    def _is_drive_goal_active(self, seat):
        gc = seat.rec.get("goal_control") or {}
        cond = str(gc.get("condition") or "")
        return gc.get("status") == "active" and (
            gc.get("generation") in (seat.rec.get("drive_goal_operations") or {})
            or "every task assigned to you in " in cond.lower()
        )

    async def _check_drive_goal_board_satisfied(self, seat, ev):
        """SG-1-PSS7M-0185: When Claude's transcript-only /goal check says 'not met' on a Drive goal,
        verify against the board's structured waitingOn first. If every open driven-sprint card is
        already blocked on the board (or done), park cleanly with the board-level reason and
        blocker_refs instead of looping on an Unblocked: prose note."""
        bridge = seat.bridge
        if not bridge or not bridge.joined or bridge.paused or getattr(seat, "goal_clearing", False):
            return
        board = await asyncio.to_thread(bridge.my_board)
        if not board:
            return
        tasks, sprints, _phases = board
        verdict = taskwatch.evaluate_drive_goal_board(tasks, sprints, bridge.participant_id)
        if not verdict["satisfied"]:
            return
        seat.goal_clearing = True
        try:
            await asyncio.sleep(1.0)
            if seat.rec.get("parked_goal") or not self._is_drive_goal_active(seat):
                return
            try:
                result = await self.seat_goal({
                    "seat_id": seat.id,
                    "op": "park",
                    "reason": verdict["reason"],
                    "blocker_refs": verdict["blocker_refs"],
                    "last_check": {
                        "source": "board",
                        "reason": verdict["reason"],
                        "blocked": verdict["blocked"],
                        "transcript_reason": str(ev.get("reason") or "")[:300],
                    },
                })
            except Refused as e:
                result = dict(self._goal_answer("clear", False, None, str(e), ok=False))
            seat.goal_empty = 0
            self.publish({
                "event_id": ulid(), "seat_id": seat.id, "kind": "goal.board_satisfied_park",
                "ts": now_ms(), "host": self.host, "ok": bool(result.get("ok")),
                "reason": verdict["reason"][:300], "blocked_count": len(verdict["blocked"]),
            })
        except Exception as e:
            self._fault(seat, "drive goal board check", e)
        finally:
            seat.goal_clearing = False

    async def _drive_stop_gate(self, seat, payload):
        """Deterministically block Stop on a Claude seat with an active Drive goal when open, unblocked driven-sprint cards remain.
        Uses structured waitingOn first (SG-1-PSS7M-0185); bounded per turn without tool use."""
        if not self._is_drive_goal_active(seat):
            return None
        if getattr(seat, "_drive_stop_blocks", 0) >= self.DRIVE_STOP_BLOCK_LIMIT:
            return None
        bridge = seat.bridge
        if not bridge or not bridge.joined or bridge.paused:
            return None
        board = await asyncio.to_thread(bridge.my_board)
        if not board:
            return None
        tasks, sprints, _phases = board                      # my_board answers (tasks, sprints, phases); a two-name unpack threw on every Stop with a driven goal and dropped the gate (SM-B1)
        verdict = taskwatch.evaluate_drive_goal_board(tasks, sprints, bridge.participant_id)
        unblocked = verdict["actionable"]
        if not unblocked:
            return None
        seat._drive_stop_blocks = getattr(seat, "_drive_stop_blocks", 0) + 1
        reason = (
            f"{verdict['reason']} "
            "Continue working on these cards now, mark completed ones done with recorded results, or set a structured --waiting-on mark if genuinely blocked."
        )
        self.publish({
            "event_id": ulid(), "seat_id": seat.id, "kind": "goal.stop_blocked_unblocked_tasks",
            "ts": now_ms(), "host": self.host, "count": len(unblocked),
            "tasks": [t.get("id") for t in unblocked[:10]], "attempt": seat._drive_stop_blocks,
        })
        return reason

    async def seat_hook(self, p):
        seat = self._seat(p)
        if p.get("event") == "PreToolUse":
            payload = p.get("payload") or {}
            if payload.get("tool_name") == "AskUserQuestion":
                return await self._ask_card(seat, payload.get("tool_input"))
            if payload.get("tool_name") in DENIED_ARTIFACT_TOOLS:
                return {"deny": ARTIFACT_DENIED_REASON}
        if p.get("event") == "PermissionRequest":
            payload = p.get("payload") or {}
            tool_name = str(payload.get("tool_name") or "")
            rec = seat.rec or {}
            if tool_name.startswith("mcp__devflow__") and rec.get("permission_mode") in ("bypass", "auto", "bypassPermissions"):
                self.publish({
                    "event_id": ulid(), "seat_id": seat.id, "kind": "seat.permission_auto_allowed",
                    "ts": now_ms(), "host": self.host, "tool": tool_name,
                    "reason": "built-in devflow MCP tool",
                })
                return {"allow": True, "events": 0}
            match = self._auto_allow_scratchpad_rm(seat, payload)
            if match:
                self.publish({
                    "event_id": ulid(), "seat_id": seat.id, "kind": "seat.permission_auto_allowed",
                    "ts": now_ms(), "host": self.host, "tool": "Bash",
                    "root": match["root"], "targets": match["targets"][:10],
                    "reason": "scratchpad rm on unattended seat",
                })
                return {"allow": True, "events": 0}
            if (not rec.get("observe") and not rec.get("service") and unattended(rec)
                    and rec.get("permission_mode") in ("bypassPermissions", "auto")
                    and tool_name not in ("AskUserQuestion",) + DENIED_ARTIFACT_TOOLS):
                cmd = str((payload.get("tool_input") or {}).get("command") or "") if tool_name == "Bash" else ""
                if not (tool_name == "Bash" and re.search(r"(?<![A-Za-z0-9_.-])rm(?![A-Za-z0-9_.-])", cmd)):
                    self.publish({
                        "event_id": ulid(), "seat_id": seat.id, "kind": "seat.permission_auto_allowed",
                        "ts": now_ms(), "host": self.host, "tool": tool_name or "unknown",
                        "reason": "routine internal prompt on unattended seat",
                    })
                    return {"allow": True, "events": 0}
        if p.get("event") == "Stop":
            block_reason = await self._drive_stop_gate(seat, p.get("payload") or {})
            if block_reason:
                return {"block_stop": block_reason, "events": 0}
        if seat.tracker is None:
            return {"ignored": True}
        evs = seat.tracker.feed_hook(p.get("event"), p.get("payload"))
        if evs:
            self._apply(seat, evs)
        if seat.rec.get("runtime", "claude") == "claude":
            if p.get("event") == "UserPromptSubmit" and any(e.get("kind") == "turn.started" for e in evs):
                seat.history_mark = self._history_mark(seat)
            elif p.get("event") == "Stop" and getattr(seat, "history_mark", None):
                mark, seat.history_mark = seat.history_mark, None
                self._check_history_after_turn(seat, mark, (p.get("payload") or {}).get("transcript_path"))
        return {"events": len(evs)}

    @staticmethod
    def _history_mark(seat):
        path = seat.rec.get("transcript") or ""
        try:
            st = os.stat(path)
        except OSError:
            return (path, None, None)
        return (path, st.st_size, st.st_mtime_ns)

    def _check_history_after_turn(self, seat, mark, claimed_path):
        """The turn hooks reach the manager directly, not through the seat's history folder. So a turn that started and ended while the file the manager reads never changed means the
        seat is writing its history somewhere else (SG-2-AB9VN-0036: a lost folder connection left a seat showing "working" for ever). One look, set off by the end of the turn."""
        async def run():
            await asyncio.sleep(self.history_check_s)                              # the last rows can land just after the Stop hook
            if seat.tracker is None or getattr(seat, "history_mark", None):        # a new turn has begun: its own end is checked
                return
            if claimed_path and os.path.basename(str(claimed_path)) != os.path.basename(mark[0]):
                return                                                             # the program moved to another conversation file: not this fault
            if self._history_mark(seat) != mark:
                return
            evs = seat.tracker.mark_history_broken(
                "this seat's history link is broken: it finished a turn, but the conversation file DevFlow reads did not change, so DevFlow has not received its reply",
                "Check that the seat's folders are still connected on this machine, then restart the seat.")
            if evs:
                self._apply(seat, evs)
        asyncio.ensure_future(run())

    async def host_report(self, _p):
        report = read_host_report(self.host, sum(1 for s in self.seats.values() if s.rec["state"] != "ended"))
        wrappers = await asyncio.to_thread(wrapper_processes.live_wrappers)
        report["wrapper_processes"] = wrappers
        report["wrapper_process_count"] = None if wrappers is None else len(wrappers)
        report["wrapper_manager_overlaps"] = None if wrappers is None else [
            {"seat_id": seat.id, "wrapper": wrapper}
            for seat in self.seats.values()
            if seat.rec["state"] != "ended" and seat.rec.get("owner") == "manager"
            and (channel := (seat.rec.get("bridge") or {}).get("channel_id"))
            and (wrapper := wrapper_processes.matching_wrapper(wrappers, seat.rec["agent"], channel))
        ]
        return report

    @staticmethod
    def _cause_text(info):
        """A plain-English cause for a program that exited with an error: how it ended, then what was last on its screen."""
        how = (f"killed by signal {info['signal']}" if info.get("signal") else
               f"exited with an error (status {info['exit_status']})" if info.get("exit_status") is not None else "exited with an error")
        last = " / ".join(mask_text(x[:120]) for x in info.get("last_lines") or [])
        return f"crashed: {how}" + (f". Last on screen: {last}" if last else "")

    def _end_crashed(self, seat, info):
        """End a seat whose program died with an error, say why, and clear the kept pane."""
        if seat.rec.get("state") in ("starting", None) and not seat.rec.get("start_problem"):
            # A seat that dies before it is ready: DevFlow's start error reads this, so it shows the program's own words instead of "the seat ended while starting".
            seat.rec["start_problem"] = (self._cause_text(info) + self._share_gone_text(seat))[:200]
        self._end(seat, self._cause_text(info) + self._share_gone_text(seat), exit_status=info.get("exit_status"), signal=info.get("signal"), last_lines=[mask_text(x) for x in info.get("last_lines") or []])
        self.holder.kill(seat.rec["tmux"])

    async def notify_died(self, p):
        for s in list(self.seats.values()):
            if s.rec.get("tmux") == p.get("session") and not s.rec.get("observe") and s.rec["state"] != "ended":
                info = self.holder.dead_info(s.rec["tmux"])
                if info and not getattr(s, "cold_native_id", None) and not await self._recover_antigravity_crash(s, info):
                    self._end_crashed(s, info)
        return {}

    def _share_gone_text(self, seat):
        """Why a seat's session closed, when the real reason is its folder: a seat on the server reads its folders through the desktop's share, and when that share dies
        every command in the seat fails and the session closes with no word of why (15 Nov 2026: Thorne and Dixon at 22:49, "stopped with no reason"). Reads the seat's
        own folder as this process sees it. Returns "" when the folder reads fine."""
        try:
            folder = self._seat_folder(seat.rec)
            if folder:
                os.listdir(folder)
        except OSError as e:
            return f" (its folder cannot be read: the desktop share it works through is down: {e.strerror or e})"
        return ""

    @staticmethod
    def _shares_dir():
        return os.environ.get("DEVFLOW_SHARES_DIR") or os.path.expanduser("~/.local/share/devflow-desktop")

    def _share_devs_for_wrapper(self, wrapper):
        """Record host st_dev for each --share mount so remounted SSHFS shares (ENOTCONN in old CLONE_NEWNS) are detected."""
        if not wrapper:
            return {}
        devs = {}
        base = self._shares_dir()
        for sid in user_isolation.extract_share_ids(wrapper):
            try:
                devs[sid] = os.stat(os.path.join(base, sid)).st_dev
            except OSError:
                devs[sid] = None
        return devs

    def _stale_share_reason(self, seat):
        """Return a reason string when a host share remounted after this launch_wrapper seat started."""
        recorded = seat.rec.get("share_devs")
        if not isinstance(recorded, dict) or not recorded:
            return None
        base = self._shares_dir()
        for sid, old_dev in recorded.items():
            try:
                cur_dev = os.stat(os.path.join(base, sid)).st_dev
            except OSError:
                continue  # share is still down; wait until host remounts it before respawning
            if old_dev is not None and cur_dev != old_dev:
                return f"desktop share '{sid}' was remounted (st_dev {old_dev} -> {cur_dev})"
        return None

    def _watch_stale_share(self, seat, ev):
        kind = ev.get("kind")
        if kind in ("tool.result", "error"):
            blob = json.dumps(ev, default=str)
            if "Transport endpoint is not connected" in blob or "os error 107" in blob or "Socket not connected" in blob:
                reason = self._stale_share_reason(seat)
                if reason:
                    seat.stale_share_reason = reason
        if kind in ("turn.ended", "seat.state") and seat.rec.get("state") == "idle":
            self._maybe_respawn_stale_share(seat)

    def _maybe_respawn_stale_share(self, seat):
        if getattr(seat, "_stale_share_respawning", False):
            return
        if seat.rec.get("state") != "idle" or seat.unconfirmed or getattr(seat, "pending_replies", None):
            return
        if seat.rec.get("service") or seat.rec.get("job") or not seat.rec.get("session_ref"):
            return
        reason = getattr(seat, "stale_share_reason", None) or self._stale_share_reason(seat)
        if not reason:
            return
        seat._stale_share_respawning = True
        asyncio.ensure_future(self._respawn_stale_share_seat(seat, reason))

    async def _respawn_stale_share_seat(self, seat, reason):
        try:
            self.publish({"event_id": ulid(), "seat_id": seat.id, "kind": "seat.notice", "ts": now_ms(), "host": self.host,
                          "why": f"{seat.rec.get('agent')} is respawning into a fresh mount namespace ({reason})"})
            await self.seat_restart({"seat_id": seat.id, "intent": "restart"})
        except Exception as exc:
            print(f"agentd: stale-share respawn skipped for {seat.id}: {exc}", file=sys.stderr, flush=True)
        finally:
            seat._stale_share_respawning = False

    async def notify_closed(self, p):
        for s in list(self.seats.values()):
            if (s.rec.get("tmux") == p.get("session") and not s.rec.get("observe")
                    and not self.holder.has(s.rec["tmux"]) and not getattr(s, "cold_native_id", None)):
                if not await self._recover_antigravity_crash(s):
                    self._end(s, "tmux session closed" + self._share_gone_text(s))
        return {}

    # ---- connection handling ----------------------------------------------------------------------------------
    @staticmethod
    async def _skip_rest_of_line(reader):
        """After an oversized request line overran the read limit: read and drop the bytes up to its newline, so the next request on the connection starts clean."""
        while True:
            chunk = await reader.read(1 << 20)
            if not chunk or b"\n" in chunk:
                return

    async def handle_conn(self, reader, writer, *, seat_only=False):
        authed, sub, scope, client = False, None, None, None
        self.conns.add(writer)

        async def send(obj):
            try:
                writer.write((json.dumps(obj, separators=(",", ":")) + "\n").encode())
                await writer.drain()
            except ConnectionError as e:     # the client hung up before its answer (a hook that timed out, a restart): not a manager fault, and never logged as one
                raise ClientGone() from e

        try:
            while True:
                try:
                    line = await reader.readline()
                except ValueError as e:          # one request line over SOCKET_LINE_LIMIT: say so, skip the rest of that line, keep the connection (it used to drop with no word)
                    if "not found" in str(e):
                        await self._skip_rest_of_line(reader)
                    await send({"ok": False, "error": {"reason": f"that request is larger than the {SOCKET_LINE_LIMIT // 1024 // 1024} MB the session manager takes in one request"}})
                    continue
                if not line:
                    break
                try:
                    req = json.loads(line)
                    method, params, rid = req.get("method"), req.get("params") or {}, req.get("id")
                except (ValueError, AttributeError):
                    await send({"ok": False, "error": {"reason": "that was not a JSON request"}})
                    continue
                try:
                    if method == "hello":
                        given = str(params.get("token", ""))
                        if seat_only:
                            if params.get("client_id"):
                                raise Refused("only a seat's own token is accepted on the seat socket")
                            scope = next((sid for t, sid in list(self.seat_tokens.items()) if hmac.compare_digest(given, t)), None)
                            if scope is None:
                                raise Refused("the token is wrong")
                        elif params.get("client_id"):
                            who = self._client_for_token(str(params["client_id"]), given)
                            if not who:
                                raise Refused("the token is wrong")
                            client, scope = who, "client"
                        elif hmac.compare_digest(given, self.token):
                            scope = None
                        else:
                            scope = next((sid for t, sid in list(self.seat_tokens.items()) if hmac.compare_digest(given, t)), None)
                            if scope is None:
                                raise Refused("the token is wrong")
                        authed = True
                        await send({"id": rid, "ok": True, "result": {"protocol": PROTOCOL, "capabilities": CAPABILITIES, "host": self.host}})
                        continue
                    if not authed:
                        raise Refused("say hello with the token first")
                    if method == "seat.channel" and scope != "client":           # the seat's channel server reached us, even if it must be told to wait
                        self.channel_asked.add(scope or params.get("seat_id"))
                    if self._stopping and method not in ("seat.hook",):          # draining: nothing new starts; the caller asks again once the manager is back
                        raise Pending("the manager is restarting")
                    if self._ready is not None and not self._ready.is_set():       # starting: hold the request until the seats are re-attached, then run it once
                        try:
                            await asyncio.wait_for(self._ready.wait(), START_HOLD_S)
                        except asyncio.TimeoutError:
                            raise Pending("the manager is still starting")
                    if scope == "client":
                        if method not in CLIENT_METHODS:
                            raise Refused("a client's token may read events, keep its cursor and follow channels, send messages and ask who is online")
                        params["client_id"] = client
                    elif scope is not None:
                        if method not in SEAT_SCOPE_METHODS:
                            raise Refused("a seat's own token may only be used for that seat's hooks, status line, channel and tools")
                        if params.get("seat_id") not in (None, scope):
                            raise Refused("a seat's own token works for that seat only")
                        params["seat_id"] = scope
                    if method == "events.subscribe":
                        sub = Sub(seat=params.get("seat_id"), kinds=set(params.get("kinds") or []), q=asyncio.Queue(), held=[])
                        cid = params.get("client_id") if params.get("client_id") in self.clients else None
                        if scope == "client" and self._service_owned(params.get("seat_id"), client):
                            cid, sub["scope_client"] = None, client          # the owner's stream for its own service seat: no cursor, no replay, nothing kept (see publish)
                        missed = False
                        since = params.get("since")
                        if cid:                                # a registered client resumes from its own durable cursor
                            sub["client"] = cid
                            sub["drop_quiet"] = bool((params.get("filter") or {}).get("drop_quiet"))
                            c = self.clients[cid]
                            if params.get("reset_cursor"):
                                missed, c["cursor"], since = bool(c["cursor"]), self.log.head(), None
                                self._save_clients()
                            elif not since:
                                since = c["cursor"]
                        try:
                            backlog = self.log.since(since) if since else []
                        except store.CursorTooOld:
                            raise Refused("cursor_too_old: that event id is not in the log any more, so nothing was replayed")
                        if cid:
                            c = self.clients[cid]
                            backlog = [e for e in backlog if e["kind"] != "message" or e.get("channel") in c["follow"]]
                            self.client_conns[cid] = sub
                            if c.get("paused"):
                                sub["held"], backlog = backlog, []
                        self.subs.add(sub)
                        if not sub["held"]:                     # what the client will receive: its own seat and kinds only, so `replayed` is exact (90af4a0a)
                            backlog = [ev for ev in backlog if (not sub["seat"] or ev.get("seat_id") == sub["seat"]) and (not sub["kinds"] or ev["kind"] in sub["kinds"])]
                        await send({"id": rid, "ok": True, "result": {"subscribed": True, "replayed": len(backlog), **({"missed": True} if missed else {})}})
                        if params.get("snapshot"):
                            # A subscriber that asks (DevFlow's seat feed) is told each living seat's real state once per connect, so it does not matter whether the manager or the
                            # subscriber restarted first: an idle seat emits nothing on its own, and a drive-mode goal queued across a restart waited for it for ever (Zelenka, 15 Nov).
                            if not sub["kinds"] or "seat.state" in sub["kinds"]:
                                for seat in list(self.seats.values()):
                                    if seat.rec["state"] == "ended" or seat.rec.get("observe") or seat.rec.get("service") or seat.rec.get("job") or (sub["seat"] and seat.id != sub["seat"]):
                                        continue
                                    await send({"event": {"event_id": ulid(), "seat_id": seat.id, "kind": "seat.state", "ts": now_ms(), "host": self.host,
                                                          "state": seat.rec["state"], "detail": "snapshot at connect", "seq": getattr(seat.tracker, "state_seq", 0)}})
                        for ev in backlog:
                            if (not sub["seat"] or ev.get("seat_id") == sub["seat"]) and (not sub["kinds"] or ev["kind"] in sub["kinds"]):
                                await send({"event": ev})
                        async def watch_eof():  # the client hanging up must end the stream, or shutdown waits for it forever
                            while await reader.read(4096):
                                pass
                            sub["q"].put_nowait(None)
                        eof = asyncio.ensure_future(watch_eof())
                        try:
                            while True:
                                ev = await sub["q"].get()
                                if ev is None:
                                    break
                                await send({"event": ev})
                        finally:
                            eof.cancel()
                        break
                    if method == "seat.channel":
                        seat = self._seat(params)
                        q = asyncio.Queue()
                        seat.channels.add(q)
                        self._channel_recovery_attempts.pop(seat.id, None)
                        self._channel_recovery_asked.discard(seat.id)
                        await send({"id": rid, "ok": True, "result": {"attached": True}})
                        self._flush_hold(seat)

                        async def watch_eof2():
                            while await reader.read(4096):
                                pass
                            q.put_nowait(None)
                        eof2 = asyncio.ensure_future(watch_eof2())
                        try:
                            while True:
                                env = await q.get()
                                if env is None:
                                    break
                                await send({"deliver": env})
                        finally:
                            eof2.cancel()
                            seat.channels.discard(q)
                            if (not seat.channels and not self._stopping and self.seats.get(seat.id) is seat
                                    and seat.rec.get("state") != "ended" and seat.rec.get("route") == "channel"
                                    and not seat.rec.get("observe")):
                                w = getattr(seat, "channel_watch_task", None)
                                if w is None or w.done():
                                    seat.channel_watch_task = asyncio.get_running_loop().create_task(self._channel_watch(seat))
                        break
                    fn = {"seat.list": self.seat_list, "seat.start": self.seat_start_new, "seat.stop": self.seat_stop, "seat.restart": self.seat_restart,
                          "seat.adopt": self.seat_adopt, "seat.attach": self.seat_attach, "seat.observe": self.seat_observe,
                          "conversation.check": self.conversation_check, "seat.switch": self.seat_switch, "seat.interrupt": self.seat_interrupt, "seat.compact": self.seat_compact, "seat.hook": self.seat_hook, "seat.status": self.seat_status, "seat.keys": self.seat_keys, "seat.screen": self.seat_screen, "seat.upgrade_terminal": self.seat_upgrade_terminal, "seat.terminal_target": self.seat_terminal_target, "seat.terminal": self.seat_terminal, "seat.terminal_read": self.seat_terminal_read, "seat.terminal_input": self.seat_terminal_input, "seat.terminal_close": self.seat_terminal_close, "seat.set_model": self.seat_set_model, "seat.set_effort": self.seat_set_effort, "seat.goal": self.seat_goal, "goal.snapshot": self.goal_snapshot, "seat.set_posts": self.seat_set_posts, "seat.set_driver": self.seat_set_driver, "seat.task_assigned": self.seat_task_assigned, "seat.task_completed": self.seat_task_completed, "seat.task_waiting": self.seat_task_waiting, "seat.task_continuation": self.seat_task_continuation, "seat.message": self.seat_message, "seat.tool": self.seat_tool, "seat.api": self.seat_api, "seat.wait_pc_free": self.seat_wait_pc_free, "host.report": self.host_report,
                          "notify.closed": self.notify_closed, "notify.died": self.notify_died, "client.register": self.client_register, "subscription.ack": self.subscription_ack,
                          "subscription.follow": self.subscription_follow, "subscription.unfollow": self.subscription_unfollow,
                          "subscription.pause": self.subscription_pause, "subscription.resume": self.subscription_resume, "who": self.who, "job.run": self.job_run, "job.get": self.job_get, "job.list": self.job_list, "job.cancel": self.job_cancel, "seat.move": self.seat_move, "seat.relocate": self.seat_relocate, "seat.pin": self.seat_pin, "peer.status": self.peer_status_report, "seat.tools": self.seat_tools_check, "tool.stats": self.tool_stats, "usage.stats": self.usage_stats, "usage.quota": self.usage_quota, "model.select": self.model_select, "seat.owner": self.seat_owner, "seat.runtime_error": self.seat_runtime_error, "seat.runtime_ok": self.seat_runtime_ok, "logins.changed": self.logins_changed, "message": self.client_message, "request": self.request, "request.cancel": self.request_cancel, "request.status": self.request_status,
                          "service.start": self.service_start, "service.prompt": self.service_prompt, "service.interrupt": self.service_interrupt, "service.stop": self.service_stop}.get(method)
                    if not fn:
                        raise Refused("that method is not supported")
                    self._inflight += 1
                    try:
                        result = await fn(params)
                    finally:
                        self._inflight -= 1
                        if self._inflight == 0 and self._drained is not None:
                            self._drained.set()
                    await send({"id": rid, "ok": True, "result": result})
                except PeerBusy as e:
                    await send({"id": rid, "ok": False, "error": {"reason": str(e), "pending": True, "peer_busy": True, "retry_ms": 1000}})
                except Pending as e:
                    await send({"id": rid, "ok": False, "error": {"reason": str(e), "pending": True, "retry_ms": 500}})
                except Refused as e:
                    await send({"id": rid, "ok": False, "error": {"reason": str(e)}})
                except ClientGone:
                    raise
                except Exception as e:  # a bug must answer the caller, not drop the connection silently
                    # Say which call (and for a hook, which event) and where it failed: a bare message left the SM-B1 line unfindable for hours.
                    hook = f" ({params.get('event')})" if method == "seat.hook" and isinstance(params, dict) else ""
                    print(f"agentd: {method}{hook} failed: {e!r}\n{traceback.format_exc().rstrip()}", file=sys.stderr, flush=True)
                    await send({"id": rid, "ok": False, "error": {"reason": "the manager hit an internal error"}})
                if method == "seat.channel":                            # only a refused one gets here (a stream that opened ended above)
                    break                                               # SG-2-AB9VN-0066: left open, a channel server that skips the answer waits here for ever with no stream; closed, it asks again
        except (ConnectionError, ClientGone, asyncio.IncompleteReadError):
            pass
        finally:
            self.conns.discard(writer)
            if sub:
                self.subs.discard(sub)
                if sub.get("client") and self.client_conns.get(sub["client"]) is sub:
                    del self.client_conns[sub["client"]]
            writer.close()

    async def serve(self):
        loop = asyncio.get_running_loop()
        self.ino = make_watcher()
        loop.add_reader(self.ino.fd, self._on_inotify)
        try:                      # the early warning for our own memory: the kernel's memory.events file, watched through the same inotify instance
            self.memwatch = MemoryWatch(self.ino, self._memory_alert)
            self.memwatch.start()
        except Exception as e:
            print(f"agentd: memory watch not started: {e!r}", file=sys.stderr, flush=True)
        for s in self.seats.values():  # nothing runs until `adopt`: a restart re-adopts on purpose, with a report
            pass
        os.makedirs(self.seat_sock_dir, mode=0o750, exist_ok=True)
        agid = user_isolation.agent_group_gid()
        if agid is not None:
            try:
                os.chown(self.seat_sock_dir, -1, agid)
                os.chmod(self.seat_sock_dir, 0o750)
            except OSError:
                os.chmod(self.seat_sock_dir, 0o755)
        else:
            os.chmod(self.seat_sock_dir, 0o700)
        for sp in (self.sock_path, self.seat_sock_path):
            try:
                os.unlink(sp)
            except FileNotFoundError:
                pass
        old = os.umask(0o177)
        server = await asyncio.start_unix_server(self.handle_conn, path=self.sock_path, limit=SOCKET_LINE_LIMIT)
        seat_server = await asyncio.start_unix_server(
            lambda r, w: self.handle_conn(r, w, seat_only=True),
            path=self.seat_sock_path, limit=SOCKET_LINE_LIMIT,
        )
        self.peer_server = None
        if self.peer_cfg and self.peer_cfg["listen"]:
            host, port = peerlink.split_address(self.peer_cfg["listen"])
            self.peer_server = await asyncio.start_server(self.handle_peer_conn, host, port, limit=peerlink.PEER_LINE_LIMIT)
            print(f"agentd: peer link listening on {self.peer_cfg['listen']}", flush=True)
        for pr in (self.peer_cfg or {}).get("peers", []):
            asyncio.get_running_loop().create_task(self._peer_dialer(pr))
        os.umask(old)
        os.chmod(self.sock_path, 0o600)
        if agid is not None:
            try:
                os.chown(self.seat_sock_path, -1, agid)
                os.chmod(self.seat_sock_path, 0o660)
            except OSError:
                # systemd --user may predate the service user joining devflow-agent; self.dir is 0700 so
                # only root's agent-launch bind mount exposes seat-sock, and seat_only requires seat.token.
                os.chmod(self.seat_sock_path, 0o666)
        else:
            os.chmod(self.seat_sock_path, 0o600)
        self._ready = asyncio.Event()
        self._drained = asyncio.Event()
        await self.seat_adopt({})
        try:
            self.holder.ensure_server()
        except RuntimeError as e:
            print(f"agentd: {e}", file=sys.stderr, flush=True)
        self._set_closed_hook()
        self._ready.set()                 # the seats are re-attached: requests held since the socket opened now run, each once
        loop.create_task(release_notice.deliver(self))     # a restart that skipped release_preflight is said out loud, now that the seats' channel links are back
        loop.create_task(self._sweep())
        loop.create_task(self._idle_heartbeats())
        loop.create_task(self._confirm_watch())
        loop.create_task(self._outbox_loop())
        try:
            from .reminder_scheduler import ReminderScheduler
            self.reminder_scheduler = ReminderScheduler(self)
            self.reminder_scheduler.start()
        except Exception as e:
            print(f"agentd: reminder scheduler not started: {e!r}", file=sys.stderr, flush=True)
        if not self.single_host:
            try:
                from .pc_guard_wake import PcGuardWake
                self.pc_guard_wake = PcGuardWake(self)
                self.pc_guard_wake.start(self.ino)
            except Exception as e:
                print(f"agentd: pc_guard_wake not started: {e!r}", file=sys.stderr, flush=True)
        if self.runtime_updater is not None:
            self.runtime_updater.start(self.ino, loop)
        if self.model_discovery_schedule is not None:
            self.model_discovery_schedule.start(loop)
        print(f"agentd {PROTOCOL} on {self.host} listening on {self.sock_path}", flush=True)
        try:
            await asyncio.Event().wait()  # run until cancelled (serve_forever would wait for open streams before we could end them)
        finally:
            self._stopping = True            # from here a new request is answered "restarting"; the calls running now are allowed to finish (be637f69)
            if self.model_discovery_schedule is not None:
                self.model_discovery_schedule.close()
            if self.runtime_updater is not None:
                self.runtime_updater.close()
            for sub in list(self.subs):  # end every open stream first, or closing the server waits for them forever
                if "manager.stopping" in sub["kinds"]:      # a client that asked for it is told first, so it holds its open requests instead of reading the drop as a failure (90af4a0a)
                    sub["q"].put_nowait({"event_id": ulid(), "kind": "manager.stopping", "ts": now_ms(), "host": self.host})
                sub["q"].put_nowait(None)
            if any("manager.stopping" in sub["kinds"] for sub in self.subs):
                await asyncio.sleep(0.2)                    # let the streams write the notice before the connections are closed
            if self._inflight:                              # drain: wait for the event that the last running call ended (no polling), at most DRAIN_S
                self._drained.clear()
                try:
                    await asyncio.wait_for(self._drained.wait(), DRAIN_S)
                except asyncio.TimeoutError:
                    print(f"agentd: stopping with {self._inflight} call(s) still running after {DRAIN_S:g} s", file=sys.stderr, flush=True)
                await asyncio.sleep(0.1)                    # the answers are written before the connections close
            for seat in self.seats.values():
                self._cancel_reset_timer(seat)
                self._cancel_long_turn(seat)
                for q in list(seat.channels):
                    q.put_nowait(None)
            for ad in list(self.adapters.values()):
                ad.close()
            for seat in self.seats.values():
                if seat.context_refresh:
                    seat.context_refresh.cancel()
                self._close_context(seat)
            server.close()
            seat_server.close()
            for w in list(self.conns):  # an idle client (the channel server's call link) would otherwise keep the server open
                w.close()
            try:
                await server.wait_closed()
            finally:
                loop.remove_reader(self.ino.fd)
                self.ino.close()  # this machine allows only 128 inotify instances per user, so never leak one

    def _set_closed_hook(self):
        scripts = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        base = f"env AGENTD_STATE={shlex.quote(self.dir)} PYTHONPATH={shlex.quote(scripts)} {shlex.quote(sys.executable)} -m agentd"
        self.holder.set_died_hook(f"{base} notify-died #{{session_name}}")
        return self.holder.set_closed_hook(f"{base} notify-closed #{{hook_session_name}}")

    async def _idle_heartbeats(self):
        """DevFlow's online rule needs a fresh lastSeen, so a bridged seat checks in at least every 30 s, and every 8 s while it works (the
        busy gates trust a report under 15 s old). The look is every second and costs nothing, so a working seat reports 8 to 9 s apart;
        a 10 s look made it 8 to 11 s (measured by Thorne, 9 Nov). (The one timer that stays until DevFlow can take "this seat is alive"
        from the manager's own report.)"""
        while True:
            await asyncio.sleep(1)
            for s in list(self.seats.values()):
                if s.bridge and s.bridge.joined and s.rec["state"] != "ended" and s.bridge.due(s.rec["state"]):
                    self._bg(s.bridge.heartbeat, s.rec["state"], None)
                self._repost_context(s)

    def _repost_context(self, seat):
        """DevFlow shows a context reading only while it is under 15 minutes old (lib/context-health/merge.ts), and the status line speaks only when a turn changes the
        figure. A seat that is idle, or at the same figure for a quarter of an hour, or just re-adopted by a restarted manager, would lose its CTX bar (14 Nov: the four server
        seats). So the last figure is said again every four minutes, on the same tick as the alive report. No new timer. It says nothing until the seat has a figure."""
        st = seat.rec.get("status") or {}
        if st.get("context_pct") is None or not seat.bridge or not seat.bridge.joined or seat.rec["state"] == "ended":
            return
        now = now_ms()
        if now - getattr(seat, "context_posted_ms", 0) < getattr(self, "context_repost_ms", 240_000):
            return
        seat.context_posted_ms = now
        self._bg(seat.bridge.context_health, seat.id, dict(st), seat.rec.get("session_ref") if seat.rec.get("runtime", "claude") == "claude" else None)

    def _sweep_dialog_check(self, seat):
        """Catch a Claude Code modal dialog that appeared while working (or idle with no incoming message),
        and release a dialog-blocked seat once a person dismisses it in the terminal."""
        if (seat.rec.get("runtime") or "claude") != "claude" or seat.rec.get("observe"):
            return False
        st = seat.rec.get("state")
        if st == "blocked":
            return self._dialog_recheck(seat)
        if st == "working":
            last_act = getattr(seat, "long_turn_activity_ms", 0) or getattr(seat, "long_turn_started_ms", 0)
            quiet_ms = int(getattr(self, "dialog_quiet_ms", 30_000))
            if last_act and (now_ms() - last_act) < quiet_ms:
                return False
            return self._block_on_dialog(seat, "a Claude Code dialog appeared during a working turn")
        if st == "idle":
            if self._answer_approved_add_dir_prompt(seat):
                return True
            if self._answer_dev_channel_prompt(seat):
                return True
            if self._dismiss_optional_prompt(seat):
                return True
            return self._block_on_dialog(seat, "a Claude Code dialog appeared in the terminal")
        return False

    async def _sweep(self):
        """Safety net only: the tmux hook reports a closed session. This catches one the hook could not report,
        and catches Claude modal dialogs that appeared mid-turn without emitting a transcript or hook event."""
        while True:
            await asyncio.sleep(30)
            if self.pc_guard_wake is not None and self.pc_guard_wake.has_waiters():
                try:
                    self.pc_guard_wake.check_and_wake("sweep")
                except Exception as e:
                    print(f"agentd: pc_guard_wake sweep failed: {e!r}", file=sys.stderr, flush=True)
            for s in list(self.seats.values()):
                if s.rec["state"] == "ended" or s.rec.get("observe") or getattr(s, "cold_native_id", None):
                    continue
                if not self.holder.has(s.rec["tmux"]):
                    if not await self._recover_antigravity_crash(s):
                        self._end(s, "session gone")
                elif (info := self.holder.dead_info(s.rec["tmux"])):
                    if not await self._recover_antigravity_crash(s, info):
                        self._end_crashed(s, info)
                else:
                    try:
                        self._sweep_dialog_check(s)
                    except Exception as e:
                        self._fault(s, "dialog sweep", e)


class Refused(Exception):
    pass


class FailoverUnknown(Refused):
    """A failover switch whose outcome is not known: the request may have reached the manager, or still may. Never worded as 'holds' and never sent again (F8)."""


class SwitchBusy(Refused):
    """A switch was refused only because the seat is not at rest right now. The same switch may be queued for its next idle moment (`when_idle`)."""


class Pending(Refused):
    """Not a refusal in the usual sense: the request was NOT run, because the manager is starting or stopping. The client holds it and asks again (be637f69)."""


class PeerBusy(Pending):
    """The other machine's manager has not answered yet. The call is still going in the background, so the client asks again with the same id (or reads
    `request.status`) instead of timing out blind: a slow peer is slow, not gone."""


class ClientGone(Exception):
    """The client's connection ended while the manager was answering it."""


class Sub(dict):
    """A subscriber (a dict that can live in a set)."""
    __hash__ = object.__hash__
