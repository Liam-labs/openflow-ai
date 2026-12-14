"""Links in a posted reply become artifacts in the channel's panel (task N7, plan Artifacts-from-replies.md).

When the manager posts a seat's reply, each Markdown link `[Title](path)` that points at a local file is checked, published through DevFlow (the same
file again is the same artifact, a changed file a new version) and rewritten to `artifact:<id>`, which the chat shows as a button that opens the tab.

Pure of the network: `publish` is passed in, so the rules (where a file may live, what is refused, how many, how big) are tested on their own.
A link that cannot be published stays plain text and the reply gains one short line saying why. Nothing here ever raises into the post.
"""
import base64
import os
import re
import time

from .finish_check import HELD

MAX_LINKS = 10
MAX_BYTES = 50 * 1024 * 1024                     # the artifact store's own limit
SECRET_SCAN_BYTES = 2 * 1024 * 1024
LINK = re.compile(r"(?<!\!)\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)")
REMOTE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|#|//)", re.I)          # http:, mailto:, artifact:, #anchor, //host
CREDENTIAL_DIRS = (".ssh", ".secrets", ".config", ".gnupg", ".aws", ".kube", ".docker", ".claude", ".1password", ".local/share/devflow-secrets")
CREDENTIAL_NAMES = re.compile(r"^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|kdbx|keystore)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.netrc|\.npmrc|credentials(?:\.json)?|secrets?(?:\.\w+)?)$", re.I)
SECRET_TEXT = re.compile(
    r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----"
    r"|\bsk-[A-Za-z0-9_-]{20,}"
    r"|\bdvf_[A-Za-z0-9_-]{16,}"
    r"|\bghp_[A-Za-z0-9]{30,}|\bxox[abp]-[A-Za-z0-9-]{20,}|\bAKIA[0-9A-Z]{16}\b"
    r"|(?:api[_-]?key|secret|token|password)['\"]?\s*[=:]\s*['\"]?[A-Za-z0-9/+_-]{24,}", re.I)
TEXT_EXTS = {"md", "markdown", "txt", "log", "csv", "json", "yml", "yaml", "toml", "ini", "html", "htm", "svg", "css", "js", "mjs", "ts", "tsx", "jsx", "py", "sh", "sql", "diff", "patch"}


def _mb(n):
    return f"{n / 1048576:.0f} MB" if n >= 1048576 else f"{max(1, round(n / 1024))} KB"


def find_links(text):
    """[(start, end, title, target)] for each Markdown link whose target looks like a local file (not a web address, anchor or artifact link), in order."""
    out = []
    for m in LINK.finditer(text or ""):
        target = m.group(2).split("#", 1)[0].split("?", 1)[0]
        if target and not REMOTE.match(m.group(2)):
            out.append((m.start(), m.end(), m.group(1), target))
    return out


def resolve(target, folders, aliases=()):
    """The real path of `target` when it is a file inside one of `folders` (tried relative to each, then as an absolute path), otherwise (None, why).

    `aliases` is [(path the seat sees, path the manager reaches it by)]: a seat in a sandbox writes `plan.md` at its project path, which is really a folder
    under its per-seat share, so an absolute path under the first is also tried under the second (N9, 13 Nov: the file was "not found")."""
    t = os.path.expanduser(target)
    if os.path.isabs(t):
        cands = [t] + [dst + t[len(src):] for src, dst in aliases if src and t == src or src and t.startswith(src.rstrip(os.sep) + os.sep) for dst in [dst]]
    else:
        cands = [os.path.join(f, t) for f in folders]
    for c in cands:
        real = os.path.realpath(c)
        if os.path.isfile(real):
            for f in folders:
                base = os.path.realpath(f)
                if real == base or real.startswith(base + os.sep):
                    return real, None
            return None, "it is outside the agent's own folders"
    return None, "the file was not found"


def refusal(real):
    """Why this file must never be published, or None. Credential places and key-like names first, then a look inside text files."""
    parts = real.split(os.sep)
    for d in CREDENTIAL_DIRS:
        segs = d.split("/")
        for i in range(len(parts) - len(segs)):
            if parts[i:i + len(segs)] == segs:
                return "it is in a credentials folder"
    name = os.path.basename(real)
    if CREDENTIAL_NAMES.match(name):
        return "its name says it holds a secret"
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext in TEXT_EXTS or ext == "":
        try:
            with open(real, "rb") as f:
                head = f.read(SECRET_SCAN_BYTES)
            if b"\x00" not in head[:4096] and SECRET_TEXT.search(head.decode("utf-8", "replace")):
                return "it looks like it contains a secret"
        except OSError:
            return "it could not be read"
    return None


