"""Interactive native-style terminal frontend for Antigravity (`agy acp`) seats (task 9a2448e7).

Antigravity 1.5.12 has no separate remote-attach TUI flag like Codex (`codex resume --remote`) or
Grok (`grok --leader`). Opening a second `agy --conversation <id>` spawns an independent backend
that warns about concurrent CLI instances and cannot live-stream `agy acp`.

This terminal runs inside the seat's dedicated `agentd-native-<seat_id>` tmux session with normal
scrollback (no alt-screen, full mouse-wheel history), renders the live conversation cleanly with
tool calls, outputs, thoughts and full replies, echoes typed input at the bottom prompt, and
dispatches prompts/interrupts directly to the same running `agy acp` seat via Session Manager.
Closing the terminal never stops the agent.
"""
import argparse
import json
import os
import queue
import re
import select
import shutil
import sys
import termios
import threading
import time
import tty

from .client import Client
from .ids import ulid
from .inotify import Inotify
from .mask import mask_text

BACKLOG = 80
TAIL_BYTES = 800_000
TEXT_LIMIT = 16_000
TOOL_LIMIT = 96
RESULT_LIMIT = 180
THINKING_LIMIT = 96
# Operator feedback, 21 Nov 2026: "I don't really see clearly what tool calls and thinking is being done". The native look stays, but a thought is shown as a short block
# under its heading, a tool call shows its whole command (a few lines), and every tool result gets one dim line (an error stays red).
THINKING_LINES = 6
THINKING_WIDTH = 100
TOOL_LINES = 4
TOOL_CHARS = 480
RESULT_LINE_LIMIT = 140

RESET = "\x1b[0m"
BOLD = "\x1b[1m"
DIM = "\x1b[2m"
ITALIC = "\x1b[3m"
CYAN = "\x1b[36m"
BLUE = "\x1b[34m"
INDIGO = "\x1b[38;5;105m"
GREEN = "\x1b[32m"
LIME = "\x1b[38;5;114m"
YELLOW = "\x1b[33m"
RED = "\x1b[31m"
MAGENTA = "\x1b[35m"
RULE_COLOR = "\x1b[38;5;60m"

_TOOL_VERBS = {
    "bash": "Ran",
    "run_command": "Ran",
    "shell": "Ran",
    "exec": "Ran",
    "read": "Read",
    "read_file": "Read",
    "view_file": "Read",
    "edit": "Edited",
    "edit_file": "Edited",
    "replace_file_content": "Edited",
    "write": "Wrote",
    "write_file": "Wrote",
    "write_to_file": "Wrote",
    "grep": "Searched",
    "glob": "Searched",
    "grep_search": "Searched",
    "find_by_name": "Searched",
    "list_dir": "Listed",
    "search_web": "Searched",
}

_CHANNEL_RE = re.compile(
    r'^\s*<channel\b[^>]*?from="([^"]*)"[^>]*?channel="([^"]*)"[^>]*>(.*?)</channel>\s*$',
    re.S,
)
_CHANNEL_PREFIX_RE = re.compile(r"^\[Channel message from [^\]]+\]:\s*")
_BOLD_RE = re.compile(r"\*\*([^\n*]+)\*\*")
_CODE_RE = re.compile(r"`([^`\n]+)`")


def _split_model(model):
    raw = str(model or "").strip()
    if not raw:
        return "Gemini", ""
    parts = raw.split("-")
    effort = ""
    if len(parts) >= 2 and parts[-1].lower() in ("low", "medium", "high", "xhigh", "max"):
        effort = parts.pop().lower()
    title = " ".join(p.capitalize() if not p.isdigit() else p for p in parts)
    return title, effort


def human_model_name(model):
    title, effort = _split_model(model)
    if not effort:
        return title
    label = "XHigh" if effort == "xhigh" else effort.capitalize()
    return f"{title} ({label})"


def human_model_footer(model):
    title, effort = _split_model(model)
    return f"{title} · {effort}" if effort else title


def _term_cols():
    return max(60, min(shutil.get_terminal_size((100, 30)).columns, 120))


