/**
 * Wake a stopped agent when it is @mentioned (the owner, 23 Oct 2026). Design: the main project/plans/wake-on-mention/Design.md.
 *
 * This file is the decision and the orchestration, with every outside effect passed in (`WakeDeps`), so each branch is tested without a
 * server. The real effects live in `lib/wake-on-mention-runtime.ts`.
 *
 * Rules, in the order decideWake applies them:
 *  - only an agent that is stopped or crashed is considered; live, starting and away agents are ignored;
 *  - stopped on purpose (`stoppedOnPurpose`) -> an agent's mention never wakes it; a person's mention does (the owner, 30 Oct 2026:
 *    "when an agent is @mentioned and it is offline, bring it online"), because a person asking for it is a fresh decision;
 *  - a broken or limit-reached login -> not woken;
 *  - a runtime that cannot hold a message while stopped -> not woken (the message would be lost);
 *  - crash-loop guard: found crashed again within 10 min of a wake -> blocked for 30 min (a plain stop is not a crash);
 *  - agent senders share a budget (3 per sender and 6 for the fleet per hour); every agent-started start counts, including `roster.respawn`;
 *  - the machine: only a healthy machine is a candidate. The agent's home wins unless it is short of room, or the other machine has
 *    clearly more room (see `WAKE_LIMITS.moveMarginMb`); the other machine is a candidate only for agents marked flexible.
 */
import { HIBERNATE_WAKE_LIMITS } from '@/lib/hibernation-rules';

export type Location = 'desktop' | 'server';

export const WAKE_LIMITS = {
  senderPerHour: 3,
  fleetPerHour: 6,
  perMessage: 3,
  minAvailableMb: 6144,
  maxMemoryPressure10: 20,
  /**
   * Stickiness for a flexible agent when both machines are healthy: it stays on its home machine unless the other one has at least this
   * much more room (free memory minus what has already spilled to swap). Stops an agent flip-flopping between machines on small
   * differences, which would also pay the file-share slowness (git status 0.03 s -> 19 s) for nothing.
   */
  moveMarginMb: 4096,
  crashWindowMs: 10 * 60_000,
  crashBlockMs: 30 * 60_000,
  hourMs: 60 * 60_000,
  /** Two mentions inside this window cause one start. */
  settleMs: 2 * 60_000,
  /** The "no room" note for one agent in one channel is sent at most once in this time; the log line is written every time. */
  noRoomNoteMs: 30 * 60_000,
} as const;

export interface WakeAgent {
  id: string;
  name: string;
  participantId: string;
  status: string;
  stoppedOnPurpose?: boolean;
  /** True while DevFlow is moving this agent to the other machine (lib/manager-seat-move.ts): a mention then must not start it on the machine it is leaving. */
  moving?: boolean;
  /** True while the agent's login is broken or at its limit. */
  harnessBroken: boolean;
  agentType?: string;
  runtime?: 'wrapper' | 'manager';
  deliveryProtocol?: string;
  spawnMode?: string;
  /** The project folder the agent works in (the roster's `workingDirectory`). */
  workingDirectory?: string;
  runLocation?: 'server';
  /** The machine the agent belongs on, remembered when a wake moved it. */
  wakeHome?: Location;
  placement?: 'home-only' | 'flexible';
  /** Machine holding a bound local conversation store (Antigravity); a flexible wake must never move the seat away from it. */
  conversationLocation?: Location;
}

export interface MachineHealth {
  ok: boolean;
  availableMb?: number;
  swapPercent?: number;
  /** Room to compare machines by: available memory minus the swap already in use. Falls back to `availableMb` when swap is unknown. */
  roomMb?: number;
  detail?: string;
}

export interface WakeStart { at: number; by: string; agentId: string; byAgent: boolean; /** A wake of a sleeping agent: counted in its own, larger budget (lib/hibernation-rules.ts). */ hib?: boolean }
export interface WakeLedger {
  migratedAt?: string;
  starts: WakeStart[];
  agents: Record<string, { lastWakeAt?: number; blockedUntil?: number; startingUntil?: number; /** When the sender last got the "no room" note for this agent (agent ids belong to one channel). Older ledgers lack it. */ lastNoRoomNoteAt?: number }>;
}

export type SkipCode =
  | 'on-purpose' | 'login' | 'cannot-hold' | 'crash-loop' | 'budget-sender' | 'budget-fleet' | 'too-many' | 'no-room' | 'start-failed' | 'start-unclear' | 'twin-live';

export type WakeDecision =
  | { action: 'ignore' }
  | { action: 'wake'; location: Location; moved: boolean; /** Set only when the agent moved although its home was healthy: the other machine has clearly more room. */ reason?: 'more-room' }
  | { action: 'skip'; code: SkipCode; tellLiam: boolean; blockUntil?: number };

