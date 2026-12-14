"""The incoming side of the DevFlow bridge: channel messages for a manager-owned seat.

Follows the rule the wrapper follows today (Dixon's study: SG-1/Team/Dixon/bridge-incoming-rule.md):
  * the server decides who gets a message, so subscribe the way the wrapper does (`/api/events` with the seat's participant id);
  * the seat drops only its own messages, system messages that do not mention it, and messages whose `recipients` leave it out;
  * a catch-up read on every connect, with the cursor and a strict "after the cursor" filter;
  * the text is the wrapper's text, built with the wrapper's own helpers (header, reply line, 800-character pointer files, marker),
    so the agent reads the same words it reads today.
Dedupe and the read mark are the manager's (seat.message ids, mark_read on `seen`)."""
import datetime
import importlib.util
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import urllib.request

from .dfbridge import devflow_auth

MAX_CATCHUP = 50
_wrapper_mod = None


def _wrapper():
    """The wrapper's module-level helpers (strip_control_chars, needs_pointer, write_pointer_file, build_pointer_line), loaded once.
    Using its own functions keeps the words identical until the wrapper is retired. None if it cannot be loaded."""
    global _wrapper_mod
    if _wrapper_mod is None:
        try:
            path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "collab-claude.py")
            spec = importlib.util.spec_from_file_location("collab_claude_helpers", path)
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)
            _wrapper_mod = mod
        except BaseException:  # the wrapper exits at import when its program is missing (SystemExit): that must not take the manager down
            _wrapper_mod = False
    return _wrapper_mod or None


def _reply_context(reply_to):
    try:
        from reply_context import format_reply_context  # scripts/reply_context.py
        return format_reply_context(reply_to)
    except Exception:
        return ""


def _is_lead_exception(msg):
    mid = str(msg.get("id") or "")
    if mid.startswith(("team-notice-lead-blocked:", "team-notice-lead-stuck-sprint:")):
        return True
    meta = msg.get("metadata") or {}
    return bool(meta.get("leadException"))


def should_deliver(msg, own_id, own_name=None):
    """Wake decision for a seat (SG-1-PSS7M-0169). Returns (deliver, reason).
    A message wakes this seat when it names them, names nobody (broadcast), replies to them, or is a lead exception.
    Messages naming other participants and not this seat do not wake this seat (they remain in the channel)."""
    sender = (msg.get("from") or {}).get("id", "")
    if sender == own_id:
        return False, "own message"
    if (msg.get("metadata") or {}).get("historyOnly"):
        return False, "history-only copy"
    mentions = msg.get("mentions") or []
    rec = msg.get("recipients")
    reply_from = ((msg.get("replyTo") or {}).get("from") or {}).get("id", "")
    text = str(msg.get("content") or "")
    names_me = (own_id in mentions) or (bool(own_name) and bool(re.search(r"@" + re.escape(own_name) + r"(?![A-Za-z0-9_-])", text, re.I)))
    if _is_lead_exception(msg):
        if names_me or (rec and own_id in rec):
            return True, ""
        return False, "exception notice for another seat"
    if sender == "system" and not names_me:
        return False, "system message that does not mention this seat"
    if reply_from == own_id or names_me:
        return True, ""
    if rec and own_id not in rec:
        return False, "recipients leave this seat out"
    if mentions and not names_me:
        return False, "addressed to other participants"
    return True, ""


def marker_for(msg, own_id, own_name):
    mentions = msg.get("mentions") or []
    text = str(msg.get("content") or "")
    import re
    if own_id in mentions or re.search(r"@" + re.escape(own_name or "\0") + r"(?![A-Za-z0-9_-])", text, re.I):
        return "(@you)"
    return "(not addressed to you)" if mentions else "(broadcast)"


_TEXT_EXT = ("md", "txt", "json", "ts", "tsx", "js", "css", "py", "sh")


_ATTACH_NAME_MAX = 120


def _attachment_name(url):
    """A safe file name for an attachment URL: the last path segment, no query or fragment, only [A-Za-z0-9._-], never empty, never a dot-name, capped."""
    last = urllib.parse.urlsplit(str(url)).path.rsplit("/", 1)[-1]
    name = re.sub(r"[^A-Za-z0-9._-]", "_", urllib.parse.unquote(last)).lstrip(".")
    if len(name) > _ATTACH_NAME_MAX:  # keep the extension so the file still reads as an image or text file
        stem, dot, ext = name.rpartition(".")
        ext = ext[:16] if dot else ""
        name = (stem if dot else name)[:_ATTACH_NAME_MAX - len(ext) - 1] + ("." + ext if ext else "")
    return name or "attachment"


