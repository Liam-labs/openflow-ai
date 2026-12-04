"""ULIDs: 48-bit millisecond time plus 80 random bits, Crockford base32. Sortable, unique, no coordination."""
import os
import time

_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def ulid(now_ms=None):
    ms = int(time.time() * 1000) if now_ms is None else now_ms
    n = (ms << 80) | int.from_bytes(os.urandom(10), "big")
    return "".join(_ALPHABET[(n >> (5 * i)) & 31] for i in range(25, -1, -1))


def now_ms():
    return int(time.time() * 1000)


def owner_name(default="Owner"):
    for key in ("DEVFLOW_OWNER_NAME", "NEXT_PUBLIC_DEVFLOW_OWNER_NAME"):
        val = (os.environ.get(key) or "").strip()
        if val:
            return val
    home = os.path.expanduser("~")
    repo_root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    for path in (
        os.path.join(home, ".config", "devflow", "env"),
        os.path.join(repo_root, ".env.production.local"),
        os.path.join(repo_root, ".env.local"),
    ):
        try:
            with open(path, encoding="utf-8") as fh:
                for line in fh:
                    s = line.strip()
                    if s.startswith("DEVFLOW_OWNER_NAME=") or s.startswith("NEXT_PUBLIC_DEVFLOW_OWNER_NAME="):
                        val = s.split("=", 1)[1].strip().strip('"').strip("'")
                        if val:
                            return val
        except OSError:
            pass
    return default
