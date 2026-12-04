/**
 * When a seat may be put to sleep (hibernation H2/H5/H7, Hibernation.md).
 *
 * Pure rules, no server code: the facts come in as plain values (lib/hibernation-runtime.ts gathers them), so each exclusion is tested on its own.
 * A seat is slept only when NO blocker holds. A blocker is not an error: the idle timer sets itself again and looks later.
 */
import { HIBERNATE_DEFAULT_MINUTES } from './hibernation';

/** Team Lead role id (lib/task-nudge.ts, lib/sprint-reminder-logic.ts). Team leads default to never sleep. */
export const TEAM_LEAD_ROLE_ID = '04eecdef-cc15-44f6-9d8c-366774c2a466';

/**
 * Whether this seat is the lead OF THIS CHANNEL. A channel that names its lead (teamLeadId) has exactly that one lead: a seat that holds the Team
 * Lead role in some other channel is an ordinary seat here (Jack is not the lead of LedgerOS or Costa Vida). Only a channel that names no lead
 * falls back to the role, so a seat with the role is not left unprotected there.
 */
export const isTeamLeadSeat = (channel: { teamLeadId?: string }, agent: { roleId?: string; participantId: string }): boolean =>
  channel.teamLeadId ? channel.teamLeadId === agent.participantId : agent.roleId === TEAM_LEAD_ROLE_ID;

/** A channel lead sleeps after this much quiet (1 hour idle like other seats, reversible, any direct message wakes it). */
export const LEAD_QUIET_MINUTES = 60;

/** How long a seat must sit idle before it may sleep: the channel's setting, or 1 hour for the channel lead if that is longer. */
export const idleMinutesFor = (isTeamLead: boolean, channelMinutes: number): number =>
  isTeamLead ? Math.max(channelMinutes, LEAD_QUIET_MINUTES) : channelMinutes;

/** Agent-sender budget for waking a sleeping seat. The ordinary 3 and 6 an hour would leave real replies waiting (plan, "Wake limits"). */
export const HIBERNATE_WAKE_LIMITS = { senderPerHour: 30, fleetPerHour: 30 } as const;

/** A blocked seat is looked at again after this long. One timer per seat, set by an event, so this is not a polling loop. */
export const RECHECK_MS = 30 * 60_000;

/** The runtimes that can sleep: Claude, Codex since H12 (its wrapper resumes a rollout by id) and Antigravity since 22 Nov 2026 (a bound conversation: the wake is the bound start). Grok waits for phase 15. */
export const SLEEPING_RUNTIMES: ReadonlySet<string> = new Set(['claude', 'codex', 'antigravity']);

/** Codex run through PowerShell on Windows (collab-codex-win.ps1) has no resume launch yet, so it never sleeps. */
const noResumeLaunch = (f: { agentType?: string; spawnMode?: string }): boolean => f.agentType === 'codex' && f.spawnMode === 'powershell';

export interface SleepFacts {
  status: string;
  agentType?: string;
  /** 'powershell' = a Windows-launched seat (see noResumeLaunch). */
  spawnMode?: string;
  /** 'manager' = a seat the session manager owns. Since H14 a Claude one sleeps through the manager (`managerSeatId` is the seat to stop). */
  runtime?: string;
  managerSeatId?: string;
  neverSleep?: boolean;
  isTeamLead: boolean;
  /** The channel's setting in minutes. 0 = this channel never sleeps (Zippo and FamC to begin with). */
  channelMinutes: number;
  /** From the wrapper's own heartbeats (lib/participant-activity.ts). */
  activity: 'working' | 'idle' | 'unknown';
  idleMs: number | null;
  /** The seat's harness login is broken or at its limit, or a sign-in for it is in progress. */
  signInInProgress: boolean;
  /** null = the check could not run. That blocks sleep: an unknown is not a yes. */
  backgroundJob: boolean | null;
  scheduledWake: boolean | null;
  /** A question card from this seat is waiting for a person. */
  openQuestion: boolean;
  /** The seat owns a task that is in progress (P4 3b157f11): its owner is working it, even while it sits idle between turns, so it is never put to sleep. */
  inProgressWork: boolean;
}