export interface DecideInput {
  agent: WakeAgent;
  senderKind: 'person' | 'agent';
  senderId: string;
  now: number;
  ledger: WakeLedger;
  health: Record<Location, MachineHealth | null>;
  laptopReady: boolean;
  /** Whether the server's view of the desktop folders holds the agent's project. Unset counts as yes. See `WakeDeps.serverHasProject`. */
  serverHasProject?: boolean;
  wakesThisMessage: number;
}

const WAKEABLE = new Set(['stopped', 'crashed', 'hibernating']);
/** Who a person is told to ask when no machine has room. Configuration, like DEVFLOW_ARCHITECT_NAME. */
const BUILDER = process.env.DEVFLOW_BUILDER_NAME?.trim() || 'Builder';

/** What the roster remembers about a broken login (`harnessHealth`), plus whether the sign-in watcher now sees that login working. */
export interface LoginFlag { state: string; resetsAt?: string }

/**
 * True while the login behind a stopped agent cannot be used. Decided on the problem, not on how fresh the report is: an agent that is
 * stopped stops reporting, and a usage limit lasts hours. A badge that is still set counts as broken until the watcher sees the login
 * working again (`loginRecovered`) or the time the limit ends has passed.
 */
export function isLoginBroken(flag: LoginFlag | undefined, loginRecovered: boolean, now: number): boolean {
  if (!flag || loginRecovered) return false;
  if (flag.state !== 'needs_login' && flag.state !== 'limit_reached') return false;
  const resets = flag.resetsAt ? Date.parse(flag.resetsAt) : NaN;
  if (flag.state === 'limit_reached' && Number.isFinite(resets)) return now < resets;
  return true;
}

/** A time written in the ledger can be ahead of this clock (a clock that moved back): read it as no later than now. */
const notAfter = (at: number, now: number): number => Math.min(at, now);

/**
 * Pull every time in the ledger back to what this clock allows. A clock that moved back (or a ledger copied from another machine)
 * leaves times ahead of now, which would hold a start, a settle window or a block for as long as the gap. Changes the ledger in place.
 */
export function clampLedgerToClock(ledger: WakeLedger, now: number): void {
  ledger.starts = ledger.starts.map(s => (s.at > now ? { ...s, at: now } : s));
  for (const rec of Object.values(ledger.agents)) {
    if (rec.lastWakeAt !== undefined) rec.lastWakeAt = notAfter(rec.lastWakeAt, now);
    if (rec.startingUntil !== undefined) rec.startingUntil = notAfter(rec.startingUntil, now + WAKE_LIMITS.settleMs);
    if (rec.blockedUntil !== undefined) rec.blockedUntil = notAfter(rec.blockedUntil, now + WAKE_LIMITS.crashBlockMs);
    if (rec.lastNoRoomNoteAt !== undefined) rec.lastNoRoomNoteAt = notAfter(rec.lastNoRoomNoteAt, now);
  }
}

/**
 * True when the "no room" note for this agent should be sent now, and records that it was: the same note for the same agent is not
 * repeated inside `WAKE_LIMITS.noRoomNoteMs`. Changes the ledger in place; call it once per refusal.
 */
export function claimNoRoomNote(ledger: WakeLedger, agentId: string, now: number): boolean {
  const rec = (ledger.agents[agentId] ??= {});
  if (rec.lastNoRoomNoteAt !== undefined && now - notAfter(rec.lastNoRoomNoteAt, now) < WAKE_LIMITS.noRoomNoteMs) return false;
  rec.lastNoRoomNoteAt = now;
  return true;
}

/** Map a recorded session-manager host name (e.g. `desktop`, `server`) to a wake Location. */
export function hostToLocation(host: string | null | undefined): Location | undefined {
  const h = (host ?? '').trim().toLowerCase();
  if (!h) return undefined;
  if (h === 'server') return 'server';
  if (h === 'desktop') return 'desktop';
  return undefined;
}

export function homeOf(agent: Pick<WakeAgent, 'runLocation' | 'wakeHome' | 'conversationLocation'>): Location {
  if (agent.conversationLocation) return agent.conversationLocation;
  return agent.wakeHome ?? (agent.runLocation === 'server' ? 'server' : 'desktop');
}

export function startsInLastHour(ledger: WakeLedger, now: number, only?: (s: WakeStart) => boolean): WakeStart[] {
  return ledger.starts.filter(s => now - s.at < WAKE_LIMITS.hourMs && (!only || only(s)));
}

