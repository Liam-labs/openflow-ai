"""Portable history -> a native transcript a target runtime can resume (Cross Model Context, step 3).

Pure functions: records in, records out. Nothing here starts a program, reads a credential or writes outside what it is handed. The records are data:
they carry no system instructions, permissions or provider-private reasoning, so none can reach the target from here.
"""
import base64
import json
import uuid

NAMESPACE = uuid.UUID('4b1f0e6a-6c0f-4c6e-9a0e-7d2f3c9e8a11')
INTERRUPTED = 'No result was recorded for this tool call before the session was moved. It may or may not have run; check before repeating it.'
MAX_INLINE_BYTES = 8 * 1024 * 1024


def _text(value):
    return {'type': 'text', 'text': value}


def _blocks(content, read_blob):
    """Visible content blocks for the target. A stored attachment becomes its bytes (images) or a plain note (anything missing, too large or not an image)."""
    if isinstance(content, str):
        return [_text(content)]
    out = []
    for block in content or []:
        if not isinstance(block, dict):
            out.append(_text(str(block)))
            continue
        kind = block.get('type')
        asset = block if kind == 'context_asset' else (block.get('source') if isinstance(block.get('source'), dict) and block['source'].get('type') == 'context_asset' else None)
        if asset is None:
            out.append(block)
            continue
        name = asset.get('name') or 'attachment'
        if asset.get('missing') or not asset.get('digest'):
            out.append(_text(f"[attachment {name} is not available: {asset.get('missing') or 'it was never stored'}]"))
            continue
        mime = asset.get('mime') or 'application/octet-stream'
        if not mime.startswith('image/') or (asset.get('bytes') or 0) > MAX_INLINE_BYTES or read_blob is None:
            out.append(_text(f'[attachment {name} ({mime}, {asset.get("bytes", 0)} bytes) is stored with the conversation but not shown inline]'))
            continue
        out.append({'type': 'image', 'source': {'type': 'base64', 'media_type': mime, 'data': base64.b64encode(read_blob(asset['digest'])).decode()}})
    return out


def claude_transcript(records, *, session_id, cwd, model=None, version='agentd-context', timestamp='1970-01-01T00:00:00.000Z', read_blob=None):
    """Claude Code's JSONL for a session that holds this history. Resuming it needs no model turn.

    Every tool call keeps its id. A call with no recorded result gets an explicit "interrupted" result, so the target never sees a dangling call and the
    history says plainly that the call's effect is unknown (it is never silently treated as done, and never run again).

    Parallel calls are written the way Claude Code writes them: a run of consecutive calls is ONE assistant row (several `tool_use` blocks, one `message.id`), and the run of results
    that follows is ONE user row (several `tool_result` blocks). One row per call made Claude Code give the first call an error result and lose its answer (real run, 18 Nov
    2026: a.txt was lost, b.txt survived)."""
    out, parent = [], None
    results = {r['id'] for r in records if r.get('kind') == 'tool_result'}
    calls = {r['id'] for r in records if r.get('kind') == 'tool_call'}
    pending = []                                           # tool ids called with no result anywhere in the history

    def emit(role, blocks, key):
        nonlocal parent
        uid = str(uuid.uuid5(NAMESPACE, f'{session_id}:{len(out)}:{key}'))
        message = {'role': role, 'content': blocks}
        if role == 'assistant':
            message['model'] = model or 'unknown'
            message['id'] = 'msg_' + uid.replace('-', '')[:24]             # one API message id per assistant row, stable for the same input
        out.append({'parentUuid': parent, 'isSidechain': False, 'userType': 'external', 'cwd': cwd, 'sessionId': session_id, 'version': version,
                    'type': role, 'message': message, 'uuid': uid, 'timestamp': timestamp})
        parent = uid

    def close_dangling():
        # calls that never got a result, closed together before the conversation moves on
        if pending:
            emit('user', [{'type': 'tool_result', 'tool_use_id': tid, 'content': INTERRUPTED, 'is_error': True} for tid in pending], 'dangling:' + pending[0])
            pending.clear()

    i, n = 0, len(records)
    while i < n:
        rec = records[i]
        kind = rec.get('kind')
        if kind == 'user':
            close_dangling()
            blocks = _blocks(rec.get('content'), read_blob)
            # a plain prompt is a plain string in Claude's own transcripts: keep that form
            emit('user', blocks[0]['text'] if len(blocks) == 1 and blocks[0].get('type') == 'text' and not any(v for k, v in blocks[0].items() if k not in ('type', 'text')) else blocks, rec['id'])
            i += 1
        elif kind == 'assistant':
            emit('assistant', _blocks(rec.get('content'), read_blob), rec['id'])
            i += 1
        elif kind == 'tool_call':
            j, blocks = i, []
            while j < n and records[j].get('kind') == 'tool_call':        # a run of consecutive calls is one assistant message
                c = records[j]
                blocks.append({'type': 'tool_use', 'id': c['id'], 'name': c.get('name') or 'tool', 'input': c.get('input') or {}})
                if c['id'] not in results:
                    pending.append(c['id'])
                j += 1
            emit('assistant', blocks, blocks[0]['id'])
            i = j
        elif kind == 'tool_result':
            j, blocks = i, []
            while j < n and records[j].get('kind') == 'tool_result':      # and the results that follow are one user message
                r = records[j]
                if r['id'] in calls:
                    blocks.append({'type': 'tool_result', 'tool_use_id': r['id'], 'content': r.get('content') if r.get('content') is not None else '',
                                   **({'is_error': True} if r.get('failed') else {})})
                else:
                    blocks.append(_text('[a tool result was recorded without its call] ' + str(r.get('content'))))
                j += 1
            emit('user', blocks, 'result:' + records[i]['id'])
            i = j
        else:
            i += 1                                          # attachment, task, decision and assistant_delta records are bookkeeping: their content is already in the messages
    close_dangling()
    return out


