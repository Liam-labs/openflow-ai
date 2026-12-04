/**
 * The idle timer (hibernation H5, Hibernation.md): one timer per seat, set by an event, never a polling loop.
 *
 * The event is the wrapper's own heartbeat (lib/participant-activity.ts). A working or typing heartbeat means the seat is busy, so its timer is
 * cleared. The first idle heartbeat after that sets the timer for the start of the idle run plus the channel's setting (3 hours by default).
 * Later idle heartbeats change nothing, because an idle seat sends one every 30 s and that is not activity. When the timer fires it asks the
 * real question again (lib/hibernation-runtime.ts), because things change in 3 hours. If a blocker holds, the seat is looked at again later.
 * Seats that can never sleep (manager seats, team leads, never-sleep, a channel set to never) get no timer at all.
 *
 * A DevFlow restart forgets the timers, so `armIdleTimersAtStartup` sets them again from each seat's recorded idle run. This file holds only
 * light imports, so the heartbeat handlers can call it without loading the stop-and-resume code, which a firing timer loads on demand.
 */
import { channelMinutesOf, dueAt, idleMinutesFor, staticallyExcluded, isTeamLeadSeat, RECHECK_MS, type SleepBlock } from '@/lib/hibernation-rules';
import type { AgentRosterEntry, CollabChannel, CollabParticipant } from '@/lib/types';

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const keyOf = (channelId: string, agentId: string) => `${channelId}:${agentId}`;

/** A seat that was blocked for one of these reasons will not change its mind while it sits idle: no new timer. */
const FINAL: ReadonlySet<SleepBlock> = new Set(['not-running', 'manager', 'runtime', 'never-sleep', 'channel-excluded']);

/**
 * A seat that cannot be put to sleep is looked at again every RECHECK_MS (30 minutes) and its reason is written to the log once a day, or when the
 * reason changes. Before this a seat with no conversation id logged the same line every few minutes, all day (Tealc and Zelenka, 11 Nov 2026).
 */
const REPORT_EVERY_MS = 24 * 60 * 60_000;
const reported = new Map<string, { reason: string; at: number }>();

function reportBlockedOnce(key: string, reason: string, log: IdleDeps['log'], now: number = Date.now()): void {
  const before = reported.get(key);
  if (before && before.reason === reason && now - before.at < REPORT_EVERY_MS) return;
  reported.set(key, { reason, at: now });
  log(`Idle timer: could not put seat ${key.split(':')[1]} to sleep: ${reason} (looked at again every ${RECHECK_MS / 60_000} minutes, reported once a day)`, 'warn');
}

export interface IdleDeps {
  whyNotSleep(channelId: string, agentId: string): Promise<{ code: SleepBlock; reason: string; remainingMs?: number } | null>;
  sleep(channelId: string, agentId: string): Promise<{ ok: boolean; reason?: string }>;
  log(summary: string, severity: 'info' | 'warn'): void;
}

async function realDeps(): Promise<IdleDeps> {
  const [{ whyNotSleep, sleep }, { emitApiEvent }] = await Promise.all([import('@/lib/hibernation-runtime'), import('@/lib/log-emitter')]);
  return {
    whyNotSleep: (c, a) => whyNotSleep(c, a),
    sleep: (c, a) => sleep(c, a, { why: 'idle' }),
    log: (summary, severity) => emitApiEvent({ action: 'hibernation.idle', status: 200, durationMs: 0, severity: severity === 'warn' ? 'medium' : 'info', summary }),
  };
}

export function clearSeatTimer(channelId: string, agentId: string): void {
  const key = keyOf(channelId, agentId);
  const timer = timers.get(key);
  if (timer) { clearTimeout(timer); timers.delete(key); }
}

export function armSeatTimer(channelId: string, agentId: string, delayMs: number, deps?: IdleDeps): void {
  const key = keyOf(channelId, agentId);
  clearSeatTimer(channelId, agentId);
  const timer = setTimeout(() => { void fireSeatTimer(channelId, agentId, deps); }, Math.max(1000, delayMs));
  timer.unref?.();
  timers.set(key, timer);
}