/** Budget check shared by the mention wake and by roster.respawn when an agent starts another stopped agent. */
export function budgetRefusal(ledger: WakeLedger, now: number, senderId: string, hibernating = false): 'budget-sender' | 'budget-fleet' | null {
  // A sleeping agent is woken by an ordinary message, so it has its own, larger budget and does not eat the one for stopped agents.
  const limits = hibernating ? HIBERNATE_WAKE_LIMITS : WAKE_LIMITS;
  const agentStarts = startsInLastHour(ledger, now, s => s.byAgent && !!s.hib === hibernating);
  if (agentStarts.filter(s => s.by === senderId).length >= limits.senderPerHour) return 'budget-sender';
  if (agentStarts.length >= limits.fleetPerHour) return 'budget-fleet';
  return null;
}

export function decideWake(input: DecideInput): WakeDecision {
  const { agent, ledger, now } = input;
  if (!WAKEABLE.has(agent.status)) return { action: 'ignore' };
  const rec = ledger.agents[agent.id] ?? {};
  // A start that is still settling is not a second chance to start: one start for two mentions.
  if (rec.startingUntil && rec.startingUntil > now) return { action: 'ignore' };
  if (agent.moving) return { action: 'ignore' };       // the mover hands the message over after the agent is back (task aa7b7bde, C6)

  if (agent.stoppedOnPurpose && input.senderKind === 'agent') return { action: 'skip', code: 'on-purpose', tellLiam: false };
  if (agent.harnessBroken) return { action: 'skip', code: 'login', tellLiam: false };
  const holdsMessage = !agent.agentType
    || agent.agentType === 'claude'
    || agent.agentType === 'antigravity'
    || agent.runtime === 'manager'
    || agent.status === 'hibernating'
    || agent.deliveryProtocol === 'ledger-v1';
  if (!holdsMessage) return { action: 'skip', code: 'cannot-hold', tellLiam: false };

  if (rec.blockedUntil && rec.blockedUntil > now) return { action: 'skip', code: 'crash-loop', tellLiam: false };
  // Only a verdict of "crashed" counts: an agent that finished and stopped cleanly, or whose start is still settling, is not in a loop.
  if (agent.status === 'crashed' && rec.lastWakeAt !== undefined && now - notAfter(rec.lastWakeAt, now) < WAKE_LIMITS.crashWindowMs) {
    return { action: 'skip', code: 'crash-loop', tellLiam: true, blockUntil: now + WAKE_LIMITS.crashBlockMs };
  }

  if (input.senderKind === 'agent') {
    const refusal = budgetRefusal(ledger, now, input.senderId, agent.status === 'hibernating');
    if (refusal) return { action: 'skip', code: refusal, tellLiam: false };
  }
  if (input.wakesThisMessage >= WAKE_LIMITS.perMessage) return { action: 'skip', code: 'too-many', tellLiam: false };

  return choosePlacement(agent, input.health, input.laptopReady, input.serverHasProject);
}

/**
 * The machine rule on its own (steps 1 to 5 of "Where the agent starts"), shared by the mention wake and the automatic restore
 * (lib/agent-drops.ts): the home wins unless it is short of room or the other machine has clearly more.
 */
export function choosePlacement(
  agent: WakeAgent, health: Record<Location, MachineHealth | null>, laptopReady: boolean, serverHasProject?: boolean,
): Extract<WakeDecision, { action: 'wake' }> | Extract<WakeDecision, { action: 'skip' }> {
  const home = homeOf(agent);
  const other: Location = home === 'desktop' ? 'server' : 'desktop';
  const mayMove = canMove(agent, other, laptopReady, serverHasProject !== false);
  const homeOk = !!health[home]?.ok;
  const otherOk = mayMove && !!health[other]?.ok;
  if (homeOk && !otherOk) return { action: 'wake', location: home, moved: false };
  if (!homeOk && otherOk) return { action: 'wake', location: other, moved: true };
  if (homeOk && otherOk) {
    // Both have room: stay home unless the other has clearly more (the margin keeps an agent from flip-flopping).
    const gain = roomOf(health[other]) - roomOf(health[home]);
    return gain >= WAKE_LIMITS.moveMarginMb
      ? { action: 'wake', location: other, moved: true, reason: 'more-room' }
      : { action: 'wake', location: home, moved: false };
  }
  return { action: 'skip', code: 'no-room', tellLiam: true };
}

/**
 * Hard rules for moving: only agents marked flexible, never PowerShell (the server cannot run it), never away from a machine-local
 * Antigravity conversation store, and the server only when it is ready to run agents and can see the agent's project.
 */
function canMove(agent: WakeAgent, to: Location, laptopReady: boolean, serverHasProject: boolean): boolean {
  return moveBlocker(agent, to, laptopReady, serverHasProject) === null;
}

export type MoveBlocker = 'home-only' | 'powershell' | 'conversation-pinned' | 'server-not-ready' | 'no-project';

