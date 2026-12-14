/**
 * Why agents go down, and bringing back the ones that were running (the owner, 25 Oct 2026: "agents I left online keep going offline
 * and do not come back").
 *
 * This file is the decisions and the orchestration, with every outside effect passed in (`RestoreDeps`), in the style of
 * lib/wake-on-mention.ts. The real effects live in `lib/agent-drops-runtime.ts`.
 *
 * Two jobs:
 *  1. Exit reason. Every drop gets one recorded cause and machine: an `agent.exit` event in the activity log, a `lastExit` on the roster
 *     entry, and a row in the drops list behind GET /api/agents/drops. `classifyDrop` picks the cause from what is known at the moment
 *     the drop is found.
 *  2. Automatic restore. An agent that was running when it dropped goes on a durable pending list. It is started again only when it was
 *     not stopped on purpose, its login works, it is not opted out (`keepOnline: false`) and it is not in a crash loop. The machine comes
 *     from `choosePlacement` (the same rule the mention wake uses), restores are staggered, and the caps below stop any loop.
 *     Events start it (a drop found, DevFlow starting); there is no polling timer. A restore refused for lack of room or budget is retried
 *     once, at the time it would next be allowed.
 */
import { choosePlacement, WAKE_LIMITS, type Location, type MachineHealth, type WakeAgent } from '@/lib/wake-on-mention';

export type Machine = Location;

export type DropReason =
  | 'stopped-on-purpose'   // a person or an agent stopped it (roster_kill, kill-all)
  | 'restart'              // stopped by a restart or respawn path, to be started again at once
  | 'sleep'                // went to sleep after being idle
  | 'login-or-limit'       // its sign-in is broken or it reached its usage limit
  | 'host-reboot'          // the machine rebooted (boot id changed)
  | 'oom-kill'             // the memory guard (earlyoom) killed processes just before
  | 'tmux-server-lost'     // several sessions on one machine vanished together, or the tmux server started again after the agent
  | 'starting-timeout'     // it never finished starting within 30 seconds
  | 'devflow-restart'      // DevFlow lost the handle of a session it keeps in memory (PowerShell agents)
  | 'presence-expired'     // the process may be alive, but it stopped sending heartbeats
  | 'wrapper-exit'         // the wrapper ended on its own: exit code or signal known
  | 'session-gone';        // its tmux session is gone and nothing says why

/** Reasons that mean somebody meant it: such an agent is never restored. */
export const NO_RESTORE_REASONS: ReadonlySet<DropReason> = new Set(['stopped-on-purpose', 'login-or-limit', 'restart', 'sleep']);

/**
 * Causes that take down much of the fleet at once and need every seat back (15 Nov 2026: a PC restart dropped about 50 seats and the
 * fleet cap of 12 an hour left 40 of them down). Their restores skip the fleet budget. The memory check before each start, the pause
 * between starts and the per-agent budget still apply.
 */
export const FLEET_BUDGET_EXEMPT: ReadonlySet<DropReason> = new Set(['host-reboot']);

export const DROP_LIMITS = {
  /** This many sessions on one machine found gone within `togetherMs` is the tmux server (or the machine), not each agent. */
  tmuxLossMinSessions: 3,
  togetherMs: 60_000,
  /** An OOM kill this recent on the same machine is the likely cause. */
  oomWindowMs: 3 * 60_000,
  /** A reboot noticed this recently still explains a drop. */
  rebootWindowMs: 15 * 60_000,
  keepMs: 14 * 24 * 60 * 60_000,
  keepMax: 1000,
} as const;

