/**
 * A plain message from DevFlow to a channel's Team Lead (and the channel). Used for events the team must hear about without anyone asking:
 * the session manager stopped or restarted, an agent's seat was lost (Supervision fbc3ba33, S2). It is stored once per `key`, delivered to the
 * lead as a targeted message like the restart-resume notice, and shown in the channel as System.
 *
 * When `toParticipantId` is omitted, the shared resolver (`selectAskLeadTarget`) chooses the recipient:
 * valid non-user Team Lead -> first running manager seat -> logged failure that escalates once (never the owner, never untargeted).
 */
import { randomUUID } from 'crypto';
import { teamNoticeId } from '@/lib/team-notice-id';
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { appendMessageIfAbsent } from '@/lib/collab-message-io';
import { eventBus } from '@/lib/event-bus';
import { deliverMessage } from '@/lib/collab-delivery';
import { enqueueDurableDeliveries } from '@/lib/collab-delivery-ledger';
import { selectAskLeadTarget } from '@/lib/lead-target';
import type { CollabChannel, CollabChannelsData, CollabMessage } from '@/lib/types';

export const TEAM_NOTICE_MAX_CHARS = 2000;

export interface TeamNoticeInput { channelId: string; text: string; /** Same key, same message: a repeated call does not post twice. */ key?: string; /** Tell this participant instead of the Team Lead. */ toParticipantId?: string; /** Internal task instructions stay in the durable journal but out of normal human chat. */ audience?: 'agent' | 'channel'; /** Also wake the recipient when it is asleep, once per message. Without this a system notice waits until something else wakes it. */ wake?: boolean }
export type TeamNoticeResult = { ok: true; messageId: string; appended: boolean; lead: string | null; postedAt?: string } | { ok: false; status: number; error: string };

async function escalateMissingRecipient(channel: CollabChannel, text: string, subject: string, key: string, detailReason: Record<string, unknown>): Promise<string | null> {
  const { escalateToRiley, skipHealthAlertsForChannel } = await import('@/lib/escalation');
  if (skipHealthAlertsForChannel(channel)) return null;
  console.warn('[team-notice] Notice has no resolvable recipient; escalating to Riley instead of posting untargeted', detailReason);
  const esc = await escalateToRiley({
    kind: 'driver-notice',
    channelId: channel.id,
    channelName: channel.name ?? channel.id,
    subject,
    event: text.slice(0, 300),
    ...(text.length > 300 ? { detail: text } : {}),
    key: `driver-notice:${key}`,
  });
  if (esc.to === 'riley') return 'Riley';
  if (esc.to === 'lead') return channel.participants.find(p => p.id === channel.teamLeadId && p.type !== 'user')?.name ?? null;
  return null;
}

/** Not awaited by the notice: a start can take a while, and the message is already stored and waits for the agent. */
async function wakeSleepingRecipient(channelId: string, agent: { id: string; name: string }): Promise<void> {
  try {
    const { wake } = await import('@/lib/hibernation-runtime');
    const r = await wake(channelId, agent.id);
    if (!r.ok && r.code !== 'not-hibernating') console.warn(`[team-notice] could not wake ${agent.name} for a notice: ${r.reason}`);
  } catch (err) {
    console.warn(`[team-notice] could not wake ${agent.name} for a notice:`, err instanceof Error ? err.message : err);
  }
}

export async function postTeamNotice(input: TeamNoticeInput): Promise<TeamNoticeResult> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) return { ok: false, status: 400, error: 'text is required' };
  if (text.length > TEAM_NOTICE_MAX_CHARS) return { ok: false, status: 400, error: `text must be at most ${TEAM_NOTICE_MAX_CHARS} characters` };
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const channel = data.channels.find(c => c.id === input.channelId);
  if (!channel) return { ok: false, status: 404, error: 'Channel not found' };

  const now = new Date().toISOString();
  const id = input.key ? teamNoticeId(channel.id, input.key) : `team-notice-${randomUUID()}`;
  const fallbackKey = input.key ? `${channel.id}:${input.key}` : id;

  let toId: string;
  if (input.toParticipantId !== undefined) {
    toId = input.toParticipantId;
  } else {
    const target = selectAskLeadTarget(channel, { sleepingLead: input.wake === true });
    if (target.kind === 'riley') {
      const lead = await escalateMissingRecipient(channel, text, 'a driver notice for a channel with no Team Lead', fallbackKey, {
        channelId: channel.id,
        channelName: target.channelName,
        key: input.key ?? null,
      });
      return { ok: true, messageId: id, appended: false, lead };
    }
    toId = target.participantId;
  }

  const rosterAgent = channel.roster?.agents.find(a => a.participantId === toId);
  // A stopped or sleeping agent has left the participants but is still on the roster: the notice is still addressed to it (and waits for it in the delivery ledger).
  const lead = channel.participants.find(p => p.id === toId && p.type !== 'user') ?? (rosterAgent?.participantId ? { id: rosterAgent.participantId, name: rosterAgent.name } : null);
  if (!lead) {
    const escalatedTo = await escalateMissingRecipient(channel, text, `an unresolvable notice recipient (${toId})`, fallbackKey, {
      channelId: channel.id,
      toParticipantId: toId,
      key: input.key ?? null,
    });
    return { ok: true, messageId: id, appended: false, lead: escalatedTo };
  }

  const message: CollabMessage = {
    id, channelId: channel.id,
    from: { id: 'system', type: 'user', name: 'System', source: 'DevFlow', joinedAt: now, lastSeen: now },
    content: text, timestamp: now,
    ...(input.audience === 'agent' ? { silent: true } : {}),
    mentions: [lead.id], recipients: [lead.id],
    metadata: { ...(input.audience === 'agent' ? { isHidden: true } : {}), deliveryMode: 'targeted', systemKind: 'notification', client: { kind: 'devflow.team-notice', expectsReply: false, ...(input.audience === 'agent' ? { audience: 'agent' } : {}) } },
  };
  const canonical = await appendMessageIfAbsent(channel.id, message);
  if (canonical.appended) {
    await enqueueDurableDeliveries('system', canonical.message, channel);
    eventBus.emitEvent('collab:message', { channelId: channel.id, message: canonical.message });
    deliverMessage('system', canonical.message, channel);
    if (input.wake && rosterAgent?.status === 'hibernating' && channel.settings?.paused !== true) void wakeSleepingRecipient(channel.id, rosterAgent);
  }
  return { ok: true, messageId: canonical.message.id, appended: canonical.appended, lead: lead.name ?? null, postedAt: canonical.message.timestamp };
}