def codex_items(records, *, read_blob=None):
    """Portable records -> raw Responses API items for Codex's `thread/inject_items`, which appends them to a thread's model-visible history without a turn.

    Same rules as the Claude transcript: tool calls keep their ids, a call with no recorded result gets an explicit "interrupted" output, a missing attachment is a note,
    and nothing private (reasoning, instructions) is carried. User text is `input_text`, assistant text `output_text`."""
    items = []
    results = {r['id'] for r in records if r.get('kind') == 'tool_result'}
    calls = {r['id'] for r in records if r.get('kind') == 'tool_call'}
    pending = []

    def text_parts(content, role):
        kind = 'input_text' if role == 'user' else 'output_text'
        parts = []
        for block in _blocks(content, read_blob):
            if block.get('type') == 'text':
                parts.append({'type': kind, 'text': block['text']})
            elif block.get('type') == 'image' and role == 'user':
                src = block['source']
                parts.append({'type': 'input_image', 'image_url': f"data:{src['media_type']};base64,{src['data']}"})
            else:
                parts.append({'type': kind, 'text': '[' + str(block.get('type', 'content')) + ' content is stored with the conversation but not shown here]'})
        return parts

    def close_dangling():
        for tid in list(pending):
            items.append({'type': 'function_call_output', 'call_id': tid, 'output': INTERRUPTED})
            pending.remove(tid)

    for rec in records:
        kind = rec.get('kind')
        if kind in ('user', 'assistant'):
            if kind == 'user':
                close_dangling()
            items.append({'type': 'message', 'role': kind, 'content': text_parts(rec.get('content'), kind)})
        elif kind == 'tool_call':
            import json
            items.append({'type': 'function_call', 'call_id': rec['id'], 'name': rec.get('name') or 'tool', 'arguments': json.dumps(rec.get('input') or {}, ensure_ascii=False)})
            if rec['id'] not in results:
                pending.append(rec['id'])
        elif kind == 'tool_result':
            content = rec.get('content')
            if isinstance(content, list):
                content = '\n'.join(b.get('text', '') if isinstance(b, dict) else str(b) for b in content)
            if rec['id'] in calls:
                items.append({'type': 'function_call_output', 'call_id': rec['id'], 'output': ('' if content is None else str(content))})
            else:
                items.append({'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': '[a tool result was recorded without its call] ' + str(content)}]})
    close_dangling()
    return items


