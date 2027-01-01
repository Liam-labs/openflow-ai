/**
 * Start a roster agent through the agent session manager (agentd) instead of the wrapper (collab-claude.py).
 * DevFlow has already prepared everything (rules, role prompt file, flags, resume id); this turns that into the manager's `seat.start`.
 * Plan: SG-1/plans/session-manager-startup-setup.md. Used only for a roster entry with `runtime: 'manager'`.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import type { LaptopLaunch } from '@/lib/laptop-view';
import { inputHasText } from '@/lib/tui-input';
import { agentdCall } from '@/lib/agentd-client';
import { defaultHost } from '@/lib/host-executor';

const SESSION_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/**
 * The session a restarted agent should continue: the newest transcript in its memory folder (what `claude --continue` picks). DevFlow's roster
 * only knows a session id once the context sampler has reported one, and a stopped seat may never have had one recorded.
 */
export function newestSessionId(dir: string): string | undefined {
  let best: { id: string; mtime: number } | undefined;
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = SESSION_FILE.exec(name);
      if (!m) continue;
      const mtime = fs.statSync(path.join(/*turbopackIgnore: true*/ dir, name)).mtimeMs;
      if (!best || mtime > best.mtime) best = { id: m[1], mtime };
    }
  } catch { /* no folder yet: a fresh session */ }
  return best?.id;
}

export interface ManagerStartInput {
  agentName: string;
  /** The roster agent id. agentd binds the seat's role file to it, for seats with an older plain-UUID participant id (SG-1-PSS7M-0613). */
  rosterAgentId?: string;
  channelId: string;
  channelName?: string;
  workDir: string;
  /** The manager's runtime for the seat: absent or 'claude' (a Claude Code terminal), or an adapter: 'codex', 'grok' or 'antigravity'. */
  runtime?: 'claude' | 'codex' | 'grok' | 'antigravity';
  model?: string;
  effort?: string;
  /** Force the dedicated devflow-agent Linux user (used by throwaway test-channel seats). */
  isolateUser?: boolean;
  /** The seat runs as the separate devflow-agent user: its launch wrapper names the folder shares the isolated launcher must mount, so an adapter seat needs it too. */
  agentUserView?: boolean;
  /** Claude's own session id to resume, when the roster says to resume. */
  resumeSessionId?: string;
  /** The role prompt file DevFlow wrote (role, active tasks, rehydrate block). */
  systemPromptFile?: string;
  /** The flags DevFlow computed for this agent (from its roster and role). Only the tool allow-list is passed on today. */
  claudeFlags?: string[];
  /** Extra code folders passed to the manager as `add_dirs` (turned into `--add-dir` on supported runtimes). */
  addDirs?: string[];
  /** Channel project folder (`projectPath`), passed to the manager so seats inside it get `--add-dir` automatically on every start. */
  projectPath?: string;
  devflowUrl?: string;
  /** Text for the restarted agent's first message (the resume notice). */
  firstMessage?: string;
  /** For an agent whose folders live on the desktop: DevFlow's sandbox-view command with `@@SCRIPT@@` where the agent program goes. */
  launchWrapper?: string;
  /** Where the seat's transcript is written when it is not the usual place (inside a view it is the desktop memory share). */
  transcriptDir?: string;
  /** Desktop memory share holding any prior Claude transcript when starting a non-Claude adapter seat on the server. */
  claudeTranscriptDir?: string;
  /** The agent's `.claude` folder as this machine sees it, where DevFlow keeps the unread copy of each delivered message. */
  inboxDir?: string;
  /** The manager posts the agent's closing words as its reply (the agent is told to just answer). */
  managerPosts?: boolean;
  /** false for a seat that cannot use channels (DeepSeek, Claude on an API key): the manager then delivers by typing. */
  channels?: boolean;
  /** Antigravity only (B12b): the native conversation the seat is bound to. The manager starts the seat in exactly this conversation or refuses; it never starts a new one. */
  bindConversation?: string;
  /** Launch variables for the program (DeepSeek: ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and a blank ANTHROPIC_API_KEY). They win over the manager's own secrets loader. */
  env?: Record<string, string>;
}

