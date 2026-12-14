/**
 * Glue between a posted channel message and the skill router: work out who the message goes to, gather the two
 * earlier messages for context and the recipients' roles, and ask the router for hints. Never throws.
 */
import { startScoring } from '@/lib/skill-router';
import type { AgentRole, CollabChannel, CollabMessage, CollabParticipant } from '@/lib/types';

/** Agents that will receive this message. Mirrors deliverMessage: a broadcast from an agent reaches nobody. */
export function hintRecipients(senderId: string, message: CollabMessage, channel: CollabChannel): CollabParticipant[] {
  const sender = channel.participants.find(p => p.id === senderId);
  const senderIsAgent = sender ? sender.type !== 'user' : (senderId.startsWith('pty-') || senderId.startsWith('roster-'));
  const targeted = Array.isArray(message.recipients) && message.recipients.length > 0;
  if (senderIsAgent && !targeted) return [];
  const rosterById = new Map((channel.roster?.agents || []).map(a => [a.participantId, a]));
  const ids = new Set<string>(targeted ? message.recipients! : channel.participants.map(p => p.id));
  ids.delete(senderId);
  const out: CollabParticipant[] = [];
  for (const id of ids) {
    const p = channel.participants.find(x => x.id === id);
    const a = rosterById.get(id);
    const name = p?.name || a?.name;
    if (!name) continue;
    if (p?.type === 'user') continue;
    out.push((p ?? { id, name, type: 'claude' }) as CollabParticipant);
  }
  return out;
}

/**
 * The last two messages seen per channel, for scoring context. Kept in memory because reading the channel's message file took
 * about 3 seconds on a long channel, which is longer than a wrapper waits for its hint. After a restart the first message of a channel has no history.
 */
const recentByChannel = new Map<string, { id: string; from: string; text: string }[]>();
export function recentMessagesForTests(channelId: string): { id: string; from: string; text: string }[] { return recentByChannel.get(channelId) ?? []; }
/** Who a participant id belongs to, learned from the recipients of posted messages. The hint endpoint uses it to answer agents that are not enabled at once. */
const namesById = new Map<string, string>();
export function participantNameFor(participantId: string): string | undefined { return namesById.get(participantId); }
function rememberNames(recipients: CollabParticipant[]): void {
  for (const r of recipients) namesById.set(r.id, r.name);
  if (namesById.size > 2000) namesById.delete(namesById.keys().next().value as string);
}

function takeRecent(channelId: string, message: CollabMessage): { from: string; text: string }[] {
  const before = (recentByChannel.get(channelId) ?? []).filter(m => m.id !== message.id);
  const next = [...before, { id: message.id, from: message.from?.name || '?', text: (message.content || '').slice(0, 350) }].slice(-2);
  recentByChannel.set(channelId, next);
  if (recentByChannel.size > 500) recentByChannel.delete(recentByChannel.keys().next().value as string);
  return before.map(m => ({ from: m.from, text: m.text }));
}

/**
 * Start scoring a just-posted message in the background. Returns at once and never throws, so it is safe to call under the
 * channels lock: nothing here waits. The recipient's wrapper asks for the result just before it types the message
 * (GET /api/skill-router/hint), and the server waits for the scoring there, outside the lock.
 */
export function scheduleSkillScoring(senderId: string, message: CollabMessage, channel: CollabChannel, roles: AgentRole[]): void {
  try {
    const earlier = takeRecent(channel.id, message);
    // Copy what the scoring needs now: the channel object is changed later under the lock.
    const snapshot = {
      id: channel.id,
      name: channel.name,
      participants: channel.participants.map(p => ({ id: p.id, name: p.name, type: p.type })),
      roster: { agents: (channel.roster?.agents || []).map(a => ({ participantId: a.participantId, name: a.name, roleId: a.roleId })) },
    } as unknown as CollabChannel;
    const recipients = hintRecipients(senderId, message, snapshot);
    if (recipients.length === 0) return;
    rememberNames(recipients);
    const frozen = { ...message, metadata: message.metadata ? { ...message.metadata } : message.metadata } as CollabMessage;
    const roleName = new Map(roles.map(r => [r.id, r.name]));
    const rosterById = new Map((snapshot.roster?.agents || []).map(a => [a.participantId, a]));
    const recipientRoles: Record<string, string> = {};
    for (const r of recipients) {
      const roleId = rosterById.get(r.id)?.roleId;
      const name = roleId ? roleName.get(roleId) : undefined;
      if (name) recipientRoles[r.id] = name;
    }
    // Registered at once, before any file is read or any call is made: a wrapper that asks within milliseconds finds the entry and
    // waits on it. The config read, the index load and the scoring all happen inside it (the router being off ends it at once).
    startScoring({ message: frozen, channel: snapshot, recipients, recipientRoles, earlier });
  } catch (error) {
    console.error('[SkillRouter] skipped:', error instanceof Error ? error.message : error);
  }
}
