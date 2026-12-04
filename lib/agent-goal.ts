/**
 * Set, clear or show Claude Code's /goal on a running agent (11 Nov 2026).
 *
 * `/goal <condition>` (Claude Code 2.1.139 and later) makes Claude keep working until a separate check says the condition is met. Claude Code
 * takes it only when it is TYPED into the agent's own terminal, in a trusted folder, with hooks switched on. It refuses a /goal that arrives
 * in a chat message. So this types it, the way a person at the terminal would, and reads the answer back.
 *
 *   Manager seat (runtime 'manager')  -> the session manager's seat.goal, which types it and reads the seat's transcript back.
 *   Wrapper seat (a tmux session)     -> typed into tmux here (through the agent's own machine), read back from the pane.
 *
 * Who may call it is decided here, in goalCallerRefusal: a signed-in person in the DevFlow screen, or Riley Voice acting on the owner's word.
 * An agent, including one setting its own goal, is refused. That is what Claude Code's own relay guard exists to stop.
 *
 * Verified on Claude Code 2.1.322 (see plans/agent-goal-20261111/REPORT.md): a set shows "Goal set: <condition>" and "◎ /goal active";
 * a clear shows "Goal cleared: <condition>" or "No goal set"; a bare /goal opens a panel ("Goal active ... Goal: <condition>" or
 * "No goal set") that stays open until Escape.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import os from 'os';
import type { AgentRosterEntry, CollabChannelsData, CollabTask, CollabTasksData } from '@/lib/types';
import { composerVisible } from '@/lib/tui-input';

const execFileAsync = promisify(execFile);

export const GOAL_MAX_CHARS = 1000;
export const GOAL_CLEAR_WORDS = ['clear', 'stop', 'off', 'reset', 'none', 'cancel'];
export const GOAL_MAX_WAIT_S = 120;
const GOAL_DEFAULT_WAIT_S = 60;
const READBACK_MS = 20_000;

export type GoalOp = 'set' | 'clear' | 'show';

/** Who is calling: a person signed in to the DevFlow screen, or an API token (named, with the name of whoever made it). */
export type GoalCaller = { kind: 'session' } | { kind: 'token'; tokenName: string; createdBy: string } | { kind: 'drive'; by: string };

/** The one token that is Riley Voice: made by its own provisioning, never by an agent. */
export const VOICE_TOKEN = { tokenName: 'Riley Voice Companion', createdBy: 'Riley Voice provisioning' } as const;

/**
 * The two names that make a token "Riley Voice" in goalCallerRefusal. A token's `createdBy` is the NAME of the token that created it, and names are
 * free text, so over the API any caller could make a token called "Riley Voice provisioning", use it to make "Riley Voice Companion", and pass the
 * caller check. POST /api/tokens and PATCH /api/tokens/[id] therefore refuse both names; only scripts/provision-riley-voice-token.ts (which calls
 * createToken directly) can make them.
 */
/** The session manager's own token (scripts/provision-agentd-token.ts). The claude-auth route lets this name, with write scope, ask for the API-key fallback (failover, task 958c432b),
 *  so the name is reserved the same way: names are free text, and only the provisioning script, which calls createToken directly, may make it. */
export const AGENTD_TOKEN_NAME = 'agentd session manager';

export function isReservedTokenName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const n = name.trim().toLowerCase();
  return n === VOICE_TOKEN.tokenName.toLowerCase() || n === VOICE_TOKEN.createdBy.toLowerCase() || n === AGENTD_TOKEN_NAME.toLowerCase();
}

const CODES: Record<number, string> = { 400: 'INVALID_FIELD', 403: 'AUTH_INSUFFICIENT', 404: 'NOT_FOUND', 409: 'CONFLICT' };
const bad = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode, code: CODES[statusCode] ?? 'INVALID_FIELD' });

