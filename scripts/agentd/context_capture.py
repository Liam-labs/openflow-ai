"""Keep a logical session's conversation file current from native sources.

Native replay supplies the initial history. Live events received during that
read wait in a bounded-memory spool, then deduplicate against the export. No
model is invoked here and none of the activity transcript is used as history.
"""
import hashlib
import json
import mimetypes
import os
import re
import tempfile

from .context_file import ContextConflict, ContextFile
from .context_records import ACPHistory, claude_records, codex_history, codex_item


def binding_id(runtime, account, native_session):
    if not all(isinstance(v, str) and v for v in (runtime, account, native_session)):
        raise ValueError('context binding needs a runtime, account reference and native session')
    # Account is already a non-secret manager reference. Do not accept credentials.
    return hashlib.sha256(json.dumps([runtime, account, native_session], separators=(',', ':')).encode()).hexdigest()


# What capture keeps, as a version. A conversation file written by an older version is archived (kept, never deleted) and rebuilt from the native history, so a fix to what is
# captured also reaches seats that were captured before it, in the right order. 2: a channel message (a Claude "isMeta" user row with origin.kind channel) is history.
# 3: Claude's compaction summary is a `checkpoint` record, and a slash command's echo is not history.
CAPTURE_VERSION = 3


def _matches_view_image_asset(native, durable):
    """A view_image tool_call whose only difference is input.asset (e.g. a /tmp screenshot deleted or recreated after capture)."""
    if native.get('kind') != 'tool_call' or native.get('name') != 'view_image':
        return False
    n_in, d_in = native.get('input'), durable.get('input')
    if not isinstance(n_in, dict) or not isinstance(d_in, dict):
        return False
    n_asset, d_asset = n_in.get('asset'), d_in.get('asset')
    if not isinstance(n_asset, dict) or not isinstance(d_asset, dict):
        return False
    if n_asset.get('name') != d_asset.get('name'):
        return False
    if not (n_asset.get('missing') or d_asset.get('missing')):
        return False
    return dict(native, input=dict(n_in, asset=d_asset)) == durable


_MCP_TRUNCATED_RE = re.compile(r'…\d+ chars truncated…')


def _matches_codex_mcp_persistence_preview(native, durable):
    """Codex app-server persists large MCP tool results wrapped as JSON text with an inline '…N chars truncated…' preview."""
    if native.get('kind') != 'tool_result':
        return False
    if {k: v for k, v in native.items() if k != 'content'} != {k: v for k, v in durable.items() if k != 'content'}:
        return False
    preview, full = native.get('content'), durable.get('content')
    if not isinstance(preview, dict) or not isinstance(full, dict):
        return False
    if preview.get('error') != full.get('error'):
        return False
    p_res, f_res = preview.get('result'), full.get('result')
    if not isinstance(p_res, dict) or not isinstance(f_res, dict):
        return False
    p_blocks, f_blocks = p_res.get('content'), f_res.get('content')
    if not (isinstance(p_blocks, list) and len(p_blocks) == 1 and isinstance(f_blocks, list) and f_blocks):
        return False
    raw = p_blocks[0].get('text') if isinstance(p_blocks[0], dict) else None
    if not isinstance(raw, str):
        return False
    try:
        unwrapped = json.loads(raw)
    except (ValueError, TypeError):
        return False
    u_blocks = unwrapped.get('content') if isinstance(unwrapped, dict) else None
    if not (isinstance(u_blocks, list) and len(u_blocks) == len(f_blocks)):
        return False
    for u_blk, f_blk in zip(u_blocks, f_blocks):
        if not (isinstance(u_blk, dict) and isinstance(f_blk, dict)):
            return False
        u_txt, f_txt = u_blk.get('text'), f_blk.get('text')
        if not (isinstance(u_txt, str) and isinstance(f_txt, str)):
            return False
        if u_txt == f_txt:
            continue
        m = _MCP_TRUNCATED_RE.search(u_txt)
        if not m or len(u_txt) >= len(f_txt):
            return False
        head, tail = u_txt[:m.start()], u_txt[m.end():]
        if not (head and tail and f_txt.startswith(head) and f_txt.endswith(tail)):
            return False
    return True


def matches_codex_persistence_preview(native, durable):
    """Codex app-server persists a head/tail preview of sufficiently large command or MCP output,
    and replayed view_image records may re-stat a temporary image file that was later removed or replaced."""
    if native['kind'] == 'tool_call' and native.get('name') == 'view_image':
        return _matches_view_image_asset(native, durable)
    if native['kind'] != 'tool_result':
        return False
    if _matches_codex_mcp_persistence_preview(native, durable):
        return True
    preview = native.get('content')
    full = durable.get('content')
    if not isinstance(preview, dict) or not isinstance(full, dict):
        return False
    output = preview.get('aggregatedOutput')
    original = full.get('aggregatedOutput')
    if not isinstance(output, str) or not isinstance(original, str) or len(output) >= len(original):
        return False
    marker = '\n... command output truncated for persistence ...\n'
    head, separator, tail = output.partition(marker)
    return bool(separator and head and tail and original.startswith(head) and original.endswith(tail)
                and dict(native, content=dict(preview, aggregatedOutput=original)) == durable)


