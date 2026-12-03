"""One live, durable conversation file per logical session.

The manager keeps its existing seat/delivery state. This file holds portable
visible history, including complete tool results; it is not an activity preview.
Native adapters translate records when a model loads. Private reasoning and
current permission/authentication instructions are never history record kinds.
"""
import collections
import fcntl
import hashlib
import json
import os
import re
import shutil
import tempfile
import time

KINDS = frozenset(('user', 'assistant', 'assistant_delta', 'tool_call', 'tool_result', 'attachment', 'task', 'decision', 'checkpoint', 'compaction'))
STORED_ONLY = ('context_sequence', 'context_start', 'context_end', 'covers')     # fields the file adds; never part of a record's identity
BLOB_BYTES = 32 * 1024
RECENT_KEYS = 2048
MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024    # a larger file is recorded as too large, never read into memory
SYNC_EVERY = 256                            # a backfill syncs once per this many records, not once per record


class ContextCorrupt(RuntimeError):
    pass


class ContextConflict(ContextCorrupt):
    """Native export disagreed with an already-stored durable record."""
    def __init__(self, message, *, key=None):
        super().__init__(message)
        self.key = key


def _encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(',', ':')).encode('utf-8')


def _fingerprint(record):
    # A legacy export can omit the optional native clock. A late duplicate
    # is still the same completed compact and does not rewrite its receipt.
    if record['kind'] == 'compaction' and 'native_completed_at' in record:
        record = {k: v for k, v in record.items() if k != 'native_completed_at'}
    return hashlib.sha256(_encode(record)).hexdigest()