def _divider(cols=None):
    w = cols if cols is not None else _term_cols()
    return f"{RULE_COLOR}{'─' * w}{RESET}"


def _short_cwd(cwd):
    raw = str(cwd or "/").strip() or "/"
    home = os.path.expanduser("~")
    if home and raw == home:
        return "~"
    if home and raw.startswith(home + "/"):
        return "~" + raw[len(home):]
    return raw


def _clip(text, limit):
    text = str(text)
    if len(text) <= limit:
        return text
    return text[: max(1, limit - 3)].rstrip() + "..."


def _stamp(rec):
    ts = str(rec.get("timestamp") or "")
    return ts[11:19] if len(ts) >= 19 else ""


def _style_inline(text):
    text = _BOLD_RE.sub(lambda m: f"{BOLD}{m.group(1)}{RESET}", text)
    text = _CODE_RE.sub(lambda m: f"{INDIGO}{m.group(1)}{RESET}", text)
    return text


def _clean_user_text(raw):
    text = str(raw or "").strip()
    sender, channel = None, None
    m = _CHANNEL_RE.match(text)
    if m:
        sender, channel, body = m.group(1), m.group(2), m.group(3).strip()
        body = _CHANNEL_PREFIX_RE.sub("", body)
        if body.endswith("(@you)"):
            body = body[:-6].rstrip()
        return sender or "User", channel or "", body
    return "You", "", text


def _tool_verb(name):
    raw = str(name or "tool").strip()
    key = raw.lower()
    if key in _TOOL_VERBS:
        return _TOOL_VERBS[key]
    for prefix in ("default_api:", "mcp_"):
        if key.startswith(prefix):
            tail = key[len(prefix):]
            if tail in _TOOL_VERBS:
                return _TOOL_VERBS[tail]
    return raw


def _tool_summary(block):
    inp = block.get("input")
    if isinstance(inp, dict):
        for key in ("command", "CommandLine", "cmd", "file_path", "Path", "path", "pattern", "query", "url", "text", "description"):
            if inp.get(key):
                return _clip(" ".join(str(inp[key]).split()), TOOL_LIMIT)
        return _clip(json.dumps(inp, ensure_ascii=False), TOOL_LIMIT)
    return _clip(inp or "", TOOL_LIMIT)


def _result_text(block):
    content = block.get("content")
    if isinstance(content, list):
        content = "\n".join(str(b.get("text", "")) for b in content if isinstance(b, dict))
    return str(content or "").strip()


def _wrap_block(text, width, max_lines):
    """The text as at most `max_lines` lines of at most `width` characters, with a count of what was left out."""
    import textwrap
    out = []
    for para in str(text).splitlines() or [""]:
        para = " ".join(para.split())
        if not para:
            continue
        out.extend(textwrap.wrap(para, width=width, break_long_words=True, break_on_hyphens=False) or [para])
    if len(out) > max_lines:
        extra = len(out) - max_lines
        out = out[:max_lines]
        out[-1] = out[-1].rstrip() + f"  (+{extra} more line{'s' if extra != 1 else ''})"
    return out


def _tool_full_command(block):
    """The whole command or target of a tool call (not the one-line clip), for the lines under its heading."""
    inp = block.get("input")
    if isinstance(inp, dict):
        for key in ("command", "CommandLine", "cmd", "file_path", "Path", "path", "pattern", "query", "url", "text", "description"):
            if inp.get(key):
                return str(inp[key]).strip()
        return json.dumps(inp, ensure_ascii=False)
    return str(inp or "").strip()


def _result_line(block):
    """One dim line for a tool result: its first line of output and how much more there was. An error is red; no output reads as 'no output'."""
    raw = _result_text(block)
    if block.get("is_error"):
        first = _clip(" ".join(raw.split()), RESULT_LIMIT) if raw else "tool error"
        return f"  {RED}⎿  {first}{RESET}"
    rows = [ln.strip() for ln in raw.splitlines() if ln.strip()]
    if not rows:
        return f"  {DIM}⎿  no output{RESET}"
    more = f"  (+{len(rows) - 1} more line{'s' if len(rows) - 1 != 1 else ''})" if len(rows) > 1 else ""
    return f"  {DIM}⎿  {_clip(rows[0], RESULT_LINE_LIMIT)}{more}{RESET}"