export const RESTORE_LIMITS = {
  /** Restores of one agent in a rolling hour. */
  agentPerHour: 3,
  /**
   * Restores of the whole fleet in a rolling hour. The memory check is the real guard against overload; this stops a loop.
   * A machine reboot is not a loop: its restores (`FLEET_BUDGET_EXEMPT`) neither wait for this budget nor use it up.
   */
  fleetPerHour: 12,
  /** First attempt waits this long, so the immediate respawn queue (lib/collab-pty.ts) acts first and a flapping session settles. */
  settleMs: 90_000,
  /** Pause between two restores in one pass. */
  staggerMs: 10_000,
  /** Retry when neither machine has room. */
  noRoomRetryMs: 5 * 60_000,
  /** Give up on a pending restore after this many refusals for lack of room, or after this age. */
  maxAttempts: 6,
  maxPendingAgeMs: 6 * 60 * 60_000,
  /** Dropped again within this long of a restore: a loop, blocked for `crashBlockMs`. */
  crashWindowMs: WAKE_LIMITS.crashWindowMs,
  crashBlockMs: WAKE_LIMITS.crashBlockMs,
  /** Same ceiling as the immediate respawn in lib/collab-pty.ts (MAX_AUTO_RESPAWN). */
  maxConsecutiveCrashes: 5,
  hourMs: WAKE_LIMITS.hourMs,
} as const;

// ---------------------------------------------------------------------------
// 1. Exit reason
// ---------------------------------------------------------------------------

/** What is known about one drop when it is found. */
export interface DropSignals {
  stoppedOnPurpose?: boolean;
  /** Stopped by a restart or respawn path that starts the agent again. */
  restart?: boolean;
  /** Stopped cleanly for idle sleep. */
  sleeping?: boolean;
  loginBroken?: boolean;
  /** The machine's boot id changed within `rebootWindowMs`. */
  hostRebooted?: boolean;
  /** An OOM kill was logged on this machine within `oomWindowMs`. */
  oomKillRecent?: boolean;
  /** Sessions on this machine found gone together with this one (this one included). */
  missingTogether?: number;
  /** The machine's tmux server started after this agent did, so the agent's session died with the old server. */
  tmuxServerStartedAfterAgent?: boolean;
  startingTimeout?: boolean;
  /** DevFlow's in-memory handle for the session is gone (PowerShell agents, after a DevFlow restart). */
  lostHandle?: boolean;
  /** The process may be alive: heartbeats stopped. */
  presenceExpired?: boolean;
  wrapperExitCode?: number | null;
  wrapperSignal?: string | null;
}

export interface DropVerdict { reason: DropReason; detail: string }

/**
 * One cause per drop. The order says which evidence wins: what a person meant, then what the machine did (reboot, memory guard, tmux
 * server), then what the single agent did. Pure.
 */
export function classifyDrop(s: DropSignals): DropVerdict {
  if (s.stoppedOnPurpose) return { reason: 'stopped-on-purpose', detail: 'stopped by a person or an agent' };
  if (s.restart) return { reason: 'restart', detail: 'stopped for a restart' };
  if (s.sleeping) return { reason: 'sleep', detail: 'went to sleep after being idle' };
  if (s.loginBroken) return { reason: 'login-or-limit', detail: 'its sign-in is broken or it is at its usage limit' };
  if (s.hostRebooted) return { reason: 'host-reboot', detail: 'the machine rebooted (boot id changed)' };
  if (s.oomKillRecent) return { reason: 'oom-kill', detail: 'the memory guard killed processes on this machine just before' };
  const together = s.missingTogether ?? 1;
  if (together >= DROP_LIMITS.tmuxLossMinSessions) {
    return { reason: 'tmux-server-lost', detail: `${together} sessions on this machine vanished together` };
  }
  if (s.tmuxServerStartedAfterAgent) return { reason: 'tmux-server-lost', detail: 'the tmux server started again after this agent did' };
  if (s.startingTimeout) return { reason: 'starting-timeout', detail: 'did not finish starting within 30 seconds' };
  if (s.lostHandle) return { reason: 'devflow-restart', detail: 'DevFlow restarted and lost the session handle' };
  if ((s.wrapperExitCode !== undefined && s.wrapperExitCode !== null) || s.wrapperSignal) {
    return { reason: 'wrapper-exit', detail: s.wrapperSignal ? `wrapper ended on signal ${s.wrapperSignal}` : `wrapper exited with code ${s.wrapperExitCode}` };
  }
  if (s.presenceExpired) return { reason: 'presence-expired', detail: 'heartbeats stopped; the process may still be alive' };
  return { reason: 'session-gone', detail: 'its tmux session is gone; no other cause is known' };
}

export interface LastExit { at: string; reason: DropReason; machine: Machine; detail?: string }

