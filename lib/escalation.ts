/**
 * Where agent-health escalations go: to Riley Voice (Riley in the Engineering channel), never to the owner as a card or a push. An agent that does not
 * answer, an idle seat, an empty board, a stalled or dead sprint and a long-turn stall are ONE message each, with the channel, the sprint, seat or task, the event and
 * the time. Riley investigates, raises it with the operator or the owner, sees it through, and tells the owner only the outcome. If Riley cannot be reached the message goes to the
 * affected channel's Team Lead, never to the owner. The target is one setting (.AppData/escalation.json, `agentHealth`: "riley" | "owner"), default Riley.
 */
import path from 'path';
import { appRoot } from '@/lib/app-paths';
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import type { CollabChannel, CollabChannelsData } from '@/lib/types';

export type EscalationKind = 'empty-board' | 'dead-sprint' | 'stalled-sprint' | 'long-turn' | 'idle-seat' | 'unresponsive' | 'unowned-task' | 'unclaimed-task' | 'tool-health' | 'seat-blocked' | 'seat-mode' | 'unanswered-card' | 'manager-memory' | 'driver-notice' | 'scheduled-job-failing' | 'missing-reply' | 'wake-refused';
export type EscalationTarget = 'riley' | 'owner';

export interface Escalation {
  kind: EscalationKind;
  channelId: string;
  channelName: string;
  /** The sprint, seat or task the event is about. */
  subject: string;
  /** What happened, in one plain sentence. */
  event: string;
  /** Any further evidence (who holds what, how long). */
  detail?: string;
  /** The same key, the same message: a repeat does not post twice. */
  key: string;
  at?: Date;
}

interface Settings { agentHealth?: EscalationTarget; rileyChannel?: string; rileyName?: string }
const settingsPath = () => path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ appRoot(), process.env.DEVFLOW_APP_DATA_DIR || process.env.DEVFLOW_DATA_DIR || '.AppData'), 'escalation.json');
const read = () => readJsonFile<Settings>(settingsPath(), {});

export async function agentHealthTarget(): Promise<EscalationTarget> {
  const s = await read();
  return s.agentHealth === 'owner' ? 'owner' : 'riley';
}

/** The words Riley reads: everything needed to look into it without asking back. */
export function escalationText(e: Escalation): string {
  const when = (e.at ?? new Date()).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  if (e.kind === 'missing-reply') {
    return `${e.event} Channel: ${e.channelName}. ${e.detail ? `Cause: ${e.detail}. ` : ''}Please check the delivery trace.`;
  }
  return `[Agent health: ${e.kind}] ${e.event}\nChannel: ${e.channelName} (${e.channelId})\nAbout: ${e.subject}\nWhen: ${when}${e.detail ? `\n${e.detail}` : ''}\nPlease look into it, raise it with the operator or the owner if needed, and see it through. Tell the owner only the outcome.`;
}

/**
 * One message to Riley. When Riley is not in the channel or is not running, the same message goes to the affected channel's Team Lead instead, never to the owner.
 * Returns where it went.
 */
export type HealthChannelLike = Pick<CollabChannel, 'name' | 'testChannel' | 'alerts' | 'testRun'> & {
  settings?: Pick<NonNullable<CollabChannel['settings']>, 'testChannel' | 'alerts'>;
};

/** Legacy name matcher retained only for assign-stopped-owner unit test compatibility; NEVER used to suppress health alerts or pushes (0e9d08d1). */
export const isTestChannelName = (name: string | undefined) => /^(test-|zz[- ])/i.test((name ?? '').trim()) || /delete me/i.test(name ?? '');

/** True ONLY when the channel carries a server-written `testRun` mark. Agents cannot set this field via /api/collab (0e9d08d1). */
export function hasServerTestRunMark(channel: { testRun?: { id?: unknown } | null } | null | undefined): boolean {
  return Boolean(channel?.testRun && typeof channel.testRun.id === 'string' && channel.testRun.id.trim().length > 0);
}

/** Error message returned when a join to a server-marked `testRun` channel lacks an explicit throwaway declaration (`0e9d08d1`). */
export const TEST_CHANNEL_THROWAWAY_ERROR = 'Test channels accept only throwaway members';

/**
 * Evaluate and stamp throwaway membership for a channel join (`0e9d08d1`).
 * Server-marked `testRun` channels accept a join ONLY when `throwaway: true` is declared
 * (top-level or on `participant`, with neither explicitly `false`), and force `participant.throwaway = true`.
 */
