/**
 * Working / idle / unknown for one agent, from what its wrapper itself reported.
 *
 * `activityStatus` / `activityUpdatedAt` on a participant are display fields: the server also rewrites them (computePresenceStatus turns a stale
 * working/typing into idle with a FRESH time; joins, task-board moves and failed starts reset them). They are NOT evidence of anything the
 * wrapper said, so nothing here reads them. The wrapper's own heartbeats are recorded separately in `activityReport` by recordWrapperActivity,
 * and only that record is classified.
 *
 * A heartbeat repeats the same status (working about every 5s, idle every 30s), so the time of the last heartbeat says nothing about how long
 * the agent has been in that state. `since` is the start of the CONTINUOUS run of one status as this server saw it: it restarts when the status
 * changes, when more than ACTIVITY_FRESH_MS passed between two reports (a gap, so the agent may have worked unseen), and when the agent joins
 * again. It is therefore a lower bound: "idle for at least N minutes". It is never taken from chat time, stop time or the first sight of a
 * participant. No evidence, or evidence older than ACTIVITY_FRESH_MS, is `unknown`.
 */
import type { AgentRosterEntry, CollabActivityStatus, CollabChannelsData, CollabParticipant } from './types';

/** A report older than this says nothing about the agent now (idle heartbeats come every 30s). */
export const ACTIVITY_FRESH_MS = 90_000;

export type ActivityState = 'working' | 'idle' | 'unknown';

export interface RawActivityReport {
  status: CollabActivityStatus;
  detail: string | null;
  /** The wrapper's latest heartbeat that carried this status. */
  reportedAt: string;
  /** Start of the continuous run of this status as observed here. */
  since: string;
  /** Latest timestamp when the wrapper reported 'working' or 'typing', or finished a working run. */
  lastWorkedAt?: string;
  source: 'wrapper';
}

export interface AgentActivityReport {
  state: ActivityState;
  /** Why: one short phrase, always filled for `unknown`. */
  reason: string;
  /** The wrapper's own word: idle, typing or working (null when never reported). */
  status: CollabActivityStatus | null;
  detail: string | null;
  heartbeatAt: string | null;
  heartbeatAgeSeconds: number | null;
  /** Start of the observed run of this status (lower bound); null when unknown. */
  since: string | null;
  /** Seconds idle, at least: only when state is idle. */
  idleSeconds: number | null;
  /** 'observed-run' = a lower bound measured from the start of the run this server observed. */
  idleBasis: 'observed-run' | null;
}

/** Record one heartbeat the WRAPPER sent. Called only from the wrapper's heartbeat handlers, never from housekeeping or the task board. */
export function recordWrapperActivity(
  participant: { activityReport?: RawActivityReport },
  status: CollabActivityStatus,
  now: string,
  detail: string | null = null,
): void {
  const prev = participant.activityReport;
  const gap = prev ? Date.parse(now) - Date.parse(prev.reportedAt) : NaN;
  const continuous = !!prev && prev.status === status && Number.isFinite(gap) && gap >= 0 && gap <= ACTIVITY_FRESH_MS;
  const wasWorking = prev?.status === 'working' || prev?.status === 'typing';
  const isWorking = status === 'working' || status === 'typing';
  const lastWorkedAt = isWorking || wasWorking ? now : prev?.lastWorkedAt;
  participant.activityReport = {
    status,
    detail,
    reportedAt: now,
    since: continuous ? prev!.since : now,
    ...(lastWorkedAt ? { lastWorkedAt } : {}),
    source: 'wrapper',
  };
}

function ageSeconds(iso: string | undefined, nowMs: number): number | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
}

const NONE = { status: null, detail: null, heartbeatAt: null, heartbeatAgeSeconds: null, since: null, idleSeconds: null, idleBasis: null } as const;

export function classifyParticipantActivity(
  participant: Pick<CollabParticipant, 'activityReport'> | undefined,
  nowMs: number = Date.now(),
): AgentActivityReport {
  if (!participant) return { ...NONE, state: 'unknown', reason: 'no participant record' };
  const r = participant.activityReport;
  if (!r || r.source !== 'wrapper' || !r.status || !r.reportedAt) return { ...NONE, state: 'unknown', reason: 'the wrapper has not reported activity' };
  const hbAge = ageSeconds(r.reportedAt, nowMs);
  const base = { status: r.status, detail: r.detail ?? null, heartbeatAt: r.reportedAt, heartbeatAgeSeconds: hbAge, since: r.since ?? null, idleSeconds: null as number | null, idleBasis: null as 'observed-run' | null };
  if (hbAge === null || hbAge * 1000 > ACTIVITY_FRESH_MS) {
    return { ...base, state: 'unknown', reason: `the wrapper's last activity report is stale (${hbAge === null ? 'unreadable time' : `${Math.max(1, Math.round(hbAge / 60))} min old`})` };
  }
  if (r.status === 'working' || r.status === 'typing') return { ...base, state: 'working', reason: r.status };
  const idle = ageSeconds(r.since, nowMs);
  return { ...base, state: 'idle', idleSeconds: idle, idleBasis: idle === null ? null : 'observed-run', reason: idle === null ? 'idle, for an unknown time' : 'idle' };
}

/** The activity evidence for a roster entry: its seat in the home channel, or the seat in the channel it is away in. The freshest report wins. */
export function findAgentActivity(
  data: Pick<CollabChannelsData, 'channels'>,
  channelId: string,
  agent: Pick<AgentRosterEntry, 'participantId' | 'name' | 'awayInChannelId'>,
  nowMs: number = Date.now(),
): AgentActivityReport {
  const seats: CollabParticipant[] = [];
  for (const channel of data.channels) {
    const home = channel.id === channelId;
    const away = !!agent.awayInChannelId && channel.id === agent.awayInChannelId;
    if (!home && !away) continue;
    for (const p of channel.participants) {
      if (p.id === agent.participantId || (away && p.name === agent.name)) seats.push(p);
    }
  }
  const at = (p: CollabParticipant) => (p.activityReport?.reportedAt ? Date.parse(p.activityReport.reportedAt) || 0 : 0);
  seats.sort((a, b) => at(b) - at(a));
  return classifyParticipantActivity(seats[0], nowMs);
}