/** Why this caller may not set a goal, or null when it may. */
export function goalCallerRefusal(caller: GoalCaller | null | undefined): string | null {
  if (caller?.kind === 'session') return null;
  if (caller?.kind === 'drive') return null;      // built only by lib/sprint-drive.ts, after a person or Riley Voice switched drive mode on; never from a request
  if (caller?.kind === 'token' && caller.tokenName === VOICE_TOKEN.tokenName && caller.createdBy === VOICE_TOKEN.createdBy) return null;
  return 'Only a person at the DevFlow screen, or Riley Voice on the owner\'s word, can set an agent\'s goal. An agent cannot set a goal, and cannot set its own: Claude Code blocks a /goal that is not typed by its user.';
}

// ------------------------------------------------------------------------------------------------ the request

export interface GoalRequest {
  channelId?: string;
  channelName?: string;
  agentName: string;
  op: GoalOp;
  condition?: string;
  waitSeconds: number;
  /** "idle" (set only): a busy manager seat is not waited for. The goal is queued and typed on the seat's next idle event, with no polling. */
  when?: 'now' | 'idle';
  /** Set only: the plain warning when the goal depended on someone else and the 'Blocked on:' escape was added (guardCondition). */
  guardWarning?: string;
}

export function parseGoalRequest(body: Record<string, unknown>): GoalRequest {
  const op = body.op;
  if (op !== 'set' && op !== 'clear' && op !== 'show') throw bad('op is set, clear or show');
  const agentName = typeof body.agentName === 'string' ? body.agentName.trim() : '';
  if (!agentName) throw bad('agentName is required');
  const channelId = typeof body.channelId === 'string' && body.channelId.trim() ? body.channelId.trim() : undefined;
  const channelName = typeof body.channelName === 'string' && body.channelName.trim() ? body.channelName.trim() : undefined;
  if (!channelId && !channelName) throw bad('channelId or channelName is required');
  let waitSeconds = GOAL_DEFAULT_WAIT_S;
  if (body.waitSeconds !== undefined) {
    if (typeof body.waitSeconds !== 'number' || !Number.isFinite(body.waitSeconds) || body.waitSeconds < 0 || body.waitSeconds > GOAL_MAX_WAIT_S) {
      throw bad(`waitSeconds is a number from 0 to ${GOAL_MAX_WAIT_S}`);
    }
    waitSeconds = Math.floor(body.waitSeconds);
  }
  let when: 'now' | 'idle' | undefined;
  if (body.when !== undefined) {
    if (body.when !== 'now' && body.when !== 'idle') throw bad('when is now or idle');
    if (body.when === 'idle' && op !== 'set') throw bad('when idle is only for setting a goal');
    when = body.when;
  }
  let condition: string | undefined;
  let guardWarning: string | undefined;
  if (op === 'set') {
    const g = guardCondition(checkCondition(body.condition));
    condition = g.condition;
    if (g.warning) guardWarning = g.warning;
  }
  else if (body.condition !== undefined && body.condition !== null && body.condition !== '') throw bad('condition is only for op set');
  return { channelId, channelName, agentName, op, condition, waitSeconds, ...(when ? { when } : {}), ...(guardWarning ? { guardWarning } : {}) };
}

/** The condition to type. One line only: a newline would send the command early. */
export function checkCondition(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw bad('a goal needs a condition');
  const cond = value.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(cond)) throw bad('a goal is one line: it cannot hold a newline or a control character');
  if (cond.endsWith(';')) throw bad('a goal cannot end with a semicolon (the terminal would read it as the end of the command)');
  if (cond.length > GOAL_MAX_CHARS) throw bad(`a goal is at most ${GOAL_MAX_CHARS} characters (this one is ${cond.length})`);
  if (GOAL_CLEAR_WORDS.includes(cond.toLowerCase())) throw bad(`"${cond}" would clear the goal: use op clear, or word the goal differently`);
  return cond;
}