/** Why the agent may not use the other machine (the first reason that applies), or null when it may. Same rules as `canMove`. */
export function moveBlocker(agent: WakeAgent, other: Location, laptopReady: boolean, serverHasProject = true): MoveBlocker | null {
  if (agent.conversationLocation && agent.conversationLocation !== other) return 'conversation-pinned';
  if (agent.placement !== 'flexible') return 'home-only';
  if (agent.spawnMode === 'powershell') return 'powershell';
  if (other === 'server' && !laptopReady) return 'server-not-ready';
  if (other === 'server' && !serverHasProject) return 'no-project';
  return null;
}

/** What a machine can give an agent: free memory after the swap already in use. */
function roomOf(h: MachineHealth | null | undefined): number {
  return h?.roomMb ?? h?.availableMb ?? 0;
}

const gb = (mb: number | undefined) => (mb === undefined ? '?' : `${Math.round(mb / 1024 * 10) / 10} GB`);

/** One machine as the log and notes quote it: "desktop 14.0 GB free, swap 89%". */
function machineFigures(name: Location, h: MachineHealth | null | undefined): string {
  if (!h) return `${name} not reachable`;
  return `${name} ${gb(h.availableMb)} free${h.swapPercent === undefined ? '' : `, swap ${h.swapPercent}%`}`;
}

/**
 * Why the machine was chosen, in one phrase for the activity log (`wake.mention`), with both machines' figures.
 * `wake` is the decision; for a refusal pass `wake: null`.
 */
export function describePlacement(
  agent: WakeAgent, wake: { location: Location; moved: boolean; reason?: 'more-room' } | null,
  health: Record<Location, MachineHealth | null>, laptopReady: boolean, serverHasProject = true,
): string {
  const home = homeOf(agent);
  const other: Location = home === 'desktop' ? 'server' : 'desktop';
  const figures = `${machineFigures(home, health[home])}; ${machineFigures(other, health[other])}`;
  const blocker = moveBlocker(agent, other, laptopReady, serverHasProject);
  const limits: string[] = blocker ? [{
    'home-only': 'home-only agent', 'powershell': 'PowerShell agent stays on the desktop',
    'conversation-pinned': 'its Antigravity conversation lives on this machine',
    'server-not-ready': 'server not ready for agents', 'no-project': 'its project folder is not shared to the server',
  }[blocker]] : [];
  const tail = limits.length > 0 ? ` (${limits.join(', ')})` : '';
  if (!wake) return `no machine has room: ${figures}${tail}`;
  if (!wake.moved) return `on ${wake.location}, its usual machine: ${figures}${tail}`;
  if (wake.reason === 'more-room') {
    return `moved to ${wake.location}: it has at least ${gb(WAKE_LIMITS.moveMarginMb)} more room than ${home}: ${figures}`;
  }
  return `moved to ${wake.location}: ${home} is short of room: ${figures}`;
}

/**
 * The sentence the sender reads when nothing could start, built from the same facts as the log line. It never says "neither machine has
 * enough memory" when the other machine has room: then it says why the agent cannot use that machine. No "@" in it.
 */
export function describeNoRoom(
  agent: WakeAgent, health: Record<Location, MachineHealth | null>, laptopReady: boolean, serverHasProject = true,
): string {
  const home = homeOf(agent);
  const other: Location = home === 'desktop' ? 'server' : 'desktop';
  const n = agent.name;
  const homeH = health[home];
  const otherH = health[other];
  if (!otherH?.ok) {
    return `${n} is offline and neither machine has enough free memory to start it safely right now (${machineFigures(home, homeH)}; ${machineFigures(other, otherH)}).`;
  }
  const homeState = homeH
    ? `The ${home} is short of memory (${gb(homeH.availableMb)} free${homeH.swapPercent === undefined ? '' : `, swap ${homeH.swapPercent}%`})`
    : `The ${home} is not reachable`;
  const blocker = moveBlocker(agent, other, laptopReady, serverHasProject);
  const free = homeH ? `Free some ${home} memory` : `Ask ${BUILDER} to check the ${home}`;
  const [because, ask] = ({
    'home-only': [`it is set to ${home}-only`, `ask ${BUILDER} to let it run on the ${other}`],
    'powershell': [`it is a PowerShell agent, which only runs on the desktop`, ''],
    'conversation-pinned': [`its Antigravity conversation lives on the ${home}`, ''],
    'server-not-ready': ['the server is not ready to run agents', `ask ${BUILDER} to get the server ready`],
    'no-project': ['its project folder is not shared there', `ask ${BUILDER} to share the project folder`],
  } as Record<MoveBlocker, [string, string]>)[blocker ?? 'home-only'];
  // `blocker` is null only if the caller passes a decision that could have moved; keep the sentence honest anyway.
  if (!blocker) return `${n} is offline. ${homeState}, and the ${other} is not usable right now. ${free}.`;
  const remedy = ask && homeH ? `${free}, or ${ask}.` : `${free}.`;
  return `${n} is offline. ${homeState}, and ${n} cannot run on the ${other} yet because ${because}. ${remedy}`;
}