def _download_to_seat_folder(w, url, folder, write_folder):
    """Download one attachment into <folder>/<POINTER_DIR>/attachments, written through write_folder. Returns the path as the seat sees it, or None.
    Inside the seat's own folder the seat opens it without Claude Code's "read outside the working directories" prompt that /tmp triggers."""
    try:
        base = write_folder or folder
        if url.startswith("/"):
            url = f"{getattr(w, 'DEVFLOW_URL', None) or os.environ.get('DEVFLOW_URL') or 'http://localhost:3000'}".rstrip("/") + url
        rel = os.path.join(getattr(w, "POINTER_DIR", os.path.join(".session-scratch", "inbox")), "attachments", _attachment_name(url))
        target = os.path.join(base, rel)
        seat_path = os.path.join(folder, rel)
        if os.path.exists(target):  # already downloaded
            return seat_path
        # No auth header: the wrapper's own download sends none either.
        with urllib.request.urlopen(url, timeout=60) as resp:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            tmp = f"{target}.{os.getpid()}.{threading.get_ident()}.part"
            try:
                with open(tmp, "wb") as out:
                    while True:
                        chunk = resp.read(1 << 16)
                        if not chunk:
                            break
                        out.write(chunk)
                os.replace(tmp, target)
            finally:
                if os.path.exists(tmp):
                    os.remove(tmp)
        return seat_path
    except Exception:
        return None


def _attachment_lines(w, msg, folder=None, write_folder=None):
    """The wrapper's lines for attached images and files: download each to a local file and name it, so the model can open it. A download that
    fails says so, never silence.

    With `folder` (same meaning as in format_message) the file goes inside the seat's folder, where it opens without a permission prompt. If that fails,
    or no folder is given, the wrapper's own download to /tmp is the fallback."""
    urls = ((msg.get("metadata") or {}).get("imageUrls")) or []
    if not urls:
        return ""
    lines = []
    for url in urls:
        path = _download_to_seat_folder(w, url, folder, write_folder) if folder else None
        if not path and w and hasattr(w, "download_collab_image"):
            try:
                path = w.download_collab_image(url)
            except Exception:
                path = None
        if not path:
            lines.append(f"[ATTACHMENT FAILED TO DOWNLOAD: {url}]")
        elif path.rsplit(".", 1)[-1].lower() in _TEXT_EXT and "." in path:
            lines.append(f"[Attached file: {path}]")
        else:
            lines.append(f"[Image: {path}]")
    return "\n".join(lines)


def _existing_pointer(w, base, msg_id, text):
    """The pointer file already written for this very message, if any: a second leg of one message (catch-up after a failed first delivery) must not leave
    a `-2` copy beside it. Matches only a file with identical content."""
    inbox = os.path.join(base, getattr(w, "POINTER_DIR", os.path.join(".session-scratch", "inbox")))
    safe_id = re.sub(r"[^A-Za-z0-9_-]", "", str(msg_id or ""))
    if not safe_id:
        return None
    try:
        names = sorted(n for n in os.listdir(inbox) if n == f"msg-{safe_id}.md" or (n.startswith(f"msg-{safe_id}-") and n.endswith(".md")))
        for n in names:
            with open(os.path.join(inbox, n), encoding="utf-8") as f:
                if f.read() == text:
                    return os.path.abspath(os.path.join(inbox, n))
    except OSError:
        pass
    return None


VOICE_STAMP = re.compile(r"\(Sent by Riley Voice for [^.]+\.\)\s*$")