// ------------------------------------------------------------------------------------------------ the set-time guard (14 Nov 2026)
// A goal the agent cannot finish ALONE makes Claude's Stop hook say "not met" for ever, and the agent can only write empty turns until Claude's cap
// (13 Nov: three answers to the owner were lost in the loop. KB: platform/goal-stop-hook-loop-postmortem.md).
// This is the first guard only: a goal can look finishable and still wait on someone, so the session manager also clears a goal that loops.
// The same patterns live in scripts/agentd/goal.py (guard_condition). Both are tested against scripts/agentd/fixtures/goal-guard-cases.json.
export const BLOCKED_ESCAPE = ", or what is still waiting on someone else is written as a 'Blocked on:' line in its task";
const ESCAPE_PRESENT = /\bblocked[\s-]+on\b/i;
const DEPENDS_ON_OTHERS: Array<[string, RegExp]> = [
  ['has confirmed', /\b(?:has|have|had)\s+confirmed\b|\bconfirmed\s+(?:by|that|it\s+has|they\s+have)\b|\bconfirmation\s+(?:from|by)\b/i],
  ['approved', /\bapproved\b|\bapproval\s+(?:from|by)\b|\bsigned[\s-]*off\b|\bsign[\s-]*off\b/i],
  ['replied', /\b(?:replied|replies|responded|responds|acknowledged)\b|\b(?:reply|response)\s+from\b/i],
  ['agreed or accepted', /\b(?:has|have)\s+(?:agreed|accepted|said|told)\b|\b(?:accepted|agreed)\s+by\b/i],
  ['has what it needs', /\bhas\s+what\s+(?:it|he|she)\s+needs\b|\bhave\s+what\s+they\s+need\b/i],
  ['happy or satisfied', /\b(?:is|are)\s+(?:happy|satisfied|content)\s+with\b/i],
  ['go-ahead', /\bgives?\s+(?:the\s+)?(?:go-ahead|green\s+light)\b/i],
  ['waiting for', /\b(?:waiting|waits?)\s+(?:for|on)\b|\bawaiting\b/i],
  ['another team', /\b(?:another|other|their|the\s+client's|the\s+customer's)\s+(?:team|channel|agent)s?\b/i],
];

export interface GoalGuard { condition: string; warning: string | null; added: boolean; dependsOn: string[] }

/** A goal that depends on another party (their confirmation, approval, reply, ...) and has no 'Blocked on' escape gets the standard escape appended, so the agent can finish alone by writing what it waits for as a 'Blocked on:' line. */
export function guardCondition(cond: string): GoalGuard {
  const found = DEPENDS_ON_OTHERS.filter(([, rx]) => rx.test(cond)).map(([label]) => label);
  const escaped = ESCAPE_PRESENT.test(cond);
  if (found.length === 0 || escaped) return { condition: cond, warning: null, added: false, dependsOn: escaped ? found : [] };
  const out = cond.replace(/[ .,]+$/, '') + BLOCKED_ESCAPE;
  const why = `This goal depends on someone else (${found.slice(0, 3).join(', ')}). An agent cannot finish a goal that needs another party, so it would loop with nothing to do.`;
  if (out.length > GOAL_MAX_CHARS) {
    return { condition: cond, warning: `${why} The standard 'Blocked on:' clause did not fit in ${GOAL_MAX_CHARS} characters, so the goal was NOT changed. Shorten it and set it again.`, added: false, dependsOn: found };
  }
  return { condition: out, warning: `${why} I added: "or what is still waiting on someone else is written as a 'Blocked on:' line in its task".`, added: true, dependsOn: found };
}

export function goalCommand(op: GoalOp, condition?: string): string {
  return op === 'set' ? `/goal ${condition}` : op === 'clear' ? '/goal clear' : '/goal';
}

// ------------------------------------------------------------------------------------------------ the answer