export type SleepBlock =
  | 'not-running' | 'manager' | 'runtime' | 'never-sleep' | 'team-lead' | 'channel-excluded' | 'working' | 'activity-unknown'
  | 'not-idle-long-enough' | 'background-job' | 'scheduled-wake' | 'open-question' | 'in-progress-work' | 'sign-in' | 'check-failed';

export const SLEEP_BLOCK_TEXT: Record<SleepBlock, string> = {
  'not-running': 'it is not running',
  'manager': 'the session manager runs this agent, and only a Claude or Antigravity agent it is running can sleep through it so far',
  'runtime': 'this kind of agent cannot sleep yet',
  'never-sleep': 'it is marked never sleep',
  'team-lead': 'it leads this channel, which sleeps only after 1 hour of quiet',
  'channel-excluded': 'its channel is set to never sleep',
  'working': 'it is working',
  'activity-unknown': 'its wrapper has not reported lately, so idle cannot be proven',
  'not-idle-long-enough': 'it has not been idle for the channel setting yet',
  'background-job': 'it has a background job or a child process running',
  'scheduled-wake': 'it has a scheduled wake or a timed loop inside its process',
  'open-question': 'a question from it is waiting for an answer',
  'in-progress-work': 'it owns a task that is in progress',
  'sign-in': 'a sign-in for it is in progress or its login is broken',
  'check-failed': 'a safety check could not run',
};

/** The first blocker that holds, or null when the seat may sleep. `ignoreIdleTime` is for a sleep by hand and for making room. */
export function sleepBlocker(f: SleepFacts, opts: { ignoreIdleTime?: boolean } = {}): SleepBlock | null {
  if (f.status !== 'running') return 'not-running';
  if (managerBlocksSleep(f)) return 'manager';
  if (!SLEEPING_RUNTIMES.has(f.agentType ?? 'claude') || noResumeLaunch(f)) return 'runtime';
  if (f.neverSleep) return 'never-sleep';
  if (f.channelMinutes === 0) return 'channel-excluded';
  if (f.signInInProgress) return 'sign-in';
  if (f.activity === 'working') return 'working';
  if (f.activity === 'unknown') return 'activity-unknown';
  if (f.openQuestion) return 'open-question';
  if (f.inProgressWork) return 'in-progress-work';
  if (f.backgroundJob === null || f.scheduledWake === null) return 'check-failed';
  if (f.backgroundJob) return 'background-job';
  if (f.scheduledWake) return 'scheduled-wake';
  // The channel lead needs its 24 hours of quiet even for a sleep by hand and for making room: nobody may put the lead to sleep sooner.
  if (f.isTeamLead && (f.idleMs ?? 0) < LEAD_QUIET_MINUTES * 60_000) return 'team-lead';
  if (!opts.ignoreIdleTime && (f.idleMs ?? 0) < idleMinutesFor(f.isTeamLead, f.channelMinutes) * 60_000) return 'not-idle-long-enough';
  return null;
}

/**
 * A seat the session manager owns may sleep (H14) when it is a Claude or Antigravity seat that has a manager seat to stop: DevFlow stops that seat through the
 * manager, which refuses unless the seat is at rest (an Antigravity seat holding a live tool or an approval is not at rest), and a wake starts it
 * again on the same conversation. Codex and Grok seats on the manager wait.
 */
export const managerBlocksSleep = (f: { agentType?: string; runtime?: string; managerSeatId?: string }): boolean =>
  (f.runtime === 'manager' || !!f.managerSeatId) && !(['claude', 'antigravity'].includes(f.agentType ?? 'claude') && !!f.managerSeatId);

/** The facts that never change while a seat sits idle. A seat that fails these is never given a timer. */
export function staticallyExcluded(f: Pick<SleepFacts, 'status' | 'agentType' | 'spawnMode' | 'runtime' | 'managerSeatId' | 'neverSleep' | 'isTeamLead' | 'channelMinutes'>): SleepBlock | null {
  if (f.status !== 'running') return 'not-running';
  if (managerBlocksSleep(f)) return 'manager';
  if (!SLEEPING_RUNTIMES.has(f.agentType ?? 'claude') || noResumeLaunch(f)) return 'runtime';
  if (f.neverSleep) return 'never-sleep';
  if (f.channelMinutes === 0) return 'channel-excluded';
  return null;   // a channel lead is not excluded for good: it gets a timer for 24 hours of quiet
}

