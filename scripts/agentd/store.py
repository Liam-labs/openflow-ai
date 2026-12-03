"""Durable state: the seat registry (atomic JSON) and the append-only event log (length + checksum per line)."""
import ctypes
import json
import sys
import os
import tempfile
import time
import zlib

_LIBC = None


def _malloc_trim():
    """Return freed glibc heap pages to the OS after compaction (best-effort, Linux only)."""
    global _LIBC
    if sys.platform != "linux":
        return
    try:
        if _LIBC is None:
            _LIBC = ctypes.CDLL("libc.so.6")
        _LIBC.malloc_trim(0)
    except OSError:
        pass


def atomic_write_json(path, obj, mode=0o600):
    d = os.path.dirname(path)
    os.makedirs(d, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(obj, f, indent=1, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def encode_line(record):
    """One log line: `<byte length> <crc32 hex> <json>`. The length and checksum let a torn last line be detected."""
    body = json.dumps(record, separators=(",", ":"), sort_keys=True).encode()
    return b"%d %08x " % (len(body), zlib.crc32(body)) + body + b"\n"


def _share(pairs):
    """json object hook: every key and every short string value is the one shared copy. A record's keys and its seat id, host and kind repeat in every line, so keeping
    190,000 events in memory cost 290 MB; shared, the same events cost 147 MB (14 Nov 2026, after the PC manager hit its memory cap)."""
    d = {}
    for k, v in pairs:
        d[sys.intern(k)] = sys.intern(v) if type(v) is str and len(v) <= 48 else v
    return d


def decode_line(line):
    """Return the record, or None if the line is torn or corrupt."""
    try:
        ln, crc, body = line.rstrip(b"\n").split(b" ", 2)
        if len(body) != int(ln) or zlib.crc32(body) != int(crc, 16):
            return None
        return json.loads(body, object_pairs_hook=_share)
    except (ValueError, TypeError):
        return None


class EventLog:
    """Append-only log, one file. Flushed before the caller acts on the record.

    Recovery keeps every good record. A bad line is skipped when good records follow it (damage in the middle), and dropped
    with the tail only when nothing good follows (a torn last write). Retention: records older than `max_age_ms` and the oldest
    records beyond `max_bytes` are removed by compact(), which runs at open and every `compact_every` appends."""

    def __init__(self, path, max_age_ms=None, max_bytes=None, compact_every=2000, clock=None):
        self.path = path
        self.max_age_ms, self.max_bytes, self.compact_every = max_age_ms, max_bytes, compact_every
        self.clock = clock or (lambda: int(time.time() * 1000))
        self._since_compact = 0
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        self.records, self._sizes = self._recover()
        self.compact()
        self._f = open(path, "ab", buffering=0)

    def _recover(self):
        records, sizes, good_end, damaged = [], [], 0, False
        try:
            with open(self.path, "rb") as f:
                for line in f:
                    rec = decode_line(line) if line.endswith(b"\n") else None
                    if rec is None:
                        damaged = True
                        continue
                    records.append(rec)
                    sizes.append(len(line))
                    good_end = f.tell()
        except FileNotFoundError:
            return records, sizes
        if damaged:
            # rewrite the file from the good records only: no bad line stays in the middle, and a torn tail is gone
            self._rewrite(records)
        elif good_end != os.path.getsize(self.path):
            with open(self.path, "r+b") as f:
                f.truncate(good_end)
        return records, sizes

    def _rewrite(self, records):
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(self.path), prefix=".log-")
        with os.fdopen(fd, "wb") as f:
            for r in records:
                f.write(encode_line(r))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def compact(self):
        """Apply retention. Returns how many records were removed."""
        keep = self.records
        sizes = self._sizes if len(self._sizes) == len(keep) else [len(encode_line(r)) for r in keep]
        if self.max_age_ms is not None:
            cutoff = self.clock() - self.max_age_ms
            filtered_r, filtered_s = [], []
            for r, sz in zip(keep, sizes):
                if r.get("ts", cutoff) >= cutoff:
                    filtered_r.append(r)
                    filtered_s.append(sz)
            keep, sizes = filtered_r, filtered_s
        if self.max_bytes is not None:
            total = sum(sizes)
            drop = 0
            while drop < len(sizes) and total > self.max_bytes:
                total -= sizes[drop]
                drop += 1
            if drop:
                keep = keep[drop:]
                sizes = sizes[drop:]
        removed = len(self.records) - len(keep)
        if removed:
            self.records = list(keep)
            self._sizes = list(sizes)
            self._rewrite(self.records)
            if getattr(self, "_f", None):
                self._f.close()
                self._f = open(self.path, "ab", buffering=0)
            _malloc_trim()
        else:
            self._sizes = list(sizes)
        return removed

    def append(self, record):
        self.append_many([record])

    def append_many(self, records):
        """Several records with one flush to disk."""
        if not records:
            return
        added_sizes = []
        for record in records:
            encoded = encode_line(record)
            self._f.write(encoded)
            added_sizes.append(len(encoded))
        os.fsync(self._f.fileno())
        self.records.extend(records)
        self._sizes.extend(added_sizes)
        self._since_compact += len(records)
        if self._since_compact >= self.compact_every:
            self._since_compact = 0
            self.compact()

    def position(self, event_id):
        """Where the event sits in this log (0 is the oldest), or None. Acknowledgements go by position, because ids are unique but not ordered."""
        for i, r in enumerate(self.records):
            if r.get("event_id") == event_id:
                return i
        return None

    def head(self):
        return self.records[-1]["event_id"] if self.records else None

    def has(self, event_id):
        return any(r.get("event_id") == event_id for r in self.records)

    def since(self, event_id):
        """Records after `event_id`. Raises CursorTooOld when that id is not in the log (it may have been removed by retention)."""
        for i, r in enumerate(self.records):
            if r.get("event_id") == event_id:
                return self.records[i + 1:]
        raise CursorTooOld(event_id)

    def ids(self):
        return {r.get("event_id") for r in self.records}

    def close(self):
        self._f.close()


class CursorTooOld(Exception):
    pass
