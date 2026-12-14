import {
  HUMAN_ROUTING_NAME,
  isOwnerDisplayParticipant,
  mentionsOwnerForDisplay,
} from './human-identity';
import { splitCrossChannelHeader } from './hidden-messages';
import { isAskOwnerQuestion } from './ask-owner/types';
import { isDesignReferenceBoardEnvelope } from './design-references/types';
import type { CollabMessage, CollabParticipant } from './types';
import type { ChatMessageGroup } from './system-message-kind';

export interface AgentToAgentRouteLabel {
  sender: string;
  target: string;
  isCrossChannel: boolean;
}

function matchesOwnerName(name: string | undefined | null, ownerDisplayName?: string): boolean {
  const normalized = name?.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === HUMAN_ROUTING_NAME.toLowerCase()) return true;
  const display = ownerDisplayName?.trim().toLowerCase();
  return Boolean(display && normalized === display);
}

function hasInteractiveOwnerAction(metadata: CollabMessage['metadata']): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const record = metadata as Record<string, unknown>;
  if (isAskOwnerQuestion(record.client)) return true;
  if (isDesignReferenceBoardEnvelope(record.client)) return true;
  if (record.voice) return true;
  if (record.safeguard && typeof record.safeguard === 'object') return true;
  if (record.signIn && typeof record.signIn === 'object') return true;
  if (record.connectionAction && typeof record.connectionAction === 'object') return true;
  return false;
}

function extractLeadingMentionNames(body: string): string[] {
  const names: string[] = [];
  let rest = body.trimStart();
  while (rest.startsWith('@')) {
    const match = rest.match(/^@([A-Za-z0-9][A-Za-z0-9_-]*)(?=[\s,:;.!?]|$)/);
    if (!match) break;
    names.push(match[1]);
    rest = rest.slice(match[0].length).replace(/^[\s,:;]+/, '');
  }
  return names;
}

/**
 * True when a message is agent-to-agent chatter (same-channel or cross-channel)
 * that does not address the human owner. Messages from humans, broadcasts,
 * interactive owner cards, and anything that @mentions the owner return false.
 */
export function isAgentToAgentMessage(
  msg: Pick<CollabMessage, 'from' | 'content' | 'mentions' | 'metadata'>,
  participants: readonly CollabParticipant[] = [],
  ownerDisplayName?: string,
): boolean {
  if (!msg.from) return false;
  if (msg.from.id === 'system' || msg.from.type === 'user') return false;
  if (isOwnerDisplayParticipant(msg.from)) return false;
  if (hasInteractiveOwnerAction(msg.metadata)) return false;

  const content = msg.content ?? '';
  if (mentionsOwnerForDisplay(content, ownerDisplayName)) return false;

  const participantById = new Map<string, CollabParticipant>();
  const agentNamesLower = new Set<string>();
  for (const p of participants) {
    participantById.set(p.id, p);
    if (p.type !== 'user') {
      if (p.name) agentNamesLower.add(p.name.trim().toLowerCase());
      if (p.displayName) agentNamesLower.add(p.displayName.trim().toLowerCase());
    }
  }

  const mentionIds = Array.isArray(msg.mentions) ? msg.mentions.filter(Boolean) : [];
  for (const id of mentionIds) {
    const target = participantById.get(id);
    if (target && (target.type === 'user' || isOwnerDisplayParticipant(target))) {
      return false;
    }
  }

  const crossChannel = msg.metadata?.crossChannel as
    | { targetParticipantName?: string; senderName?: string; sourceChannelName?: string; deliveryChannelName?: string }
    | undefined;

  if (crossChannel) {
    if (matchesOwnerName(crossChannel.targetParticipantName, ownerDisplayName)) {
      return false;
    }
    return true;
  }

  if (mentionIds.length > 0) {
    return true;
  }

  // Fallback for messages where `mentions` wasn't populated (e.g. historical records)
  // that explicitly open with `@AgentName`.
  const split = splitCrossChannelHeader(content);
  const body = split ? split.body : content;
  const leading = extractLeadingMentionNames(body);
  if (leading.length > 0) {
    const mentionsOwnerByLeading = leading.some((n) => matchesOwnerName(n, ownerDisplayName));
    if (mentionsOwnerByLeading) return false;
    if (leading.some((n) => agentNamesLower.has(n.toLowerCase()))) return true;
  }

  return false;
}

/**
 * Compact "Sender -> Recipient" label for collapsed agent-to-agent messages.
 */