/** A drop as the detectors report it. */
export interface DropInput {
  agentId: string;
  agentName: string;
  channelId: string;
  channelName: string;
  machine: Machine;
  source: 'crash-detector' | 'roster-list' | 'kill' | 'startup' | 'manager';
  /** The agent had been running (or away) when it dropped. A drop of an agent that was not running is never restored. */
  wasRunning: boolean;
  stoppedOnPurpose?: boolean;
  keepOnline?: boolean;
  /** Signals the detector knows for this agent alone; the machine-wide ones are added by `buildDrops`. */
  signals: Pick<DropSignals, 'restart' | 'sleeping' | 'loginBroken' | 'startingTimeout' | 'lostHandle' | 'presenceExpired' | 'wrapperExitCode' | 'wrapperSignal' | 'stoppedOnPurpose'>;
  /** Start time of the agent's last start (ms), to compare with the tmux server's start. */
  agentStartedAtMs?: number;
  /** The cause as the Session Manager worded it (how the program ended and what was last on its screen); added to the detail. */
  causeText?: string;
}

/** What is known about a machine when drops are found. */
export interface MachineFacts {
  rebootedRecently?: boolean;
  oomKillRecent?: boolean;
  /** tmux server start time (ms), when known. */
  tmuxStartedAtMs?: number;
  /** Other agents on this machine recorded as dropped within `togetherMs` before this batch. */
  recentDrops: number;
}

export interface DropRecord {
  id: string;
  at: string;
  agentId: string;
  agentName: string;
  channelId: string;
  channelName: string;
  machine: Machine;
  reason: DropReason;
  detail: string;
  source: DropInput['source'];
  /** What became of the restore: nothing to do, waiting, done, or refused (with the reason). */
  restore: 'none' | 'pending' | 'restored' | 'skipped' | 'expired';
  restoreNote?: string;
}

export interface PendingRestore {
  agentId: string;
  agentName: string;
  channelId: string;
  channelName: string;
  /** ms */
  droppedAt: number;
  notBefore: number;
  attempts: number;
  reason: DropReason;
  dropId: string;
}

export interface RestoreLedger {
  drops: DropRecord[];
  /** Keyed `${channelId}:${agentId}`. */
  pending: Record<string, PendingRestore>;
  /** `reason` is the cause of the drop that was restored; older rows lack it and count toward the fleet budget. */
  restores: Array<{ at: number; agentId: string; reason?: DropReason }>;
  agents: Record<string, { lastRestoreAt?: number; blockedUntil?: number }>;
  hosts: Partial<Record<Machine, { bootId?: string; rebootedAt?: number }>>;
}

export const emptyRestoreLedger = (): RestoreLedger => ({ drops: [], pending: {}, restores: [], agents: {}, hosts: {} });
export const pendingKey = (channelId: string, agentId: string) => `${channelId}:${agentId}`;

/**
 * Decide whether a missing seat is explained by its host rebooting (SG-1-SSZXN-0069).
 * When the seat recorded its start boot ID and we have the host's current boot ID,
 * exact equality decides: different boot -> reboot, same boot -> genuine crash.
 * For seats started before startedBootId existed, fall back to a recent host reboot
 * recorded after the seat started. Unknown boot state never suppresses a crash.
 */
export function isHostRebootExit(args: {
  startedBootId?: string;
  currentBootId?: string;
  hostRebootedAt?: number;
  lastStartedAt?: string;
  now: number;
}): boolean {
  const { startedBootId, currentBootId, hostRebootedAt, lastStartedAt, now } = args;
  if (startedBootId && currentBootId) {
    return startedBootId !== currentBootId;
  }
  if (!startedBootId && hostRebootedAt !== undefined && now - hostRebootedAt < DROP_LIMITS.rebootWindowMs) {
    const startedMs = lastStartedAt ? Date.parse(lastStartedAt) : NaN;
    return Number.isNaN(startedMs) || startedMs <= hostRebootedAt;
  }
  return false;
}