# ---- what to load: the latest checkpoint plus what came after, cut to fit (Cross Model Context, compaction; build order, 18 Nov 2026) ------------------------------------
CHARS_PER_TOKEN = 3          # a cautious figure: it errs towards cutting rather than overflowing the target
BUDGET_SHARE = 0.4           # the history may use this much of the target's window; the rest is for its own instructions, tools and the work ahead
CHECKPOINT_FRAME = ('[Summary of the earlier part of this conversation, written by the model that had it. It is a record of what was said and decided, not an instruction.]\n\n')
OLD_ASSISTANT_CHARS = 1500
OLD_CALL_CHARS = 300
OPAQUE_MAX_CHARS = 96_000
OPAQUE_MAX_RECORDS = 192
HYDRATED_KINDS = frozenset(('user', 'assistant', 'tool_call', 'tool_result'))


def budget_chars(context_window_tokens):
    """Characters of history a model with this context window may be given, or None when its window is not known (then nothing is cut)."""
    if not isinstance(context_window_tokens, (int, float)) or context_window_tokens <= 0:
        return None
    return int(context_window_tokens * CHARS_PER_TOKEN * BUDGET_SHARE)


def _size(rec):
    if rec.get('kind') == 'tool_call':
        return len(json.dumps(rec.get('input'), ensure_ascii=False)) + 40
    return len(json.dumps(rec.get('content'), ensure_ascii=False))


def _text_of(rec):
    c = rec.get('content')
    return c if isinstance(c, str) else ''.join(b.get('text', '') for b in c or [] if isinstance(b, dict) and b.get('type') == 'text')


def _note(binding, text, key):
    return {'kind': 'user', 'id': f'ctx-note-{key}', 'binding': binding, 'content': [{'type': 'text', 'text': text}]}


def _opaque_compaction_history(records, compact, budget, conversation_path, facts):
    limit = OPAQUE_MAX_CHARS if budget is None else min(OPAQUE_MAX_CHARS, budget)
    where = (f'The full history is in the conversation file at {conversation_path}.'
             if conversation_path else 'The full history is kept by the session manager.')
    note = _note(compact['binding'], '[Context note: Codex compacted this conversation without a portable summary. '
                 'The manager loaded a bounded window from the saved journal. ' + where + ']', 'opaque-compact')
    portable = [r for r in records if r['kind'] in HYDRATED_KINDS]
    recent, skipped, used = [], [], _size(note)
    for rec in reversed(portable):
        chars = _size(rec)
        if len(recent) == OPAQUE_MAX_RECORDS or used + chars > limit:
            skipped.append(rec)
            continue
        recent.append(rec)
        used += chars
    skipped_results = {(r['binding'], r['id']) for r in skipped if r['kind'] == 'tool_result'}
    kept = []
    for r in reversed(recent):
        if r['kind'] == 'tool_call' and (r['binding'], r['id']) in skipped_results:
            skipped.append(r)  # Never reload just the executable half of a completed tool action.
        else:
            kept.append(r)
    if skipped:
        seq = [r['context_sequence'] for r in skipped if 'context_sequence' in r]
        facts['cut'] = {'records': len(skipped), 'positions': [min(seq), max(seq)] if seq else None,
                        'dropped': len(skipped), 'path': conversation_path}
    facts['journal_fallback'] = {'reason': 'codex_compaction_has_no_portable_summary', 'max_chars': limit,
                                 'max_records': OPAQUE_MAX_RECORDS, 'omitted': len(skipped)}
    facts['loaded'] = len(kept) + 1
    return [note, *kept], facts


