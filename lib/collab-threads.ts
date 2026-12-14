/**
 * Message thread resolution and recipient wake rules (SG-1-5BDU4-0001).
 *
 * Threads are one level deep: every reply in a thread stores `threadRootId`
 * pointing to the top-level message ID in the same channel.
 *
 * Shared by both message routes:
 *   - app/api/collab/_handlers/messaging.ts (browser / collab API)
 *   - app/api/agent/actions/collab.ts (Agent API / Session Manager)
 */
import { parseAtMentions } from '@/lib/collab-utils';
import type { AgentRole, CollabChannel, CollabMessage, CollabParticipant } from '@/lib/types';

export function isAgentParticipant(participant: Pick<CollabParticipant, 'id' | 'type'> | undefined): boolean {
  if (!participant) return false;
  if (participant.type === 'user') return false;
  if (participant.id === 'system') return false;
  return true;
}

export interface ResolveThreadRootInput {
  channelId: string;
  sender: Pick<CollabParticipant, 'id' | 'type'>;
  rawThreadRootId: unknown;
  replyToMessage?: CollabMessage | null;
  findInChannel: (messageId: string) => Promise<CollabMessage | null | undefined>;
}

export type ResolveThreadRootResult =
  | { ok: true; threadRootId?: string; rootMessage?: CollabMessage }
  | { ok: false; status: number; error: string };

/**
 * Determine the canonical one-level `threadRootId` (and root message) for a new message:
 * 1. Explicit `threadRootId`: must exist in this channel; flattened to `target.threadRootId || target.id`.
 * 2. Inherited via `replyTo`: if the same-channel `replyTo` target already has `threadRootId`, inherit it.
 * 3. Agent-to-agent auto-threading: if an agent replies via `replyTo` to another agent's top-level
 *    message in the same channel (with no explicit `threadRootId`), fold onto `replyToMessage.id`.
 *    Agent replies to a person's top-level message stay top-level.
 */
export async function resolveThreadRoot(input: ResolveThreadRootInput): Promise<ResolveThreadRootResult> {
  const { channelId, sender, rawThreadRootId, replyToMessage, findInChannel } = input;

  if (rawThreadRootId !== undefined && rawThreadRootId !== null && rawThreadRootId !== '') {
    if (typeof rawThreadRootId !== 'string') {
      return { ok: false, status: 400, error: 'threadRootId must be a string when provided' };
    }
    const trimmed = rawThreadRootId.trim();
    if (trimmed.length > 0) {
      const target = await findInChannel(trimmed);
      if (!target || target.channelId !== channelId) {
        return { ok: false, status: 400, error: 'Thread root message was not found in this channel' };
      }
      const rootId = target.threadRootId || target.id;
      const rootMessage = target.threadRootId
        ? ((await findInChannel(rootId)) ?? target)
        : target;
      return { ok: true, threadRootId: rootId, rootMessage };
    }
  }

  if (replyToMessage && replyToMessage.channelId === channelId) {
    if (replyToMessage.threadRootId) {
      const rootId = replyToMessage.threadRootId;
      const rootMessage = (await findInChannel(rootId)) ?? replyToMessage;
      return { ok: true, threadRootId: rootId, rootMessage };
    }
    if (isAgentParticipant(sender) && isAgentParticipant(replyToMessage.from)) {
      return { ok: true, threadRootId: replyToMessage.id, rootMessage: replyToMessage };
    }
  }

  return { ok: true };
}

/**
 * On a person's thread reply only (never an agent's, to prevent agent loops),
 * add the participants mentioned in the root message to `recipients`.
 */
export function applyThreadRootRecipients(
  recipients: string[] | undefined,
  opts: {
    sender: Pick<CollabParticipant, 'id' | 'type'>;
    rootMessage?: CollabMessage;
    channel: CollabChannel;
    roles?: AgentRole[];
  },
): string[] | undefined {
  if (opts.sender.type !== 'user' || !opts.rootMessage) return recipients;

  const parsedRootMentions = parseAtMentions(
    opts.rootMessage.content || '',
    opts.channel.participants,
    opts.channel.roster?.agents,
    opts.roles,
  );
  const rootMentionIds = Array.from(new Set([
    ...(opts.rootMessage.mentions ?? []),
    ...parsedRootMentions,
  ])).filter(id => Boolean(id) && id !== opts.sender.id);

  if (rootMentionIds.length === 0) return recipients;

  const merged = new Set<string>(recipients ?? []);
  for (const id of rootMentionIds) merged.add(id);
  const userParticipant = opts.channel.participants.find(p => p.type === 'user');
  if (userParticipant) merged.add(userParticipant.id);
  return Array.from(merged);
}