/**
 * "Healthy" = enough memory free and little memory pressure. `roomMb` (available memory minus swap already in use) is what machines are
 * compared by when both are healthy: swap in use means the machine has already been squeezed.
 *
 * `oomRisk` is deliberately not used: it calls a machine critical at swap above 95% whatever else is true, and a long-running box parks
 * cold pages in swap and keeps them there (the server sat at swap 99% with 19 GB free and no pressure, and every wake was refused).
 * Free memory and the pressure reading are what show whether a start would squeeze the machine.
 */
export function machineHealth(memory: {
  availableMb: number; swapUsedMb?: number; swapPercent?: number; oomRisk?: string; pressure?: { memory?: { avg10?: number } | null };
} | null | undefined): MachineHealth | null {
  if (!memory) return null;
  const avail = memory.availableMb;
  const pressure = memory.pressure?.memory?.avg10 ?? 0;
  const swapPercent = Number.isFinite(memory.swapPercent) ? memory.swapPercent : undefined;
  const swapUsed = Number.isFinite(memory.swapUsedMb) ? Math.max(0, memory.swapUsedMb as number) : 0;
  const detail = `${Math.round(avail / 1024 * 10) / 10} GB free${swapPercent === undefined ? '' : `, swap ${swapPercent}%`}`;
  if (!Number.isFinite(avail)) return null;
  const ok = avail >= WAKE_LIMITS.minAvailableMb && pressure <= WAKE_LIMITS.maxMemoryPressure10;
  return { ok, availableMb: avail, swapPercent, roomMb: avail - swapUsed, detail };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface WakeParticipant { id: string; name: string; type: string }

export interface WakeDeps {
  /** H9: put idle seats on `location` to sleep to free memory. Resolves true when it put at least one to sleep (so the caller reads memory again). */
  makeRoom?: (agent: WakeAgent, location: Location) => Promise<boolean>;
  now(): number;
  /** Runs fn against the ledger under a lock and saves what fn returns/mutates. */
  withLedger<T>(fn: (ledger: WakeLedger) => T | Promise<T>): Promise<T>;
  /** Marks every agent stopped right now (and not crashed) as stopped on purpose, once. Resolves to the number marked. */
  migrateOnce(): Promise<number>;
  /** The channel's roster as stored now: the copy passed to the message pipeline can predate the migration or a status change. */
  freshAgents?(): Promise<WakeAgent[]>;
  health(): Promise<Record<Location, MachineHealth | null>>;
  laptopReady(): Promise<boolean>;
  /** True when the server's view of the desktop folders holds this agent's project, so it would see its real files there. Absent counts as yes. */
  serverHasProject?(agent: WakeAgent): Promise<boolean>;
  /**
   * The channel where another roster entry for the same agent folder is live, or null. Such an agent is not started: a second copy would
   * share its memory and be stopped as a duplicate. Absent counts as no twin.
   */
  liveTwin?(agent: WakeAgent): Promise<{ channelName: string } | null>;
  /** Moves the agent to `location` (roster) when it is not already there, then starts it. */
  start(agent: WakeAgent, location: Location, moved: boolean): Promise<{ ok: boolean; error?: string; unclear?: boolean }>;
  /**
   * Hands the message to the agent again once it has joined. The copy queued before the start is written to a folder the agent may not
   * see (a server-run agent has its own view of its folder), and a newly joined agent skips messages older than its join time.
   * The wrapper ignores a message id it has already taken, so a second hand-over is harmless.
   */
  redeliver?(agent: WakeAgent): Promise<void>;
  /** Sends one note to one participant. Never a channel post. */
  notify(to: WakeParticipant, content: string, visible: boolean): Promise<void>;
  log(summary: string, severity: 'info' | 'warn'): void;
}

export interface WakeInput {
  channelName: string;
  sender: WakeParticipant;
  /** Result of the channel's own recipient logic: undefined for a broadcast. */
  recipients: string[] | undefined;
  agents: WakeAgent[];
  owner: WakeParticipant | null;
  /**
   * Scheduled agent reminders arrive from sender id 'system', whereas ordinary system notices must never wake seats.
   * When true, a targeted system message wakes wakeable targets under the agent budget (still respecting stoppedOnPurpose).
   */
  allowSystemWake?: boolean;
}

export type WakeOutcome =
  | { agent: string; result: 'started'; location: Location; moved: boolean; reason?: 'more-room' }
  | { agent: string; result: 'not-started'; code: SkipCode; detail?: string };

const SKIP_TEXT: Record<SkipCode, (n: string) => string> = {
  'on-purpose': n => `${n} was stopped on purpose, so I did not start it.`,
  'login': n => `${n} cannot start: its sign-in is broken or at its limit.`,
  'cannot-hold': n => `${n} is offline and its kind of agent cannot hold a message while stopped, so the message would be lost; I did not start it.`,
  'crash-loop': n => `${n} stopped again soon after I last started it, so I will not start it again from a mention for 30 minutes.`,
  'budget-sender': n => `${n} is offline and you have already started ${WAKE_LIMITS.senderPerHour} agents this hour, which is the limit.`,
  'budget-fleet': n => `${n} is offline and agents have already started ${WAKE_LIMITS.fleetPerHour} agents this hour between them, which is the limit.`,
  'too-many': n => `${n} is offline and this message already started ${WAKE_LIMITS.perMessage} agents, which is the limit for one message.`,
  'no-room': n => `${n} is offline and no machine has room to start it safely right now.`,
  'start-failed': n => `${n} is offline and starting it failed.`,
  'start-unclear': n => `${n} is offline. I asked for it to start, but the answer was unclear, so it may be starting. I will not start it again for a few minutes.`,
  'twin-live': n => `${n} is already running in another channel (same agent folder), so I did not start a second copy.`,
};

/** The same refusals for a seat that is ASLEEP: it is not offline and nothing is being started, the seat is being woken (R21+, 11 Nov 2026). */
const ASLEEP_TEXT: Partial<Record<SkipCode, (n: string) => string>> = {
  'login': n => `${n} is asleep and cannot wake: its sign-in is broken or at its limit.`,
  'budget-sender': n => `${n} is asleep and you have already woken ${HIBERNATE_WAKE_LIMITS.senderPerHour} agents this hour, which is the limit.`,
  'budget-fleet': n => `${n} is asleep and agents have already woken ${HIBERNATE_WAKE_LIMITS.fleetPerHour} agents this hour between them, which is the limit.`,
  'too-many': n => `${n} is asleep and this message already woke ${WAKE_LIMITS.perMessage} agents, which is the limit for one message.`,
  'no-room': n => `${n} is asleep and no machine has room to wake it safely right now.`,
  'start-failed': n => `${n} is asleep and waking it failed.`,
  'start-unclear': n => `${n} is asleep. I asked for it to wake, but the answer was unclear, so it may be waking. I will not try again for a few minutes.`,
};

/** The sentence for a target whose twin (another roster entry for the same agent folder) is live. Names the channel to message instead. */
export function describeTwinLive(name: string, twinChannelName: string): string {
  return `${name} is already running in ${twinChannelName} (same agent folder), so I did not start a second copy. Message it in ${twinChannelName}.`;
}

/** The exact call an agent may use when its request really needs the agent running. */
export function startHint(channelId: string, agent: WakeAgent): string {
  if (agent.status === 'hibernating') {
    return `If your request really needs ${agent.name} awake (it concerns a system they own), wake it yourself with the DevFlow API: ` +
      `{"action":"roster.wake","channelId":"${channelId}","agentId":"${agent.id}"}.`;
  }
  return `If your request really needs ${agent.name} online (it concerns a system they own), start it yourself with the DevFlow API: ` +
    `{"action":"roster.respawn","channelId":"${channelId}","agentId":"${agent.id}"}. Starts you make this way count toward the hourly limit.`;
}

/** One refusal as a sentence for the sender, with the start call where starting by hand makes sense. */
export function explainSkip(channelId: string, agent: WakeAgent, code: SkipCode, detail?: string, text?: string): string {
  // `text` is a sentence built from the facts (see describeNoRoom); it replaces the generic one.
  // A seat the manager does not know ("no such seat") is distinct from "offline" (SG-1-SSZXN-0055).
  const noSuchSeat = code === 'start-failed' && typeof detail === 'string' && /no such seat|unknown seat/i.test(detail);
  const base = text ?? (noSuchSeat ? `${agent.name} has no such seat on the session manager.` : (agent.status === 'hibernating' ? ASLEEP_TEXT[code] : undefined)?.(agent.name) ?? SKIP_TEXT[code](agent.name));
  const sentence = base + (detail ? ` ${detail}` : '');
  // Never for an agent stopped on purpose: the hint would hand every sender the call that overrides that decision.
  const hintable = code === 'crash-loop' || code === 'no-room' || code === 'too-many';
  return (hintable ? `${sentence} ${startHint(channelId, agent)}` : sentence).replace(/@/g, '');
}

/** Plain agent names only: a note must never contain a live @mention of the agent it is about. */
export function buildNote(channelId: string, outcomes: Array<{ outcome: WakeOutcome; agent: WakeAgent; /** The full sentence for a refusal, when the facts give a more exact one than the generic text. */ text?: string }>): string {
  const lines: string[] = [];
  for (const { outcome, agent, text } of outcomes) {
    if (outcome.result === 'started') {
      lines.push(`${agent.name} was ${agent.status === 'hibernating' ? 'asleep' : 'offline'}. I ${agent.status === 'hibernating' ? 'woke' : 'started'} it on the ${outcome.location === 'server' ? 'server' : 'desktop'}${outcome.moved ? (outcome.reason === 'more-room' ? ' (moved because the other machine has clearly more free memory)' : ' (moved because its usual machine is short of memory)') : ''}; your message is queued and will be delivered when it is up.`);
    } else {
      lines.push(explainSkip(channelId, agent, outcome.code, outcome.detail, text));
    }
  }
  return lines.join('\n').replace(/@/g, '');
}

/**
 * Wake whoever the message addresses directly and is wakeable. Never throws. A broadcast (recipients undefined) wakes nobody.
 */
export async function wakeMentioned(deps: WakeDeps, channelId: string, input: WakeInput): Promise<WakeOutcome[]> {
  type Item = { outcome: WakeOutcome; agent: WakeAgent; text?: string };
  const outcomes: Item[] = [];
  const tellLiam: Item[] = [];
  /** Refusals whose note was already sent recently (see `claimNoRoomNote`): still an outcome and still logged, but no new note. */
  const repeated = new Set<Item>();
  try {
    if (!input.recipients || input.recipients.length === 0) return [];
    if (input.sender.id === 'system' && !input.allowSystemWake) return [];
    const wanted = (list: WakeAgent[]) => list.filter(a => a.participantId !== input.sender.id && input.recipients!.includes(a.participantId));
    if (wanted(input.agents).length === 0) return [];

    await deps.migrateOnce();
    const targets = wanted(deps.freshAgents ? await deps.freshAgents() : input.agents);
    const senderKind: 'person' | 'agent' = input.sender.type === 'user' ? 'person' : 'agent';
    let health: Record<Location, MachineHealth | null> | null = null;
    let laptopReady: boolean | null = null;
    let woken = 0;
    const handOver: WakeAgent[] = [];

    for (const agent of targets) {
      if (!WAKEABLE.has(agent.status)) continue;
      // Before anything that counts: a twin that is live is the same agent, so there is nothing to start and no budget to spend.
      // A lookup that fails is read as no twin here, because the spawn guard refuses the start anyway.
      const twin = deps.liveTwin ? await deps.liveTwin(agent).catch(() => null) : null;
      if (twin) {
        outcomes.push({ outcome: { agent: agent.name, result: 'not-started', code: 'twin-live' }, agent, text: describeTwinLive(agent.name, twin.channelName) });
        deps.log(`Wake on mention: did not start ${agent.name} (twin-live) for ${input.sender.name} in ${input.channelName}: already running in ${twin.channelName}`, 'info');
        continue;
      }
      health ??= await deps.health();
      laptopReady ??= await deps.laptopReady();
      // Only an agent that may move to the server needs to know whether its project is visible there.
      const serverHasProject = agent.placement === 'flexible' && deps.serverHasProject ? await deps.serverHasProject(agent).catch(() => false) : true;
      const now = deps.now();
      let repeatNoRoom = false;
      const decide = () => deps.withLedger(ledger => {
        clampLedgerToClock(ledger, now);
        const d = decideWake({ agent, senderKind, senderId: input.sender.id, now, ledger, health: health!, laptopReady: laptopReady!, serverHasProject, wakesThisMessage: woken });
        if (d.action === 'skip' && d.blockUntil) (ledger.agents[agent.id] ??= {}).blockedUntil = d.blockUntil;
        if (d.action === 'skip' && d.code === 'no-room') repeatNoRoom = !claimNoRoomNote(ledger, agent.id, now);
        if (d.action === 'wake') {
          ledger.starts.push({ at: now, by: input.sender.id, agentId: agent.id, byAgent: senderKind === 'agent', ...(agent.status === 'hibernating' ? { hib: true } : {}) });
          const rec = (ledger.agents[agent.id] ??= {});
          rec.lastWakeAt = now;
          rec.startingUntil = now + WAKE_LIMITS.settleMs;
          delete rec.lastNoRoomNoteAt; // a start clears the quiet period: the next refusal is news again
        }
        ledger.starts = ledger.starts.filter(s => now - s.at < 24 * WAKE_LIMITS.hourMs);
        return d;
      });
      let decision = await decide();
      // H9, make room: when the only thing in the way is memory, the longest-idle seats on that machine are put to sleep first, and the wake is
      // decided once more with the memory they freed. Only a message to a sleeping agent does this: it is the price of keeping people's
      // seats asleep, and it never stops a seat that is working, a lead or one that is excluded (lib/hibernation-rules.ts).
      if (decision.action === 'skip' && decision.code === 'no-room' && agent.status === 'hibernating' && deps.makeRoom) {
        const freed = await Promise.resolve().then(() => deps.makeRoom!(agent, homeOf(agent))).catch(() => false);
        if (freed) {
          health = await deps.health();
          decision = await decide();
        }
      }
      if (decision.action === 'ignore') continue;
      if (decision.action === 'skip') {
        const item: Item = { outcome: { agent: agent.name, result: 'not-started', code: decision.code } as WakeOutcome, agent };
        if (decision.code === 'no-room') item.text = describeNoRoom(agent, health!, laptopReady!, serverHasProject);
        outcomes.push(item);
        if (repeatNoRoom) repeated.add(item);
        if (decision.tellLiam) tellLiam.push(item);
        const why = decision.code === 'no-room' ? `: ${describePlacement(agent, null, health!, laptopReady!, serverHasProject)}` : '';
        deps.log(`Wake on mention: did not start ${agent.name} (${decision.code}) for ${input.sender.name} in ${input.channelName}${why}`, 'info');
        continue;
      }
      woken++;
      // A start that throws is a start that did not happen: the rest of the targets and the notes still go ahead.
      const started = await Promise.resolve().then(() => deps.start(agent, decision.location, decision.moved))
        .catch((err: unknown) => ({ ok: false, error: (err as Error)?.message ?? String(err), unclear: false }));
      if (!started.ok && started.unclear) {
        // The request may have reached the server and the agent may be starting: keep the budget slot, the settle window and the crash
        // clock, so a second mention cannot start it twice, and still hand the message over if it joins.
        const item = { outcome: { agent: agent.name, result: 'not-started', code: 'start-unclear' } as WakeOutcome, agent };
        outcomes.push(item);
        tellLiam.push(item);
        handOver.push(agent);
        deps.log(`Wake on mention: the answer to starting ${agent.name} was unclear: ${started.error ?? 'unknown'}`, 'warn');
        continue;
      }
      if (!started.ok) {
        // The start did not happen: give the budget slot, the settle window and the crash clock back.
        await Promise.resolve().then(() => deps.withLedger(ledger => {
          ledger.starts = ledger.starts.filter(s => !(s.at === now && s.agentId === agent.id));
          const rec = ledger.agents[agent.id];
          if (rec) { delete rec.startingUntil; delete rec.lastWakeAt; }
        })).catch(err => deps.log(`Wake on mention: could not give back the start slot for ${agent.name}: ${(err as Error)?.message ?? String(err)}`, 'warn'));
        woken--;
        const item = { outcome: { agent: agent.name, result: 'not-started', code: 'start-failed', detail: started.error ? `(${started.error})` : undefined } as WakeOutcome, agent };
        outcomes.push(item);
        tellLiam.push(item);
        deps.log(`Wake on mention: starting ${agent.name} failed: ${started.error ?? 'unknown'}`, 'warn');
        continue;
      }
      outcomes.push({ outcome: { agent: agent.name, result: 'started', location: decision.location, moved: decision.moved, ...(decision.reason ? { reason: decision.reason } : {}) }, agent });
      handOver.push(agent);
      deps.log(`Wake on mention: started ${agent.name} on the ${decision.location} for ${input.sender.name} in ${input.channelName} (${describePlacement(agent, decision, health!, laptopReady!, serverHasProject)})`, 'info');
    }

    // First, and not awaited: the hand-over waits for the agent to join, which takes a while, and a note that fails to send must not
    // cancel it. Failures are logged, never thrown: the message is already queued.
    for (const agent of handOver) {
      if (!deps.redeliver) break;
      void Promise.resolve().then(() => deps.redeliver!(agent)).catch(err =>
        deps.log(`Wake on mention: handing the message to ${agent.name} failed: ${(err as Error)?.message ?? String(err)}`, 'warn'));
    }

    // Each note on its own: one that cannot be sent does not stop the other.
    const tell = async (to: WakeParticipant, content: string, visible: boolean) => {
      try { await deps.notify(to, content, visible); }
      catch (err) { deps.log(`Wake on mention: could not tell ${to.name}: ${(err as Error)?.message ?? String(err)}`, 'warn'); }
    };
    // Silence positive wake/start confirmations: only post a note for refusals or failures.
    const toSender = outcomes.filter(o => o.outcome.result !== 'started' && !repeated.has(o));
    const toOwner = tellLiam.filter(o => !repeated.has(o));
    if (toSender.length > 0 && input.sender.id !== 'system') await tell(input.sender, buildNote(channelId, toSender), input.sender.type === 'user');
    if (toOwner.length > 0 && input.owner && input.owner.id !== input.sender.id) await tell(input.owner, buildNote(channelId, toOwner), true);
  } catch (err) {
    deps.log(`Wake on mention failed: ${(err as Error)?.message ?? String(err)}`, 'warn');
  }
  return outcomes.map(o => o.outcome);
}
