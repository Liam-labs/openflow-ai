"""A readable, live view of a seat whose program has no screen of its own (Codex, Grok, Antigravity).

These seats run a server in the background (`codex app-server` and the like). Its tmux pane only holds the server's start-up banner, so the Sessions window and "Open terminal"
used to show that banner and nothing else (15 Nov 2026). This program reads the seat's own transcript, the Claude-shaped file every adapter already writes,
and prints it as plain lines: the last records first, then each new record as it is written. It reads one file and talks to nothing, so it needs no token and cannot change the seat.

    python3 -m agentd watch --transcript FILE [--backlog N]
"""
import json
import os
import sys
import time

from .inotify import Inotify
from .mask import mask_text

BACKLOG = 40
TEXT_LIMIT = 1200          # one block of text is shown up to this long, then cut with a marker
TOOL_LIMIT = 160
RESULT_LIMIT = 300
TAIL_BYTES = 400_000       # the backlog is read from the end of the file, so a 300 MB transcript costs the same as a small one

DIM, BOLD, RESET = "\x1b[2m", "\x1b[1m", "\x1b[0m"
CYAN, GREEN, YELLOW, RED = "\x1b[36m", "\x1b[32m", "\x1b[33m", "\x1b[31m"


def _clip(text, limit):
    text = str(text)
    return text if len(text) <= limit else text[:limit].rstrip() + f"{DIM} [... {len(text) - limit} more characters]{RESET}"


def _stamp(rec):
    ts = str(rec.get("timestamp") or "")
    return ts[11:19] if len(ts) >= 19 else "        "


def _tool_summary(block):
    inp = block.get("input")
    if isinstance(inp, dict):
        for key in ("command", "cmd", "file_path", "path", "pattern", "query", "url", "text", "description"):
            if inp.get(key):
                return _clip(" ".join(str(inp[key]).split()), TOOL_LIMIT)
        return _clip(json.dumps(inp, ensure_ascii=False), TOOL_LIMIT)
    return _clip(inp or "", TOOL_LIMIT)


def _result_text(block):
    content = block.get("content")
    if isinstance(content, list):
        content = " ".join(str(b.get("text", "")) for b in content if isinstance(b, dict))
    return " ".join(str(content or "").split())


def render(rec):
    """The lines one transcript record shows, as a list of strings (empty when the record carries nothing to read)."""
    if not isinstance(rec, dict):
        return []
    kind = rec.get("type")
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    content = msg.get("content")
    stamp = f"{DIM}{_stamp(rec)}{RESET} "
    lines = []
    if kind == "user":
        if isinstance(content, str):
            if content.strip():
                lines.append(f"{stamp}{CYAN}{BOLD}message{RESET} {_clip(content.strip(), TEXT_LIMIT)}")
        elif isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "tool_result":
                    colour = RED if b.get("is_error") else DIM
                    text = _result_text(b)
                    lines.append(f"{stamp}{colour}  -> {_clip(text, RESULT_LIMIT) if text else 'done'}{RESET}")
                elif b.get("type") == "text" and str(b.get("text") or "").strip():
                    lines.append(f"{stamp}{CYAN}{BOLD}message{RESET} {_clip(str(b['text']).strip(), TEXT_LIMIT)}")
    elif kind == "assistant" and isinstance(content, list):
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and str(b.get("text") or "").strip():
                lines.append(f"{stamp}{GREEN}{BOLD}says{RESET} {_clip(str(b['text']).strip(), TEXT_LIMIT)}")
            elif b.get("type") == "tool_use":
                lines.append(f"{stamp}{YELLOW}{b.get('name') or 'tool'}{RESET} {_tool_summary(b)}")
            elif b.get("type") == "thinking" and str(b.get("thinking") or "").strip():
                lines.append(f"{stamp}{DIM}thinking: {_clip(' '.join(str(b['thinking']).split()), 200)}{RESET}")
    elif kind == "system" and rec.get("subtype") == "turn_duration":
        lines.append(f"{stamp}{DIM}-- turn finished --{RESET}")
    return [mask_text(x) for x in lines]       # a tool result or a pasted command can hold a key: nothing secret-shaped is shown (mask.py)