/** What happens when a seat's timer fires. Exported so a test can run it without waiting. Never throws. */
export async function fireSeatTimer(channelId: string, agentId: string, deps?: IdleDeps): Promise<'slept' | 'later' | 'never' | 'failed'> {
  timers.delete(keyOf(channelId, agentId));
  try {
    const d = deps ?? await realDeps();
    const block = await d.whyNotSleep(channelId, agentId);
    if (block === null) {
      const done = await d.sleep(channelId, agentId);
      if (done.ok) { reported.delete(keyOf(channelId, agentId)); return 'slept'; }
      reportBlockedOnce(keyOf(channelId, agentId), done.reason ?? 'unknown', d.log);
      armSeatTimer(channelId, agentId, RECHECK_MS, deps);
      return 'failed';
    }
    if (FINAL.has(block.code)) return 'never';
    // Working: the next idle heartbeat sets a new timer, so none is needed now. Every other blocker is looked at again later.
    if (block.code === 'working') return 'later';
    armSeatTimer(channelId, agentId, (block.code === 'not-idle-long-enough' || block.code === 'team-lead') && block.remainingMs !== undefined ? block.remainingMs + 1000 : RECHECK_MS, deps);
    return 'later';
  } catch (err) {
    // A fault in here must never become an unhandled rejection in the server. Look again later.
    armSeatTimer(channelId, agentId, RECHECK_MS, deps);
    console.warn('[hibernation] idle timer failed:', (err as Error)?.message ?? err);
    return 'failed';
  }
}

function rosterEntry(channel: CollabChannel, participantId: string): AgentRosterEntry | undefined {
  return channel.roster?.agents.find(a => a.participantId === participantId);
}

/**
 * Idle sleep is on by default for every channel unless its setting is "Never" (0) or the whole server is switched off with DEVFLOW_HIBERNATE_IDLE=off.
 */
export function idleSleepEnabled(channel: Pick<CollabChannel, 'settings'>): boolean {
  if (process.env.DEVFLOW_HIBERNATE_IDLE === 'off') return false;
  return channel.settings?.hibernateAfterMinutes !== 0;
}

function canEverSleep(channel: CollabChannel, agent: AgentRosterEntry): boolean {
  if (!idleSleepEnabled(channel)) return false;
  return staticallyExcluded({
    status: agent.status, agentType: agent.agentType ?? 'claude', spawnMode: agent.spawnMode, runtime: agent.runtime, managerSeatId: agent.managerSeatId, neverSleep: agent.neverSleep,
    isTeamLead: isTeamLeadSeat(channel, agent), channelMinutes: channelMinutesOf(channel.settings?.hibernateAfterMinutes),
  }) === null;
}

/**
 * Called by both wrapper heartbeat handlers right after the heartbeat is recorded, with the channel and participant already in memory.
 * Synchronous and cheap: it only sets or clears a timer.
 */
export function noteSeatHeartbeat(channel: CollabChannel, participant: CollabParticipant, status: string, nowMs: number = Date.now(), deps?: IdleDeps): void {
  const agent = rosterEntry(channel, participant.id);
  if (!agent) return;
  if (status !== 'idle') { clearSeatTimer(channel.id, agent.id); return; }
  if (timers.has(keyOf(channel.id, agent.id))) return;      // already counting: an idle heartbeat is not activity
  if (!canEverSleep(channel, agent)) return;
  const since = participant.activityReport?.since ? Date.parse(participant.activityReport.since) : nowMs;
  armSeatTimer(channel.id, agent.id, dueAt(Number.isFinite(since) ? since : nowMs, idleMinutesFor(isTeamLeadSeat(channel, agent), channelMinutesOf(channel.settings?.hibernateAfterMinutes))) - nowMs, deps);
}

/** After a DevFlow restart: set the timers again from each seat's recorded idle run. Seats that are not idle get theirs from their next heartbeat. */
export function armIdleTimersFrom(channels: CollabChannel[], nowMs: number = Date.now(), deps?: IdleDeps): number {
  let armed = 0;
  for (const channel of channels) {
    for (const agent of channel.roster?.agents ?? []) {
      if (!canEverSleep(channel, agent)) continue;
      const report = channel.participants.find(p => p.id === agent.participantId)?.activityReport;
      if (!report || report.status !== 'idle') continue;
      const since = Date.parse(report.since);
      if (!Number.isFinite(since)) continue;
      // Seats already past due are spread out by 2 s each, so a restart does not stop a dozen seats in the same second.
      armSeatTimer(channel.id, agent.id, dueAt(since, idleMinutesFor(isTeamLeadSeat(channel, agent), channelMinutesOf(channel.settings?.hibernateAfterMinutes))) - nowMs + armed * 2000, deps);
      armed++;
    }
  }
  return armed;
}

export async function armIdleTimersAtStartup(): Promise<number> {
  const [{ readJsonFile }, { DataPaths }] = await Promise.all([import('@/lib/data-io'), import('@/lib/data-paths')]);
  const data = await readJsonFile<{ channels: CollabChannel[] }>(DataPaths.collabChannels, { channels: [] });
  return armIdleTimersFrom(data.channels);
}

/** Test seam: how many seats have a timer. */
export const _timerCount = () => timers.size;
export const _clearAllTimers = () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); reported.clear(); };
