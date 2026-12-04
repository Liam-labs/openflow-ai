"""Portable visible history, taken before activity/terminal preview formatting.

These records are data. They cannot supply system instructions, authentication,
permissions or a provider's private reasoning to a new runtime.
"""
import collections
import hashlib
import json


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def _record(binding, kind, receipt, **body):
    if not isinstance(receipt, str) or not receipt:
        raise ValueError('native visible history has no receipt identity')
    return dict(kind=kind, id=receipt, binding=binding, **body)


def _is_channel_message(record):
    """A DevFlow message delivered to a Claude seat is written as a user row marked `isMeta`, with `origin.kind == "channel"` (and `turnOrigin == "peer"`). It is the REQUEST the
    agent answers, so it is history. The other `isMeta` rows are injected reminders (`turnCompanion`, `<system-reminder>`) and stay out. Without this a switch left the new
    model its own answers and none of the requests (first live run, 18 Nov 2026)."""
    if record.get('turnCompanion'):
        return False
    origin = record.get('origin')
    return record.get('type') == 'user' and ((isinstance(origin, dict) and origin.get('kind') == 'channel') or record.get('turnOrigin') == 'peer')


LOCAL_COMMAND_TAGS = ('<command-name>', '<command-message>', '<local-command-stdout>', '<local-command-stderr>', '<local-command-caveat>')


def _plain_text(content):
    if isinstance(content, str):
        return content
    return ''.join(b.get('text', '') for b in content or [] if isinstance(b, dict) and b.get('type') == 'text')


def claude_records(record, binding):
    """Claude's native JSONL, including complete tool results and image blocks."""
    role = record.get('type')
    if role == 'user' and record.get('isCompactSummary'):
        # Claude's own compaction (/compact or automatic): a `compact_boundary` system row, then this user row holding the summary of everything before. It is a CHECKPOINT: the
        # manager hydrates a target from the latest one plus what came after, and it costs no turn of ours (real shape read from a live /compact, 18 Nov 2026).
        text = _plain_text((record.get('message') or {}).get('content'))
        if not text or not record.get('uuid'):
            return []
        return [_record(binding, 'checkpoint', f"{record['uuid']}:checkpoint", content=[{'type': 'text', 'text': text}], source='claude-compact')]
    if role == 'user' and _plain_text((record.get('message') or {}).get('content')).lstrip().startswith(LOCAL_COMMAND_TAGS):
        return []                                           # a slash command's echo ("/compact" and its output) is not part of the conversation
    if role not in ('user', 'assistant') or (record.get('isMeta') and not _is_channel_message(record)):
        return []
    message = record.get('message') or {}
    content = message.get('content')
    if content is None:
        return []
    receipt = record.get('uuid')
    blocks = [{'type': 'text', 'text': content}] if isinstance(content, str) else content
    if not isinstance(blocks, list):
        raise ValueError('native message content is not text or a list of blocks')
    out, visible = [], []

    def flush():
        if visible:
            out.append(_record(binding, role, f'{receipt}:part:{len(out)}', content=list(visible)))
            visible.clear()

    for block in blocks:
        if not isinstance(block, dict):
            raise ValueError('native message contains a malformed content block')
        kind = block.get('type')
        if kind in ('thinking', 'redacted_thinking'):
            continue
        if not receipt:
            raise ValueError('native visible history has no receipt identity')
        if kind in ('tool_use', 'tool_result'):
            flush()
            if kind == 'tool_use':
                out.append(_record(binding, 'tool_call', block.get('id'), name=block.get('name'), input=block.get('input')))
            else:
                out.append(_record(binding, 'tool_result', block.get('tool_use_id'), content=block.get('content'),
                                   failed=bool(block.get('is_error'))))
        else:
            # Preserve structured text, citations, images, documents and their
            # original sources. Durable asset collection follows this boundary.
            visible.append(block)
    flush()
    return out