def _sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class ContextFile:
    def __init__(self, directory, committed_offset=0):
        self.directory = os.path.abspath(directory)
        self.path = os.path.join(self.directory, 'conversation.jsonl')
        self.assets = os.path.join(self.directory, 'assets')
        os.makedirs(self.directory, mode=0o700, exist_ok=True)
        os.makedirs(self.assets, mode=0o700, exist_ok=True)
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_CLOEXEC, 0o600)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _sync_dir(self.directory)
            _sync_dir(os.path.dirname(self.directory))
            self.sequence, self.offset, self.digest = 0, 0, ''
            self.recent = collections.OrderedDict()
            self.compactions = {}   # completed compacts are sparse and can be replayed after any delay
            self._recover(committed_offset)
        except BaseException:
            os.close(self.fd)
            self.fd = None
            raise

    @classmethod
    def committed_reader(cls, directory, offset):
        """Read only the manager-acknowledged bytes without taking the writer lock."""
        if type(offset) is not int or offset < 0:
            raise ValueError("invalid committed context offset")
        view = cls.__new__(cls)
        view.path = os.path.join(directory, "conversation.jsonl")
        view.assets = os.path.join(directory, "assets")
        view.offset = offset
        view.fd = None
        if os.path.getsize(view.path) < offset:
            raise ContextCorrupt("acknowledged context bytes are missing")
        return view

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def _remember(self, key, fingerprint, *, compaction=False):
        if compaction:
            self.compactions[key] = fingerprint
        self.recent[key] = fingerprint
        self.recent.move_to_end(key)
        while len(self.recent) > RECENT_KEYS:
            self.recent.popitem(last=False)

    @staticmethod
    def _line(line, sequence, digest):
        try:
            record = json.loads(line)
            checksum = record.pop('checksum')
            if record['sequence'] != sequence + 1 or record['previous'] != digest or hashlib.sha256(_encode(record)).hexdigest() != checksum:
                raise ValueError('context checksum or sequence does not match')
            return record, checksum
        except (ValueError, TypeError, KeyError) as e:
            raise ContextCorrupt('the durable conversation file is damaged; retain it for reconciliation') from e

    def _recover(self, committed_offset):
        with open(self.path, 'rb') as f:
            while True:
                line = f.readline()
                if not line:
                    break
                if not line.endswith(b'\n'):
                    if committed_offset > self.offset:
                        raise ContextCorrupt('acknowledged context bytes are missing')
                    os.ftruncate(self.fd, self.offset)
                    os.fsync(self.fd)
                    break  # a torn, unacknowledged final write only
                record, self.digest = self._line(line, self.sequence, self.digest)
                self.sequence = record['sequence']
                self.offset = f.tell()
                self._remember(record['key'], record['fingerprint'],
                               compaction='"compaction"' in record['key'] and json.loads(record['key'])[1] == 'compaction')
        if committed_offset > self.offset:
            raise ContextCorrupt('acknowledged context bytes are missing')

    def _put_blob(self, data):
        digest = hashlib.sha256(data).hexdigest()
        dest = os.path.join(self.assets, digest)
        if os.path.exists(dest):
            if self.read_blob(digest) != data:
                raise ContextCorrupt('stored context attachment changed')
            return digest
        fd, tmp = tempfile.mkstemp(prefix='.context-', dir=self.assets)
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, dest)
            _sync_dir(self.assets)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        return digest

    def read_blob(self, digest):
        if not isinstance(digest, str) or not re.fullmatch(r'[0-9a-f]{64}', digest):
            raise ValueError('invalid context content reference')
        try:
            with open(os.path.join(self.assets, digest), 'rb') as f:
                data = f.read()
        except OSError as e:
            raise ContextCorrupt('a full context result or attachment is missing') from e
        if hashlib.sha256(data).hexdigest() != digest:
            raise ContextCorrupt('a full context result or attachment failed its checksum')
        return data

    def records(self, after=0, end=None):
        """Stream records. `after` is a confirmed record boundary, never a model's token count."""
        if type(after) is not int or after < 0 or (end is not None and (type(end) is not int or end < after)):
            raise ValueError('invalid context byte cursor')
        ceiling = self.offset if end is None else min(end, self.offset)
        with open(self.path, 'rb') as f:
            f.seek(after)
            while f.tell() < ceiling:
                start = f.tell()
                line = f.readline()
                if not line.endswith(b'\n') or f.tell() > ceiling:
                    raise ContextCorrupt('context cursor is not a complete record boundary')
                try:
                    row = json.loads(line)
                    checksum = row.pop('checksum')
                    if hashlib.sha256(_encode(row)).hexdigest() != checksum:
                        raise ValueError('checksum mismatch')
                    payload = json.loads(self.read_blob(row['payload_ref'])) if 'payload_ref' in row else row['payload']
                except (ValueError, KeyError, TypeError) as e:
                    raise ContextCorrupt('the context record cannot be loaded') from e
                yield dict(payload, context_sequence=row['sequence'], context_start=start, context_end=f.tell())

    def sync(self):
        if self.fd is not None:
            os.fsync(self.fd)

    def append(self, record, *, replay=False, sync=True):
        """Append an immutable native record. Export/recovery uses replay=True for full-history deduplication.

        Live adapters provide fresh native receipt identities; their short recent
        duplicate window is bounded. A full native export scans existing identities
        once in append_snapshot, without retaining all conversation text in memory.
        """
        if self.fd is None:
            raise RuntimeError('conversation file is closed')
        if record.get('kind') not in KINDS or not isinstance(record.get('id'), str) or not record['id'] or not isinstance(record.get('binding'), str) or not record['binding'] or any(k in record for k in STORED_ONLY):
            raise ValueError('portable context needs a visible record kind and native receipt identity')
        fingerprint = _fingerprint(record)                                 # identity before the file adds anything
        if record['kind'] == 'checkpoint':
            record = dict(record, covers=self.sequence)                    # a checkpoint covers every record before it
        payload = _encode(record)
        key = _encode([record['binding'], record['kind'], record['id']]).decode()
        known = (self.compactions if record['kind'] == 'compaction' else self.recent).get(key)
        if known is None and replay:
            for old in self.records():
                if _encode([old['binding'], old['kind'], old['id']]).decode() == key:
                    value = {k: v for k, v in old.items() if k not in STORED_ONLY}
                    known = _fingerprint(value)
                    break
        if known is not None:
            if known != fingerprint:
                raise ContextCorrupt('a native context receipt was reused for different content')
            return False
        row = {'sequence': self.sequence + 1, 'previous': self.digest, 'key': key, 'fingerprint': fingerprint}
        if len(payload) > BLOB_BYTES:
            row['payload_ref'] = self._put_blob(payload)
        else:
            row['payload'] = record
        digest = hashlib.sha256(_encode(row)).hexdigest()
        line = _encode(dict(row, checksum=digest)) + b'\n'
        try:
            view = memoryview(line)
            while view:
                size = os.write(self.fd, view)
                if size <= 0:
                    raise OSError('context append made no progress')
                view = view[size:]
            if sync:
                os.fsync(self.fd)
        except BaseException:
            self.close()  # reopen/reconcile the tail before another append can claim this sequence
            raise
        self.sequence += 1
        self.offset += len(line)
        self.digest = digest
        self._remember(key, fingerprint, compaction=record['kind'] == 'compaction')
        return True

    def append_snapshot(self, records, *, matches_preview=None):
        """Backfill a native export once, preserving full results and skipping exact receipts already stored."""
        existing = {}
        for record in self.records():
            key = _encode([record['binding'], record['kind'], record['id']]).decode()
            value = {k: v for k, v in record.items() if k not in STORED_ONLY}
            existing[key] = (_fingerprint(value), record['context_start'], record['context_end'])
        appended = unsynced = 0
        try:
            for record in records:
                key = _encode([record['binding'], record['kind'], record['id']]).decode()
                fingerprint = _fingerprint(record)
                if key in existing:
                    previous, start, end = existing[key]
                    if previous == fingerprint:
                        continue
                    if matches_preview:
                        durable = next(self.records(after=start, end=end))
                        if matches_preview(record, {k: v for k, v in durable.items() if k not in STORED_ONLY}):
                            continue
                    raise ContextConflict('native history conflicts with its durable copy', key=key)
                # One sync per batch: a sync per record made a 42 MB history take 17 s. Nothing is acknowledged (the caller saves its cursor) before the last sync.
                start = self.offset
                if self.append(record, sync=False):
                    appended += 1
                    unsynced += 1
                existing[key] = (fingerprint, start, self.offset)
                if unsynced >= SYNC_EVERY:
                    self.sync()
                    unsynced = 0
        finally:
            if unsynced:
                self.sync()
        return appended

    def quarantine_conflict(self, native_export=None, *, runtime=None, native_session=None, reason=None, conflict_key=None, source_path=None):
        """Preserve a conflicting native export under quarantine/ for inspection without altering the durable journal."""
        qdir = os.path.join(self.directory, 'quarantine')
        os.makedirs(qdir, mode=0o700, exist_ok=True)
        stamp = int(time.time() * 1000)
        safe_rt = re.sub(r'[^A-Za-z0-9_.-]+', '-', str(runtime or 'unknown'))[:24]
        safe_sid = re.sub(r'[^A-Za-z0-9_.-]+', '-', str(native_session or 'unknown'))[:32]
        base = f'conflict-{stamp}-{safe_rt}-{safe_sid}'
        source_copy = None
        if source_path and os.path.isfile(source_path):
            source_copy = os.path.join(qdir, base + '.native.jsonl')
            shutil.copy2(source_path, source_copy)
            os.chmod(source_copy, 0o600)
        dest = os.path.join(qdir, base + '.json')
        payload = {
            'quarantined_at_ms': stamp,
            'runtime': runtime,
            'native_session': native_session,
            'reason': str(reason or 'native history conflicts with its durable copy'),
            'conflict_key': conflict_key,
            **({'source_copy': source_copy} if source_copy else {}),
            **({'export': native_export} if native_export is not None else {}),
        }
        fd, tmp = tempfile.mkstemp(prefix='.conflict-', dir=qdir)
        try:
            with os.fdopen(fd, 'wb') as out:
                out.write(json.dumps(payload, ensure_ascii=False, indent=2).encode('utf-8'))
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, dest)
            os.chmod(dest, 0o600)
            _sync_dir(qdir)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        return dest

    def put_file(self, path, max_bytes=MAX_ATTACHMENT_BYTES):
        """Copy a file into the content store in blocks (never the whole file in memory). Returns (digest, size). Too large raises ValueError."""
        digest = hashlib.sha256()
        size = 0
        fd, tmp = tempfile.mkstemp(prefix='.context-', dir=self.assets)
        try:
            with os.fdopen(fd, 'wb') as out, open(path, 'rb') as source:
                while True:
                    block = source.read(1024 * 1024)
                    if not block:
                        break
                    size += len(block)
                    if size > max_bytes:
                        raise ValueError('the file is larger than the %d byte attachment limit' % max_bytes)
                    digest.update(block)
                    out.write(block)
                out.flush()
                os.fsync(out.fileno())
            name = digest.hexdigest()
            dest = os.path.join(self.assets, name)
            if os.path.exists(dest):
                return name, size
            os.replace(tmp, dest)
            os.chmod(dest, 0o600)
            _sync_dir(self.assets)
            return name, size
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def attachment_file(self, ref, name, path, *, binding, mime='application/octet-stream'):
        digest, size = self.put_file(path)
        self.append({'kind': 'attachment', 'id': ref, 'binding': binding,
                     'name': name, 'digest': digest, 'bytes': size, 'mime': mime}, replay=True)
        return digest, size

    def attachment(self, ref, name, content, *, binding, mime='application/octet-stream'):
        if not isinstance(content, bytes):
            raise TypeError('attachment content must be the original bytes')
        digest = self._put_blob(content)
        self.append({'kind': 'attachment', 'id': ref, 'binding': binding,
                     'name': name, 'digest': digest, 'bytes': len(content), 'mime': mime}, replay=True)
        return digest

    def snapshot(self, directory):
        """An immutable file copy for the new model. Live appends cannot change its input while it loads."""
        directory = os.path.abspath(directory)
        if directory == self.directory:
            raise ValueError('a model snapshot must not replace the live conversation')
        os.makedirs(directory, mode=0o700, exist_ok=True)
        dest = os.path.join(directory, 'conversation.jsonl')
        fd, tmp = tempfile.mkstemp(prefix='.context-', dir=directory)
        try:
            with os.fdopen(fd, 'wb') as out, open(self.path, 'rb') as source:
                left = self.offset
                while left:
                    block = source.read(min(left, 1024 * 1024))
                    if not block:
                        raise ContextCorrupt('live context ended before its durable cursor')
                    out.write(block)
                    left -= len(block)
                out.flush()
                os.fsync(out.fileno())
            # Copy durable content, not temporary native paths. Content-addressed names are immutable.
            assets = os.path.join(directory, 'assets')
            os.makedirs(assets, mode=0o700, exist_ok=True)
            for name in os.listdir(self.assets):
                if re.fullmatch(r'[0-9a-f]{64}', name):
                    target = os.path.join(assets, name)
                    if not os.path.exists(target):
                        with open(target, 'xb') as out, open(os.path.join(self.assets, name), 'rb') as source:
                            shutil.copyfileobj(source, out)
                            out.flush()
                            os.fsync(out.fileno())
                        os.chmod(target, 0o600)
            _sync_dir(assets)
            os.replace(tmp, dest)
            _sync_dir(directory)
            _sync_dir(os.path.dirname(directory))
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        return {'path': dest, 'offset': self.offset, 'sequence': self.sequence, 'digest': self.digest}