def spoken_by_liam(msg, strip=lambda s: s):
    """(header label, spoken words block) for a message the voice sent for the owner with their own spoken words, or None.

    ``metadata.spokenByLiam`` is recorded only by DevFlow's Agent API from the voice service's own token, on a message sent as the owner, when the voice
    service reports its speaker check passed at its full bar on that turn, within the last few minutes (lib/voice/spoken-evidence.ts). DevFlow
    does not check the voice itself, so the label says the voice service reported the match. The message store drops any spoken-evidence mark a
    sender supplied on any route (lib/voice/spoken-mark.ts). The rest of the message is the voice model's wording of what was asked, so the spoken
    words come first, quoted, and the voice's wording follows under its own label (ENGI-GLDHK-0086)."""
    from .ids import owner_name
    meta = msg.get("metadata")
    s = meta.get("spokenByLiam") if isinstance(meta, dict) else None
    if not isinstance(s, dict) or not isinstance(s.get("words"), str) or not s["words"].strip():
        return None
    if not all(isinstance(s.get(k), (int, float)) for k in ("score", "bar")):
        return None
    owner = owner_name()
    words = strip(s["words"].strip()).replace('"', "'")
    at = str(s.get("at") or "")[11:16]
    label = "spoken by %s: the voice service reported a voice match of %.2f at bar %.2f" % (owner, s["score"], s["bar"])
    block = f'{owner}\'s own words, as heard{(" at " + at + " UTC") if at else ""}: "{words}"\n\nThe voice\'s message for him (its own wording):'
    return label, block


def format_message(msg, own_id, own_name, channel_name, folder, hint="", write_folder=None, inline_limit=None):
    """(text, expects_reply) in the wrapper's format: header, optional reply line, content, marker; long content as a pointer.

    `folder` is the seat's folder as THE SEAT sees it (its working directory). `write_folder` is the same folder as the manager sees it, when that differs:
    a seat on the server runs in a view where its folder is a mount laid over the desktop path, and the manager (outside the view) reaches those files through
    the mount's own path. The file is written through `write_folder`, and the text names the path under `folder`, so the seat can open it."""
    w = _wrapper()
    strip = w.strip_control_chars if w else (lambda s: s)
    sender = strip((msg.get("from") or {}).get("name") or "Unknown")
    content = strip(str(msg.get("content") or ""))
    attached = _attachment_lines(w, msg, folder, write_folder)
    if attached:  # the wrapper puts these after the text, before it decides on a pointer file
        content = f"{content}\n{attached}" if content else attached
    ch = strip(channel_name or "")
    marker = marker_for(msg, own_id, own_name)
    header = f"[Channel message from {sender} in {ch}]"
    spoken = spoken_by_liam(msg, strip)
    if spoken:
        header, content = f"[Channel message from {sender} in {ch}, {spoken[0]}]", f"{spoken[1]}\n\n{content}"
    elif VOICE_STAMP.search(content):
        header = f"[Channel message from {sender} in {ch}, written by Riley Voice; no voice match reported]"
    reply = _reply_context(msg.get("replyTo"))
    if reply:
        header += f" {reply}"
    hint_block = f"\n\n{hint}" if hint else ""          # the skill router's one-line hint, where the wrapper puts it: after the content, before the marker
    full = f"{header}: {content}{hint_block}\n{marker}"
    text = full
    if inline_limit:  # a seat that cannot open files: the whole message in the delivery, cut if very long, and never a file
        if len(full) > inline_limit:
            text = f"{full[:inline_limit]}\n[the message was cut here: {len(full) - inline_limit} more characters. Ask the sender for a shorter one]\n{marker}"
    elif w and w.needs_pointer(content):
        try:
            base = write_folder or folder
            path = _existing_pointer(w, base, msg.get("id"), full + "\n") or w.write_pointer_file(base, msg.get("id"), full + "\n")
            if base != folder:
                path = os.path.join(folder, os.path.relpath(path, base))     # the path the seat sees
            text = w.build_pointer_line(header, content, marker, path)
            text = f"{text} {hint}" if hint else text
        except Exception:
            text = full  # the full text is typed if the file cannot be written, as the wrapper does
    return text, marker == "(@you)"


TERMINAL_CLIENT_KINDS = frozenset({"devflow.delivery-notice"})
EXPECTED_SYSTEM_CLIENT_KINDS = frozenset({"devflow.scheduled-agent-reminder"})