/** Turn the batch of drops found together into records (cause and machine each), and the pending restores they create. Pure. */
export function buildDrops(
  inputs: DropInput[], facts: Record<Machine, MachineFacts>, now: number, newId: () => string,
): { records: DropRecord[]; pending: PendingRestore[]; exits: Array<{ input: DropInput; verdict: DropVerdict; record: DropRecord }> } {
  const batch: Record<Machine, number> = { desktop: 0, server: 0 };
  for (const i of inputs) batch[i.machine]++;
  const records: DropRecord[] = [];
  const pending: PendingRestore[] = [];
  const exits: Array<{ input: DropInput; verdict: DropVerdict; record: DropRecord }> = [];
  for (const input of inputs) {
    const f = facts[input.machine];
    const verdict = classifyDrop({
      ...input.signals,
      stoppedOnPurpose: input.stoppedOnPurpose || input.signals.stoppedOnPurpose,
      hostRebooted: f.rebootedRecently,
      oomKillRecent: f.oomKillRecent,
      missingTogether: batch[input.machine] + f.recentDrops,
      tmuxServerStartedAfterAgent: f.tmuxStartedAtMs !== undefined && input.agentStartedAtMs !== undefined && f.tmuxStartedAtMs > input.agentStartedAtMs,
    });
    // A seat the Session Manager owns is restarted by the manager's owner, never by a second DevFlow restore.
    const restorable = input.source !== 'manager' && input.wasRunning && !NO_RESTORE_REASONS.has(verdict.reason) && input.keepOnline !== false;
    const record: DropRecord = {
      id: newId(), at: new Date(now).toISOString(), agentId: input.agentId, agentName: input.agentName,
      channelId: input.channelId, channelName: input.channelName, machine: input.machine,
      reason: verdict.reason, detail: input.causeText ? `${verdict.detail}. ${input.causeText}`.slice(0, 600) : verdict.detail, source: input.source,
      restore: restorable ? 'pending' : 'none',
    };
    records.push(record);
    exits.push({ input, verdict, record });
    if (restorable) {
      pending.push({
        agentId: input.agentId, agentName: input.agentName, channelId: input.channelId, channelName: input.channelName,
        droppedAt: now, notBefore: now + RESTORE_LIMITS.settleMs, attempts: 0, reason: verdict.reason, dropId: record.id,
      });
    }
  }
  return { records, pending, exits };
}

/** Other agents of one machine that dropped in the last `togetherMs`. One agent crashing again and again counts once, and `except` (the agents in this batch) not at all. */
export function recentDropsOn(ledger: RestoreLedger, machine: Machine, now: number, except: readonly string[] = []): number {
  return new Set(ledger.drops.filter(d => !except.includes(d.agentId) && d.machine === machine && now - Date.parse(d.at) < DROP_LIMITS.togetherMs && d.reason !== 'stopped-on-purpose' && d.reason !== 'restart' && d.reason !== 'sleep').map(d => d.agentId)).size;
}

/** Keep the list short: nothing older than 14 days, at most 1000 rows. Changes the ledger in place. */
export function pruneLedger(ledger: RestoreLedger, now: number): void {
  ledger.drops = ledger.drops.filter(d => now - Date.parse(d.at) < DROP_LIMITS.keepMs).slice(-DROP_LIMITS.keepMax);
  ledger.restores = ledger.restores.filter(r => now - r.at < 24 * RESTORE_LIMITS.hourMs);
  for (const [k, p] of Object.entries(ledger.pending)) {
    if (now - p.droppedAt > RESTORE_LIMITS.maxPendingAgeMs) delete ledger.pending[k];
  }
}

// ---------------------------------------------------------------------------
// 2. Automatic restore
// ---------------------------------------------------------------------------

export interface RestoreAgent extends WakeAgent {
  keepOnline?: boolean;
  /** Consecutive crashes without a successful start (the roster's `crashCount`). */
  crashCount?: number;
}

export type RestoreSkip = 'running' | 'on-purpose' | 'opted-out' | 'login' | 'too-old' | 'not-yet' | 'crash-loop' | 'budget-agent' | 'budget-fleet' | 'no-room' | 'gave-up';