export function getAgentToAgentRouteLabel(
  msg: Pick<CollabMessage, 'from' | 'content' | 'mentions' | 'metadata'>,
  participants: readonly CollabParticipant[] = [],
  senderDisplayName?: string,
): AgentToAgentRouteLabel {
  const fallbackSender = senderDisplayName || msg.from?.displayName || msg.from?.name || 'Agent';
  const split = msg.metadata?.crossChannel ? splitCrossChannelHeader(msg.content ?? '') : null;
  const body = split ? split.body : (msg.content ?? '');
  const leadingNames = extractLeadingMentionNames(body);

  const crossChannel = msg.metadata?.crossChannel as
    | { senderName?: string; sourceChannelName?: string; targetParticipantName?: string; deliveryChannelName?: string }
    | undefined;

  if (crossChannel) {
    const baseSender = crossChannel.senderName || fallbackSender;
    const sender = crossChannel.sourceChannelName
      ? `${baseSender} (${crossChannel.sourceChannelName})`
      : baseSender;
    const target =
      crossChannel.targetParticipantName ||
      leadingNames[0] ||
      crossChannel.deliveryChannelName ||
      'channel';
    return { sender, target, isCrossChannel: true };
  }

  const participantById = new Map<string, CollabParticipant>();
  for (const p of participants) {
    participantById.set(p.id, p);
  }

  const targetNames: string[] = [];
  const seen = new Set<string>();
  const addTarget = (raw: string | undefined) => {
    const clean = raw?.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    targetNames.push(clean);
  };

  for (const id of msg.mentions ?? []) {
    if (id === msg.from?.id) continue;
    const p = participantById.get(id);
    if (p && p.type !== 'user') {
      addTarget(p.displayName || p.name);
    }
  }

  if (targetNames.length === 0) {
    for (const name of leadingNames) {
      addTarget(name);
    }
  }

  const target =
    targetNames.length === 0
      ? 'agents'
      : targetNames.length <= 2
        ? targetNames.join(', ')
        : `${targetNames.slice(0, 2).join(', ')} +${targetNames.length - 2}`;

  return { sender: fallbackSender, target, isCrossChannel: false };
}

/**
 * Plain-text preview for the 2-line alpha-faded collapsed view.
 * Strips cross-channel envelope headers and leading @mentions already shown in the route line.
 */
export function getAgentToAgentPreview(content: string | undefined | null): string {
  if (!content) return '';
  const split = splitCrossChannelHeader(content);
  let text = split ? split.body : content;

  // Strip leading @mentions already represented by "Sender -> Recipient"
  text = text.replace(/^(?:@[A-Za-z0-9][A-Za-z0-9_-]*[\s,:;]*)+/, '');

  // Simplify markdown syntax so the 2-line preview reads like clean prose
  text = text
    .replace(/```[\s\S]*?```/g, (block) => {
      const inner = block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '').trim();
      return inner ? inner.split('\n')[0] : '';
    })
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  return text;
}

export type ChatDisplayGroup<T> =
  | ChatMessageGroup<T>
  | { type: 'a2a-stack'; id: string; items: T[] };

export interface GroupAgentToAgentOptions<T> {
  getId: (item: T) => string;
  isAgentToAgent: (item: T) => boolean;
  /**
   * Optional predicate for non-A2A entries (e.g. system notifications) that should
   * not break an in-progress A2A stack. When set, matching single entries and system
   * stacks encountered mid-run are deferred and emitted immediately after the stack
   * flushes so only human messages or agent-to-human messages split A2A stacks.
   */
  isPassThrough?: (item: T) => boolean;
  startsFreshGroup?: (item: T) => boolean;
}

/**
 * Collapse consecutive runs of 2+ Agent-to-Agent messages into a single
 * collapsible stack entry while leaving single A2A messages, normal messages,
 * and system stacks untouched (SG-1-PSS7M-0455 / SG-1-PSS7M-0500).
 */
export function groupConsecutiveAgentToAgentEntries<T>(
  entries: readonly ChatMessageGroup<T>[],
  options: GroupAgentToAgentOptions<T>,
): ChatDisplayGroup<T>[] {
  const out: ChatDisplayGroup<T>[] = [];
  let run: T[] = [];
  let deferred: ChatMessageGroup<T>[] = [];

  const flush = () => {
    if (run.length === 1) {
      out.push({ type: 'single', item: run[0] });
    } else if (run.length > 1) {
      out.push({
        type: 'a2a-stack',
        id: `a2a-stack-${options.getId(run[0])}`,
        items: run,
      });
    }
    if (deferred.length > 0) {
      out.push(...deferred);
      deferred = [];
    }
    run = [];
  };

  for (const entry of entries) {
    if (entry.type !== 'single') {
      if (run.length > 0 && options.isPassThrough) {
        deferred.push(entry);
      } else {
        flush();
        out.push(entry);
      }
      continue;
    }

    const item = entry.item;
    if (!options.isAgentToAgent(item)) {
      if (run.length > 0 && options.isPassThrough?.(item)) {
        deferred.push(entry);
      } else {
        flush();
        out.push(entry);
      }
      continue;
    }

    if (run.length > 0 && options.startsFreshGroup?.(item)) {
      flush();
    }
    run.push(item);
  }

  flush();
  return out;
}