def codex_item(item, binding):
    """One completed app-server item, equally usable for live events and export."""
    kind, receipt = item.get('type'), item.get('id')
    if kind in ('reasoning', 'hookPrompt', 'subAgentActivity'):
        return []
    if kind == 'contextCompaction':
        if item.get('status') in ('inProgress', 'pending', 'failed', 'interrupted'):
            return []
        # The native app-server exposes an ID, and in newer versions timestamps.
        # No provider-private summary, replacement history, or reasoning is portable.
        at = item.get('completedAtMs')
        return [_record(binding, 'compaction', receipt, source='codex-compact', summary_available=False,
                        **({'native_completed_at': at} if type(at) is int and at > 0 else {}))]
    if kind == 'userMessage':
        return [_record(binding, 'user', receipt, content=item.get('content') or [])]
    if kind in ('agentMessage', 'plan', 'enteredReviewMode', 'exitedReviewMode'):
        return [_record(binding, 'assistant', receipt, content=item.get('text') if kind in ('agentMessage', 'plan') else item.get('review'))]
    names = {'commandExecution': 'Bash', 'fileChange': 'Edit', 'mcpToolCall': 'MCP',
             'dynamicToolCall': 'tool', 'collabAgentToolCall': 'agent', 'webSearch': 'WebSearch',
             'imageView': 'view_image', 'imageGeneration': 'image_generation', 'sleep': 'sleep'}
    if kind == 'functionCallOutput':
        return [_record(binding, 'tool_result', receipt, content=item.get('output'), failed=False)]
    if kind not in names:
        raise ValueError(f'unsupported visible Codex item type: {kind!r}')
    if kind == 'commandExecution':
        inp = {k: item[k] for k in ('command', 'cwd', 'scriptPath') if k in item}
        result = {k: item[k] for k in ('aggregatedOutput', 'exitCode') if k in item}
    elif kind == 'fileChange':
        inp = {'changes': item.get('changes') or []}
        result = {'changes': item.get('changes') or [], 'status': item.get('status')}
    elif kind in ('mcpToolCall', 'dynamicToolCall'):
        inp = item.get('arguments')
        result = {k: item[k] for k in ('result', 'error', 'contentItems', 'success') if k in item}
    else:
        inp = {k: v for k, v in item.items() if k not in ('type', 'id', 'status', 'startedAtMs', 'completedAtMs')}
        result = dict(inp)
    name = (f"mcp__{item.get('server')}__{item.get('tool')}" if kind == 'mcpToolCall' else item.get('tool') or names[kind])
    failed = item.get('status') == 'failed' or item.get('exitCode') not in (None, 0) or bool(item.get('error')) or item.get('success') is False
    return [_record(binding, 'tool_call', receipt, name=name, input=inp),
            _record(binding, 'tool_result', receipt, content=result, failed=failed)]


def codex_history(thread, binding):
    for turn in thread.get('turns') or []:
        for item in turn.get('items') or []:
            if item.get('status') in ('inProgress', 'pending'):
                continue  # unresolved operations are not fabricated results
            yield from codex_item(item, binding)


class ACPHistory:
    """Assemble ACP v1 replay/live chunks without the display translator's limits.

    ACP v1 text chunks have no stable message ID. Content plus its occurrence
    gives replay identity independently of chunk boundaries. For a new live
    collector, seed counts from the binding's durable completed records. A native
    replay uses a fresh collector, then ContextFile.append_snapshot deduplicates.
    """
    def __init__(self, binding, existing=(), native_session_id=None):
        self.binding = binding
        self.native_session_id = native_session_id or binding
        self.counts = collections.Counter()
        self.role, self.blocks, self.tools = None, [], {}
        for r in existing:
            if r.get('binding') == binding and r.get('kind') in ('user', 'assistant'):
                self.counts[(r['kind'], hashlib.sha256(_json(r['content']).encode()).hexdigest())] += 1

    def flush(self):
        if not self.blocks:
            return []
        content = self.blocks
        self.blocks = []
        digest = hashlib.sha256(_json(content).encode()).hexdigest()
        key = self.role, digest
        self.counts[key] += 1
        return [_record(self.binding, self.role, f'message:{digest}:{self.counts[key]}', content=content)]

    def feed(self, msg):
        params = msg.get('params') or {}
        if params.get('sessionId') and params['sessionId'] != self.native_session_id:
            return []
        up = params.get('update') or {}
        kind = up.get('sessionUpdate')
        if msg.get('method') == '_devflow/context_turn_end':
            return self.flush()
        if msg.get('method') in ('_x.ai/session_notification', '_x.ai/session/update', 'x.ai/session_notification', 'x.ai/session/update') and kind == 'turn_completed':
            return self.flush()
        if msg.get('method') != 'session/update':
            return []
        if kind in ('agent_message_chunk', 'user_message_chunk'):
            role = 'assistant' if kind == 'agent_message_chunk' else 'user'
            out = self.flush() if self.role != role else []
            self.role = role
            block = up.get('content') or {}
            if block.get('type') == 'text' and self.blocks and self.blocks[-1].get('type') == 'text':
                self.blocks[-1] = dict(self.blocks[-1], text=self.blocks[-1]['text'] + (block.get('text') or ''))
            else:
                self.blocks.append(dict(block))
            return out
        if kind == 'tool_call':
            out = self.flush()
            self.tools[up.get('toolCallId')] = dict(up)
            if up.get('status') in ('completed', 'failed'):
                out.extend(self._tool_result(up.get('toolCallId')))
            return out
        if kind == 'tool_call_update':
            receipt = up.get('toolCallId')
            previous = self.tools.setdefault(receipt, {})
            previous.update(up)  # ACP update fields replace those present
            if up.get('status') not in ('completed', 'failed'):
                return []
            return self._tool_result(receipt)
        return []  # thoughts, config/usage and current authority stay native

    def _tool_result(self, receipt):
        value = self.tools.pop(receipt)
        meta = (value.get('_meta') or {}).get('x.ai/tool') or {}
        name = meta.get('name') or value.get('title') or value.get('kind') or 'tool'
        return [_record(self.binding, 'tool_call', receipt, name=name, input=value.get('rawInput')),
                _record(self.binding, 'tool_result', receipt,
                        content={'rawOutput': value.get('rawOutput'), 'content': value.get('content') or [],
                                 'locations': value.get('locations') or []},
                        failed=value.get('status') == 'failed')]