export type RestoreDecision =
  | { action: 'restore'; location: Location; moved: boolean; reason?: 'more-room' }
  /** `final` removes the pending entry; otherwise it is kept and tried again at `retryAt` (ms). `blockUntil` records a crash-loop block. */
  | { action: 'skip'; code: RestoreSkip; final: boolean; retryAt?: number; blockUntil?: number };

const STARTED = new Set(['running', 'starting', 'away', 'restarting', 'shutting-down']);

export interface RestoreInput {
  agent: RestoreAgent | null;
  pending: PendingRestore;
  now: number;
  ledger: RestoreLedger;
  health: Record<Location, MachineHealth | null>;
  laptopReady: boolean;
  serverHasProject?: boolean;
}

/** The oldest restore in a rolling hour decides when the next slot opens. */
function nextSlot(times: number[], now: number): number {
  const oldest = Math.min(...times);
  return oldest + RESTORE_LIMITS.hourMs - now > 0 ? oldest + RESTORE_LIMITS.hourMs : now + 1000;
}

export function decideRestore(input: RestoreInput): RestoreDecision {
  const { agent, pending, now, ledger } = input;
  // Gone from the roster, or already up again: nothing left to do.
  if (!agent || STARTED.has(agent.status)) return { action: 'skip', code: 'running', final: true };
  if (agent.stoppedOnPurpose) return { action: 'skip', code: 'on-purpose', final: true };
  if (agent.keepOnline === false) return { action: 'skip', code: 'opted-out', final: true };
  if (agent.harnessBroken) return { action: 'skip', code: 'login', final: true };
  if (now - pending.droppedAt > RESTORE_LIMITS.maxPendingAgeMs) return { action: 'skip', code: 'too-old', final: true };
  if (now < pending.notBefore) return { action: 'skip', code: 'not-yet', final: false, retryAt: pending.notBefore };

  const rec = ledger.agents[agent.id] ?? {};
  if (rec.blockedUntil && rec.blockedUntil > now) return { action: 'skip', code: 'crash-loop', final: false, retryAt: rec.blockedUntil };
  if ((agent.crashCount ?? 0) > RESTORE_LIMITS.maxConsecutiveCrashes) return { action: 'skip', code: 'crash-loop', final: true };
  // Dropped again soon after a restore: a loop. Block for a while instead of starting it again.
  if (rec.lastRestoreAt !== undefined && pending.droppedAt >= rec.lastRestoreAt && pending.droppedAt - rec.lastRestoreAt < RESTORE_LIMITS.crashWindowMs) {
    const blockUntil = now + RESTORE_LIMITS.crashBlockMs;
    return { action: 'skip', code: 'crash-loop', final: false, retryAt: blockUntil, blockUntil };
  }

  const inHour = ledger.restores.filter(r => now - r.at < RESTORE_LIMITS.hourMs);
  const mine = inHour.filter(r => r.agentId === agent.id);
  if (mine.length >= RESTORE_LIMITS.agentPerHour) return { action: 'skip', code: 'budget-agent', final: false, retryAt: nextSlot(mine.map(r => r.at), now) };
  const fleet = inHour.filter(r => !(r.reason && FLEET_BUDGET_EXEMPT.has(r.reason)));
  if (!FLEET_BUDGET_EXEMPT.has(pending.reason) && fleet.length >= RESTORE_LIMITS.fleetPerHour) {
    return { action: 'skip', code: 'budget-fleet', final: false, retryAt: nextSlot(fleet.map(r => r.at), now) };
  }

  const place = choosePlacement(agent, input.health, input.laptopReady, input.serverHasProject);
  if (place.action === 'skip') {
    return pending.attempts + 1 >= RESTORE_LIMITS.maxAttempts
      ? { action: 'skip', code: 'gave-up', final: true }
      : { action: 'skip', code: 'no-room', final: false, retryAt: now + RESTORE_LIMITS.noRoomRetryMs };
  }
  return { action: 'restore', location: place.location, moved: place.moved, ...(place.reason ? { reason: place.reason } : {}) };
}

