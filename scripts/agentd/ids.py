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