export function resolveTestChannelJoinThrowaway(
  channel: { testRun?: { id?: unknown } | null } | null | undefined,
  bodyThrowaway: unknown,
  participantThrowaway: unknown,
): { ok: true; forceThrowaway: boolean } | { ok: false; error: string } {
  if (!hasServerTestRunMark(channel)) {
    return { ok: true, forceThrowaway: false };
  }
  const declared =
    (bodyThrowaway === true || participantThrowaway === true)
    && bodyThrowaway !== false
    && participantThrowaway !== false;
  if (!declared) {
    return { ok: false, error: TEST_CHANNEL_THROWAWAY_ERROR };
  }
  return { ok: true, forceThrowaway: true };
}

/** True ONLY for missing/deleted channels or channels carrying a server-written `testRun` mark (`0e9d08d1`). */
export function isFlaggedTestChannel(channel: Partial<HealthChannelLike> | null | undefined): boolean {
  if (!channel) return true;
  return hasServerTestRunMark(channel);
}

/** True when a test channel explicitly opted into receiving the health alerts it triggers. */
export function channelAlertsEnabled(channel: Partial<HealthChannelLike> | null | undefined): boolean {
  return channel?.alerts === true || channel?.settings?.alerts === true;
}

/**
 * Shared guard for every health check and `escalateToRiley`:
 * missing -> skip; `alerts: true` -> run alerts; server `testRun` mark -> skip (`0e9d08d1`).
 */
export function skipHealthAlertsForChannel(channel: Partial<HealthChannelLike> | null | undefined): boolean {
  if (!channel) return true;
  if (channelAlertsEnabled(channel)) return false;
  return isFlaggedTestChannel(channel);
}

/** Normalize optional `testChannel` / `alerts` flags from channel-create payloads onto a new CollabChannel record. */
export function channelFlagsFromInput(input: {
  testChannel?: unknown;
  alerts?: unknown;
  noExternalMirror?: unknown;
  settings?: { testChannel?: unknown; alerts?: unknown; noExternalMirror?: unknown } | null;
}): Pick<CollabChannel, 'testChannel' | 'alerts' | 'noExternalMirror'> {
  const testChannel = input.testChannel === true || input.settings?.testChannel === true;
  const alerts = input.alerts === true || input.settings?.alerts === true;
  return {
    ...(testChannel ? { testChannel: true } : {}),
    ...(alerts ? { alerts: true } : {}),
    ...(input.noExternalMirror === true || input.settings?.noExternalMirror === true ? { noExternalMirror: true } : {}),
  };
}

export async function escalateToRiley(e: Escalation): Promise<{ to: 'riley' | 'lead' | 'none' }> {
  const s = await read();
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const home = data.channels.find(c => c.id === e.channelId);
  if (skipHealthAlertsForChannel(home)) return { to: 'none' };       // Riley (14/15 Nov): throwaway/test channels skip health alerts unless opted in via alerts: true
  const { postTeamNotice } = await import('@/lib/team-notice');
  const text = escalationText(e);
  const audience = e.kind === 'missing-reply' ? { audience: 'agent' as const } : {};
  const eng = data.channels.find(c => (c.name ?? '').toLowerCase() === (s.rileyChannel ?? 'Engineering').toLowerCase());
  const riley = eng?.participants.find(p => p.type !== 'user' && (p.name ?? '').toLowerCase() === (s.rileyName ?? 'Riley').toLowerCase());
  const rosterEntry = eng?.roster?.agents.find(a => a.participantId === riley?.id);
  if (eng && riley && (!rosterEntry || rosterEntry.status === 'running' || rosterEntry.status === 'away')) {
    const r = await postTeamNotice({ channelId: eng.id, toParticipantId: riley.id, key: `escalation:${e.key}`, text, ...audience });
    if (r.ok) return { to: 'riley' };
  }
  const targetChannel = data.channels.find(c => c.id === e.channelId);
  const lead = targetChannel?.participants.find(p => p.id === targetChannel.teamLeadId && p.type !== 'user');
  if (!lead) return { to: 'none' };
  const own = await postTeamNotice({ channelId: e.channelId, toParticipantId: lead.id, key: `escalation-lead:${e.key}`, text: `${text}\n(Riley could not be reached, so this came to you as the Team Lead.)`, ...audience });
  return { to: own.ok ? 'lead' : 'none' };
}