/** Canonical paths go to the runtime. Manager-side inbox reads use the physical share. */
export function managerFieldsForView(view: LaptopLaunch, runtime?: ManagerStartInput['runtime']) {
  const nativeView = Boolean(view.asAgentUser) || !runtime || runtime === 'claude' || runtime === 'codex';
  const memoryId = view.roots.find(id => id.startsWith('mem-'));
  const mounts = process.env.DEVFLOW_FILES_MOUNTS || path.join(/*turbopackIgnore: true*/ os.homedir(), '.local', 'share', 'devflow-desktop');
  return {
    workDir: nativeView ? view.workingDirectory : view.sharedWorkingDirectory,
    launchWrapper: nativeView ? view.wrap('exec /bin/bash @@SCRIPT@@') : undefined,
    transcriptDir: nativeView && (!runtime || runtime === 'claude') && memoryId ? path.join(/*turbopackIgnore: true*/ mounts, memoryId) : undefined,
    claudeTranscriptDir: memoryId ? path.join(/*turbopackIgnore: true*/ mounts, memoryId) : undefined,
    inboxDir: path.join(/*turbopackIgnore: true*/ view.sharedWorkingDirectory, '.claude'),
  };
}

/** The tool allow-list is the one flag that matters to the command line; everything else DevFlow's flags carry is the wrapper's concern. */
export function allowedToolsFromFlags(flags: string[] | undefined): string | undefined {
  const i = (flags ?? []).indexOf('--allowedTools');
  const value = i >= 0 ? flags![i + 1] : undefined;
  return value ? value.replace(/^"|"$/g, '') : undefined;
}

/** The session to resume: the recorded one when its transcript is in the memory folder, otherwise the newest there, otherwise none (fresh). */
export function pickResumeSession(dir: string, recorded?: string): string | undefined {
  if (recorded && fs.existsSync(path.join(/*turbopackIgnore: true*/ dir, `${recorded}.jsonl`))) return recorded;
  return newestSessionId(dir);
}

/**
 * What a manager spawn resumes. An agent that was never started (no recorded session, no earlier start) begins a FRESH conversation: the newest
 * transcript in its memory folder may belong to an agent of the same name that was deleted, and a per-seat folder outlives its channel, so a
 * new agent used to inherit the deleted one's conversation (Thorne, S3, 12 Nov 2026). An agent that has run before keeps the old rule.
 */
export function sessionToResume(dir: string, recorded: string | undefined, startedBefore: boolean): string | undefined {
  if (!recorded && !startedBefore) return undefined;
  return pickResumeSession(dir, recorded);
}

export function buildSeatStart(input: ManagerStartInput): Record<string, unknown> {
  const params: Record<string, unknown> = {
    id: `roster-${input.channelId.slice(0, 8)}-${input.agentName}-${Date.now()}`,
    agent: input.agentName,
    ...(input.rosterAgentId ? { roster_agent_id: input.rosterAgentId } : {}),
    cwd: input.workDir,
    channel: input.channelName ?? '',
    bypass_permissions: true,
    trust_folder: true,
    ...(input.isolateUser ? { isolate_user: true } : {}),
    ...(input.addDirs?.length ? { add_dirs: input.addDirs } : {}),
    ...(input.projectPath?.trim() ? { project_path: input.projectPath.trim() } : {}),
    bridge: {
      channel_id: input.channelId,
      channel_name: input.channelName,
      name: input.agentName,
      force: true,
      ...(input.devflowUrl ? { devflow_url: input.devflowUrl } : {}),
    },
  };
  if (input.runtime && input.runtime !== 'claude') {
    // An adapter seat (Grok): the manager runs the program and talks to it over a connection. Nothing Claude-specific goes along: no terminal wrapper, no
    // Claude transcript folder, no tool allow-list, no channel server. Its answers are posted by the manager. The role text is the agent folder's own file.
    params.runtime = input.runtime;
    if (input.model) params.model = input.model;
    if (input.effort) params.effort = input.effort;
    if (input.resumeSessionId && input.runtime !== 'antigravity') params.resume = input.resumeSessionId;
    if (input.runtime === 'antigravity' && input.bindConversation) params.bind_conversation = input.bindConversation;   // an Antigravity seat resumes only its bound conversation (B12b), never a Claude session id
    if (input.runtime === 'antigravity' && input.systemPromptFile) params.system_prompt_file = input.systemPromptFile;   // agy takes the role text in its session/new
    if (input.firstMessage) params.first_message = input.firstMessage;
    if (input.inboxDir) params.inbox_dir = input.inboxDir;
    if (input.runtime === 'antigravity' && input.claudeTranscriptDir) params.claude_transcript_dir = input.claudeTranscriptDir;
    // Without the wrapper an isolated adapter seat is launched with no folder shares and a desktop-only working folder, and agent-launch exits 3 (Dixon, 22 Nov 2026).
    if (input.launchWrapper && (input.runtime === 'codex' || input.agentUserView)) params.launch_wrapper = input.launchWrapper;
    params.manager_posts = true;
    return params;
  }
  if (input.model) params.model = input.model;
  if (input.effort) params.effort = input.effort;
  if (input.resumeSessionId) params.resume = input.resumeSessionId;
  if (input.systemPromptFile) params.system_prompt_file = input.systemPromptFile;
  const tools = allowedToolsFromFlags(input.claudeFlags);
  if (tools) params.allowed_tools = tools;
  if (input.firstMessage) params.first_message = input.firstMessage;
  if (input.launchWrapper) params.launch_wrapper = input.launchWrapper;
  if (input.transcriptDir) params.transcript_dir = input.transcriptDir;
  if (input.inboxDir) params.inbox_dir = input.inboxDir;
  if (input.managerPosts) params.manager_posts = true;
  if (input.channels === false) params.channels = false;   // the manager makes typing the delivery route for a seat without channels
  if (input.env && Object.keys(input.env).length) params.env = input.env;
  return params;
}

