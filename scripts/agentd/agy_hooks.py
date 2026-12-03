"""Fail-closed check for Antigravity seats (R26+, 13 Nov 2026).

Antigravity seats run with auto-approve on, so the only gate on a tool call is the PreToolUse hooks in `.agents/hooks.json` (PC guard, database
gate, etiquette). agy loads that file whole: one invalid group and NO hook in it loads, and nothing says so except one line in its own log:

    W1113 08:42:06.638564   648 hooks.go:114] Failed to parse hooks file /home/x/Team/Y/.agents/hooks.json: invalid hook "proof-log": command hook must specify 'command'

`hooks_problem` finds that line for a seat's folder, so the manager can refuse to let the seat take work (a held seat, a `blocked` event with the
plain reason). agy writes no line when the file loads, so "no line" means "no known failure", not "proven loaded"."""
import glob
import os
import re
import time

LOG_DIR = os.path.expanduser("~/.gemini/antigravity-cli/log")
_LINE = re.compile(r"^[A-Z](\d\d)(\d\d) (\d\d):(\d\d):(\d\d)\.\d+\s+\d+\s+\S+\] Failed to parse hooks file (\S+): (.*)$")
_TAIL = 400_000                        # a log can be long; the failure lines are written at session start and at each prompt, so the tail is enough


def _line_time(mo, d, h, mi, s, now):
    """The log carries no year and is written in the machine's local time."""
    year = time.localtime(now).tm_year
    t = time.mktime((year, mo, d, h, mi, s, 0, 0, -1))
    return t - 366 * 86400 if t > now + 86400 else t       # a December line read in January


def _tail(path):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - _TAIL))
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""


def hooks_problem(cwd, since, log_dir=None, now=None):
    """The newest `Failed to parse hooks file ...` message for this folder (or a folder above it) since `since` (seconds), else "".
    A line older than the hooks file's last change is about content that is gone, so it is ignored."""
    log_dir = log_dir or os.environ.get("AGENTD_AGY_LOG_DIR") or LOG_DIR
    now = time.time() if now is None else now
    here = os.path.realpath(cwd)
    best = (0.0, "")
    try:
        names = glob.glob(os.path.join(log_dir, "acp-server-*.log"))
    except OSError:
        return ""
    for name in names:
        try:
            if os.path.getmtime(name) < since - 5:
                continue
        except OSError:
            continue
        for line in _tail(name).splitlines():
            m = _LINE.match(line)
            if not m:
                continue
            mo, d, h, mi, s = (int(x) for x in m.groups()[:5])
            hooks_file, message = m.group(6), m.group(7).strip()
            folder = os.path.dirname(os.path.dirname(hooks_file)) if hooks_file.endswith("/.agents/hooks.json") else os.path.dirname(hooks_file)
            if not (here == folder or here.startswith(folder.rstrip("/") + "/")):
                continue
            at = _line_time(mo, d, h, mi, s, now)
            try:
                if at < os.path.getmtime(hooks_file) - 1:
                    continue                      # the file was changed after this complaint
            except OSError:
                continue                          # the file is gone: nothing to fail to load
            if at >= since - 2 and at >= best[0]:
                best = (at, message)
    return best[1][:200]