def _records(chunk):
    for raw in chunk.splitlines():
        raw = raw.strip()
        if not raw:
            continue
        try:
            yield json.loads(raw)
        except ValueError:
            continue


def backlog_lines(path, n=BACKLOG, tail_bytes=TAIL_BYTES):
    """The last `n` readable lines of the file and the byte offset to follow from. Only the end of the file is read."""
    size = os.path.getsize(path)
    start = max(0, size - tail_bytes)
    with open(path, "rb") as f:
        f.seek(start)
        data = f.read(size - start)
    if start:
        data = data.split(b"\n", 1)[-1] if b"\n" in data else b""        # the first line is cut in the middle: drop it
    cut = data.rfind(b"\n") + 1                                           # a last line still being written is left for the follower
    lines = [line for rec in _records(data[:cut].decode("utf-8", "replace")) for line in render(rec)]
    return lines[-n:], size - (len(data) - cut)


def follow(path, offset, out, stop=lambda: False, wait=1.0):
    """Print each new record as it is written. An inotify watch on the folder wakes it; `wait` is only the longest it sleeps before checking `stop`."""
    import select
    # An inotify instance is limited per user (128 by default) and every agent program holds several, so the last views to open can find none left (15 Nov 2026, Thorne: the
    # view of a Codex and an Antigravity seat ended in a traceback while Grok's worked). A view that cannot get one looks at the file twice a second instead; it never fails.
    ino = None
    try:
        ino = Inotify()
        ino.watch(os.path.dirname(os.path.abspath(path)) or ".")
    except OSError:
        if ino is not None:
            ino.close()
        ino = None
    partial = b""
    try:
        while not stop():
            try:
                size = os.path.getsize(path)
            except OSError:
                size = offset
            if size < offset:                            # the file was replaced (a new conversation): start at its beginning
                offset, partial = 0, b""
            if size > offset:
                with open(path, "rb") as f:
                    f.seek(offset)
                    data = f.read(size - offset)
                offset = size
                data = partial + data
                cut = data.rfind(b"\n") + 1
                partial = data[cut:]
                for rec in _records(data[:cut].decode("utf-8", "replace")):
                    for line in render(rec):
                        out(line)
                continue
            if ino is not None:
                select.select([ino.fd], [], [], wait)
                ino.read()
            else:
                time.sleep(min(wait, 0.5))
    finally:
        if ino is not None:
            ino.close()


def run(path, n=BACKLOG, out=None):
    out = out or (lambda s: print(s, flush=True))
    out(f"{BOLD}Live view{RESET} {DIM}(read only: this seat's program runs in the background and has no screen. Send it a message from the channel to talk to it.){RESET}")
    if not os.path.exists(path):
        out(f"{DIM}Nothing has been written yet.{RESET}")
        while not os.path.exists(path):
            time.sleep(1)
    lines, offset = backlog_lines(path, n)
    for line in lines:
        out(line)
    follow(path, offset, out)
    return 0


def main(argv):
    import argparse
    ap = argparse.ArgumentParser(prog="agentd watch")
    ap.add_argument("--transcript", required=True)
    ap.add_argument("--backlog", type=int, default=BACKLOG)
    a = ap.parse_args(argv)
    try:
        return run(a.transcript, max(0, min(a.backlog, 500)))
    except KeyboardInterrupt:
        return 0
    except Exception as e:                       # a view that cannot go on says so in one plain line, never a traceback in the Sessions window
        print(f"{DIM}The live view stopped: {type(e).__name__}: {str(e)[:120]}. Close and reopen the terminal.{RESET}", flush=True)
        time.sleep(3600)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