/** `sessionId` is the Claude session the manager ran the seat with (its own, when the start did not resume one), so the roster records the real one. */
export async function startThroughManager(input: ManagerStartInput, opts: { stateDir?: string; host?: string | null } = {}): Promise<{ ok: boolean; seatId?: string; sessionId?: string; error?: string }> {
  const r = await agentdCall<{ seat?: { seat_id?: string; session_ref?: string } }>('seat.start', buildSeatStart(input), { ...opts, timeoutMs: 60000 });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, seatId: r.result?.seat?.seat_id, sessionId: r.result?.seat?.session_ref };
}

/** Is this seat ready to take a message? An adapter seat (Grok) connects to its program after the manager answers the start, and can stay `starting` for ever when the sign-in fails. */
export function seatReadiness(row: { state?: string; start_problem?: string } | undefined): { ready: boolean; failed: boolean; why?: string } {
  if (!row) return { ready: false, failed: true, why: 'the session manager no longer holds the seat' };
  if (row.state === 'idle' || row.state === 'working' || row.state === 'tool') return { ready: true, failed: false };
  if (row.state === 'ended') return { ready: false, failed: true, why: row.start_problem || 'the seat ended while starting' };
  if (row.start_problem) return { ready: false, failed: true, why: row.start_problem };
  return { ready: false, failed: false };
}

/** What waitForSeatReady says when the time ran out, as opposed to a seat that said why it will not start. */
export const START_TIMED_OUT = /did not reach its prompt in time$|could not be confirmed$/;
/** The seat ended without a reason of its own (seatReadiness above), because the manager or the PC restarted or its folder share was down. */
export const SEAT_WENT_AWAY = /^the seat ended while starting$|^the session manager no longer holds the seat$|its folder cannot be read/;
/** The one refusal of `seat.start` that no later try can change by itself. */
export const RUNTIME_MISSING = /program is not installed here/;

