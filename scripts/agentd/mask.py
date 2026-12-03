"""One place that hides secrets from anything the manager shows a person: the Sessions window terminal, a pane capture and a crash note.

15 Nov 2026 (Thorne's real-click test, task 67f68d8b): a Grok seat's pane printed its server address with `?server-key=SECRET`, and the key was shown in the Sessions window and
landed in screenshots. The terminal feed now passes through `Masker`, a pane capture through `mask_text`, and the live view (`watch.py`) through the same patterns. What is hidden:
a `server-key=`, `token=`, `secret=`, `api_key=` or `password=` value, a `Bearer` value, and a token that starts like a DevFlow, OpenAI, xAI or GitHub one."""
import re

_VALUE = rb"[A-Za-z0-9._~+/=%:-]"
_LABELLED = rb"(server-key=|[Bb]earer[ \t]+|(?:token|secret|api[_-]?key|password|passwd)=)"
_COLON = rb"((?:server-key|secret|token|api[_-]?key|password|passwd)[ \t]*:[ \t]+)"       # "Secret:   <value>" (the Grok server banner prints it this way); a longer value, so prose is left alone
_BARE = rb"\b(?:dvf_|sk-|xai-|ghp_|gho_|github_pat_)"
MASK_RE = re.compile(_LABELLED + _VALUE + rb"{6,}|" + _COLON + _VALUE + rb"{16,}|" + _BARE + _VALUE + rb"{16,}", re.I)
_TAIL_RE = re.compile(rb"(?:" + _LABELLED + rb"|" + _COLON + rb"|" + _BARE + rb")" + _VALUE + rb"*$", re.I)
# What a label or token start looks like when only its first letters have arrived. The words a cut can fall inside, so a value after a split label is still hidden.
_STARTS = (b"server-key=", b"Bearer ", b"Bearer\t", b"token=", b"secret=", b"api_key=", b"api-key=", b"apikey=", b"password=", b"passwd=", b"server-key:", b"secret:", b"token:",
           b"dvf_", b"sk-", b"xai-", b"ghp_", b"gho_", b"github_pat_")


def _prefix_re(min_len):
    prefixes = sorted({st[:i] for st in _STARTS for i in range(min_len, len(st))}, key=len, reverse=True)
    return re.compile(rb"(?:" + rb"|".join(re.escape(x) for x in prefixes) + rb")$")
HOLD_MAX = 300             # the most bytes kept back because they may be the start of a value that has not finished arriving
HIDDEN = b"<hidden>"


def _sub(m):
    label = m.group(m.lastindex) if m.lastindex else None
    return (label + HIDDEN) if label else HIDDEN


def mask_bytes(data):
    return MASK_RE.sub(_sub, data)


def mask_text(text):
    if not text:
        return text
    return mask_bytes(str(text).encode("utf-8", "replace")).decode("utf-8", "replace")


class Masker:
    """For a stream of bytes that arrives in pieces: a value split across two pieces is still hidden, because the end of a piece that may be the start of one is held back
    until the next piece (or `flush`) decides. `watching` is a read-only stream, where holding back even a single letter costs nothing; a stream a person types into holds back
    only what already looks like a label (4 letters or more), so typing is never delayed."""

    def __init__(self, watching=True):
        self.held = b""
        self._prefix = _prefix_re(1 if watching else 4)

    def feed(self, data):
        buf = self.held + data
        cut = None
        m = _TAIL_RE.search(buf)
        if m:
            cut = m.start()
        p = self._prefix.search(buf)
        if p and (cut is None or p.start() < cut):
            cut = p.start()
        if cut is not None and len(buf) - cut <= HOLD_MAX:
            self.held, buf = buf[cut:], buf[:cut]
        else:
            self.held = b""
        return mask_bytes(buf)

    def flush(self):
        out, self.held = mask_bytes(self.held), b""
        return out