export interface GoalResult {
  ok: boolean;
  op: GoalOp;
  agent: string;
  channel: string;
  /** Whether a goal is active after this call (a clear and a failed set leave it as the readback says). */
  active: boolean;
  condition: string | null;
  /** What Claude Code itself said, as read back. */
  readback: string;
  /** Why Claude Code refused, when it did (not trusted, hooks switched off, ...). */
  refused?: string;
  /** Plain-English caution: the agent's open tasks mostly wait on others. */
  warning?: string;
  /** The seat was busy and the goal waits in the manager to be typed when the seat is next idle (when: "idle"). */
  queued?: boolean;
}

export interface GoalFacts { trusted: boolean | null; hooks_blocked: boolean | null; why?: string }

/** Claude's own words for a refusal (2.1.322), mapped to a short reason. */
const REFUSALS: Array<[string, RegExp]> = [
  ['not trusted', /\/goal is only available in trusted workspaces/],
  ['hooks are switched off', /\/goal can't run while hooks are restricted/],
  ['settings not read yet', /\/goal can't run yet/],
  ['relayed', /This message was relayed from/],
];
const norm = (s: string) => s.replace(/\s+/g, ' ').trim();

export interface PaneRead {
  state: 'confirmed' | 'refused' | 'waiting';
  active: boolean;
  condition: string | null;
  readback: string;
  refused?: string;
}

/**
 * Claude's own screen wraps a long line itself and indents the rest by two spaces, and tmux's -J does not join those (they are not terminal
 * wraps). So a long command or condition is spread over several lines. This joins following lines while the joined text is still the start of `whole`.
 * Returns the index of the last line used and the joined (normalised) text, or null when `first` is not the start of `whole`.
 */
function joinWrapped(lines: string[], at: number, first: string, whole: string): { end: number; text: string } | null {
  if (!whole.startsWith(first)) return null;
  let text = first;
  let end = at;
  while (text.length < whole.length && end + 1 < lines.length) {
    const next = norm(lines[end + 1]);
    if (!next) break;
    const candidate = norm(`${text} ${next}`);
    if (!whole.startsWith(candidate)) break;
    text = candidate;
    end += 1;
  }
  return { end, text };
}

/** The part of the pane that is the answer to OUR command: from the last line where the command was typed. Null when it is not on screen. */
export function afterCommand(pane: string, command: string): string | null {
  const lines = pane.split('\n');
  const want = norm(`❯ ${command}`);
  for (let i = lines.length - 1; i >= 0; i--) {
    const first = norm(lines[i]);
    if (!first.startsWith('❯')) continue;
    const joined = joinWrapped(lines, i, first, want);
    if (joined && joined.text === want) return lines.slice(joined.end + 1).join('\n');
  }
  return null;
}

/**
 * The /goal panel (a bare /goal). It replaces the prompt, so the typed command is not shown above it and cannot anchor the read. The panel
 * is the part of the pane ending at its "Esc to dismiss" line, and starts at its heading:
 *   "◎ Goal active / running 5s ... / Goal: <condition>"       a goal is running
 *   "Goal / No goal set"                                        none was ever set in this session
 *   "✔ Goal achieved / 5s · 1 turn ... / Goal: <condition>"    the last goal was met (nothing is running)
 * An older "No goal set" in the history is not part of the panel. A heading we do not know is reported as it is, as not active.
 */
const PANEL_HEADING = /^(?:[◎✔✘◯]\s+)?Goal(?: (active|achieved|paused|not yet met.*|could not be achieved))?$/;
function readGoalPanel(pane: string): PaneRead {
  const lines = pane.split('\n').map(l => l.trim());
  const waiting: PaneRead = { state: 'waiting', active: false, condition: null, readback: '' };
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].includes('Esc to dismiss')) { end = i; break; }
  if (end < 0) return waiting;
  let start = -1;
  for (let i = end; i >= 0; i--) if (PANEL_HEADING.test(lines[i])) { start = i; break; }
  if (start < 0) return waiting;
  const panel = lines.slice(start, end + 1);
  const heading = PANEL_HEADING.exec(panel[0])!;
  const goalLine = panel.find(l => l.startsWith('Goal: '))?.slice('Goal: '.length).trim();
  if (heading[1] === 'active') return goalLine ? { state: 'confirmed', active: true, condition: goalLine, readback: `Goal active: ${goalLine}` } : waiting;
  if (heading[1]) return { state: 'confirmed', active: false, condition: null, readback: `${panel[0].replace(/^[◎✔✘◯]\s+/, '')}${goalLine ? `: ${goalLine}` : ''}` };
  if (panel.includes('No goal set')) return { state: 'confirmed', active: false, condition: null, readback: 'No goal set' };
  return waiting;
}

