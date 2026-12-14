/**
 * Client-side helpers for one-level message threads in the channel view (SG-1-5BDU4-0002).
 *
 * Keeps thread reply indexing, count formatting, and main-feed hiding pure so
 * ColabChatView, ColabThreadPanel, and unit tests share one source of truth.
 */
import { isMessageHiddenFromHumans, splitCrossChannelHeader } from '@/lib/hidden-messages';
import type { CollabMessage } from '@/lib/types';

export const MAX_THREAD_TITLE_LENGTH = 120;

export function isThreadReplyMessage(msg: Pick<CollabMessage, 'threadRootId'>): boolean {
  return typeof msg.threadRootId === 'string' && msg.threadRootId.trim().length > 0;
}

export function formatThreadReplyCount(count: number): string {
  return count === 1 ? '1 reply' : `${count} replies`;
}

/**
 * Return the explicit thread title stored on the root message, or derive a clean
 * short title from the root message's first line/sentence so every thread can be
 * referred to by name (SG-1-PSS7M-0457).
 */
export function getThreadTitle(
  rootMessage: Pick<CollabMessage, 'threadTitle' | 'content' | 'metadata'>,
  maxLength = 60,
): string {
  const explicit = typeof rootMessage.threadTitle === 'string' ? rootMessage.threadTitle.trim() : '';
  if (explicit) return explicit;

  const rawContent = rootMessage.content ?? '';
  const split = rootMessage.metadata?.crossChannel ? splitCrossChannelHeader(rawContent) : null;
  let text = split ? split.body : rawContent;

  // Strip leading @mentions and common markdown formatting
  text = text
    .replace(/^(?:@(?:"[^"]+"|[A-Za-z0-9][A-Za-z0-9_-]*)[\s,:;]*)+/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '');

  const firstLine = text
    .split(/\r?\n/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .find(line => line.length > 0) ?? '';

  if (!firstLine) return 'Thread';
  if (firstLine.length <= maxLength) return firstLine;
  const clipped = firstLine.slice(0, maxLength - 1).replace(/\s+\S*$/, '').trim() || firstLine.slice(0, maxLength - 1).trim();
  return `${clipped}…`;
}

/**
 * Group visible thread replies by their canonical `threadRootId`, sorted in
 * chronological order (ascending timestamp, preserving original order on ties).
 */
export function indexThreadReplies(messages: CollabMessage[]): Map<string, CollabMessage[]> {
  const indexed = new Map<string, Array<{ msg: CollabMessage; order: number; ts: number }>>();
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isThreadReplyMessage(msg)) continue;
    if (isMessageHiddenFromHumans(msg)) continue;
    const rootId = msg.threadRootId!.trim();
    const ts = Date.parse(msg.timestamp || '') || 0;
    const list = indexed.get(rootId);
    if (list) list.push({ msg, order: i, ts });
    else indexed.set(rootId, [{ msg, order: i, ts }]);
  }

  const out = new Map<string, CollabMessage[]>();
  for (const [rootId, entries] of indexed.entries()) {
    entries.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.order - b.order));
    out.set(rootId, entries.map(e => e.msg));
  }
  return out;
}