export const channelMinutesOf = (stored: number | undefined | null): number =>
  typeof stored === 'number' && Number.isFinite(stored) && stored >= 0 ? stored : HIBERNATE_DEFAULT_MINUTES;

/** When the idle timer should fire: the start of the seat's idle run plus the channel's setting. */
export function dueAt(idleSinceMs: number, minutes: number): number {
  return idleSinceMs + minutes * 60_000;
}

/**
 * Scheduled wake or timed loop inside the process, read from the end of the transcript (lib/hibernation-runtime.ts passes the text).
 * A recurring cron that was created and never deleted counts. A one-off wake or a monitor counts for 70 minutes after it was set,
 * because that is the longest delay the tool allows. Older ones have already fired, which would have been activity.
 */
export function scheduledWakeInTranscript(tail: string, nowMs: number): boolean {
  let crons = 0;
  let recentOneOff = false;
  for (const line of tail.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    const created = line.includes('"name":"CronCreate"');
    const deleted = line.includes('"name":"CronDelete"');
    const oneOff = line.includes('"name":"ScheduleWakeup"') || line.includes('"name":"Monitor"');
    if (!created && !deleted && !oneOff) continue;
    if (created) crons++;
    else if (deleted) crons = Math.max(0, crons - 1);
    else {
      const at = /"timestamp":"([^"]+)"/.exec(line)?.[1];
      const t = at ? Date.parse(at) : NaN;
      if (Number.isFinite(t) && nowMs - t < 70 * 60_000) recentOneOff = true;
    }
  }
  return crons > 0 || recentOneOff;
}

/**
 * A background job inside the process, read from the end of the transcript. A background Bash start answers "Command running in background with
 * ID: x" and its end arrives as a task notification naming `<task-id>x</task-id>` with a finished status. A start with no end counts. So does a
 * background start whose id was never seen, because "cannot prove it ended" must keep the seat awake. Foreground work never counts here: the
 * seat would be working, not idle.
 */
export function backgroundJobInTranscript(tail: string): boolean {
  const started = new Set<string>();
  const ended = new Set<string>();
  let backgroundStarts = 0;
  for (const line of tail.split('\n')) {
    if (/"run_in_background":\s*true/.test(line) && line.includes('"tool_use"')) backgroundStarts++;
    for (const m of line.matchAll(/Command running in background with ID: ([A-Za-z0-9_-]+)/g)) started.add(m[1]);
    if (/<status>(completed|failed|killed|stopped)<\/status>/.test(line)) {
      for (const m of line.matchAll(/<task-id>([A-Za-z0-9_-]+)<\/task-id>/g)) ended.add(m[1]);
    }
  }
  const running = [...started].filter(id => !ended.has(id));
  return running.length > 0 || backgroundStarts > started.size;
}

/**
 * The same check for a Codex rollout (H12). Codex's exec_command answers with `"session_id":N` while the command is still running and with
 * `"exit_code":N` once it has finished. A running one is polled later by write_stdin(session_id N), and its final answer carries the exit code
 * but no session id, so the id is taken from the poll call just before it. A session id with no recorded exit counts as a job. Codex has no
 * scheduled wake or timed loop tool, so there is no counterpart to scheduledWakeInTranscript. Detached `nohup ... &` jobs survive the stop and
 * are not counted.
 */
export function codexBackgroundJobInTranscript(tail: string): boolean {
  const started = new Set<string>();
  const ended = new Set<string>();
  let polled: string | null = null;
  for (const line of tail.split('\n')) {
    if (/"type":"(custom_tool_call|function_call)"/.test(line)) {
      if (line.includes('write_stdin')) polled = /session_id\\?"?\s*:\s*(\d+)/.exec(line)?.[1] ?? null;
      continue;
    }
    if (!/"type":"(custom_tool_call_output|function_call_output)"/.test(line)) continue;
    const id = /session_id\\?"?\s*:\s*(\d+)/.exec(line)?.[1];
    if (id) started.add(id);
    if (polled && /exit_code\\?"?\s*:\s*-?\d+/.test(line)) ended.add(polled);
    polled = null;
  }
  return [...started].some(id => !ended.has(id));
}