def title_for(link_text, real):
    """The link text, unless it is only the file name: then the first `#` heading (Markdown) or the <title> (HTML), else the name."""
    name = os.path.basename(real)
    if link_text.strip() not in (name, os.path.splitext(name)[0], os.path.splitext(name)[0].replace("-", " ").replace("_", " ")):
        return link_text.strip()[:120]
    try:
        with open(real, "rb") as f:
            head = f.read(64 * 1024).decode("utf-8", "replace")
    except OSError:
        return name[:120]
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    if ext in ("md", "markdown"):
        m = re.search(r"^\s*#{1,3}\s+(.+?)\s*$", head, re.M)
    elif ext in ("html", "htm"):
        m = re.search(r"<title[^>]*>\s*([^<]+?)\s*</title>", head, re.I)
    else:
        m = None
    return (m.group(1).strip() if m else link_text.strip() or name)[:120]


def still_changing(real, wait=1.0, sleep=time.sleep):
    """A render or a download still writing: the size differs between two looks `wait` seconds apart."""
    try:
        a = os.path.getsize(real)
        sleep(wait)
        return os.path.getsize(real) != a
    except OSError:
        return True


def transform(text, folders, publish, sleep=time.sleep, aliases=()):
    """The reply text with each publishable local link turned into `[Title](artifact:<id>)`.

    `publish(title, filename, content_bytes, source_path)` returns (artifact_id, None) or (None, why) and is the only network step.
    Returns (new_text, results) where results is [{"target", "ok", "id"?, "why"?}]. A link that is not published stays as written; a short
    line at the end says why for each refusal (never for a link that is simply not a local file).
    """
    links = find_links(text)
    results, edits, notes = [], [], []
    for n, (start, end, link_text, target) in enumerate(links):
        if n >= MAX_LINKS:
            results.append({"target": target, "ok": False, "why": f"more than {MAX_LINKS} files in one reply"})
            continue
        real, why = resolve(target, folders, aliases)
        if real is None:
            if why != "the file was not found":              # a path that is not a file at all is just text; only an outside file is worth saying
                notes.append(f"{os.path.basename(target)} was not shown: {why}.")
            results.append({"target": target, "ok": False, "why": why})
            continue
        bad = refusal(real)
        if bad:
            notes.append(f"{os.path.basename(real)} was not shown: {bad}.")
            results.append({"target": target, "ok": False, "why": bad})
            continue
        try:
            size = os.path.getsize(real)
        except OSError:
            results.append({"target": target, "ok": False, "why": "it could not be read"})
            continue
        if size > MAX_BYTES:
            notes.append(f"{os.path.basename(real)} is {_mb(size)}, over the 50 MB limit for the panel, so it is only a link.")
            results.append({"target": target, "ok": False, "why": f"too large ({_mb(size)})"})
            continue
        if still_changing(real, sleep=sleep):
            notes.append(f"{os.path.basename(real)} is still being written, so it is only a link for now.")
            results.append({"target": target, "ok": False, "why": "still being written"})
            continue
        try:
            with open(real, "rb") as f:
                data = f.read()
            art_id, err = publish(title_for(link_text, real), os.path.basename(real), data, real)
        except Exception as e:                                # never into the post
            art_id, err = None, str(e)[:100]
        if art_id:
            edits.append((start, end, f"[{link_text}](artifact:{art_id})"))
            results.append({"target": target, "ok": True, "id": art_id})
        else:
            notes.append(f"{os.path.basename(real)} is getting a last look and will follow." if err == HELD else
                         f"{os.path.basename(real)} could not be put in the panel ({err or 'DevFlow refused it'}), so it is only a link.")
            results.append({"target": target, "ok": False, "why": err or "refused"})
    out = text
    for start, end, repl in reversed(edits):
        out = out[:start] + repl + out[end:]
    if notes:
        out = out.rstrip() + "\n\n" + " ".join(notes)
    return out, results


def b64(data):
    return base64.b64encode(data).decode("ascii")