/** Read the pane after the command was typed. Pure: the tests feed it panes. */
export function readGoalPane(op: GoalOp, pane: string, command: string, condition?: string): PaneRead {
  if (op === 'show') return readGoalPanel(pane);
  const region = afterCommand(pane, command);
  if (region === null) return { state: 'waiting', active: false, condition: null, readback: '' };
  const text = region.split('\n').map(l => l.replace(/^\s*⎿\s*/, '').trim());
  for (const [why, re] of REFUSALS) {
    const line = text.find(l => re.test(l));
    if (line) return { state: 'refused', active: false, condition: null, readback: line, refused: why };
  }
  if (op === 'set') {
    const at = text.findIndex(l => l.startsWith('Goal set:'));
    if (at >= 0) {
      const first = norm(text[at].slice('Goal set:'.length));
      // A long condition is wrapped on the screen: join the continuation lines (see joinWrapped).
      const joined = condition ? joinWrapped(text, at, first, norm(condition)) : { end: at, text: first };
      if (joined && (!condition || joined.text === norm(condition))) {
        return { state: 'confirmed', active: true, condition: joined.text, readback: `Goal set: ${joined.text}` };
      }
    }
    const tooLong = text.find(l => l.startsWith('Goal condition is limited'));
    if (tooLong) return { state: 'refused', active: false, condition: null, readback: tooLong, refused: 'too long' };
  } else {
    const line = text.find(l => l.startsWith('Goal cleared:') || l.startsWith('No goal set'));
    if (line) return { state: 'confirmed', active: false, condition: null, readback: line };
  }
  return { state: 'waiting', active: false, condition: null, readback: '' };
}

/** True when Claude is mid-turn: its footer says "esc to interrupt". An empty prompt alone does not mean idle. */
export function paneBusy(pane: string): boolean {
  return pane.split('\n').slice(-8).some(l => /esc to interrupt/.test(l));
}

/** True when the prompt is shown, holds no typed text and no turn is running. The grey suggestion in an empty prompt is not text. */
export function paneIdle(pane: string): boolean {
  if (!composerVisible(pane) || paneBusy(pane)) return false;
  const prompts = pane.split('\n').filter(l => /^❯/.test(l));
  const rest = prompts[prompts.length - 1].replace(/^❯/, '').trim();
  return rest === '' || rest.startsWith('Try "');
}

// ------------------------------------------------------------------------------------------------ typing into a wrapper seat