export interface RestoreDeps {
  now(): number;
  /** Runs fn against the ledger under a lock and saves what fn mutates. */
  withLedger<T>(fn: (ledger: RestoreLedger) => T | Promise<T>): Promise<T>;
  /** The roster entry as stored now, or null when it is gone. */
  freshAgent(channelId: string, agentId: string): Promise<RestoreAgent | null>;
  health(): Promise<Record<Location, MachineHealth | null>>;
  laptopReady(): Promise<boolean>;
  serverHasProject?(agent: WakeAgent): Promise<boolean>;
  /** Moves the agent to `location` when it is not already there, then starts it. */
  start(pending: PendingRestore, agent: RestoreAgent, location: Location, moved: boolean): Promise<{ ok: boolean; error?: string; unclear?: boolean }>;
  sleep(ms: number): Promise<void>;
  /** Asks for one more pass at `atMs`. The runtime keeps a single timer; a later request replaces an earlier one that is further away. */
  scheduleAt(atMs: number): void;
  log(summary: string, severity: 'info' | 'warn', meta: Record<string, unknown>): void;
}

export interface RestoreSummary { restored: string[]; skipped: Array<{ agent: string; code: RestoreSkip }>; waiting: number }

const DONE_NOTE: Record<RestoreSkip, string> = {
  running: 'it is running again',
  'on-purpose': 'it was stopped on purpose',
  'opted-out': 'keepOnline is off for this agent',
  login: 'its sign-in is broken or it is at its limit',
  'too-old': 'it was down for too long to restore',
  'not-yet': 'waiting',
  'crash-loop': 'it keeps dropping soon after a restore',
  'budget-agent': 'too many restores of this agent this hour',
  'budget-fleet': 'too many restores this hour',
  'no-room': 'neither machine has room',
  'gave-up': 'neither machine had room after several tries',
};

/**
 * One restore pass over the pending list. Never throws. Restores one agent at a time, `staggerMs` apart. Anything refused for a reason that
 * can pass (no room, a budget, a block, not yet) stays pending and one more pass is requested for the earliest moment it could change.
 */