def asks_reply(msg, addressed):
    """Whether the agent is being asked something (plan Natural-replies R2): a message addressed to it, or ANY message from a person, even a
    broadcast. An agent's broadcast never asks, because two agents would then answer each other for ever. DevFlow's own notes (id "system")
    and terminal delivery notices (metadata.client.kind == "devflow.delivery-notice") never ask, except addressed scheduled agent reminders
    (metadata.client.kind == "devflow.scheduled-agent-reminder") which expect the target seat to act on them (ENGI-GLDHK-0078)."""
    metadata = msg.get("metadata")
    client = metadata.get("client") if isinstance(metadata, dict) else None
    if isinstance(client, dict):
        if client.get("expectsReply") is False:
            return False
        if client.get("kind") in TERMINAL_CLIENT_KINDS:
            return False
        if client.get("kind") in EXPECTED_SYSTEM_CLIENT_KINDS:
            return bool(addressed)
    sender = msg.get("from") or {}
    return sender.get("id") != "system" and (bool(addressed) or sender.get("type") in ("user", "human"))


def reply_channel(msg):
    """The channel a relayed message came from (R4), so the answer goes back there. "" for an ordinary message."""
    route = (msg.get("metadata") or {}).get("crossChannel") or {}
    cid = route.get("sourceChannelId") if isinstance(route, dict) else None
    return cid if isinstance(cid, str) else ""


def iso_to_epoch(s):
    try:
        return datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except (ValueError, AttributeError):
        return None


class Incoming:
    """One seat's stream from DevFlow. Runs in a thread; calls `deliver(msg)` for every message that passes the rule."""

    def __init__(self, base, channel_id, participant_id, deliver, cursor=None, log=None, open_url=None, own_name=None):
        self.base = (base or os.environ.get("DEVFLOW_URL") or "http://localhost:3000").rstrip("/")
        self.channel_id, self.pid, self.deliver, self.cursor, self.own_name = channel_id, participant_id, deliver, cursor, own_name
        self.log = log or (lambda *a: None)
        self.open_url = open_url or (lambda url: urllib.request.urlopen(devflow_auth.request(url), timeout=90))
        self.stop = threading.Event()
        self.connected = threading.Event()
        self.last_event_id = None
        self.thread = None
        self.dropped = {}

    def start(self):
        self.thread = threading.Thread(target=self._run, daemon=True, name="dfincoming")
        self.thread.start()
        return self

    def close(self):
        self.stop.set()

    def _handle(self, msg):
        ok, why = should_deliver(msg, self.pid, self.own_name)
        if not ok:
            self.dropped[why] = self.dropped.get(why, 0) + 1
            return
        self.deliver(msg)

    def _catch_up(self):
        q = {"channelId": self.channel_id, "participantId": self.pid, "limit": MAX_CATCHUP}
        if self.cursor:
            e = iso_to_epoch(self.cursor)
            if e is not None:
                q["since"] = datetime.datetime.fromtimestamp(e - 30, tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        url = f"{self.base}/api/collab?{urllib.parse.urlencode(q)}"
        with urllib.request.urlopen(devflow_auth.request(url), timeout=5) as r:
            data = json.loads(r.read().decode())
        for msg in data.get("messages", []):
            ts = msg.get("timestamp") or ""
            if self.cursor and ts and ts <= self.cursor:  # strictly after the cursor: the 30 s widening must not bring back handled messages
                continue
            self._handle(msg)

    def _run(self):
        backoff = 1
        while not self.stop.is_set():
            url = f"{self.base}/api/events?types=collab,system&channelId={self.channel_id}&participantId={self.pid}"
            try:
                resp = self.open_url(url)
                self.connected.set()
                backoff = 1
                try:
                    self._catch_up()
                except Exception as e:
                    self.log(f"catch-up failed (non-fatal): {e}")
                etype = data = None
                for raw in iter(resp.readline, b""):
                    if self.stop.is_set():
                        break
                    line = raw.decode("utf-8", "replace").rstrip("\r\n")
                    if line == "":
                        if etype == "collab:message" and data is not None:
                            try:
                                payload = json.loads(data)
                                msg = payload.get("message") if isinstance(payload, dict) else None
                                if msg:
                                    self._handle(msg)
                            except ValueError:
                                pass
                        etype = data = None
                    elif line.startswith("event: "):
                        etype = line[7:]
                    elif line.startswith("data: "):
                        data = line[6:]
                    elif line.startswith("id: "):
                        self.last_event_id = line[4:]
            except Exception as e:
                self.log(f"stream error: {e}")
            self.connected.clear()
            if self.stop.wait(min(backoff, 30)):
                break
            backoff = min(backoff * 2, 30)