def matches_acp_replay_enrichment(native, durable):
    """Antigravity's live ACP stream omits rawOutput/content on some tool_result completions
    (e.g. read_file), while session/load native replay fills them in."""
    if native.get('kind') != 'tool_result' or durable.get('kind') != 'tool_result':
        return False
    if {k: v for k, v in native.items() if k != 'content'} != {k: v for k, v in durable.items() if k != 'content'}:
        return False
    n_content, d_content = native.get('content'), durable.get('content')
    if not isinstance(n_content, dict) or not isinstance(d_content, dict):
        return False
    if d_content.get('rawOutput') is not None or d_content.get('content') != []:
        return False
    if n_content.get('locations') != d_content.get('locations'):
        return False
    return n_content.get('rawOutput') is not None or bool(n_content.get('content'))


def archive_old_capture(directory, marker):
    """If the file in `directory` was captured by an older version, move it aside as conversation.v<N>.jsonl and reset the marker's cursor, so capture starts a new file.
    The version is written NEXT TO THE FILE (capture.version), not in a seat's marker: a seat that carries on a logical session (a switch, a wake, a respawn) has a
    new marker but the same file, and must not be mistaken for an old capture. A non-empty file with no version file is version 1."""
    directory = os.path.abspath(directory)
    path = os.path.join(directory, 'conversation.jsonl')
    vfile = os.path.join(directory, 'capture.version')
    has_content = os.path.isfile(path) and os.path.getsize(path) > 0
    try:
        with open(vfile) as f:
            old = int(f.read().strip())
    except (OSError, ValueError):
        old = 1 if has_content else None
    if has_content and old != CAPTURE_VERSION:
        dest = os.path.join(directory, f'conversation.v{old or 1}.jsonl')
        n = 1
        while os.path.exists(dest):
            n += 1
            dest = os.path.join(directory, f'conversation.v{old or 1}.{n}.jsonl')
        os.replace(path, dest)
        for key in ('offset', 'sequence', 'binding'):
            marker.pop(key, None)
        marker['archived_older_capture'] = os.path.basename(dest)
    if old != CAPTURE_VERSION:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        tmp = vfile + '.part'
        with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w') as f:
            f.write(str(CAPTURE_VERSION))
        os.replace(tmp, vfile)