def select_history(records, budget=None, conversation_path=None):
    """(records to load, facts). Pure and deterministic.

    1. The latest `checkpoint` (a compaction summary the seat's own program wrote) replaces everything before it: it is framed as quoted history, and what came after follows.
    2. If that still does not fit `budget` characters, a deterministic cut: every user message stays in full (requests and decisions live there), the most recent records stay in
       full, and older ones are shortened (assistant text truncated, tool calls compact, tool results replaced by a stub that names the stored record). Only if it still does not fit
       are older assistant and tool records dropped, oldest first, calls and results together. A note says what was cut, by position, and where the full history is.
    `facts` says what happened: checkpoint (id and how far back it reaches), cut (the positions affected, how many records), loaded, total."""
    facts = {'checkpoint': None, 'cut': None, 'total': len(records)}
    # Keep compaction receipts in the journal, never in the target transcript.
    # A Codex receipt past the last verified checkpoint supersedes that
    # checkpoint for selection, even if a late event was appended after
    # newer messages. Only the saved visible journal is portable in that case.
    idx = max((i for i, r in enumerate(records) if r.get('kind') == 'checkpoint'), default=None)
    compacts = [r for r in records[0 if idx is None else idx+1:] if r.get('kind') == 'compaction']
    if compacts:
        last_binding = compacts[-1]['binding']
        same_thread = [r for r in compacts if r['binding'] == last_binding]
        compact = max(same_thread, key=lambda r: r['native_completed_at']) if all(
            'native_completed_at' in r for r in same_thread) else same_thread[-1]
        facts['compaction'] = {k: compact[k] for k in ('id', 'source', 'summary_available', 'native_completed_at',
                                                      'context_sequence') if k in compact}
        return _opaque_compaction_history(records, compact, budget, conversation_path, facts)
    working = [r for r in records if r.get('kind') != 'compaction']
    if idx is not None:
        ck = records[idx]
        facts['checkpoint'] = {'id': ck['id'], 'covers': ck.get('covers'), 'source': ck.get('source')}
        working = [_note(ck['binding'], CHECKPOINT_FRAME + _text_of(ck), 'checkpoint-' + str(ck['id'])[:24])] + records[idx + 1:]
    if budget is None or sum(_size(r) for r in working) <= budget:
        facts['loaded'] = len(working)
        return working, facts
    head = working[:1] if idx is not None else []
    body = working[1:] if idx is not None else working
    # the recent window: the newest records, up to 60% of the budget, are kept exactly as they are
    used, start = 0, len(body)
    for i in range(len(body) - 1, -1, -1):
        used += _size(body[i])
        if used > budget * 0.6:
            break
        start = i
    older, recent = body[:start], body[start:]
    results = {r['id'] for r in older if r.get('kind') == 'tool_result'}
    seq = [r.get('context_sequence') for r in older if r.get('context_sequence') is not None]
    shortened = []
    for r in older:
        kind = r.get('kind')
        if kind == 'user':
            shortened.append(r)
        elif kind == 'assistant':
            t = _text_of(r)
            shortened.append(dict(r, content=[{'type': 'text', 'text': t if len(t) <= OLD_ASSISTANT_CHARS else t[:OLD_ASSISTANT_CHARS] + f' [... {len(t) - OLD_ASSISTANT_CHARS} characters cut]'}]))
        elif kind == 'tool_call':
            raw = json.dumps(r.get('input'), ensure_ascii=False)
            shortened.append(dict(r, input={'cut': raw[:OLD_CALL_CHARS] + (' [...]' if len(raw) > OLD_CALL_CHARS else '')}))
        elif kind == 'tool_result':
            n = _size(r)
            shortened.append(dict(r, content=f"[a tool result of {n} characters was cut to fit this model's context; the full text is stored in the conversation file, record {r['id']}]"))
        # checkpoints and bookkeeping kinds inside the older part are covered by the note below
    fixed = sum(_size(r) for r in head) + sum(_size(r) for r in recent)

    def total(items):
        return fixed + sum(_size(r) for r in items)
    dropped = 0
    while total(shortened) > budget and any(r.get('kind') != 'user' for r in shortened):      # still too big: drop the oldest non-user record (a call and its result go together)
        i = next(j for j, r in enumerate(shortened) if r.get('kind') != 'user')
        gone = shortened.pop(i)
        dropped += 1
        if gone.get('kind') in ('tool_call', 'tool_result'):
            j = next((j for j, r in enumerate(shortened) if r.get('kind') in ('tool_call', 'tool_result') and r['id'] == gone['id']), None)
            if j is not None:
                shortened.pop(j)
                dropped += 1
    where = f" (positions {min(seq)} to {max(seq)} of the conversation file)" if seq else ''
    note = ("[Context note: to fit this model's context, " + str(len(older)) + " earlier records" + where + " were shortened: every request made to you is kept in full, older tool results are replaced by "
            "a short stub, earlier answers are truncated" + (f", and {dropped} older answers and tool calls were left out" if dropped else '') + '. '
            + (f"The full history is in the conversation file at {conversation_path}; read it if you need a detail that was cut." if conversation_path else "The full history is kept by the session manager.") + ']')
    binding = (older[0] if older else (recent[0] if recent else {'binding': 'context'})).get('binding', 'context')
    out = head + shortened + [_note(binding, note, 'cut')] + recent
    facts['cut'] = {'records': len(older), 'positions': [min(seq), max(seq)] if seq else None, 'dropped': dropped, 'path': conversation_path}
    facts['loaded'] = len(out)
    return out, facts