def _render_user_prompt(sender, chan, body, ts_tag):
    lines = ["", _divider()]
    body_lines = _clip(body, TEXT_LIMIT).splitlines() or [""]
    if sender and sender != "You":
        who = f"{sender} ({chan})" if chan else sender
        lines.append(f"{INDIGO}{BOLD}> {body_lines[0]}{RESET} {DIM}· {who}{ts_tag}{RESET}")
    else:
        lines.append(f"{INDIGO}{BOLD}> {body_lines[0]}{RESET}{ts_tag}")
    for ln in body_lines[1:]:
        lines.append(f"  {INDIGO}{ln}{RESET}")
    lines.append("")
    return lines


def render_record(rec):
    """Render one Claude-shaped transcript record in the Antigravity CLI style."""
    if not isinstance(rec, dict):
        return []
    kind = rec.get("type")
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    content = msg.get("content")
    ts = _stamp(rec)
    ts_tag = f" {ts}" if ts else ""
    lines = []

    if kind == "user":
        if isinstance(content, str) and content.strip():
            sender, chan, body = _clean_user_text(content)
            # Skip historical context dump prefixes if a record starts with that boilerplate
            if body.startswith("Earlier conversation records supplied by Session Manager."):
                last_tag = body.rfind("<channel ")
                if last_tag != -1:
                    sender, chan, body = _clean_user_text(body[last_tag:])
            lines.extend(_render_user_prompt(sender, chan, body, ts_tag))
        elif isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_result":
                    lines.append(_result_line(b))
                elif b.get("type") == "text" and str(b.get("text") or "").strip():
                    sender, chan, body = _clean_user_text(b["text"])
                    lines.extend(_render_user_prompt(sender, chan, body, ts_tag))
    elif kind == "assistant" and isinstance(content, list):
        for b in content:
            if not isinstance(b, dict):
                continue
            btype = b.get("type")
            if btype == "thinking" and str(b.get("thinking") or "").strip():
                thought = " ".join(str(b["thinking"]).split())
                dur = b.get("durationMs") or b.get("duration_ms")
                if isinstance(dur, (int, float)) and dur > 0:
                    label = f"Thought for {dur / 1000.0:.1f}s"
                else:
                    label = "Thought for a moment"
                lines.append(f"{DIM}○ {label}{RESET}")
                for ln in _wrap_block(thought, THINKING_WIDTH, THINKING_LINES):
                    lines.append(f"{DIM}{ITALIC}    {ln}{RESET}")
            elif btype == "tool_use":
                verb = _tool_verb(b.get("name") or "tool")
                full = _tool_full_command(b)
                if len(full) <= TOOL_LIMIT and "\n" not in full:
                    detail = f" ({_clip(' '.join(full.split()), TOOL_LIMIT)})" if full else ""
                    lines.append(f"{LIME}●{RESET} {YELLOW}{BOLD}{verb}{RESET}{DIM}{detail}{RESET}")
                else:                                   # a long command: the heading, then the whole command a few lines deep
                    lines.append(f"{LIME}●{RESET} {YELLOW}{BOLD}{verb}{RESET}")
                    for ln in _wrap_block(_clip(full, TOOL_CHARS), THINKING_WIDTH, TOOL_LINES):
                        lines.append(f"{DIM}    {ln}{RESET}")
            elif btype == "text" and str(b.get("text") or "").strip():
                text = _clip(str(b["text"]).strip(), TEXT_LIMIT)
                lines.append("")
                for ln in text.splitlines():
                    lines.append(f"  {_style_inline(ln)}" if ln else "")
    elif kind == "system" and rec.get("subtype") == "turn_duration":
        pass

    return [mask_text(x) for x in lines]


def _records(chunk):
    for raw in chunk.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            yield json.loads(raw)
        except ValueError:
            continue