/** Wait (up to `timeoutMs` without progress, or `maxTimeoutMs` overall while loading history) until the started seat is ready or has said why it will not be. Returns null when ready, else a sentence for the caller. */
export async function waitForSeatReady(seatId: string, opts: { host?: string | null; timeoutMs?: number; maxTimeoutMs?: number; stepMs?: number; onReady?: (seat: { codex?: { thread_id?: string }; session_ref?: string | null }) => void } = {}): Promise<string | null> {
  const stallMs = opts.timeoutMs ?? 30_000;
  const hardEnd = Date.now() + Math.max(stallMs, opts.maxTimeoutMs ?? 240_000);
  let stallEnd = Date.now() + stallMs;
  let lastProgressAt = 0;
  for (;;) {
    const r = await agentdCall<{ seats?: Array<{ seat_id: string; state?: string; start_problem?: string; load_progress_at?: number | null; codex?: { thread_id?: string }; session_ref?: string | null }> }>('seat.list', { seat_id: seatId }, { host: opts.host, timeoutMs: 8000 });
    const seat = (r.result?.seats ?? []).find(x => x.seat_id === seatId);
    const status = r.ok ? seatReadiness(seat) : { ready: false, failed: false } as ReturnType<typeof seatReadiness>;
    if (status.ready) { opts.onReady?.(seat!); return null; }
    if (status.failed) return status.why ?? 'the seat did not start';
    const progressAt = typeof seat?.load_progress_at === 'number' ? seat.load_progress_at : 0;
    if (progressAt > lastProgressAt) {
      lastProgressAt = progressAt;
      stallEnd = Math.min(hardEnd, Date.now() + stallMs);
    }
    const now = Date.now();
    // No answer says nothing about the seat: on a busy PC the checks expired while the seat was already working, and it was stopped (SG-1-PSS7M-1002).
    if (!r.ok) stallEnd = Math.min(hardEnd, now + stallMs);
    if (now >= hardEnd && !r.ok) return 'the session manager did not answer, so the start could not be confirmed';
    if (now >= stallEnd || now >= hardEnd) return 'the seat did not reach its prompt in time';
    await new Promise(resolve => setTimeout(resolve, opts.stepMs ?? 1000));
  }
}

interface SeatRow { seat_id: string; agent: string; state: string; home_channel?: string; rec?: { bridge?: { channel_id?: string } }; bridge?: { channel_id?: string } }

/** The seats the manager holds that are not ended. An unreachable manager holds none that matter. */
async function liveSeats(opts: { stateDir?: string; host?: string | null } = {}): Promise<SeatRow[] | null> {
  const r = await agentdCall<{ seats?: SeatRow[] }>('seat.list', { live_only: true }, opts);
  if (!r.ok) return null;
  return (r.result?.seats ?? []).filter(s => s.state !== 'ended');
}

/**
 * Whether `seatId` is live (not ended) in the session manager's `seat.list`.
 * Returns `true` when live, `false` when confirmed ended/absent, or `null` when the manager cannot be reached (fail closed for twin checks).
 */
export async function isManagerSeatAlive(
  seatId: string,
  host?: string,
  runLocation?: 'desktop' | 'server',
): Promise<boolean | null> {
  return createSeatLivenessChecker()(seatId, host, runLocation);
}

/**
 * Returns a liveness checker that caches `seat.list` per host for the lifetime of one wake/check pass,
 * so checking N offline seats in a channel makes at most 1 RPC per host instead of 2*N.
 */
export function createSeatLivenessChecker(): (
  seatId: string,
  host?: string,
  runLocation?: 'desktop' | 'server',
) => Promise<boolean | null> {
  const byHost = new Map<string, Promise<SeatRow[] | null>>();
  const seatsFor = (host: string | null): Promise<SeatRow[] | null> => {
    const key = host ?? '__local__';
    let pending = byHost.get(key);
    if (!pending) {
      pending = liveSeats({ host });
      byHost.set(key, pending);
    }
    return pending;
  };
  return async (seatId, host, runLocation) => {
    const targetHost = host ?? (runLocation === 'server' ? null : defaultHost());
    if (!targetHost && runLocation !== 'server') return null;
    const seats = await seatsFor(targetHost);
    if (seats?.some(s => s.seat_id === seatId)) return true;
    // Cross-host check (22 Nov, 4601547d): a seat may be live on the other host even when the roster record is stale.
    const otherHost = targetHost === null ? defaultHost() : null;
    if (otherHost !== targetHost) {
      const otherSeats = await seatsFor(otherHost);
      if (otherSeats?.some(s => s.seat_id === seatId)) return true;
    }
    // "Gone" is only the seat's own machine's to say. While the PC's manager restarted, the server's "not here" was read as gone and a second session replaced
    // a running one (SG-1-PSS7M-1062).
    return seats === null ? null : false;
  };
}

