"""The minimum bridge from a manager-owned seat to DevFlow (sprint task "minimum bridge: seat state and read mark").

A wrapper does four things for its agent that DevFlow depends on, and the manager must do the same for a seat it owns:
  1. join the channel as a participant (so the agent exists in DevFlow),
  2. write the session file that collab_helper.py reads (keyed by the Claude process id),
  3. send heartbeats that carry the agent's activity (working, idle) and keep it "online",
  4. mark messages read, so "seen by" and "frozen" stay right.
Same calls and the same fields as scripts/collab-claude.py, so DevFlow cannot tell the difference. Blocking calls run in
threads with a short timeout, and a failure is logged and retried, never allowed to stop the manager."""
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import urllib.parse
import datetime

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import devflow_auth  # noqa: E402  (scripts/devflow_auth.py: adds the agent's token when it is needed)
from jsonl_state_reader import TOOL_LABELS  # noqa: E402  (the wrapper's own words for a tool: "Running command...")
from agentd import wall as wall_rules  # noqa: E402

ACTIVITY = {"working": "working", "tool": "working", "blocked": "working", "idle": "idle", "starting": "idle", "ended": "idle"}
WORKING_HEARTBEAT_S = 8.0   # DevFlow's busy gates (the Escape and Ctrl-C ones) only trust a working report under 15 s old; a wrapper reports every 5 s
LABEL_MIN_S = 1.0       # a changed label goes out at once, but not more than once a second, so a fast run of tool calls is not a flood of posts
NOTIFY_MIN_S = 0.25     # the Live Feed hears about new transcript lines at most four times a second; a burst becomes one trailing note
IDLE_HEARTBEAT_S = 30.0  # DevFlow's online rule needs a fresh lastSeen, so an idle seat still checks in (same as the wrapper)


def activity_label(state, detail=None):
    """The words DevFlow shows next to a working seat, the same ones a wrapper seat shows: a tool with a known label ("Running command..."), an MCP tool
    as "Using qdrant...", another tool as "Using <name>...", "Thinking..." between tools, and "Waiting for approval" while a permission question is
    open (the seat's status stays `working`, so the busy gates do not change). None when the seat is not working. R13+ (Closing plan row 13)."""
    if state == "blocked":
        if detail == "history":
            return "Blocked (history unavailable)"
        if detail == "hooks":
            return "Blocked (hooks unavailable)"
        if detail == "dialog":
            return "Blocked (dialog open)"
        return "Waiting for approval"
    if state == "tool":
        name = str(detail or "")
        if name in TOOL_LABELS:
            return TOOL_LABELS[name]
        if name.startswith("mcp__") and len(name.split("__")) >= 3:
            return f"Using {name.split('__')[1]}..."
        return f"Using {name}..." if name else "Working..."
    if state == "working":
        return "Thinking..."
    return None


def mark_inbox_read(inbox_dir, participant_id, message_id):
    """DevFlow also writes every delivered message to <agent folder>/.claude/inbox-<participant>.json as unread. The wrapper marks it read when it
    takes the message in; a manager seat must do the same, or a wrapper started later (the switch back) is handed old messages again.
    Returns True when an entry was marked."""
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", participant_id or "")[:50]
    path = os.path.join(inbox_dir, f"inbox-{safe}.json")
    try:
        with open(path) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return False
    changed = False
    for m in (data.get("messages") or []) if isinstance(data, dict) else []:
        if isinstance(m, dict) and m.get("id") == message_id and not m.get("read"):
            m["read"] = True
            changed = True
    if not changed:
        return False
    tmp = f"{path}.agentd.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)
    return True