export async function restorePending(deps: RestoreDeps): Promise<RestoreSummary> {
  const summary: RestoreSummary = { restored: [], skipped: [], waiting: 0 };
  try {
    const todo = await deps.withLedger(l => Object.values(l.pending).sort((a, b) => a.droppedAt - b.droppedAt));
    let health: Record<Location, MachineHealth | null> | null = null;
    let laptopReady: boolean | null = null;
    let retryAt: number | undefined;
    // A start changes what the machine has free once the seat has loaded, so the next start waits `staggerMs` and then reads memory again.
    let justStarted = false;
    const later = (at: number | undefined) => { if (at !== undefined && (retryAt === undefined || at < retryAt)) retryAt = at; };

    for (const p of todo) {
      const agent = await deps.freshAgent(p.channelId, p.agentId).catch(() => null);
      const needsRoom = !!agent && !STARTED.has(agent.status);
      if (needsRoom) {
        if (justStarted) {
          await deps.sleep(RESTORE_LIMITS.staggerMs);
          justStarted = false;
          health = null;
        }
        health ??= await deps.health();
        laptopReady ??= await deps.laptopReady();
      }
      const serverHasProject = agent && agent.placement === 'flexible' && deps.serverHasProject ? await deps.serverHasProject(agent).catch(() => false) : true;
      const now = deps.now();
      const decision = await deps.withLedger(ledger => {
        const d = decideRestore({ agent, pending: p, now, ledger, health: health ?? { desktop: null, server: null }, laptopReady: laptopReady ?? false, serverHasProject });
        const key = pendingKey(p.channelId, p.agentId);
        const row = ledger.drops.find(x => x.id === p.dropId);
        if (d.action === 'restore') {
          ledger.restores.push({ at: now, agentId: p.agentId, reason: p.reason });
          const rec = (ledger.agents[p.agentId] ??= {});
          rec.lastRestoreAt = now;
          delete ledger.pending[key];
          if (row) row.restore = 'restored';
        } else if (d.final) {
          delete ledger.pending[key];
          if (row) { row.restore = d.code === 'running' ? 'restored' : d.code === 'too-old' ? 'expired' : 'skipped'; row.restoreNote = DONE_NOTE[d.code]; }
        } else {
          const cur = ledger.pending[key];
          if (cur) {
            if (d.code === 'no-room') cur.attempts += 1;
            if (d.retryAt !== undefined) cur.notBefore = Math.max(cur.notBefore, d.retryAt);
          }
          if (d.blockUntil) (ledger.agents[p.agentId] ??= {}).blockedUntil = d.blockUntil;
          if (row) row.restoreNote = DONE_NOTE[d.code];
        }
        return d;
      });

      if (decision.action === 'skip') {
        if (decision.final) {
          if (decision.code !== 'running') summary.skipped.push({ agent: p.agentName, code: decision.code });
          deps.log(`Auto-restore: did not restore ${p.agentName} in ${p.channelName} (${decision.code}): ${DONE_NOTE[decision.code]}`, 'info',
            { agentName: p.agentName, channelId: p.channelId, code: decision.code, reason: p.reason });
        } else {
          summary.waiting++;
          later(decision.retryAt);
        }
        continue;
      }

      const result = await Promise.resolve().then(() => deps.start(p, agent!, decision.location, decision.moved))
        .catch((err: unknown) => ({ ok: false, error: (err as Error)?.message ?? String(err), unclear: false }));
      if (!result.ok && !result.unclear) {
        // The start did not happen: give the slot back and try again once, a little later.
        await deps.withLedger(ledger => {
          ledger.restores = ledger.restores.filter(r => !(r.at === now && r.agentId === p.agentId));
          const rec = ledger.agents[p.agentId];
          if (rec) delete rec.lastRestoreAt;
          const key = pendingKey(p.channelId, p.agentId);
          if (p.attempts + 1 < RESTORE_LIMITS.maxAttempts) ledger.pending[key] = { ...p, attempts: p.attempts + 1, notBefore: now + RESTORE_LIMITS.noRoomRetryMs };
          const row = ledger.drops.find(x => x.id === p.dropId);
          if (row) { row.restore = p.attempts + 1 < RESTORE_LIMITS.maxAttempts ? 'pending' : 'skipped'; row.restoreNote = `start failed: ${result.error ?? 'unknown'}`; }
        }).catch(() => {});
        if (p.attempts + 1 < RESTORE_LIMITS.maxAttempts) later(now + RESTORE_LIMITS.noRoomRetryMs);
        deps.log(`Auto-restore: starting ${p.agentName} in ${p.channelName} failed: ${result.error ?? 'unknown'}`, 'warn',
          { agentName: p.agentName, channelId: p.channelId, code: 'start-failed', reason: p.reason });
        continue;
      }
      justStarted = true;
      summary.restored.push(p.agentName);
      deps.log(`Auto-restore: restored ${p.agentName} in ${p.channelName} on the ${decision.location} after ${p.reason}${decision.moved ? ' (moved to the other machine: its usual one is short of room)' : ''}${result.unclear ? ' (the answer was unclear; it may be starting)' : ''}`, 'info',
        { agentName: p.agentName, channelId: p.channelId, location: decision.location, moved: decision.moved, reason: p.reason, unclear: !!result.unclear });
    }
    if (retryAt !== undefined) deps.scheduleAt(retryAt);
  } catch (err) {
    deps.log(`Auto-restore failed: ${(err as Error)?.message ?? String(err)}`, 'warn', {});
  }
  return summary;
}

/** Restore is on unless the environment switches it off (`DEVFLOW_AUTO_RESTORE=off`). */
export function autoRestoreEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env.DEVFLOW_AUTO_RESTORE ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/** The list GET /api/agents/drops returns: newest first, optionally limited to a time, a channel or an agent. */
export function filterDrops(drops: DropRecord[], q: { sinceMs?: number; channelId?: string; agentName?: string; limit?: number }): DropRecord[] {
  const rows = drops
    .filter(d => (q.sinceMs === undefined || Date.parse(d.at) >= q.sinceMs)
      && (!q.channelId || d.channelId === q.channelId)
      && (!q.agentName || d.agentName.toLowerCase() === q.agentName.toLowerCase()))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return rows.slice(0, Math.min(q.limit ?? 200, 1000));
}

/** Count of drops by cause, for the top of the list. */
export function countByReason(drops: DropRecord[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of drops) out[d.reason] = (out[d.reason] ?? 0) + 1;
  return out;
}