/**
 * Stop one manager seat and wait until the manager says it has ended. Ending a seat ends it whether or not a terminal is attached.
 * Returns an error sentence when the manager does not confirm, so nothing else is started on top of a seat that may still be running.
 */
/**
 * Stop the turn a manager-owned seat is working on: one Escape through the manager (about 0.4 s), then C-u to clear the prompt that Escape puts
 * back in the input box. Never a second Escape: two on an empty input open Claude Code's rewind menu. Returns null when it was sent, or the
 * plain reason it was not (group D, the busy gate before an interrupt).
 */
export async function interruptManagerSeat(seatId: string, opts: { stateDir?: string; host?: string | null; clearDelayMs?: number } = {}): Promise<string | null> {
  const esc = await agentdCall<{ sent?: boolean }>('seat.interrupt', { seat_id: seatId }, opts);
  if (!esc.ok) return esc.error || 'The session manager could not interrupt the agent.';
  if (esc.result?.sent === false) return 'The session manager could not reach the agent\'s terminal.';
  await new Promise(resolve => setTimeout(resolve, opts.clearDelayMs ?? 1500));   // let Claude put the interrupted prompt back first
  const screen = await agentdCall<{ screen?: string }>('seat.screen', { seat_id: seatId, lines: 0 }, opts);
  if (!screen.ok || inputHasText(screen.result?.screen ?? '')) await agentdCall('seat.keys', { seat_id: seatId, keys: ['C-u'] }, opts);   // clear it only if there is text, as for a tmux seat
  return null;
}

export async function stopManagerSeat(seatId: string, opts: { stateDir?: string; host?: string | null; waitMs?: number; onlyIfIdle?: boolean; onlyIfStarting?: boolean; timeoutMs?: number } = {}): Promise<string | null> {
  // `onlyIfIdle` is a sleep (H14 / SG-1-PSS7M-0320): the manager checks the seat is at rest, compacts right before sleep, and refuses with "busy: ..." if it is not, so a message
  // that arrived after DevFlow's own check is never cut off. The seat's leave then says it was a sleep (reason "sleep").
  const callOpts = opts.onlyIfIdle ? { ...opts, timeoutMs: opts.timeoutMs ?? 90_000 } : opts;
  // `onlyIfStarting` cleans up a start that failed: the manager refuses with "ready: ..." when the seat did reach its prompt after all.
  const stopped = await agentdCall('seat.stop', { seat_id: seatId, ...(opts.onlyIfIdle ? { only_if_idle: true } : {}), ...(opts.onlyIfStarting ? { only_if_starting: true } : {}) }, callOpts);
  if (!stopped.ok && !/no such seat|unknown seat|not found/i.test(stopped.error || '')) return stopped.error || 'The session manager could not stop the agent.';
  const deadline = Date.now() + (opts.waitMs ?? 10000);
  for (;;) {
    const seats = await liveSeats(opts);
    if (seats === null) return 'The session manager did not answer, so I cannot confirm the agent has stopped.';
    if (!seats.some(s => s.seat_id === seatId)) return null;
    if (Date.now() > deadline) return 'The session manager still shows this agent running after the stop, so nothing else was started on top of it.';
    await new Promise(r => setTimeout(r, 300));
  }
}

/**
 * Before a wrapper starts an agent, make sure no manager seat holds it: the one the roster remembers, and any live seat of the same name in
 * the same channel. Two copies of one agent on one session is the worst failure of a switch back. Returns a sentence when it cannot be cleared.
 */
export async function clearManagerSeats(agent: { name: string; managerSeatId?: string }, channelId: string, opts: { stateDir?: string; host?: string | null; waitMs?: number } = {}): Promise<string | null> {
  const seats = await liveSeats(opts);
  if (seats === null) return agent.managerSeatId ? 'The session manager did not answer, so I cannot confirm the agent has stopped.' : null;   // no manager here: nothing holds it
  const mine = seats.filter(s => s.seat_id === agent.managerSeatId || (s.agent.toLowerCase() === agent.name.toLowerCase() && (s.rec?.bridge?.channel_id ?? s.bridge?.channel_id) === channelId));
  for (const seat of mine) {
    const problem = await stopManagerSeat(seat.seat_id, opts);
    if (problem) return problem;
  }
  return null;
}