def load_backlog(path, n=BACKLOG, tail_bytes=TAIL_BYTES):
    if not os.path.exists(path):
        return [], 0
    size = os.path.getsize(path)
    start = max(0, size - tail_bytes)
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read(size - start)
    if start:
        data = data.split(b"\n", 1)[-1] if b"\n" in data else b""
    cut = data.rfind(b"\n") + 1
    lines = [line for rec in _records(data[:cut].decode("utf-8", "replace")) for line in render_record(rec)]
    return lines[-n:], size - (len(data) - cut)


_LOGO_ROWS = [
    f"    \x1b[38;5;214m██\x1b[38;5;208m██{RESET}    ",
    f"   \x1b[38;5;220m██\x1b[38;5;214m██\x1b[38;5;203m██{RESET}   ",
    f"  \x1b[38;5;114m██\x1b[38;5;150m██\x1b[38;5;135m██\x1b[38;5;99m██{RESET}  ",
    f" \x1b[38;5;79m██\x1b[38;5;75m██  \x1b[38;5;69m██\x1b[38;5;63m██{RESET} ",
    f"\x1b[38;5;45m██\x1b[38;5;39m██    \x1b[38;5;33m██\x1b[38;5;27m██{RESET}",
]


def header_lines(agent, model, seat_id, cwd):
    cols = _term_cols()
    short_seat = (seat_id or "")[:12]
    max_info = max(24, cols - 18)
    meta = [
        f"{INDIGO}{BOLD}Antigravity CLI{RESET}",
        f"{DIM}{_clip(f'{agent} · Seat {short_seat}', max_info)}{RESET}",
        f"{DIM}{_clip(human_model_name(model), max_info)}{RESET}",
        f"{DIM}{_clip(_short_cwd(cwd), max_info)}{RESET}",
        "",
    ]
    out = [""]
    for logo, info in zip(_LOGO_ROWS, meta):
        out.append(f"  {logo}    {info}" if info else f"  {logo}")
    out.append("")
    return out