class ContextCapture:
    def __init__(self, directory, marker, *, on_record=None):
        self.marker = marker
        self.on_record = on_record
        archive_old_capture(directory, marker)
        self.store = ContextFile(directory, committed_offset=marker.get('offset', 0))
        self.binding = self.runtime = self.native_session = None
        self.acp = None
        self.pending = tempfile.SpooledTemporaryFile(max_size=256*1024, mode='w+b')
        self.replay = None
        self.replaying = False
        self.loading = True
        self.marker['complete'] = False
        self._assets = {}
        self._missing = 0
        self.abort = False
        self.pending_claude = []
        self.conflict_quarantine = None
        self._recover_conflict = False
        self._native_path = None
        try:
            for r in self.store.records():
                if r['kind'] == 'attachment':
                    self._assets[(r['binding'], r['id'])] = r
        except BaseException:
            self.close()
            raise

    def close(self):
        self.pending.close()
        if self.replay:
            self.replay.close()
        self.store.close()

    def bind(self, runtime, account, native_session):
        self.runtime, self.native_session = runtime, native_session
        self.binding = binding_id(runtime, account, native_session)
        if runtime in ('grok', 'antigravity'):
            self.acp = ACPHistory(self.binding, self.store.records(), native_session_id=native_session)

    def _save_cursor(self):
        self.marker.update(offset=self.store.offset, sequence=self.store.sequence, binding=self.binding)
        if self._missing:
            self.marker['missing_attachments'] = self.marker.get('missing_attachments', 0) + self._missing
            self._missing = 0

    def _asset(self, receipt, path):
        key = self.binding, receipt
        previous = self._assets.get(key)
        if previous:
            self.store.read_blob(previous['digest'])  # do not trust a dangling receipt
            return {k: previous[k] for k in ('digest', 'name', 'mime', 'bytes')}
        mime = mimetypes.guess_type(path)[0] or 'application/octet-stream'
        name = os.path.basename(path)
        try:
            digest, size = self.store.attachment_file(receipt, name, path, binding=self.binding, mime=mime)
        except (OSError, ValueError) as e:
            # A screenshot that was deleted, or a file too large to keep, must not stop the history: the record says what is missing and why, and capture goes on.
            self._missing += 1
            return dict(digest=None, name=name, mime=mime, bytes=0, missing=(('the file is gone' if isinstance(e, FileNotFoundError) else str(e))[:160]))
        asset = dict(digest=digest, name=name, mime=mime, bytes=size)
        self._assets[key] = dict(asset, id=receipt, binding=self.binding)
        return asset

    def _materialize(self, record):
        def block(value, index):
            if not isinstance(value, dict):
                return value
            if value.get('type') in ('localImage', 'localAudio') and isinstance(value.get('path'), str):
                return {'type': 'context_asset', **self._asset(record['id']+':content:'+str(index), value['path'])}
            source = value.get('source') or {}
            if value.get('type') in ('image', 'document') and isinstance(source, dict) and source.get('type') == 'file' and isinstance(source.get('path'), str):
                return dict(value, source={'type': 'context_asset', **self._asset(record['id']+':source:'+str(index), source['path'])})
            return value
        # Only native attachment blocks are files. A tool result containing an
        # arbitrary JSON {type: file, path: ...} must never become a file read.
        content = record.get('content')
        if record['kind'] in ('user', 'assistant', 'tool_result') and isinstance(content, list):
            return dict(record, content=[block(v, i) for i, v in enumerate(content)])
        if record['kind'] == 'tool_call' and record.get('name') == 'view_image':
            path = (record.get('input') or {}).get('path')
            if isinstance(path, str):
                return dict(record, input=dict(record['input'], asset=self._asset(record['id']+':image', path)))
        return record

    def append(self, records, *, snapshot=False, matches_preview=None):
        materialized = [self._materialize(r) for r in records]
        notified = []
        if snapshot:
            before_seq = self.store.sequence
            changed = self.store.append_snapshot(materialized, matches_preview=matches_preview)
            if changed and self.on_record:
                notified = [r for r in self.store.records() if r.get('seq', 0) > before_seq and r.get('kind') in ('checkpoint', 'compaction')]
        else:
            changed = 0
            for r in materialized:
                if self.store.append(r):
                    changed += 1
                    if self.on_record and r.get('kind') in ('checkpoint', 'compaction'):
                        notified.append(dict(r, seq=self.store.sequence))
        self._save_cursor()
        for rec in notified:
            self.on_record(rec)
        return changed

    def claude(self, native_record):
        if self.runtime != 'claude':
            raise ValueError('the capture is not bound to a Claude session')
        if self.loading:
            self.pending_claude.append(native_record)      # the backfill is still reading the transcript on its own thread: keep the order, apply these after it
            return 0
        return self.append(claude_records(native_record, self.binding))

    def event(self, event):
        meta = (event.get('params') or {}).get('_meta') or {}
        if self.replay and self.replaying and (meta.get('isReplay') or (self.runtime == 'antigravity' and not meta.get('eventId'))):
            self.replay.write(json.dumps(event, separators=(',', ':')).encode()+b'\n')
            return
        if self.loading:
            self.pending.write(json.dumps(event, separators=(',', ':')).encode()+b'\n')
            return
        self._event(event)

    def replay_begin(self):
        if self.replay:
            self.replay.close()
        self.replay = tempfile.SpooledTemporaryFile(max_size=256*1024, mode='w+b')
        self.loading = self.replaying = True
        self.marker['complete'] = False

    def replay_records(self):
        if self.replay:
            self.replay.seek(0)
            for line in self.replay:
                yield json.loads(line)

    def discard_pending_at_idle(self):
        """An idle native export will include work finished before this boundary."""
        self.pending.seek(0)
        self.pending.truncate()

    def _event(self, event):
        if self.runtime == 'codex':
            params = event.get('params') or {}
            if params.get('threadId') and params['threadId'] != self.native_session:
                return
            if event.get('method') == 'item/completed':
                self.append(codex_item(params.get('item') or {}, self.binding))
            elif event.get('method') == 'turn/completed':
                # Some app-server versions include completed items here too.
                # Use the native item ID; a bare or deprecated turn signal
                # has no item identity and cannot prove another compaction.
                self.append(record for item in (params.get('turn') or {}).get('items') or []
                            if item.get('type') == 'contextCompaction'
                            for record in codex_item(item, self.binding))
        elif self.acp:
            self.append(self.acp.feed(event))

    def _quarantine_conflict(self, exc, native_export=None, *, source_path=None):
        qpath = self.store.quarantine_conflict(
            native_export,
            runtime=self.runtime,
            native_session=self.native_session,
            reason=str(exc),
            conflict_key=getattr(exc, 'key', None),
            source_path=source_path,
        )
        self.conflict_quarantine = {
            'path': qpath,
            'reason': str(exc),
            'runtime': self.runtime,
            'native_session': self.native_session,
            'conflict_key': getattr(exc, 'key', None),
        }
        self.marker['quarantined_conflict'] = qpath
        return qpath

    def finish_codex(self, thread, *, recover_conflict=False):
        try:
            self.append(codex_history(thread, self.binding), snapshot=True, matches_preview=matches_codex_persistence_preview)
        except ContextConflict as exc:
            if not recover_conflict:
                raise
            self._quarantine_conflict(exc, native_export=thread)
        self._finish()

    def finish_claude(self, records, *, recover_conflict=False, native_path=None):
        self.backfill_claude(records, recover_conflict=recover_conflict, native_path=native_path)
        self.complete_claude_backfill()

    def backfill_claude(self, records, *, recover_conflict=False, native_path=None):
        """The slow part, safe to run on a worker thread: it touches only the durable store (and the attachment table), never the marker or the live spool."""
        recover = recover_conflict or self._recover_conflict
        src_path = native_path or self._native_path
        captured = [] if (recover and not src_path) else None
        def values():
            for native in records:
                if self.abort:
                    raise RuntimeError('the seat ended before its history was read')
                if captured is not None:
                    captured.append(native)
                yield from (self._materialize(r) for r in claude_records(native, self.binding))
        try:
            return self.store.append_snapshot(values())
        except ContextConflict as exc:
            if not recover:
                raise
            self._quarantine_conflict(exc, native_export=captured, source_path=src_path)
            return 0

    def complete_claude_backfill(self):
        """On the manager's own thread, once the backfill is done: records that arrived meanwhile, in order, then the seat is complete."""
        pending, self.pending_claude = self.pending_claude, []
        self.loading = False
        for native in pending:
            self.append(claude_records(native, self.binding))
        self.loading = True
        self._finish()

    def finish_acp(self, replay, *, idle=False, recover_conflict=False, late_replay=False):
        replay_items = list(replay) if (recover_conflict or late_replay) else replay
        if late_replay and idle and self.runtime == 'antigravity':
            replay_items.extend(self._take_pending_without_cursor())
        source = ACPHistory(self.binding, native_session_id=self.native_session)
        watermark = -1
        def records():
            nonlocal watermark
            for event in replay_items:
                meta = (event.get('params') or {}).get('_meta') or {}
                match = re.fullmatch(re.escape(self.native_session)+r'-(\d+)', str(meta.get('eventId') or ''))
                if match:
                    watermark = max(watermark, int(match.group(1)))
                yield from source.feed(event)
            if idle:
                yield from source.flush()
        try:
            self.append(
                records(),
                snapshot=True,
                matches_preview=matches_acp_replay_enrichment if self.runtime == 'antigravity' else None,
            )
            # Preserve an incomplete native message/tool in the assembler. A replay
            # ending mid-turn is not a fabricated completion or a safe switch point.
            self.acp = source
        except ContextConflict as exc:
            if not recover_conflict:
                raise
            self._quarantine_conflict(exc, native_export=replay_items)
        self._finish(acp_watermark=watermark)

    def _take_pending_without_cursor(self):
        """Antigravity events carry no replay cursor at all (agy 1.x sends no `_meta.eventId` and no `isReplay`), and a large history keeps streaming
        after the adapter's quiet window closes. On an idle refresh, with no turn running, an event held in `pending` is the tail of that replay,
        not live input: it goes to the replay, in order. Anything else stays pending (SG-1-PSS7M-0428: a seat stuck incomplete on every idle retry)."""
        self.pending.seek(0)
        late, keep = [], []
        for line in self.pending:
            event = json.loads(line)
            meta = (event.get('params') or {}).get('_meta') or {}
            (keep if meta.get('eventId') else late).append(line)
        self.pending.seek(0)
        self.pending.truncate()
        for line in keep:
            self.pending.write(line)
        return [json.loads(line) for line in late]

    def _finish(self, acp_watermark=None):
        self.pending.seek(0)
        for line in self.pending:
            event = json.loads(line)
            if acp_watermark is not None:
                params = event.get('params') or {}
                meta = params.get('_meta') or {}
                match = re.fullmatch(re.escape(self.native_session)+r'-(\d+)', str(meta.get('eventId') or ''))
                if match and int(match.group(1)) <= acp_watermark:
                    continue  # the native replay covered this exact live event
                up = params.get('update') or {}
                if not match and up.get('sessionUpdate') in ('user_message_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update'):
                    raise RuntimeError('native live input overlapped history loading without a replay cursor; retry capture at an idle boundary')
            self._event(event)
        self.pending.seek(0)
        self.pending.truncate()
        self.loading = False
        self.marker['complete'] = True
        self.marker.pop('problem', None)
        self._save_cursor()

    @property
    def quiescent(self):
        return not self.loading and (self.acp is None or (not self.acp.blocks and not self.acp.tools))