export interface WrapperGoalDeps {
  /** The pane with some history, wrapped lines joined. */
  capture(): Promise<string>;
  type(text: string): Promise<void>;
  press(key: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** What Claude needs before it takes /goal, from the machine the agent runs on. Unknown fields are null. */
  facts(): Promise<GoalFacts>;
}

export type WrapperOutcome = Omit<GoalResult, 'agent' | 'channel' | 'warning'>;

export async function runWrapperGoal(deps: WrapperGoalDeps, req: { op: GoalOp; condition?: string; waitSeconds: number }): Promise<WrapperOutcome> {
  const { op } = req;
  const command = goalCommand(op, req.condition);
  const outcome = (o: Partial<WrapperOutcome> & { readback: string }): WrapperOutcome =>
    ({ ok: false, op, active: false, condition: null, ...o });

  // 1. Facts first, so nothing is typed that Claude Code will refuse.
  const facts = await deps.facts().catch((): GoalFacts => ({ trusted: null, hooks_blocked: null }));
  if (facts.trusted === false || facts.hooks_blocked === true) {
    throw bad(`/goal cannot run: ${facts.why || 'the agent\'s folder is not trusted, or hooks are switched off'}`, 409);
  }

  // 2. Wait for an idle seat: prompt shown and empty, no turn running. Bounded; it never types into a busy prompt.
  const deadline = deps.now() + req.waitSeconds * 1000;
  for (;;) {
    if (paneIdle(await deps.capture())) break;
    if (deps.now() >= deadline) throw bad('The agent is busy (working, or it has unsent text in its prompt). Set the goal when it is idle.', 409);
    await deps.sleep(1000);
  }

  // 3. Type it and press Enter, as a person would (text and Enter together would be taken as a paste).
  await deps.type(command);
  await deps.sleep(700);
  await deps.press('Enter');

  // 4. Read the answer back.
  const end = deps.now() + READBACK_MS;
  let last: PaneRead = { state: 'waiting', active: false, condition: null, readback: '' };
  while (deps.now() < end) {
    await deps.sleep(700);
    last = readGoalPane(op, await deps.capture(), command, req.condition);
    if (last.state !== 'waiting') break;
  }
  if (op === 'show') {                                   // the panel stays open and takes the next keys: close it
    await deps.press('Escape');
    await deps.sleep(300);
  }
  if (last.state === 'confirmed') return outcome({ ok: true, active: last.active, condition: last.condition, readback: last.readback });
  if (last.state === 'refused') return outcome({ ok: false, readback: last.readback, refused: last.refused });
  return outcome({ ok: false, readback: 'Claude Code did not confirm the command within 20 seconds' });
}

// ------------------------------------------------------------------------------------------------ the warning

const WAITING_ON_OTHERS = /\b(waiting (on|for)|blocked (on|by)|awaiting|depends on|needs? [^.]{0,40} from)\b/i;

/**
 * A caution when most of the agent's open tasks sit waiting on somebody else: a goal makes the agent keep going, and an agent that is only
 * waiting has nothing useful to do. Heuristic on purpose: the board has no "blocked" field, so this reads the words in each open task's
 * title and progress notes ("waiting on", "blocked by", "awaiting", "depends on"). It only ever warns, never refuses. Null when unsure.
 */
export function goalWarning(agent: Pick<AgentRosterEntry, 'name' | 'participantId'>, tasks: CollabTask[]): string | null {
  const open = tasks.filter(t => t.assigneeId === agent.participantId && (t.status === 'todo' || t.status === 'in_progress'));
  if (open.length === 0) return null;
  const waiting = open.filter(t => WAITING_ON_OTHERS.test(`${t.title}\n${t.notes ?? ''}`));
  if (waiting.length * 2 < open.length) return null;
  return `${agent.name}'s open tasks mostly wait on others (${waiting.length} of ${open.length}), so this goal could keep ${agent.name} busy with nothing to do.`;
}

// ------------------------------------------------------------------------------------------------ the whole operation

export interface GoalDeps {
  readChannels(): Promise<CollabChannelsData | null>;
  readTasks(): Promise<CollabTasksData | null>;
  /** The session manager's seat.goal for a manager seat (host: the desktop's host id, or null for this machine's manager). */
  seatGoal(host: string | null, params: Record<string, unknown>, timeoutMs: number): Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>;
  wrapper(agent: AgentRosterEntry): WrapperGoalDeps;
  log(level: 'info' | 'medium', message: string, data: Record<string, unknown>): void;
}

export function findAgent(data: CollabChannelsData | null, req: Pick<GoalRequest, 'channelId' | 'channelName' | 'agentName'>): { agent: AgentRosterEntry; channelName: string } {
  const channels = (data?.channels ?? []).filter(c => (req.channelId ? c.id === req.channelId : c.name?.toLowerCase() === req.channelName!.toLowerCase()));
  if (channels.length === 0) throw bad(`No channel ${req.channelId ? `with id ${req.channelId}` : `called "${req.channelName}"`}`, 404);
  if (channels.length > 1) throw bad(`More than one channel is called "${req.channelName}": use channelId`, 409);
  const channel = channels[0];
  const agent = (channel.roster?.agents ?? []).find(a => a.name.toLowerCase() === req.agentName.toLowerCase());
  if (!agent) throw bad(`No agent called "${req.agentName}" in ${channel.name}`, 404);
  return { agent, channelName: channel.name ?? channel.id };
}

export interface PreparedDriveDispatch {
  seatId: string;
  participantId: string;
  host: string | null;
  operation: { operation_id: string; actions: Array<{ action_id: string; sprint_id: string; participant_id: string; since: string }> };
  revalidate(): Promise<boolean>;
}

export async function setAgentGoal(
  caller: GoalCaller | null | undefined, body: Record<string, unknown>, deps: GoalDeps, drive?: PreparedDriveDispatch,
): Promise<GoalResult> {
  const refusal = goalCallerRefusal(caller);
  if (refusal) throw bad(refusal, 403);
  const req = parseGoalRequest(body);
  const { agent, channelName } = findAgent(await deps.readChannels(), req);

  const type = agent.agentType ?? 'claude';
  if (type !== 'claude') throw bad(`${agent.name} runs ${type}, and /goal is a Claude Code command. Only Claude agents can be given a goal.`, 400);
  if (agent.status !== 'running' && agent.status !== 'away') throw bad(`${agent.name} is not running (it is ${agent.status}). Start it first.`, 409);
  if (agent.spawnMode === 'powershell') throw bad(`${agent.name} runs as a one-shot PowerShell session with no terminal to type into.`, 409);

  const manager = agent.runtime === 'manager' && !!agent.managerSeatId;
  if (drive && (caller?.kind !== 'drive' || req.op !== 'set' || !manager
    || agent.managerSeatId !== drive.seatId || agent.participantId !== drive.participantId
    || (agent.managerHost ?? null) !== drive.host)) throw bad('The prepared Drive operation no longer owns this seat.', 409);
  if (!manager && !agent.tmuxSessionName) throw bad(`${agent.name} has no terminal session recorded. Restart it, then try again.`, 409);

  let outcome: WrapperOutcome;
  if (manager) {
    const params: Record<string, unknown> = { seat_id: agent.managerSeatId, op: req.op, wait_s: req.waitSeconds };
    if (req.condition) params.condition = req.condition;
    if (req.when === 'idle') params.when = 'idle';
    if (drive) {
      const native = await deps.seatGoal(drive.host, { seat_id: drive.seatId, op: 'show', wait_s: 0 }, 15000);
      if (!native.ok || native.result?.drive_receipts_version !== 1) {
        throw bad('This manager has not advertised exact Drive operation receipts. The prepared operation is still pending.', 409);
      }
      if (!await drive.revalidate()) throw bad('The Drive operation stopped being eligible before dispatch.', 409);
      params.drive_operation = drive.operation;
    }
    const r = await deps.seatGoal(agent.managerHost ?? null, params, (req.waitSeconds + 40) * 1000);
    if (!r.ok) throw bad(r.error || 'The session manager did not take the goal command.', 409);
    const x = r.result ?? {};
    outcome = {
      ok: x.ok === true, op: req.op, active: x.active === true,
      condition: typeof x.condition === 'string' ? x.condition : null,
      readback: typeof x.readback === 'string' ? x.readback : '',
      ...(typeof x.refused === 'string' ? { refused: x.refused } : {}),
      ...(x.queued === true ? { queued: true } : {}),
      // A goal still waiting for an idle seat, and one a new set replaced: the voice says "queued, not yet set" and "replaced", never "no goal" (18 Nov 2026).
      ...(typeof x.pending === 'string' ? { pending: x.pending } : {}),
      ...(typeof x.replaced === 'string' ? { replaced: x.replaced } : {}),
    } as WrapperOutcome & { queued?: boolean; pending?: string; replaced?: string };
  } else {
    outcome = await runWrapperGoal(deps.wrapper(agent), req);
  }

  let warning: string | undefined;
  if (req.op === 'set' && (outcome.ok || (outcome as { queued?: boolean }).queued)) {
    const w = goalWarning(agent, (await deps.readTasks().catch(() => null))?.tasks ?? []);
    warning = [req.guardWarning, w].filter(Boolean).join(' ') || undefined;
  }
  const who = caller?.kind === 'session' ? 'a person at the DevFlow screen' : caller?.kind === 'drive' ? `drive mode (${caller.by})` : (caller as { tokenName: string }).tokenName;
  deps.log(outcome.ok ? 'info' : 'medium', `Goal ${req.op} on ${agent.name} ${outcome.ok ? 'confirmed' : 'not confirmed'} (by ${who})`, {
    event: 'agent-goal', op: req.op, agentName: agent.name, channel: channelName, caller: who, ok: outcome.ok, active: outcome.active,
    condition: req.condition?.slice(0, 200), refused: outcome.refused, via: manager ? 'manager' : 'tmux',
  });
  return { ...outcome, agent: agent.name, channel: channelName, ...(warning ? { warning } : {}) };
}

// ------------------------------------------------------------------------------------------------ the real dependencies

/** What Claude needs before /goal, for an agent whose process runs on `host` (null: this machine). Unknown when it cannot be read. */
async function realFacts(host: string | null, dir: string): Promise<GoalFacts> {
  const unknown: GoalFacts = { trusted: null, hooks_blocked: null };
  try {
    if (host) {
      const { hostCall } = await import('@/lib/host-executor');
      return await hostCall<GoalFacts>(host, 'claude-goal-facts', { dir }, 10_000);
    }
    const script = path.join(/*turbopackIgnore: true*/ process.env.DEVFLOW_HOME || path.join(/*turbopackIgnore: true*/ os.homedir(), 'DevFlow'), 'scripts', 'agentd', 'goal.py');
    const { stdout } = await execFileAsync('python3', [script, 'facts', dir], { timeout: 10_000 });
    return JSON.parse(stdout) as GoalFacts;
  } catch {
    return unknown;                       // an old host service, or no file here: Claude's own refusal then decides
  }
}

export function realWrapperDeps(agent: AgentRosterEntry): WrapperGoalDeps {
  const session = agent.tmuxSessionName!;
  const target = `=${session}:`;
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  const tmux = async (args: string[]) => (await import('@/lib/host-executor')).tmuxRun(args);
  return {
    capture: async () => (await tmux(['capture-pane', '-p', '-J', '-t', target, '-S', '-80'])).stdout,
    type: async (text) => { await tmux(['send-keys', '-t', target, '-l', text]); },
    press: async (key) => { await tmux(['send-keys', '-t', target, key]); },
    sleep,
    now: () => Date.now(),
    facts: async () => {
      const { hostFor, filesHostFor } = await import('@/lib/host-executor');
      const runsHere = hostFor(agent);
      if (runsHere !== filesHostFor(agent)) return { trusted: null, hooks_blocked: null };   // process and folders on different machines: cannot tell
      return realFacts(runsHere, agent.effectiveWorkingDirectory || agent.workingDirectory);
    },
  };
}

export async function realGoalDeps(): Promise<GoalDeps> {
  const [{ readJsonFile }, { DataPaths }, { agentdCall }, { logEvent }] = await Promise.all([
    import('@/lib/data-io'), import('@/lib/data-paths'), import('@/lib/agentd-client'), import('@/lib/log-writer'),
  ]);
  return {
    readChannels: () => readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [] } as unknown as CollabChannelsData),
    readTasks: () => readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], lastUpdated: '' }),
    seatGoal: (host, params, timeoutMs) => agentdCall('seat.goal', params, { host, timeoutMs }),
    wrapper: realWrapperDeps,
    log: (level, message, data) => { void logEvent('agent', level, message, data).catch(() => {}); },
  };
}