class InteractiveSession:
    def __init__(self, seat_id, transcript, agent, model, cwd, state_dir, backlog=BACKLOG, sender=None):
        self.seat_id = seat_id
        self.transcript = transcript
        self.agent = agent
        self.model = model
        self.cwd = cwd
        self.state_dir = state_dir
        self.backlog = backlog
        from .ids import owner_name
        self.sender = sender or owner_name()
        self.buf = []
        self.pos = 0
        self.notices = queue.Queue()
        self.is_tty = sys.stdin.isatty() and sys.stdout.isatty()
        self.prompt_visible = False
        self.escape_buf = b""
        self.running = True

    def _write_raw(self, text):
        sys.stdout.write(text)
        sys.stdout.flush()

    def _clear_prompt(self):
        if self.prompt_visible:
            # Cursor rests on line 1 ("> " line); move up 1 to top divider and clear to end of screen.
            self._write_raw("\x1b[1A\r\x1b[J")
            self.prompt_visible = False

    def _footer_line(self, cols):
        left = "? for shortcuts"
        right = human_model_footer(self.model)
        gap = max(2, cols - len(left) - len(right))
        if len(left) + gap + len(right) > cols:
            right = _clip(right, max(8, cols - len(left) - 2))
            gap = max(2, cols - len(left) - len(right))
        return f"{DIM}{left}{' ' * gap}{right}{RESET}"

    def _draw_prompt(self):
        if not self.is_tty:
            return
        cols = _term_cols()
        rule = _divider(cols)
        full = "".join(self.buf)
        avail = max(10, cols - 3)
        if len(full) <= avail:
            visible = full
            cursor_col = 2 + self.pos
        else:
            start = max(0, min(self.pos - avail + 1, len(full) - avail))
            visible = full[start:start + avail]
            cursor_col = 2 + (self.pos - start)
        prefix = "\x1b[1A\r\x1b[J" if self.prompt_visible else ""
        frame = (
            f"{prefix}{rule}\r\n"
            f"{INDIGO}{BOLD}> {RESET}{visible}\r\n"
            f"{rule}\r\n"
            f"{self._footer_line(cols)}"
            f"\x1b[2A\r\x1b[{cursor_col}C"
        )
        self._write_raw(frame)
        self.prompt_visible = True

    def emit_lines(self, lines):
        if not lines:
            return
        self._clear_prompt()
        self._write_raw("\n".join(lines) + "\n")
        self._draw_prompt()

    def _manager_client(self):
        sock = os.path.join(self.state_dir, "agentd.sock")
        token_path = os.path.join(self.state_dir, "admin.token")
        token = open(token_path, encoding="utf-8").read().strip()
        return Client(sock, token, wait_ready=2.0, timeout=15.0)

    def _send_prompt_async(self, text):
        def worker():
            try:
                c = self._manager_client()
                try:
                    c.call("seat.message", {
                        "seat_id": self.seat_id,
                        "id": "tui-" + ulid(),
                        "from": self.sender,
                        "sender_kind": "person",
                        "channel": "",
                        "kind": "terminal",
                        "expects_reply": False,
                        "text": text,
                    })
                finally:
                    c.close()
            except Exception as e:
                self.notices.put(f"{RED}  [send failed: {str(e)[:140]}]{RESET}")
        threading.Thread(target=worker, daemon=True).start()

    def _send_interrupt_async(self):
        def worker():
            try:
                c = self._manager_client()
                try:
                    c.call("seat.interrupt", {"seat_id": self.seat_id})
                    self.notices.put(f"{DIM}  [interrupt sent to seat]{RESET}")
                finally:
                    c.close()
            except Exception as e:
                self.notices.put(f"{DIM}  [interrupt: {str(e)[:120]}]{RESET}")
        threading.Thread(target=worker, daemon=True).start()

    def _handle_key_bytes(self, data):
        i = 0
        n = len(data)
        while i < n:
            b = data[i]
            # Handle CSI escape sequences (\x1b[...)
            if b == 0x1B:
                if i + 1 < n and data[i + 1] == ord("["):
                    # Find terminating letter/@/~
                    j = i + 2
                    while j < n and not (0x40 <= data[j] <= 0x7E):
                        j += 1
                    if j < n:
                        seq = data[i:j + 1]
                        if seq == b"\x1b[D" and self.pos > 0:
                            self.pos -= 1
                        elif seq == b"\x1b[C" and self.pos < len(self.buf):
                            self.pos += 1
                        elif seq in (b"\x1b[H", b"\x1b[1~"):
                            self.pos = 0
                        elif seq in (b"\x1b[F", b"\x1b[4~"):
                            self.pos = len(self.buf)
                        elif seq == b"\x1b[3~" and self.pos < len(self.buf):
                            del self.buf[self.pos]
                        # Bracketed paste markers \x1b[200~ / \x1b[201~ are ignored cleanly
                        i = j + 1
                        continue
                i += 1
                continue
            if b in (0x0D, 0x0A):  # Enter
                line = "".join(self.buf).strip()
                self.buf.clear()
                self.pos = 0
                if line:
                    self.emit_lines([f"{DIM}  [sent to {self.agent}]{RESET}"])
                    self._send_prompt_async(line)
                else:
                    self._draw_prompt()
                i += 1
                continue
            if b == 0x03:  # Ctrl+C
                if self.buf:
                    self.buf.clear()
                    self.pos = 0
                    self._draw_prompt()
                else:
                    self._send_interrupt_async()
                i += 1
                continue
            if b == 0x04:  # Ctrl+D
                if not self.buf:
                    self.running = False
                    return
                i += 1
                continue
            if b in (0x7F, 0x08):  # Backspace
                if self.pos > 0:
                    del self.buf[self.pos - 1]
                    self.pos -= 1
                i += 1
                continue
            if b == 0x01:  # Ctrl+A
                self.pos = 0
                i += 1
                continue
            if b == 0x05:  # Ctrl+E
                self.pos = len(self.buf)
                i += 1
                continue
            if b == 0x15:  # Ctrl+U
                del self.buf[:self.pos]
                self.pos = 0
                i += 1
                continue
            if b == 0x17:  # Ctrl+W
                while self.pos > 0 and self.buf[self.pos - 1] == " ":
                    del self.buf[self.pos - 1]
                    self.pos -= 1
                while self.pos > 0 and self.buf[self.pos - 1] != " ":
                    del self.buf[self.pos - 1]
                    self.pos -= 1
                i += 1
                continue
            if b >= 0x20:
                # Decode UTF-8 character safely
                ch_bytes = bytes([b])
                if b >= 0xC0:
                    need = 2 if (b & 0xE0) == 0xC0 else (3 if (b & 0xF0) == 0xE0 else 4)
                    ch_bytes = data[i:i + need]
                    i += len(ch_bytes)
                else:
                    i += 1
                ch = ch_bytes.decode("utf-8", "ignore")
                for c in ch:
                    if c.isprintable():
                        self.buf.insert(self.pos, c)
                        self.pos += 1
                continue
            i += 1
        self._draw_prompt()

    def run(self):
        self.emit_lines(header_lines(self.agent, self.model, self.seat_id, self.cwd))
        lines, offset = load_backlog(self.transcript, self.backlog)
        if lines:
            self.emit_lines(lines)
        else:
            self.emit_lines([f"{DIM}Waiting for conversation activity...{RESET}"])

        ino = None
        try:
            ino = Inotify()
            os.makedirs(os.path.dirname(os.path.abspath(self.transcript)) or ".", exist_ok=True)
            ino.watch(os.path.dirname(os.path.abspath(self.transcript)) or ".")
        except OSError:
            if ino is not None:
                ino.close()
            ino = None

        old_term = None
        if self.is_tty:
            old_term = termios.tcgetattr(0)
            tty.setcbreak(0)
            self._draw_prompt()

        partial = b""
        try:
            while self.running:
                # Flush any background notices
                pending = []
                while True:
                    try:
                        pending.append(self.notices.get_nowait())
                    except queue.Empty:
                        break
                if pending:
                    self.emit_lines(pending)

                # Read any new transcript records
                try:
                    size = os.path.getsize(self.transcript)
                except OSError:
                    size = offset
                if size < offset:
                    offset, partial = 0, b""
                if size > offset:
                    try:
                        with open(self.transcript, "rb") as f:
                            f.seek(offset)
                            data = f.read(size - offset)
                        offset = size
                        data = partial + data
                        cut = data.rfind(b"\n") + 1
                        partial = data[cut:]
                        out_lines = []
                        for rec in _records(data[:cut].decode("utf-8", "replace")):
                            out_lines.extend(render_record(rec))
                        if out_lines:
                            self.emit_lines(out_lines)
                    except OSError:
                        pass

                watch_fds = []
                if self.is_tty:
                    watch_fds.append(0)
                if ino is not None:
                    watch_fds.append(ino.fd)
                if watch_fds:
                    ready, _, _ = select.select(watch_fds, [], [], 0.25)
                    if ino is not None and ino.fd in ready:
                        ino.read()
                    if self.is_tty and 0 in ready:
                        chunk = os.read(0, 4096)
                        if not chunk:
                            break
                        self._handle_key_bytes(chunk)
                else:
                    time.sleep(0.25)
        finally:
            if old_term is not None:
                termios.tcsetattr(0, termios.TCSADRAIN, old_term)
            if ino is not None:
                ino.close()
            self._clear_prompt()
        return 0


def main(argv):
    ap = argparse.ArgumentParser(prog="agentd agy-tui")
    ap.add_argument("--seat", required=True)
    ap.add_argument("--transcript", required=True)
    ap.add_argument("--agent", default="Agent")
    ap.add_argument("--model", default="")
    ap.add_argument("--cwd", default="/")
    ap.add_argument("--state-dir", required=True)
    ap.add_argument("--backlog", type=int, default=BACKLOG)
    a = ap.parse_args(argv)
    try:
        sess = InteractiveSession(
            seat_id=a.seat,
            transcript=a.transcript,
            agent=a.agent,
            model=a.model,
            cwd=a.cwd,
            state_dir=a.state_dir,
            backlog=max(0, min(a.backlog, 500)),
        )
        return sess.run()
    except KeyboardInterrupt:
        return 0
    except Exception as e:
        print(f"{DIM}Antigravity terminal stopped: {type(e).__name__}: {str(e)[:140]}. Reopen the terminal.{RESET}", flush=True)
        time.sleep(3600)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