def mark_wrapper_state(folder, message_id, timestamp, keep=500):
    """The wrapper keeps two files in the agent's .claude folder: collab-cursor.json (the newest message it processed) and injected-ids.json (ids it
    already typed in). A wrapper started on the switch back catches up from them. A manager seat keeps both current, so nothing already answered
    is delivered again. The cursor only moves forward."""
    def write(path, data):
        tmp = f"{path}.agentd.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(data, f)
        os.replace(tmp, path)
    done = False
    if timestamp:
        path = os.path.join(folder, "collab-cursor.json")
        try:
            with open(path) as f:
                cur = json.load(f)
        except (OSError, ValueError):
            cur = {}
        if isinstance(cur, dict) and str(cur.get("lastPollTimestamp") or "") < str(timestamp):
            cur["lastPollTimestamp"] = timestamp
            cur["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
            write(path, cur)
            done = True
    if message_id:
        path = os.path.join(folder, "injected-ids.json")
        try:
            with open(path) as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = {}
        ids = data.get("ids", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        if message_id not in ids:
            ids = (ids + [message_id])[-keep:]
            out = dict(data) if isinstance(data, dict) else {}
            out["ids"] = ids
            write(path, out)
            done = True
    return done


class Bridge:
    def __init__(self, base=None, session_dir="/tmp", timeout=5, clock=time.time):
        self.api = (base or os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/") + "/api/collab"
        self.session_dir, self.timeout, self.clock = session_dir, timeout, clock
        self.channel_id = self.channel_name = self.participant_id = self.name = None
        self.pid, self.cwd, self.joined = None, None, False
        self.team_lead = None
        self.channel_team_lead = None
        self.channel_owner = None
        self.wall = None        # set for the walled trip PA: a function giving the names its posts may @mention (wall.py)
        self.is_test_channel = False
        self.alerts_enabled = False
        self.files = []
        self.last_activity, self.last_beat = None, 0.0
        self.label, self.label_sent = None, None   # the words for what the seat is doing now, and the ones DevFlow was last given
        self.notify_lock, self.last_notify, self.notify_pending = threading.Lock(), 0.0, False
        self.errors = []
        self.lock = threading.Lock()
        self.beat_lock = threading.Lock()   # heartbeats go out in the order they were decided

    # ---- HTTP ----------------------------------------------------------------------------------------------
    def _post(self, payload, url=None, extra_headers=None, timeout=None):
        req = devflow_auth.request(url or self.api, data=json.dumps(payload).encode(), headers=dict({"Content-Type": "application/json"}, **(extra_headers or {})), method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
                return json.loads(r.read().decode())
        except urllib.error.HTTPError as e:
            try:
                return json.loads(e.read().decode())
            except Exception:
                return {"success": False, "error": f"HTTP {e.code}"}
        except Exception as e:
            self.errors.append(str(e))
            return {"success": False, "error": str(e), "transport": True}      # no answer came back (a timeout, a refused or dropped connection): DevFlow may or may not have taken it

    def _host(self, tmux_session=None, model=None):
        import socket
        return {"hostId": os.environ.get("DEVFLOW_HOST_ID") or socket.gethostname(), "pid": self.pid, "wrapperPid": None,
                "tmuxSession": tmux_session, "cwd": self.cwd, "model": model}

    # ---- the four jobs -------------------------------------------------------------------------------------
    def join(self, channel_id, name, pid, cwd, channel_name=None, tmux_session=None, model=None, force=False):
        self.channel_id, self.channel_name, self.name, self.pid, self.cwd = channel_id, channel_name, name, pid, cwd
        payload = {"action": "join", "channelId": channel_id, "host": self._host(tmux_session, model),
                   "participant": {"name": name, "type": "claude-terminal", "source": "agentd session manager", "pid": pid, "projectPath": cwd}}
        # The server's immutable testRun mark is the authority, never a test-like
        # name or an agent-supplied flag. Declare both fields: the route checks the
        # top-level field and the stored participant must stay explicitly throwaway.
        try:
            url = self.api + "?" + urllib.parse.urlencode({"channelId": channel_id, "limit": 1})
            with urllib.request.urlopen(devflow_auth.request(url), timeout=self.timeout) as r:
                channels = json.loads(r.read().decode()).get("channels", [])
            marked = any(ch.get("id") == channel_id and isinstance(ch.get("testRun"), dict) and ch["testRun"].get("id") for ch in channels)
        except Exception:
            marked = False                             # a failed lookup must not grant a test declaration
        if marked:
            payload["throwaway"] = True
            payload["participant"]["throwaway"] = True
        if force:  # only when the caller says so: it clears an earlier removal of this participant
            payload["force"] = True
        res = self._post(payload)
        if res.get("duplicate"):
            return {"ok": False, "duplicate": True, "reason": "DevFlow already has a live copy of this agent"}
        if not res.get("success"):
            return {"ok": False, "reason": res.get("error") or "DevFlow refused the join", **({"transport": True} if res.get("transport") else {})}
        self.participant_id, self.joined = res.get("participantId"), True
        ch = res.get("channel") or {}
        test_run = ch.get("testRun")
        self.is_test_channel = bool(isinstance(test_run, dict) and str(test_run.get("id") or "").strip())
        self.alerts_enabled = bool(ch.get("alerts") or (ch.get("settings") or {}).get("alerts"))
        lead = self._extract_team_lead(ch)
        self.channel_team_lead = lead or None                         # the channel's Team Lead, even when this seat IS the Team Lead (SG-1-PSS7M-0244)
        self.team_lead = lead if lead and lead != name else None      # who is told about work with no task, and about an ending with a task open
        people = [q for q in ch.get("participants", []) if q.get("type") == "user" and q.get("name")]
        owner = next((q for q in people if ch.get("ownerId") and q.get("id") == ch.get("ownerId")), None) or (people[0] if people else None)
        self.channel_owner = owner["name"] if owner and owner["name"] != name else None   # who is told when no Team Lead sits above this seat (SG-1-PSS7M-0154)
        self.write_session_files(res)
        return {"ok": True, "participant_id": self.participant_id, "cursor": self._lastread(res)}

    @staticmethod
    def _extract_team_lead(ch):
        if not isinstance(ch, dict):
            return None
        tid = ch.get("teamLeadId")
        if not tid:
            return None
        for p in ch.get("participants", []) or []:
            if isinstance(p, dict) and p.get("id") == tid and p.get("name"):
                return str(p["name"])
        for a in ((ch.get("roster") or {}).get("agents") or []):
            if isinstance(a, dict) and (a.get("participantId") == tid or a.get("id") == tid) and a.get("name"):
                return str(a["name"])
        return None

    def lookup_team_lead(self, timeout=4):
        """Read-only lookup of this channel's Team Lead from DevFlow, used by _restore_bridge to heal pre-0244 records (SG-1-PSS7M-0245)."""
        if not self.channel_id:
            return None
        try:
            req = devflow_auth.request(self.api, method="GET")
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = json.loads(r.read().decode("utf-8"))
            for ch in data.get("channels", []) or []:
                if isinstance(ch, dict) and ch.get("id") == self.channel_id:
                    return self._extract_team_lead(ch)
        except Exception:
            return None
        return None

    def post(self, content, mentions=None, message_id=None, client_metadata=None, timeout=None, *, reply_to=None):
        """Post one plain message to the seat's own channel (the once-per-outage alert, the posted reply, the copy of a direct message).
        With `message_id` the message keeps the sender's id, and posting it again is answered as a duplicate."""
        if not self.joined:
            return {"success": False, "error": "not joined"}
        if self.wall:                                # a walled seat's words reach nobody it may not answer (wall.py)
            allowed = self.wall()
            content, mentions = wall_rules.allowed_text(content, allowed), wall_rules.allowed_mentions(mentions, allowed)
        payload = {"action": "message", "channelId": self.channel_id, "participantId": self.participant_id,
                   "content": content, "mentions": mentions or []}
        if message_id:
            payload["clientMessageId"] = message_id
        if reply_to:
            payload["replyTo"] = reply_to
        if client_metadata:                          # DevFlow keeps only this one namespaced key (for example the sign-in button)
            payload["metadata"] = {"client": client_metadata}
        return self._post(payload, timeout=timeout)

    def answered_messages(self, items):
        """Confirm answers from stored messages, independent of the program/turn that sent them.
        items are (incoming id, sender name, reply channel, incoming timestamp). Never use
        turn start as the lower bound: the reply may already have landed before message.seen.
        Read without recipient filtering so the seat's targeted outgoing posts are included.
        """
        def instant(value):
            if not isinstance(value, str):
                return None
            try:
                return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
            except ValueError:
                return None

        answered = set()
        groups = {}
        for mid, who, channel, stamp in items:
            at = instant(stamp)
            groups.setdefault(channel or self.channel_id, {})[mid] = (who, at)
        for channel, expected in groups.items():
            dated = [at for _, at in expected.values() if at is not None]
            earliest = min(dated) if dated else None
            # Page backwards through history, including archives. Assign exact links before
            # using unlinked messages so a vague reply cannot consume an exact target.
            query = {"channelId": channel, "before": datetime.datetime.now(datetime.timezone.utc).isoformat(), "limit": 200}
            replies = {}
            while True:
                url = self.api + "?" + urllib.parse.urlencode(query)
                with urllib.request.urlopen(devflow_auth.request(url), timeout=self.timeout) as r:
                    data = json.loads(r.read().decode())
                messages = data.get("messages", [])
                for msg in messages:
                    if msg.get("channelId", channel) != channel or (msg.get("from") or {}).get("id") != self.participant_id:
                        continue
                    client_kind = ((msg.get("metadata") or {}).get("client") or {}).get("kind")
                    if client_kind in ("devflow.wait-notice", "devflow.delivery-notice") or str(msg.get("id") or "").startswith("task-wait:"):
                        continue
                    raw_content = str(msg.get("content") or "")
                    if re.search(r"'s task \"[^\"]+\" \([A-Za-z0-9_-]+\) is waiting on you:", raw_content):
                        continue
                    route = (msg.get("metadata") or {}).get("crossChannel") or {}
                    if channel != self.channel_id and route.get("sourceChannelId") != self.channel_id:
                        continue
                    stamp = instant(msg.get("timestamp"))
                    content = msg.get("content")
                    rt = msg.get("replyTo")
                    linked = rt.get("id") if isinstance(rt, dict) else (rt if isinstance(rt, str) else None)
                    if not msg.get("id") or stamp is None or not isinstance(content, str) or not content.strip():
                        continue
                    if earliest is not None and stamp < earliest and linked not in expected:
                        continue
                    replies[msg["id"]] = (stamp, content, msg.get("mentions"), linked)
                valid_stamps = [(at, m["timestamp"]) for m in messages if (at := instant(m.get("timestamp"))) is not None]
                if not data.get("hasMore") or not valid_stamps:
                    break
                oldest_at, oldest = min(valid_stamps)
                if (earliest is not None and oldest_at < earliest) or oldest == query["before"]:
                    break
                query = {"channelId": channel, "before": oldest, "limit": 200}

            for stamp, _content, _mentions, linked in replies.values():
                if linked in expected:
                    at = expected[linked][1]
                    if at is None or at <= stamp:
                        answered.add(linked)
            for stamp, content, mentions, linked in sorted(replies.values(), key=lambda reply: reply[0]):
                if linked in expected:
                    continue
                names = re.findall(r"@([A-Za-z0-9_-]+)", content)
                mention_tokens = set()
                for m_item in (mentions or []):
                    if isinstance(m_item, str) and m_item.strip():
                        mention_tokens.add(m_item.strip().casefold())
                    elif isinstance(m_item, dict):
                        for key in ("name", "id"):
                            val = m_item.get(key)
                            if isinstance(val, str) and val.strip():
                                mention_tokens.add(val.strip().casefold())
                matching = []
                for mid, (who, at) in expected.items():
                    if mid in answered or at is None or at > stamp:
                        continue
                    who_cf = str(who or "").strip().casefold()
                    mentioned = (not names and not mention_tokens) or (who_cf and who_cf in mention_tokens) or bool(
                        who and re.search(r"@" + re.escape(who) + r"(?![A-Za-z0-9_-])", content, re.I)
                    )
                    if mentioned:
                        matching.append((at, mid))
                if matching:
                    # A single unlinked reply is one answer. The nearest preceding
                    # unanswered input with the right sender is its best match.
                    answered.add(max(matching)[1])
        return answered

    def publish_artifact(self, title, filename, data, source_path, channel_id=None):
        """Put a file in a channel's artifact panel (the Agent API's artifacts.publish, as this seat). `channel_id` is another channel when the reply goes
        there (the seat is not a member, so its own channel names who it is). Returns (artifact id, None) or (None, why)."""
        import base64
        if not self.joined:
            return None, "not joined"
        target = channel_id or self.channel_id
        payload = {"action": "artifacts.publish", "channelId": target, "participantId": self.participant_id, "title": title, "filename": filename,
                   "contentBase64": base64.b64encode(data).decode("ascii"), "sourcePath": source_path}
        if target != self.channel_id:
            payload["sourceChannelId"] = self.channel_id
        res = self._post(payload, url=self.api.rsplit("/api/collab", 1)[0] + "/api/agent", extra_headers=devflow_auth.agentd_token_headers(), timeout=60)
        art = ((res.get("data") or {}).get("artifact") or {}) if res.get("success") else {}
        return (art.get("id"), None) if art.get("id") else (None, str(res.get("error") or "DevFlow refused it")[:120])

    def agent_api(self, body, timeout=180):
        """One call to DevFlow's /api/agent under this seat's identity, carrying the manager's own token (the seat has none). The caller has already fixed the channel and
        participant. Returns DevFlow's JSON answer, or {"success": False, "error": ...}."""
        return self._post(body, url=self.api.rsplit("/api/collab", 1)[0] + "/api/agent", extra_headers=devflow_auth.agentd_token_headers(), timeout=timeout)

    def find_targets(self, name, channel=None):
        """Channel participants and roster agents with this exact name (collab.find_agents). Returns (matches, unknown_channel), or (None, False)
        when DevFlow could not be asked (never guess)."""
        if not self.joined:
            return None, False
        payload = {"action": "collab.find_agents", "name": name, **({"channel": channel} if channel else {})}
        res = self._post(payload, url=self.api.rsplit("/api/collab", 1)[0] + "/api/agent", extra_headers=devflow_auth.agentd_token_headers())
        if not res.get("success"):
            return None, False
        data = res.get("data") or {}
        return list(data.get("matches") or []), bool(data.get("unknownChannel"))

    def find_agents(self, name, channel=None):
        """Roster agents and channel participants with this exact name (the Agent API's collab.find_agents)."""
        matches, _unknown = self.find_targets(name, channel)
        return matches

    def post_cross_channel(self, target_channel_id, content, mentions=None, client_metadata=None, *, target_participant_id=None, message_id=None, reply_to=None):
        """Answer in another channel without joining it: the Agent API's collab.cross_channel_message, as the helper's --channel does, under this
        seat's own identity (plan Natural-replies R4)."""
        if not self.joined:
            return {"success": False, "error": "not joined"}
        if self.wall:
            allowed = self.wall()
            kept = wall_rules.allowed_mentions(mentions, allowed)
            if mentions and not kept:
                return {"success": False, "error": "the walled trip PA may only answer someone who wrote to it"}
            if len(kept) != len(mentions or []):
                target_participant_id = None
            content, mentions = wall_rules.allowed_text(content, allowed), kept
            if "@" not in content:
                return {"success": False, "error": "the walled trip PA may only answer someone who wrote to it"}
        payload = {"action": "collab.cross_channel_message", "sourceChannelId": self.channel_id, "sourceParticipantId": self.participant_id,
                   "targetChannelId": target_channel_id, "content": content, "mentions": mentions or []}
        if target_participant_id:
            payload["targetParticipantId"] = target_participant_id
        if message_id:
            payload["clientMessageId"] = message_id
        if reply_to:
            payload["replyTo"] = reply_to
        if client_metadata:
            payload["metadata"] = {"client": client_metadata}
        # /api/agent trusts no caller without its token (a call from "this machine" is not enough), so this one call carries the manager's own.
        return self._post(payload, url=self.api.rsplit("/api/collab", 1)[0] + "/api/agent", extra_headers=devflow_auth.agentd_token_headers())

    def _lastread(self, res):
        for p in (res.get("channel") or {}).get("participants", []):
            if p.get("id") == self.participant_id:
                return p.get("lastRead") or p.get("joinedAt")
        return None

    def write_session_files(self, join_result=None):
        """What collab_helper.py reads. It finds this file from the Claude pid (or an ancestor), so nothing else is needed."""
        data = {"channelId": self.channel_id, "participantId": self.participant_id, "displayName": self.name,
                "channelName": self.channel_name or "Unknown", "pid": self.pid, "agentType": "claude", "projectPath": self.cwd,
                "homeChannelId": self.channel_id}
        paths = [os.path.join(self.session_dir, f"collab-session-{self.pid}.json")]
        if self.cwd:
            paths.append(os.path.join(self.cwd, ".claude", f"collab-session-{self.pid}.json"))
        ready = os.path.join(self.session_dir, f"collab-ready-{self.pid}.json")
        for p, body in [(x, data) for x in paths] + [(ready, {"pid": self.pid, "name": self.name, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                                                              "cwd": self.cwd, "wrapperPid": None})]:
            try:
                os.makedirs(os.path.dirname(p), exist_ok=True)
                tmp = p + ".tmp"
                with open(tmp, "w") as f:
                    json.dump(body, f)
                os.replace(tmp, p)
                self.files.append(p)
            except OSError as e:
                self.errors.append(f"could not write {p}: {e}")

    def due(self, state):
        """True when heartbeat(state) would send now. Cheap, so the manager can look at every seat every second without a thread per look."""
        if not self.joined:
            return False
        activity = ACTIVITY.get(state, "idle")
        every = WORKING_HEARTBEAT_S if activity == "working" else IDLE_HEARTBEAT_S
        return activity != self.last_activity or self.clock() - self.last_beat >= every

    def heartbeat(self, state, detail=None, force=False):
        """Send the agent's activity. Sent when it changes, and again every WORKING_HEARTBEAT_S while working (so a busy gate still sees a fresh report)
        or every IDLE_HEARTBEAT_S otherwise (so lastSeen stays fresh). A working seat also carries the words for what it is doing (activity_label):
        a change of words goes out at once (at most once a second), and the periodic beat, which names no tool, repeats the last words instead of
        dropping to a bare "Working..."."""
        if not self.joined:
            return False
        activity = ACTIVITY.get(state, "idle")
        # Decide and send under one lock: two heartbeats raced on their way to DevFlow under load, so "idle" could arrive before the
        # "working" that came first, and DevFlow showed the wrong state until the next periodic beat.
        with self.beat_lock:
            now = self.clock()
            with self.lock:
                if activity != "working":
                    self.label = None
                elif detail is not None or state != "tool":
                    self.label = activity_label(state, detail)     # a tool or a state names the words; a beat with no tool keeps the tool in progress
                label = self.label
                every = WORKING_HEARTBEAT_S if activity == "working" else IDLE_HEARTBEAT_S
                changed_words = label != self.label_sent and now - self.last_beat >= LABEL_MIN_S
                if activity == self.last_activity and not force and now - self.last_beat < every and not changed_words:
                    return False
                self.last_activity, self.last_beat, self.label_sent = activity, now, label
            payload = {"action": "heartbeat", "channelId": self.channel_id, "participantId": self.participant_id, "activityStatus": activity,
                       "host": self._host()}
            if activity == "working" and label:
                payload["activityDetail"] = label
            return bool(self._post(payload).get("success", True))

    def transcript_changed(self):
        """Tell DevFlow this agent's transcript has new lines, so its Live Feed reads them at once instead of looking every 500 ms
        (POST /api/agent-stream/notify). Sent now when it has been quiet, otherwise once more after NOTIFY_MIN_S, so a burst of lines is
        one trailing note and the last line is never left unannounced."""
        if not self.joined or not self.name:
            return False
        with self.notify_lock:
            wait = NOTIFY_MIN_S - (self.clock() - self.last_notify)
            if wait > 0:
                if not self.notify_pending:
                    self.notify_pending = True
                    t = threading.Timer(wait, self._send_notify)
                    t.daemon = True
                    t.start()
                return False
            self.last_notify = self.clock()
        return self._send_notify(pending=False)

    def _send_notify(self, pending=True):
        with self.notify_lock:
            if pending:
                self.notify_pending = False
                self.last_notify = self.clock()
        if not self.joined:
            return False
        return bool(self._post({"agent": self.name}, url=self.api[:-len("/api/collab")] + "/api/agent-stream/notify").get("success"))

    def context_health(self, seat_id, status, session_ref=None):
        """Post the seat's context use (the status line feed) to DevFlow's context-health route, so the CTX bar moves for a manager seat.
        DevFlow accepts it by `managerSeatId`, for the running roster entry that holds this seat. `status` is the manager's seat status record."""
        pct = status.get("context_pct")
        if not self.joined or not isinstance(pct, (int, float)) or isinstance(pct, bool) or not 0 <= pct <= 100:
            return False
        payload = {"channelId": self.channel_id, "participantId": self.participant_id, "contextPercent": pct, "source": "manager", "managerSeatId": seat_id}
        for key, name in (("context_tokens", "contextTokens"), ("context_window_size", "contextWindow")):
            v = status.get(key)
            if isinstance(v, (int, float)) and not isinstance(v, bool) and v >= (1 if key == "context_window_size" else 0):
                payload[name] = v
        if status.get("model"):
            payload["model"] = str(status["model"])[:80]
        if re.fullmatch(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", str(session_ref or "")):
            payload["sessionId"] = session_ref
        return bool(self._post(payload, url=self.api[:-len("/api/collab")] + "/api/agent/context-health").get("success"))

    def compaction_settled(self, seat_id, compaction_id):
        if not self.joined:
            return False
        payload = {"channelId": self.channel_id, "participantId": self.participant_id,
                   "managerSeatId": seat_id, "settledCompactionId": compaction_id}
        return bool(self._post(payload, url=self.api[:-len("/api/collab")] + "/api/agent/context-health").get("success"))

    def delivery_failure(self, message_id, reason):
        """Tell DevFlow a message to this seat did not get through, as the wrappers do: it goes into the delivery stats and the stability alerts
        (POST /api/collab/delivery-status, which raises collab:delivery_failure). The sender is told separately, in the chat."""
        if not self.joined or not message_id:
            return False
        payload = {"messageId": str(message_id), "status": "delivery_failure", "participantId": self.participant_id, "agentName": self.name,
                   "channelId": self.channel_id, "failureReason": str(reason or "unknown")[:200], "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        return bool(self._post(payload, url=self.api + "/delivery-status").get("success"))

    def reconcile_native_receipt(self, message_id, seat_id, receipt_kind="message.seen", received_at_ms=None):
        """Reconcile any retained legacy wrapper-ledger record for this exact message against the manager's native receipt.
        No-op when no legacy record exists; never marks unreceived messages handled."""
        if not self.joined or not message_id or not seat_id:
            return False
        if isinstance(received_at_ms, (int, float)) and received_at_ms > 0:
            ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(received_at_ms / 1000.0))
        else:
            ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        payload = {
            "action": "reconcile_native",
            "receipts": [{
                "channelId": self.channel_id,
                "participantId": self.participant_id,
                "messageId": str(message_id),
                "seatId": str(seat_id),
                "receiptKind": receipt_kind if receipt_kind in ("message.seen", "message.delivered") else "message.seen",
                "receivedAt": ts,
            }],
        }
        res = self._post(payload, url=self.api + "/deliveries")
        return isinstance(res, dict) and "reconciled" in res

    def record_wait_contact(self, task_id, contact):
        """One try at reaching whoever a task waits on, and how it went, written onto the task (POST /api/agentd/wait-contact). Only the manager's own write token is accepted
        there, so a seat cannot write its own receipts. Returns DevFlow's answer; a failure is returned, never raised."""
        if not self.joined or not self.channel_id or not task_id:
            return {"success": False, "error": "not joined"}
        base = self.api.rsplit("/api/collab", 1)[0]
        return self._post({"channelId": self.channel_id, "taskId": task_id, "contact": contact}, url=base + "/api/agentd/wait-contact",
                          extra_headers=devflow_auth.agentd_token_headers())

    def channel_tasks(self):
        """All tasks in the channel from GET /api/collab/tasks, or None when DevFlow could not be asked."""
        if not self.channel_id or not self.participant_id:
            return None
        req = devflow_auth.request(f"{self.api}/tasks?channelId={self.channel_id}", method="GET")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                data = json.loads(r.read().decode())
        except Exception as e:
            self.errors.append(str(e))
            return None
        return data.get("tasks", [])

    def my_open_tasks(self):
        """This agent's in-progress tasks in the channel, as [{id, title}]. None when DevFlow could not be asked (never guess from a failure)."""
        all_tasks = self.channel_tasks()
        if all_tasks is None:
            return None
        return [{"id": t.get("id"), "title": t.get("title")} for t in all_tasks
                if t.get("status") == "in_progress" and t.get("assigneeId") == self.participant_id]

    def pending_cards(self):
        """Open question cards for this channel from GET /api/ask-owner/pending?channelId=...
        Returns the list of pending questions, or None when DevFlow could not be asked (fail closed)."""
        if not self.channel_id:
            return None
        base = self.api.rstrip("/").rsplit("/api/collab", 1)[0]
        url = f"{base}/api/ask-owner/pending?" + urllib.parse.urlencode({"channelId": self.channel_id})
        req = devflow_auth.request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                data = json.loads(r.read().decode())
        except Exception as e:
            self.errors.append(str(e))
            return None
        if not isinstance(data, dict) or not data.get("success") or not isinstance(data.get("questions"), list):
            return None
        return data["questions"]

    def empty_board(self, all_idle, agent=None):
        """Tell DevFlow this channel's board has no sprint work and every seat the manager holds in it is idle (task P2). DevFlow decides what to do and says it once.
        Returns DevFlow's answer ({success, acted}) or {} when it could not be reached."""
        if not self.joined or not self.channel_id:
            return {}
        return self._post({"channelId": self.channel_id, "allIdle": bool(all_idle), **({"agent": agent} if agent else {})}, url=self.api[:-len("/api/collab")] + "/api/agentd/empty-board")

    def refresh_restart(self):
        """Resolve the seat’s managed workspace through DevFlow and return its verified restart result."""
        if not self.joined or not self.channel_id or not self.participant_id:
            return {}
        return self._post({"channelId": self.channel_id, "participantId": self.participant_id}, url=self.api[:-len("/api/collab")] + "/api/agentd/refresh-restart", timeout=180)

    def escalate(self, kind, subject, event, key, detail=None, channel_id=None):
        """Send ONE agent-health escalation via POST /api/agentd/escalate (same key never posts twice; skips paused channels, falls back to non-user Team Lead, never the owner)."""
        if not self.joined or not self.channel_id:
            return {}
        payload = {"channelId": channel_id or self.channel_id, "kind": kind, "subject": subject, "event": event, "key": key}
        if detail:
            payload["detail"] = detail
        base = self.api.rstrip("/").rsplit("/api/collab", 1)[0]
        return self._post(payload, url=f"{base}/api/agentd/escalate")

    def goal_dependencies(self, refs):
        """Re-read the owning stores. Event text never supplies goal wording or readiness."""
        base = self.api.rsplit("/api/collab", 1)[0]
        result = self._post({"refs": refs}, url=base + "/api/agentd/goal-dependencies")
        return result.get("dependencies", []) if result.get("success") else []

    def my_board(self):
        """The channel's tasks with its sprints and phases, as (tasks, sprints, phases), for the sprint driver. None when DevFlow could not be asked."""
        if not self.channel_id or not self.participant_id:
            return None
        req = devflow_auth.request(f"{self.api}/tasks?channelId={self.channel_id}&includeHierarchy=true", method="GET")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                data = json.loads(r.read().decode())
        except Exception as e:
            self.errors.append(str(e))
            return None
        self.paused = bool(data.get("paused"))        # DevFlow says this channel is paused on purpose: the driver leaves it alone (lib/channel-paused.ts)
        return data.get("tasks", []), data.get("sprints", []), data.get("phases", [])

    paused = False

    def mark_read(self, message_timestamp=None):
        if not self.joined:
            return False
        payload = {"action": "mark_read", "channelId": self.channel_id, "participantId": self.participant_id}
        if message_timestamp:
            payload["messageTimestamp"] = message_timestamp
        return bool(self._post(payload).get("success", True))

    def leave(self, exit=None, *, notify=True):
        """`exit` says how the seat ended (reason, crashed, onPurpose, exitStatus, signal), so DevFlow shows the cause in the Agent Drops list
        and marks a crash as crashed (group F)."""
        if self.joined and notify:
            # a seat that ends is not a seat that was removed: without block:false DevFlow blocks the name from rejoining
            payload = {"action": "leave", "channelId": self.channel_id, "participantId": self.participant_id, "block": False}
            if exit:
                payload["exit"] = exit
            self._post(payload)
        self.joined = False
        for p in self.files:
            try:
                os.remove(p)
            except OSError:
                pass
        self.files = []
