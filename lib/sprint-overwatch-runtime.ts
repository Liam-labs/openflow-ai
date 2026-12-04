/**
 * Sprint overwatch, the live part: hook, board reads, log, quiet notes and "acted on" tracking.
 *
 * The rules, thresholds and wording are an agent's pure modules (sprint-overwatch-config.ts, sprint-overwatch-score.ts). This file does the I/O around them.
 * Design: the main project/Team/an agent/plans/sprint-overwatch/Design.md.
 *
 *   trigger   a message was posted (scheduleOverwatch, called next to scheduleSkillScoring) or the board changed (noteBoardEvent). Nothing polls.
 *   modes     off (nothing happens), shadow (score, apply every rule, write the log, send nothing), on (the same, and send the quiet note).
 *   safety    never throws into a post, never waits inside the channels lock. A note is a hidden targeted message from DevFlow to one agent.
 *             Any failure means: log it, send nothing. The board is written only by the writer step below, only when the project's autoWrite
 *             is on, and only after the text that went to Jev passed lib/sprint-overwatch-redact.ts.
 *   writer    after the two scorers, lib/sprint-overwatch-writer.ts decides a Backlog draft, a progress line or nothing (shadow: the decision is
 *             only logged, as `auto` on the same log line). lib/sprint-overwatch-board.ts applies it under the tasks lock, deciding again from the
 *             board as it is then. Every applied change is stored in auto-writes.jsonl for Undo. Untouched drafts are cancelled from a board event.
 *   state     cooldowns and the per-person limit live in memory on globalThis (Next loads this module once per bundle) and are rebuilt from the log at start,
 *             so a restart does not repeat a note.
 *   log       .AppData/sprint-overwatch/decisions.jsonl, written through lib/sprint-overwatch-store.ts. One line per scored message, never the message text.
 *             A later `{"event":"acted"}` line says the note was followed by what it asked for (feature: a sprint created in the channel within 24 h;
 *             delivery: the task's status changed, or it gained a how-it-works note, within 30 minutes), decided from board events. No line by the end of the window means no.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { appPath } from '@/lib/app-paths';
import { DataPaths } from '@/lib/data-paths';
import { readJsonFile, withFileLock, writeJsonFile } from '@/lib/data-io';
import {
  appendActed, appendAutoWrite as storeAppendAutoWrite, appendEvent as storeAppendEvent, appendLog as storeAppendLog, appendSuggestion as storeAppendSuggestion,
  appendKnowledgeCandidate, appendSelfGate, readSelfGateTail as storeReadSelfGateTail, appendUndone as storeAppendUndone, readAutoWrites as storeReadAutoWrites, readLog as storeReadLog,
  type ActedEvent, type AutoWriteView, type StoredAutoWrite, type SuggestionEvent, type UndoneEvent,
} from '@/lib/sprint-overwatch-store';
import { decideAndApply, sweepStale, undoWrite, boardTasks, draftsMadeToday, type Applied, type BoardIo, type UndoResult } from '@/lib/sprint-overwatch-board';
import {
  AUTO_TAG, BACKLOG, WRITER, decideDeliveryWrite, decideFeatureWrite, draftTitle, findDuplicate, narrowRule, noteLine, quote,
  type BoardTask, type PosterRole, type WriterAction, type WriterContext,
} from '@/lib/sprint-overwatch-writer';
import { redactForJev } from '@/lib/sprint-overwatch-redact';
import { readChannelMessages } from '@/lib/collab-message-io';
import { emitApiEvent } from '@/lib/log-emitter';
import { appendMessage as appendChannelMessage } from '@/lib/collab-message-io';
import { whenChannelsTransactionEnds } from '@/lib/collab-channel-store';
import { eventBus } from '@/lib/event-bus';
import { deliverMessage } from '@/lib/collab-delivery';
import { enqueueDurableDeliveries, prepareDurableDelivery } from '@/lib/collab-delivery-ledger';
import { PRODUCT_NAME } from '@/lib/brand';
import { DELIVERY_GATE, NONE_COVERS_MIN, effectiveAutoWrite, effectiveSelfGateMode, parseConfigText, projectConfig, type AutoWriteMode, type AutoWriteScope, type OverwatchConfig, type ProjectConfig } from '@/lib/sprint-overwatch-config';
import {
  decideDelivery, decideFeature, decideKnowledge, decideSelfGate, deliveryCandidates, deliveryKey, deliveryNote, featureKey, featureNote, isHandOff, logRecord, markNote, onCooldown,
  SELF_GATE_COOLDOWN_MINUTES, selfGateKey, selfGateNote, otherOwnerName, pickDeliveryRecipient, pickRoleHolder, recordPersonNote, restoreNote, scoreDelivery, scoreFeature, skipReason, underPersonLimit, unrecordPersonNote,
  type AutoLogEntry, type DeliveryScore, type EarlierMessage, type FeatureScore, type JevCall, type KnowledgeCandidateRecord, type SelfGateRecord, type LogDecision, type LogRecord, type OverwatchMessage, type Person, type SprintView, type TaskView,
} from '@/lib/sprint-overwatch-score';

const JEV_MODEL = 'jev-1.13.0';
let customScorerProvider: (() => Promise<JevCall | null>) | null = null;

/** Register a pluggable scorer for sprint overwatch (pass null to restore the default switch-gated loader). */
export function registerOverwatchScorer(provider: (() => Promise<JevCall | null>) | null): void {
  customScorerProvider = provider;
}

/** Overwatch scoring is off by default unless a pluggable scorer or Jev endpoint/key is configured (OpenFlow D-016/D-017). */
export function overwatchScorerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (customScorerProvider) return true;
  const flag = (env.DEVFLOW_OVERWATCH_SCORER ?? '').trim().toLowerCase();
  if (flag === 'off' || flag === '0' || flag === 'false') return false;
  if (flag === 'on' || flag === '1' || flag === 'true' || flag === 'jev') return true;
  return Boolean(env.DEVFLOW_JEV_URL?.trim() || env.TYPESAFE_API_KEY?.trim());
}
import type { CollabChannel, CollabChannelsData, CollabMessage, CollabSprint, CollabTask, CollabTasksData } from '@/lib/types';

export const SCORING_BUDGET_MS = 12_000;
export const FEATURE_ACT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DELIVERY_ACT_WINDOW_MS = 30 * 60 * 1000;
/** After a sprint is created in a channel, no feature note for this long. */
export const POST_SPRINT_QUIET_MS = 30 * 60 * 1000;
const EARLIER_KEPT = 3;
const SPRINT_TASKS_SHOWN = 6;
const REBUILD_BYTES = 512 * 1024;
const CONFIG_TTL_MS = 5000;
const CALLER = 'sprint-overwatch';

// ─── Seams (replaced in tests) ───────────────────────────────────────────────

export interface BoardSnapshot { tasks: CollabTask[]; sprints: CollabSprint[] }

export interface OverwatchDeps {
  now: () => number;
  readConfigText: () => Promise<string | null>;
  readBoard: (channelId: string) => Promise<BoardSnapshot>;
  jev: () => Promise<JevCall | null>;
  appendLog: (record: LogRecord) => Promise<void>;
  /** Writes one knowledge-candidate line (ids and topic, never text). Optional: a caller that leaves it out logs no candidates. */
  appendKnowledge?: (record: KnowledgeCandidateRecord) => Promise<void>;
  appendSelfGate?: (record: SelfGateRecord) => Promise<void>;
  readSelfGateTail?: () => Promise<string[]>;
  appendActed: (event: Omit<ActedEvent, 'event'>) => Promise<void>;
  readLogTail: () => Promise<string[]>;
  /** Sends one hidden targeted note to one agent. */
  sendNote: (channelId: string, to: Person, content: string) => Promise<void>;
  /** Starts a timer that does not keep the process alive; returns a cancel function. */
  startTimer: (fn: () => void, ms: number) => () => void;
  // The board writer's seams. All optional: a caller that leaves them out gets no board writing at all (the safe default for tests).
  boardIo?: BoardIo;
  appendAutoWrite?: (rec: StoredAutoWrite) => Promise<void>;
  appendUndone?: (e: Omit<UndoneEvent, 'event'>) => Promise<void>;
  readAutoWrites?: (channelId: string | null) => Promise<AutoWriteView[]>;
  appendEvent?: (e: Record<string, unknown>) => Promise<void>;
  // A person answering a suggestion (answerSuggestion).
  readDecision?: (channelId: string, messageId: string, kind: 'feature' | 'delivery') => Promise<LogRecord | null>;
  readMessage?: (channelId: string, messageId: string) => Promise<{ text: string; fromId: string; from: string } | null>;
  appendSuggestion?: (e: Omit<SuggestionEvent, 'event'>) => Promise<void>;
}

const logFile = () => appPath('.AppData', 'sprint-overwatch', 'decisions.jsonl');

export const defaultDeps: OverwatchDeps = {
  now: () => Date.now(),
  readConfigText: async () => {
    try { return await fs.readFile(appPath('.AppData', 'sprint-overwatch', 'config.json'), 'utf-8'); } catch { return null; }
  },
  readBoard: async (channelId) => {
    const data = await readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], sprints: [], lastUpdated: '' } as CollabTasksData);
    return { tasks: (data.tasks ?? []).filter(t => t.channelId === channelId), sprints: (data.sprints ?? []).filter(s => s.channelId === channelId) };
  },
  jev: async () => {
    if (customScorerProvider) return customScorerProvider();
    if (!overwatchScorerEnabled()) return null;
    try {
      const jevMod = './skill-router-' + 'jev';
      const { resolveJev } = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ jevMod);
      const call = await resolveJev();
      // The gateway names the caller in its own log; the spread order in gatewayJev lets this one win.
      return call ? (args, signal) => call({ ...args, caller: CALLER }, signal) : null;
    } catch {
      return null;
    }
  },
  appendLog: (record) => storeAppendLog(record),
  appendKnowledge: (record) => appendKnowledgeCandidate(record),
  appendSelfGate: (record) => appendSelfGate(record),
  readSelfGateTail: () => storeReadSelfGateTail(),
  appendActed: (event) => appendActed(event),
  readLogTail: async () => {
    try {
      const handle = await fs.open(logFile(), 'r');
      try {
        const { size } = await handle.stat();
        const start = Math.max(0, size - REBUILD_BYTES);
        const buf = Buffer.alloc(size - start);
        await handle.read(buf, 0, buf.length, start);
        const lines = buf.toString('utf-8').split('\n');
        return (start > 0 ? lines.slice(1) : lines).filter(Boolean);
      } finally { await handle.close(); }
    } catch { return []; }
  },
  sendNote: async (channelId, to, content) => {
    const channels = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
    const channel = channels.channels.find(c => c.id === channelId);
    if (!channel) throw new Error('channel not found');
    const nowIso = new Date().toISOString();
    // The same shape task-nudge sends: a hidden message from DevFlow to one named agent, delivered like any other.
    const msg: CollabMessage = {
      id: randomUUID(),
      channelId,
      from: { id: 'system', type: 'user', name: PRODUCT_NAME, source: 'DevFlow', joinedAt: nowIso, lastSeen: nowIso },
      content: `@${to.name} ${content}`,
      timestamp: nowIso,
      mentions: [to.id],
      recipients: [to.id],
      metadata: { isHidden: true, deliveryMode: 'targeted', overwatch: true },
    } as CollabMessage;
    prepareDurableDelivery('system', msg, channel);
    await appendChannelMessage(channelId, msg);
    await enqueueDurableDeliveries('system', msg, channel);
    eventBus.emitEvent('collab:message', { channelId, message: msg });
    deliverMessage('system', msg, channel);
  },
  startTimer: (fn, ms) => {
    const t = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
    t.unref?.();
    return () => clearTimeout(t);
  },
  boardIo: {
    withLock: (fn) => withFileLock(DataPaths.collabTasks, fn),
    read: () => readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], sprints: [], phases: [], lastUpdated: '' } as CollabTasksData),
    write: async (data) => { data.lastUpdated = new Date().toISOString(); await writeJsonFile(DataPaths.collabTasks, data); },
    emit: (event) => {
      const { action, task, channelId } = event;
      eventBus.emitEvent('collab:task', event);
      emitApiEvent({
        action: `tasks.${action}`, status: 200, durationMs: 0, requestId: randomUUID(), severity: 'info', actor: 'sprint-overwatch', channelId,
        summary: `Task ${action === 'create' ? 'created' : 'changed'} by overwatch: ${task.title}`.slice(0, 200),
      });
    },
    now: () => Date.now(),
    newId: () => randomUUID(),
  },
  appendAutoWrite: (rec) => storeAppendAutoWrite(rec),
  appendUndone: (e) => storeAppendUndone(e),
  readAutoWrites: (channelId) => storeReadAutoWrites(channelId, { limit: 500 }),
  appendEvent: (e) => storeAppendEvent(e),
  readDecision: async (channelId, messageId, kind) => {
    const view = await storeReadLog(channelId, { filter: 'all', limit: 200, snippets: false });
    return view.rows.find(r => r.messageId === messageId && r.kind === kind) ?? null;
  },
  readMessage: async (channelId, messageId) => {
    const { messages } = await readChannelMessages(channelId);
    const m = messages.find(x => x.id === messageId);
    return m ? { text: m.content || '', fromId: m.from?.id ?? '', from: m.from?.name ?? '?' } : null;
  },
  appendSuggestion: (e) => storeAppendSuggestion(e),
};

// ─── State (one copy per process) ────────────────────────────────────────────

interface Pending {
  messageId: string;
  channelId: string;
  kind: 'feature' | 'delivery';
  since: number;
  deadline: number;
  taskId?: string;
  statusAtNote?: string;
  hadHowItWorks?: boolean;
  cancel?: () => void;
}
interface Recent { id: string; from: string; text: string }
interface State {
  ledger: Map<string, number>;
  sent: Map<string, number[]>;
  recent: Map<string, Recent[]>;
  pending: Map<string, Pending>;
  sprintCreatedAt: Map<string, number>;
  /** Participant id -> display name, learned from the channels messages are posted in; the log's `actedBy` is a name, not an id. */
  names: Map<string, string>;
  rebuilt: Promise<void> | null;
  config: { value: OverwatchConfig; problem: string | null; at: number } | null;
  warnedProblem: string | null;
  /** Writer: messages that already caused (or, in shadow, would have caused) a board change. One automatic change per message, which also stops a replay. */
  acted: Set<string>;
  /** Writer: task id -> time of the last automatic write (real or shadow), for the 30-minute cool-down. */
  autoLast: Map<string, number>;
  /** Writer, shadow only: drafts that would have been made, so the duplicate check and the daily cap behave as in a live run. */
  shadowDrafts: Map<string, BoardTask[]>;
  /** Writer: when each channel's untouched drafts were last looked for, and which ones shadow mode has already reported. */
  staleCheckedAt: Map<string, number>;
  staleSeen: Set<string>;
  selfGateSeen: Set<string>;
}
const G = globalThis as typeof globalThis & { __sprintOverwatch?: State };
function freshState(): State {
  return {
    ledger: new Map(), sent: new Map(), recent: new Map(), pending: new Map(), sprintCreatedAt: new Map(), names: new Map(), rebuilt: null, config: null, warnedProblem: null,
    acted: new Set(), autoLast: new Map(), shadowDrafts: new Map(), staleCheckedAt: new Map(), staleSeen: new Set(), selfGateSeen: new Set(),
  };
}
const st = (): State => (G.__sprintOverwatch ??= freshState());
export function resetOverwatchStateForTests(): void {
  for (const p of st().pending.values()) p.cancel?.();
  G.__sprintOverwatch = freshState();
}
export function pendingForTests(): Pending[] { return [...st().pending.values()]; }

// ─── Config ──────────────────────────────────────────────────────────────────

export async function getOverwatchConfig(deps: OverwatchDeps = defaultDeps): Promise<{ config: OverwatchConfig; problem: string | null }> {
  const s = st();
  if (s.config && deps.now() - s.config.at < CONFIG_TTL_MS) return { config: s.config.value, problem: s.config.problem };
  const parsed = parseConfigText(await deps.readConfigText());
  s.config = { value: parsed.config, problem: parsed.problem, at: deps.now() };
  if (parsed.problem && parsed.problem !== s.warnedProblem) { s.warnedProblem = parsed.problem; console.warn('[SprintOverwatch]', parsed.problem); }
  if (!parsed.problem) s.warnedProblem = null;
  return { config: parsed.config, problem: parsed.problem };
}
export function dropConfigCache(): void { st().config = null; }

// ─── Reading the board and the roster ────────────────────────────────────────

const UNFINISHED = (t: CollabTask) => t.status === 'todo' || t.status === 'in_progress';

/** Sprints of the channel that still have an unfinished task, each with the titles of its first tasks. The parking backlog never counts as coverage. */
export function sprintViews(board: BoardSnapshot): SprintView[] {
  const out: SprintView[] = [];
  for (const sprint of [...board.sprints].sort((a, b) => a.sortOrder - b.sortOrder)) {
    if (sprint.status === 'completed' || sprint.status === 'cancelled' || sprint.backlog) continue;
    const open = board.tasks.filter(t => t.sprintId === sprint.id && UNFINISHED(t));
    if (open.length === 0) continue;
    out.push({ id: sprint.id, name: sprint.name, tasks: open.slice(0, SPRINT_TASKS_SHOWN).map(t => t.title) });
  }
  return out;
}

export function taskViews(board: BoardSnapshot): TaskView[] {
  return board.tasks.map(t => ({
    id: t.id, title: t.title, status: t.status, assigneeId: t.assigneeId, completedAt: t.completedAt, hasHowItWorks: !!t.howItWorks,
  }));
}

/** The channel's agents with their role ids (for "the Team Lead") and humans marked as such. */
export function peopleOf(channel: Pick<CollabChannel, 'participants' | 'roster'> & { teamLeadId?: string }): Person[] {
  const roster = new Map((channel.roster?.agents ?? []).map(a => [a.participantId, a]));
  return (channel.participants ?? []).map(p => ({
    id: p.id, name: p.name, type: p.type === 'user' ? 'user' : 'agent', roleId: p.roleId ?? roster.get(p.id)?.roleId ?? null,
    isTeamLead: !!channel.teamLeadId && p.id === channel.teamLeadId,
    status: roster.get(p.id)?.status ?? p.status ?? null,
  }));
}

function messageKind(senderId: string, channel: Pick<CollabChannel, 'participants'>, name: string): OverwatchMessage['fromType'] {
  if (senderId === 'system' || name === 'System' || name === PRODUCT_NAME) return 'system';
  const p = channel.participants.find(x => x.id === senderId);
  if (p) return p.type === 'user' ? 'user' : 'agent';
  return senderId.startsWith('pty-') || senderId.startsWith('roster-') ? 'agent' : 'user';
}

// ─── Log ─────────────────────────────────────────────────────────────────────

async function writeLog(deps: OverwatchDeps, r: LogRecord): Promise<void> {
  try { await deps.appendLog(r); } catch { /* logging must never break a post */ }
}
/** The log only ever gets the "yes": a note with no such line by the end of its window is "not acted on", which the reader works out from the time. */
async function writeActed(deps: OverwatchDeps, p: Pending, by?: string): Promise<void> {
  try { await deps.appendActed({ ts: new Date(deps.now()).toISOString(), channelId: p.channelId, messageId: p.messageId, kind: p.kind, actedBy: (by && st().names.get(by)) || by || 'unknown' }); } catch { /* best effort */ }
}

/** Ledgers and open "acted on" windows, rebuilt from the log's tail once per process. */
function rebuild(deps: OverwatchDeps): Promise<void> {
  const s = st();
  return (s.rebuilt ??= (async () => {
    const lines = await deps.readLogTail().catch(() => []);
    const now = deps.now();
    const acted = new Set<string>();
    const noted: Array<{ r: any; at: number }> = [];
    for (const line of lines) {
      let r: any;
      try { r = JSON.parse(line); } catch { continue; }
      if (!r || typeof r !== 'object') continue;
      if (r.event === 'acted') { acted.add(`${r.messageId}|${r.kind}`); continue; }
      if (r.auto?.action === 'create_draft' || r.auto?.action === 'append_note' || r.auto?.action === 'start_task') s.acted.add(r.messageId);
      const at = Date.parse(r.ts);
      if (Number.isFinite(at) && (r.decision === 'fired' || r.decision === 'shadow')) noted.push({ r, at });
    }
    // Use each self-gate event's final row once. A claim without a result is uncertain and must not send twice after a crash.
    const gates = new Map<string, SelfGateRecord>();
    for (const line of await (deps.readSelfGateTail?.() ?? Promise.resolve([]))) {
      try {
        const r = JSON.parse(line) as SelfGateRecord;
        if (r.wording === 'B2' && r.channelId && r.messageId && r.decision) gates.set(`${r.channelId}|${r.messageId}`, r);
      } catch { /* skip damaged history */ }
    }
    for (const [id, r] of gates) {
      s.selfGateSeen.add(id);
      if (r.decision === 'error' || r.decision === 'disabled') continue;
      const at = Date.parse(r.ts);
      if (!r.toId || !Number.isFinite(at) || !['claimed', 'fired', 'shadow'].includes(r.decision!)) continue;
      const key = selfGateKey(r.channelId, r.toId);
      markNote(s.ledger, key, Math.max(s.ledger.get(key) ?? 0, at));
      recordPersonNote(s.sent, r.toId, at);
    }
    // What the writer already did survives a restart: no message is written twice and the task cool-downs hold.
    const writes = await (deps.readAutoWrites?.(null) ?? Promise.resolve([])).catch(() => [] as AutoWriteView[]);
    for (const w of writes) {
      s.acted.add(w.messageId);
      const at = Date.parse(w.ts);
      if (Number.isFinite(at) && w.taskId) s.autoLast.set(w.taskId, Math.max(s.autoLast.get(w.taskId) ?? 0, at));
    }
    for (const { r, at } of noted) {
      if (r.kind === 'feature') markNote(s.ledger, featureKey(r.channelId), at);
      else if (r.picked?.taskId) markNote(s.ledger, deliveryKey(r.picked.taskId), at);
      if (r.to) recordPersonNote(s.sent, String(r.toId ?? r.to), at);
      const window = r.kind === 'feature' ? FEATURE_ACT_WINDOW_MS : DELIVERY_ACT_WINDOW_MS;
      if (!acted.has(`${r.messageId}|${r.kind}`) && now - at < window) {
        trackPending(deps, { messageId: r.messageId, channelId: r.channelId, kind: r.kind, since: at, deadline: at + window, taskId: r.picked?.taskId ?? undefined,
          statusAtNote: r.picked?.statusAtNote, hadHowItWorks: r.picked?.hadHowItWorks });
      }
    }
  })());
}

function trackPending(deps: OverwatchDeps, p: Pending): void {
  const s = st();
  const key = `${p.messageId}|${p.kind}`;
  p.cancel = deps.startTimer(() => { s.pending.delete(key); }, Math.max(1000, p.deadline - deps.now()));
  s.pending.set(key, p);
}

// ─── The hook ────────────────────────────────────────────────────────────────

export interface OverwatchInput {
  message: OverwatchMessage;
  earlier: EarlierMessage[];
  channelName: string;
  people: Person[];
}

/** Decide and log for one posted message. Never throws. Returns the log records it wrote (for tests). */
export async function runOverwatch(input: OverwatchInput, deps: OverwatchDeps = defaultDeps): Promise<LogRecord[]> {
  const written: LogRecord[] = [];
  try {
    const { config } = await getOverwatchConfig(deps);
    const project = projectConfig(config, input.message.channelId);
    if (project.mode === 'off') return written;
    const skipped = skipReason(input.message);
    if (skipped) {
      if (skipped === 'looks_like_credential' || skipped === 'cross_channel') {
        const r = baseRecord(input, project, deps, 'feature', `skipped:${skipped}`);
        written.push(r); await writeLog(deps, r);
      }
      return written;
    }
    await rebuild(deps);
    const call = await deps.jev();
    if (!call) return written;                                  // no Jev connection: overwatch cannot run, and says nothing
    const board = await deps.readBoard(input.message.channelId);
    const now = deps.now();
    const started = now;
    // Hard budget: the signal aborts the Jev calls, and the race below stops waiting for one that ignores it.
    const budget = new AbortController();
    const cancelBudget = deps.startTimer(() => budget.abort(Object.assign(new Error('The scoring budget ran out.'), { name: 'TimeoutError' })), SCORING_BUDGET_MS);
    const signal = budget.signal;
    // Nothing leaves for Jev unredacted. The message itself is skipped whole when the pass changed two or more things in it.
    const red = redactInput(input, sprintViews(board), deliveryCandidates(taskViews(board), now));
    if (red.skip) {
      cancelBudget();
      const r = baseRecord(input, project, deps, 'feature', 'skipped:redaction');
      written.push(r); await writeLog(deps, r);
      return written;
    }
    const sprints = red.sprints;
    const candidates = red.candidates;
    const selfGate = !!deps.appendSelfGate && input.message.fromType === 'agent' && effectiveSelfGateMode(project) !== 'off';
    const wantFeature = project.feature.enabled;
    const wantFeatureScore = wantFeature || selfGate;
    const wantDelivery = project.delivery.enabled && candidates.length > 0;
    let feature: PromiseSettledResult<any>, delivery: PromiseSettledResult<any>;
    try {
      [feature, delivery] = await Promise.allSettled([
        wantFeatureScore ? withinBudget(scoreFeature(call, red.message, red.earlier, sprints, signal, selfGate), signal) : Promise.resolve(null),
        wantDelivery ? withinBudget(scoreDelivery(call, red.message, red.earlier, candidates, signal), signal) : Promise.resolve(null),
      ]);
    } finally { cancelBudget(); }
    const ms = deps.now() - started;
    if (wantFeature) written.push(...await finishFeature(input, project, deps, feature, ms, red.message.text));
    else if (selfGate) {
      const { value } = settledScore<FeatureScore>(feature);
      if (value) await tagSelfGate(input, project, deps, value);
    }
    if (wantDelivery) written.push(...await finishDelivery(input, project, deps, delivery, ms, red.message.text, red.originals));
  } catch (error) {
    console.error('[SprintOverwatch] skipped:', error instanceof Error ? error.message : error);
  }
  return written;
}

/** Settles when `work` does or when the budget signal aborts, whichever is first; a late answer from `work` is dropped. */
function withinBudget<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? Object.assign(new Error('The scoring budget ran out.'), { name: 'TimeoutError' }));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** The project's mode as the config file says right now (not the cached copy). Anything unreadable means off. */
async function currentMode(deps: OverwatchDeps, channelId: string): Promise<ProjectConfig['mode']> {
  return projectConfig(parseConfigText(await deps.readConfigText()).config, channelId).mode;
}

function baseRecord(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, kind: 'feature' | 'delivery', decision: LogDecision, ms = 0): LogRecord {
  return {
    ts: new Date(deps.now()).toISOString(), channelId: input.message.channelId, messageId: input.message.id, kind, from: input.message.from,
    mode: project.mode === 'on' ? 'on' : 'shadow', scores: {}, picked: {}, decision, model: JEV_MODEL, ms,
  };
}

function settledScore<T>(result: PromiseSettledResult<T | null>): { value: T | null; failure: 'timeout' | 'error' | null } {
  if (result.status === 'fulfilled') return { value: result.value, failure: result.value === null ? 'error' : null };
  const text = String((result.reason as Error)?.name ?? '') + String((result.reason as Error)?.message ?? '');
  return { value: null, failure: /abort|timeout/i.test(text) ? 'timeout' : 'error' };
}

/** Tags a knowledge candidate from the same Jev answer as the feature score. Logs ids and the topic only; the text stays where it is. */
async function tagKnowledge(input: OverwatchInput, deps: OverwatchDeps, score: FeatureScore): Promise<void> {
  if (!deps.appendKnowledge) return;
  const k = decideKnowledge(score);
  if (!k.candidate) return;
  try {
    await deps.appendKnowledge({
      ts: new Date(deps.now()).toISOString(), channelId: input.message.channelId, messageId: input.message.id,
      from: input.message.from, topic: k.topic, confidence: k.confidence, model: JEV_MODEL,
    });
  } catch { /* the candidate log must never break a post */ }
}

/** Self-gate notes have their own switch and audit stream; they share the existing per-person note cap. */
async function tagSelfGate(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, score: FeatureScore): Promise<void> {
  if (!deps.appendSelfGate || input.message.fromType !== 'agent' || effectiveSelfGateMode(project) === 'off') return;
  const g = decideSelfGate(score);
  if (!g.candidate) return;
  try {
    // A settings change while Jev answered must take effect before sending. Never upgrade an in-flight shadow decision to on.
    const current = projectConfig(parseConfigText(await deps.readConfigText()).config, input.message.channelId);
    const fresh = effectiveSelfGateMode(current);
    if (fresh === 'off') return;
    const mode = effectiveSelfGateMode(project) === 'on' && fresh === 'on' ? 'on' : 'shadow';
    const s = st();
    const id = `${input.message.channelId}|${input.message.id}`;
    if (s.selfGateSeen.has(id)) return;
    s.selfGateSeen.add(id);
    const r: SelfGateRecord = { ts: new Date(deps.now()).toISOString(), channelId: input.message.channelId, messageId: input.message.id,
      from: input.message.from, confidence: g.confidence, model: JEV_MODEL, wording: 'B2', mode };
    const to = input.people.find(p => p.id === input.message.fromId && p.type === 'agent');
    if (!to) { r.decision = 'no_recipient'; await deps.appendSelfGate(r); return; }
    r.to = to.name; r.toId = to.id;
    const now = deps.now();
    const key = selfGateKey(input.message.channelId, to.id);
    if (onCooldown(s.ledger, key, now, SELF_GATE_COOLDOWN_MINUTES)) { r.decision = 'cooldown'; await deps.appendSelfGate(r); return; }
    if (!underPersonLimit(s.sent, to.id, now)) { r.decision = 'person_limit'; await deps.appendSelfGate(r); return; }
    const previous = s.ledger.get(key);
    markNote(s.ledger, key, now); recordPersonNote(s.sent, to.id, now);
    let reserved = true;
    const release = () => { if (!reserved) return; reserved = false; restoreNote(s.ledger, key, previous); unrecordPersonNote(s.sent, to.id, now); };
    try {
      if (mode === 'on') {
        // Persist the claim before delivery. A crash after it is ambiguous and deliberately does not replay the note.
        r.decision = 'claimed'; await deps.appendSelfGate(r);
        const beforeSend = effectiveSelfGateMode(projectConfig(parseConfigText(await deps.readConfigText()).config, input.message.channelId));
        if (beforeSend === 'off') { release(); r.decision = 'disabled'; await deps.appendSelfGate(r); return; }
        if (beforeSend === 'shadow') { r.mode = 'shadow'; r.decision = 'shadow'; await deps.appendSelfGate(r); return; }
        await deps.sendNote(input.message.channelId, to, selfGateNote());
        r.decision = 'fired';
      } else r.decision = 'shadow';
      await deps.appendSelfGate(r);
    } catch {
      // A successful send followed by a log failure keeps its claim and reservation, avoiding a duplicate.
      if (r.decision === 'fired') return;
      release(); r.decision = 'error';
      await deps.appendSelfGate(r).catch(() => {});
    }
  } catch { /* the commissioning log must never break a post */ }
}

async function finishFeature(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, result: PromiseSettledResult<any>, ms: number, redactedText: string): Promise<LogRecord[]> {
  const s = st();
  const { value, failure } = settledScore(result);
  const rec = baseRecord(input, project, deps, 'feature', 'error', ms);
  if (!value) { rec.decision = failure ?? 'error'; await writeLog(deps, rec); return [rec]; }
  rec.scores = { feature: value.feature, newWork: value.newWork, noneCovers: value.noneCovers };
  rec.picked = { sprint: value.coveredBy };
  await tagKnowledge(input, deps, value as FeatureScore);
  await tagSelfGate(input, project, deps, value as FeatureScore);
  await writerStep(input, project, deps, rec, { kind: 'feature', score: value as FeatureScore }, redactedText);
  const decision = decideFeature(value, project);
  if (!decision.fire) { rec.decision = decision.why; await writeLog(deps, rec); return [rec]; }
  const now = deps.now();
  const afterSprint = s.sprintCreatedAt.get(input.message.channelId);
  if (onCooldown(s.ledger, featureKey(input.message.channelId), now, project.feature.cooldownMinutes) || (afterSprint !== undefined && now - afterSprint < POST_SPRINT_QUIET_MS)) {
    rec.decision = 'cooldown'; await writeLog(deps, rec); return [rec];
  }
  const to = pickRoleHolder(input.people, project.feature.nudgeRole);
  if (!to) { rec.decision = 'no_recipient'; await writeLog(deps, rec); return [rec]; }
  if (!underPersonLimit(s.sent, to.id, now)) { rec.decision = 'person_limit'; rec.to = to.name; await writeLog(deps, rec); return [rec]; }
  const done = await noteOrShadow(input, project, deps, rec, to, featureNote(input.message), undefined);
  return done ? [done] : [];
}

async function finishDelivery(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, result: PromiseSettledResult<any>, ms: number, redactedText: string, originals: Map<string, TaskView>): Promise<LogRecord[]> {
  const s = st();
  const { value, failure } = settledScore(result);
  const rec = baseRecord(input, project, deps, 'delivery', 'error', ms);
  if (!value) { rec.decision = failure ?? 'error'; await writeLog(deps, rec); return [rec]; }
  // Jev saw redacted titles. Everything from here on (the log, the notes, the board) uses the real task.
  if (value.task) value.task = originals.get(value.task.id) ?? value.task;
  rec.scores = { delivery: value.delivery, match: value.match, ...(typeof value.second === 'number' ? { second: value.second } : {}) };
  rec.picked = { task: value.task?.title ?? null, taskId: value.task?.id ?? null };
  await writerStep(input, project, deps, rec, { kind: 'delivery', score: value as DeliveryScore }, redactedText);
  const decision = decideDelivery(value, project);
  if (!decision.fire) { rec.decision = decision.why; await writeLog(deps, rec); return [rec]; }
  const now = deps.now();
  if (onCooldown(s.ledger, deliveryKey(decision.task.id), now, project.delivery.cooldownMinutes)) { rec.decision = 'cooldown'; await writeLog(deps, rec); return [rec]; }
  const to = pickDeliveryRecipient(project.delivery.nudgeTo, input.message, decision.task, input.people);
  if (!to) { rec.decision = 'no_recipient'; await writeLog(deps, rec); return [rec]; }
  if (isHandOff(project.delivery.nudgeTo, input.message, decision.task, to)) { rec.decision = 'skipped:other_owner'; await writeLog(deps, rec); return [rec]; }   // the poster asked the task's owner to do it
  if (!underPersonLimit(s.sent, to.id, now)) { rec.decision = 'person_limit'; rec.to = to.name; await writeLog(deps, rec); return [rec]; }
  const done = await noteOrShadow(input, project, deps, rec, to, deliveryNote(decision.task, decision.ask, otherOwnerName(decision.task, to, input.people), to.id === input.message.fromId ? null : input.message.from), decision.task);
  return done ? [done] : [];
}

/**
 * The last step: in shadow mode the note is only logged; in on mode it is sent first. Both start the "acted on" window.
 * The cooldown and the person limit are taken here, before the first await, so notes scored at the same moment cannot all pass the checks;
 * a failed send gives them back. Returns null when the project was switched off while Jev was answering (nothing sent, nothing logged).
 */
async function noteOrShadow(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, rec: LogRecord, to: Person, content: string, task: TaskView | undefined): Promise<LogRecord | null> {
  const s = st();
  const now = deps.now();
  rec.to = to.name;
  (rec as LogRecord & { toId?: string }).toId = to.id;
  if (task) Object.assign(rec.picked, { statusAtNote: task.status, hadHowItWorks: task.hasHowItWorks });
  // The cooldown and the person limit count shadow notes too, so the shadow log shows the rate a live run would have.
  const key = rec.kind === 'feature' ? featureKey(input.message.channelId) : deliveryKey(task!.id);
  const previous = s.ledger.get(key);
  markNote(s.ledger, key, now);
  recordPersonNote(s.sent, to.id, now);
  const release = () => { restoreNote(s.ledger, key, previous); unrecordPersonNote(s.sent, to.id, now); };
  if (project.mode === 'on') {
    try {
      // The mode may have changed while Jev was answering: send only if the project is still on.
      const mode = await currentMode(deps, input.message.channelId);
      if (mode === 'off') { release(); return null; }
      if (mode === 'on') {
        await deps.sendNote(input.message.channelId, to, content);
        rec.decision = 'fired';
      } else {
        rec.mode = 'shadow';
        rec.decision = 'shadow';
      }
    } catch (error) {
      release();
      rec.decision = 'error';
      console.error('[SprintOverwatch] note not sent:', error instanceof Error ? error.message : error);
      await writeLog(deps, rec);
      return rec;
    }
  } else {
    rec.decision = 'shadow';
  }
  const window = rec.kind === 'feature' ? FEATURE_ACT_WINDOW_MS : DELIVERY_ACT_WINDOW_MS;
  trackPending(deps, { messageId: rec.messageId, channelId: rec.channelId, kind: rec.kind, since: now, deadline: now + window, taskId: task?.id, statusAtNote: task?.status, hadHowItWorks: task?.hasHowItWorks });
  await writeLog(deps, rec);
  return rec;
}

// ─── Redaction: what may go to Jev ───────────────────────────────────────────

const WITHHELD_TITLE = '[title withheld]';

export interface RedactedView {
  /** True when the message itself must not be sent at all. Nothing else here is used then. */
  skip: boolean;
  message: OverwatchMessage;
  earlier: EarlierMessage[];
  sprints: SprintView[];
  candidates: TaskView[];
  /** The real task for each candidate id, to map Jev's pick back after scoring. */
  originals: Map<string, TaskView>;
}

/**
 * Every text that goes into a Jev request, after lib/sprint-overwatch-redact.ts. The message is skipped whole when the pass changes two or more
 * things in it. An earlier message that would be skipped is left out, and a task or sprint title that would be skipped is replaced by a
 * placeholder, so one odd title never silences a whole channel.
 */
export function redactInput(input: OverwatchInput, sprints: SprintView[], candidates: TaskView[]): RedactedView {
  const m = redactForJev(input.message.text);
  const title = (t: string): string => { const r = redactForJev(t); return r.skip ? WITHHELD_TITLE : r.text; };
  const originals = new Map(candidates.map(c => [c.id, c] as const));
  return {
    skip: m.skip,
    message: { ...input.message, text: m.text },
    earlier: input.earlier.flatMap(e => { const r = redactForJev(e.text); return r.skip ? [] : [{ from: e.from, text: r.text }]; }),
    sprints: sprints.map(sp => ({ id: sp.id, name: title(sp.name), tasks: sp.tasks.map(title) })),
    candidates: candidates.map(c => ({ ...c, title: title(c.title) })),
    originals,
  };
}

// ─── The board writer ────────────────────────────────────────────────────────

const ARCHITECT_ROLE_PREFIX = 'a3f1d8e2';
const ACTED_KEPT = 5000;

/** Who posted, for the writer's permission rule: the human owner, the channel's Team Lead, the Architect, or anyone else. */
export function posterRole(message: Pick<OverwatchMessage, 'fromId' | 'fromType'>, people: Person[]): PosterRole {
  if (message.fromType === 'user') return 'owner';
  if (message.fromType !== 'agent') return 'other';
  const p = people.find(x => x.id === message.fromId);
  if (!p) return 'other';
  if (p.isTeamLead) return 'team_lead';
  if (p.roleId && p.roleId.startsWith(ARCHITECT_ROLE_PREFIX)) return 'architect';
  return 'other';
}

/** The numbers the writer used, stored with every change so the audit trail says which limits were in force. */
export function thresholdsInForce(): Record<string, number> {
  return {
    aHighFeature: WRITER.A_HIGH_FEATURE, aHighNone: WRITER.A_HIGH_NONE, aMediumFeature: WRITER.A_MEDIUM_FEATURE,
    bHighDelivery: WRITER.B_HIGH_DELIVERY, bHighMatch: WRITER.B_HIGH_MATCH, bHighMargin: WRITER.B_HIGH_MARGIN,
    bMediumDelivery: WRITER.B_MEDIUM_DELIVERY, bMediumMatch: WRITER.B_MEDIUM_MATCH, bCodeHighDelivery: WRITER.B_CODE_HIGH_DELIVERY,
    deliveryGate: DELIVERY_GATE, noneCoversMin: NONE_COVERS_MIN, draftsPerDay: WRITER.MAX_DRAFTS_PER_CHANNEL_PER_DAY, noteCooldownMinutes: WRITER.NOTE_COOLDOWN_MINUTES,
  };
}

/** The writer's mode as the config file says right now (not the cached copy), so a switch-off while Jev was answering is honoured. */
async function currentAutoMode(deps: OverwatchDeps, channelId: string): Promise<AutoWriteMode> {
  return effectiveAutoWrite(projectConfig(parseConfigText(await deps.readConfigText()).config, channelId));
}

/** The writer's mode and scope as the config file says right now. The scope decides whether the narrow rule applies; anything but `full` is narrow. */
async function currentWriter(deps: OverwatchDeps, channelId: string): Promise<{ mode: AutoWriteMode; scope: AutoWriteScope }> {
  const project = projectConfig(parseConfigText(await deps.readConfigText()).config, channelId);
  return { mode: effectiveAutoWrite(project), scope: project.autoWriteScope === 'full' ? 'full' : 'narrow' };
}

function describeAction(action: WriterAction, mode: 'shadow' | 'on', applied: boolean, writeId?: string): AutoLogEntry {
  switch (action.kind) {
    case 'create_draft': return { mode, action: 'create_draft', title: action.title, applied, ...(writeId ? { writeId } : {}) };
    case 'append_note': return { mode, action: action.startTask ? 'start_task' : 'append_note', taskId: action.taskId, ...(action.becauseDuplicate ? { reason: 'duplicate' } : {}), applied, ...(writeId ? { writeId } : {}) };
    default: return { mode, action: action.kind, reason: action.reason, applied: false };
  }
}

const UTC_MIDNIGHT = (now: number) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

/** Shadow drafts made today in a channel, as tasks the writer can see. Older ones are dropped here. */
function shadowDraftsToday(channelId: string, now: number): BoardTask[] {
  const s = st();
  const kept = (s.shadowDrafts.get(channelId) ?? []).filter(t => Date.parse(t.createdAt ?? '') >= UTC_MIDNIGHT(now));
  s.shadowDrafts.set(channelId, kept);
  return kept;
}

function claimMessage(messageId: string): void {
  const s = st();
  s.acted.add(messageId);
  if (s.acted.size > ACTED_KEPT) s.acted.delete(s.acted.values().next().value as string);
}

type WriterInput = { kind: 'feature'; score: FeatureScore } | { kind: 'delivery'; score: DeliveryScore };

/**
 * After the two scorers: ask the writer what the board may do, and in "on" mode do it. The result is put on the log line as `auto`.
 * Shadow mode reads the board and decides exactly as a live run would, but writes nothing; it remembers its drafts and cool-downs in memory so
 * the numbers it logs are the numbers a live run would have produced. Never throws.
 */
async function writerStep(input: OverwatchInput, project: ProjectConfig, deps: OverwatchDeps, rec: LogRecord, w: WriterInput, redactedText: string): Promise<void> {
  const configured = effectiveAutoWrite(project);
  if (configured === 'off' || !deps.boardIo) return;
  const s = st();
  const channelId = input.message.channelId;
  // One automatic change per message: a message that is both new work and a delivery gets the first, and the other stays a suggestion.
  if (s.acted.has(input.message.id)) { rec.auto = { mode: configured, action: 'suggest', reason: 'one_per_message', applied: false }; return; }
  try {
    const { mode, scope } = await currentWriter(deps, channelId);
    if (mode === 'off') return;
    const now = deps.now();
    const poster = { id: input.message.fromId, name: input.message.from, role: posterRole(input.message, input.people) };
    const messageLink = `message ${input.message.id} in ${input.channelName}`;
    const decide = (tasks: BoardTask[], draftsToday: number): WriterAction => {
      const ctx: WriterContext = { poster, text: redactedText, messageLink, now, tasks, draftsToday };
      const action = w.kind === 'feature' ? decideFeatureWrite(w.score, ctx) : decideDeliveryWrite(w.score, ctx);
      return scope === 'full' ? action : narrowRule(action, poster);
    };
    if (mode === 'shadow') {
      const data = await deps.boardIo.read();
      const virtual = shadowDraftsToday(channelId, now);
      const action = decide([...boardTasks(data, channelId, s.autoLast), ...virtual], draftsMadeToday(data, channelId, now) + virtual.length);
      if (action.kind === 'create_draft') {
        virtual.push({ id: `shadow:${input.message.id}`, title: action.title, status: 'todo', hasHowItWorks: false, tags: [AUTO_TAG], sprintId: BACKLOG, createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
      } else if (action.kind === 'append_note') {
        s.autoLast.set(action.taskId, now);
      }
      if (action.kind === 'create_draft' || action.kind === 'append_note') claimMessage(input.message.id);
      rec.auto = describeAction(action, 'shadow', false);
      return;
    }
    const scores: Record<string, number> = w.kind === 'feature'
      ? { feature: w.score.feature, newWork: w.score.newWork, noneCovers: w.score.noneCovers }
      : { delivery: w.score.delivery, match: w.score.match, ...(typeof w.score.second === 'number' ? { second: w.score.second } : {}) };
    const result = await decideAndApply(deps.boardIo, { channelId, messageId: input.message.id, messageLink, question: w.kind, scores, thresholds: thresholdsInForce(), lastWrites: s.autoLast }, decide);
    if (!result.applied) { rec.auto = describeAction(result.action, 'on', false); return; }
    s.autoLast.set(result.applied.taskId, now);
    claimMessage(input.message.id);
    rec.auto = describeAction(result.action, 'on', true, result.applied.id);
    await storeApplied(deps, result.applied);
  } catch (error) {
    rec.auto = { mode: configured, action: 'none', reason: 'error', applied: false };
    console.error('[SprintOverwatch] board writer skipped:', error instanceof Error ? error.message : error);
  }
}

/** The audit line for a change that is already on the board. A failure here is shouted about: the change exists but Undo cannot find it. */
async function storeApplied(deps: OverwatchDeps, applied: Applied): Promise<void> {
  try {
    await deps.appendAutoWrite?.({ ...applied.record, id: applied.id, thresholds: applied.thresholds, messageLink: applied.messageLink });
  } catch (error) {
    console.error('[SprintOverwatch] AUDIT LINE NOT WRITTEN for task', applied.taskId, 'record', applied.id, error instanceof Error ? error.message : error);
  }
}

// ─── Clean-up of untouched drafts, from a board event ────────────────────────

export const STALE_CHECK_EVERY_MS = 60 * 60 * 1000;

/**
 * Called from a board event. Looks at most once an hour per channel for automatic drafts nobody touched for 7 days: in "on" mode it cancels
 * them (with a reason, Undo restores them), in shadow mode it only logs which it would cancel. No timer: a quiet board is not looked at.
 */
function scheduleStaleSweep(channelId: string, deps: OverwatchDeps): void {
  const io = deps.boardIo;
  if (!io) return;
  const s = st();
  const now = deps.now();
  const last = s.staleCheckedAt.get(channelId);
  if (last !== undefined && now >= last && now - last < STALE_CHECK_EVERY_MS) return;
  s.staleCheckedAt.set(channelId, now);
  void (async () => {
    try {
      const { config } = await getOverwatchConfig(deps);
      const mode = effectiveAutoWrite(projectConfig(config, channelId));
      if (mode === 'off') return;
      const result = await sweepStale(io, channelId, mode === 'on');
      if (mode === 'on') {
        for (const c of result.cancelled) { s.autoLast.set(c.taskId, now); await storeApplied(deps, c); }
        return;
      }
      const fresh = result.found.filter(id => !s.staleSeen.has(id));
      if (fresh.length === 0) return;
      for (const id of fresh) s.staleSeen.add(id);
      await deps.appendEvent?.({ event: 'shadow_cleanup', ts: new Date(now).toISOString(), channelId, taskIds: fresh });
    } catch (error) {
      console.error('[SprintOverwatch] clean-up skipped:', error instanceof Error ? error.message : error);
    }
  })();
}

/**
 * While the writer is in shadow or on, every board change a person makes is logged with its time, so the shadow week can be compared with what people
 * really did (the board itself keeps only the last update time of a task). Changes the writer makes are not board events and are never logged here.
 */
function logBoardEvent(event: BoardEvent, deps: OverwatchDeps): void {
  if (!deps.appendEvent) return;
  const at = new Date(deps.now()).toISOString();
  void (async () => {
    try {
      const { config } = await getOverwatchConfig(deps);
      if (effectiveAutoWrite(projectConfig(config, event.channelId)) === 'off') return;
      const by = event.by ? st().names.get(event.by) ?? event.by : undefined;
      await deps.appendEvent!(event.kind === 'sprint_created'
        ? { event: 'board', ts: at, channelId: event.channelId, change: 'sprint_created', by }
        : { event: 'board', ts: at, channelId: event.channelId, change: 'task_changed', taskId: event.taskId, status: event.status, by });
    } catch { /* logging must never break the board */ }
  })();
}

// ─── A person answers a suggestion ───────────────────────────────────────────

export interface SuggestionRequest { action: 'accept' | 'dismiss'; channelId: string; messageId: string; question: 'feature' | 'delivery'; by: string }
export type SuggestionOutcome =
  | { ok: true; done: 'dismissed' | 'create_draft' | 'append_note' | 'start_task'; taskId?: string; writeId?: string }
  | { ok: false; status: 404 | 409; reason: string };

const refuse = (status: 404 | 409, reason: string): SuggestionOutcome => ({ ok: false, status, reason });
const answering = new Set<string>();

/**
 * Accept makes the change the writer would have made for that message. A person said yes, so confidence, the poster's role, whose task it is and the
 * 30-minute cool-down no longer apply. What stays: the writer must be on or in shadow, the message must still exist and pass the redaction pass,
 * the task must be open, a copy of existing work becomes a line on that task, the daily cap of drafts holds, and a message changes the board once.
 * Dismiss records the answer and touches nothing else. Both are recorded in the decision log, so the row keeps its state after a reload.
 */
export async function answerSuggestion(req: SuggestionRequest, deps: OverwatchDeps = defaultDeps): Promise<SuggestionOutcome> {
  if (!deps.readDecision || !deps.appendSuggestion) return refuse(404, 'not_found');
  const key = `${req.channelId}|${req.messageId}|${req.question}`;
  if (answering.has(key)) return refuse(409, 'in_progress');
  answering.add(key);
  try {
    const row = await deps.readDecision(req.channelId, req.messageId, req.question);
    if (!row) return refuse(404, 'not_found');
    if (!row.suggestion) return refuse(409, 'not_a_suggestion');
    if (row.suggestion !== 'open') return refuse(409, `already_${row.suggestion}`);
    const by = (req.by || 'a person').slice(0, 80);
    const answer = (state: 'accepted' | 'dismissed') => deps.appendSuggestion!({ ts: new Date(deps.now()).toISOString(), channelId: req.channelId, messageId: req.messageId, kind: req.question, state, by });
    if (req.action === 'dismiss') { await answer('dismissed'); return { ok: true, done: 'dismissed' }; }

    const io = deps.boardIo;
    if (!io || !deps.readMessage || !deps.readAutoWrites) return refuse(404, 'not_found');
    if (await currentAutoMode(deps, req.channelId) === 'off') return refuse(409, 'writer_off');
    if ((await deps.readAutoWrites(req.channelId)).some(w => w.messageId === req.messageId)) return refuse(409, 'already_changed');
    const message = await deps.readMessage(req.channelId, req.messageId);
    if (!message) return refuse(404, 'message_gone');
    const red = redactForJev(message.text);
    if (red.skip) return refuse(409, 'redaction');

    const now = deps.now();
    const messageLink = `message ${req.messageId} in ${req.channelId}`;
    const poster = { id: message.fromId, name: message.from, role: 'other' as PosterRole };
    const taskId = typeof row.picked?.taskId === 'string' ? row.picked.taskId : null;
    const decide = (tasks: BoardTask[], draftsToday: number): WriterAction => {
      if (req.question === 'delivery') {
        const t = taskId ? tasks.find(x => x.id === taskId) : undefined;
        if (!t) return { kind: 'suggest', question: 'delivery', reason: 'no_task' };
        if (t.status !== 'todo' && t.status !== 'in_progress') return { kind: 'suggest', question: 'delivery', reason: 'task_closed' };
        return { kind: 'append_note', taskId: t.id, line: noteLine({ text: red.text, messageLink, poster }, row.scores.delivery ?? 0), startTask: t.status === 'todo' && !!t.assigneeId && t.assigneeId === poster.id };
      }
      const title = draftTitle(red.text);
      if (title.length < 12) return { kind: 'suggest', question: 'feature', reason: 'medium_confidence' };
      const dup = findDuplicate(title, tasks);
      if (dup) return { kind: 'append_note', taskId: dup.id, line: noteLine({ text: red.text, messageLink, poster }, row.scores.feature ?? 0), startTask: false, becauseDuplicate: true };
      if (draftsToday >= WRITER.MAX_DRAFTS_PER_CHANNEL_PER_DAY) return { kind: 'suggest', question: 'feature', reason: 'daily_cap' };
      return {
        kind: 'create_draft', title, tags: [AUTO_TAG], sprint: BACKLOG,
        description: `${quote(red.text)}\n\nSource: ${messageLink}\nCreated by sprint automation after ${by} accepted a suggestion for a message by ${message.from}. Review, assign or move it to a sprint, or cancel it.`,
      };
    };
    const result = await decideAndApply(io, { channelId: req.channelId, messageId: req.messageId, messageLink, question: req.question, scores: row.scores as Record<string, number>, thresholds: thresholdsInForce(), lastWrites: new Map() }, decide);
    if (!result.applied) return refuse(409, result.action.kind === 'suggest' || result.action.kind === 'none' ? result.action.reason : 'refused');
    st().autoLast.set(result.applied.taskId, now);
    claimMessage(req.messageId);
    try {
      await deps.appendAutoWrite?.({ ...result.applied.record, id: result.applied.id, thresholds: result.applied.thresholds, messageLink, acceptedBy: by });
    } catch (error) {
      console.error('[SprintOverwatch] AUDIT LINE NOT WRITTEN for task', result.applied.taskId, 'record', result.applied.id, error instanceof Error ? error.message : error);
    }
    await answer('accepted');
    return { ok: true, done: result.applied.record.action as 'create_draft' | 'append_note' | 'start_task', taskId: result.applied.taskId, writeId: result.applied.id };
  } finally {
    answering.delete(key);
  }
}

// ─── Undo ────────────────────────────────────────────────────────────────────

export type UndoOutcome = UndoResult | { ok: false; reason: 'not_found' };

/** Takes one automatic change back, by the id on its audit line. A person's later work on the task wins: then nothing is changed. */
export async function undoAutoWrite(id: string, by: string, deps: OverwatchDeps = defaultDeps): Promise<UndoOutcome> {
  if (!deps.boardIo || !deps.readAutoWrites || !deps.appendUndone) return { ok: false, reason: 'not_found' };
  const found = (await deps.readAutoWrites(null)).find(w => w.id === id);
  if (!found) return { ok: false, reason: 'not_found' };
  const result = await undoWrite(deps.boardIo, found);
  if (result.ok) await deps.appendUndone({ id, ts: new Date(deps.now()).toISOString(), by });
  return result;
}

// ─── Board events: "acted on" ────────────────────────────────────────────────

export type BoardEvent =
  | { kind: 'sprint_created'; channelId: string; by?: string }
  | { kind: 'task_changed'; channelId: string; taskId: string; status: string; hasHowItWorks: boolean; by?: string };

/** Called by the code paths that change the board. Sync and cheap; the log write happens after. Never throws. */
export function recordBoardEvent(event: BoardEvent, deps: OverwatchDeps = defaultDeps): void {
  try {
    scheduleStaleSweep(event.channelId, deps);
    logBoardEvent(event, deps);
    const s = st();
    if (s.pending.size === 0 && event.kind !== 'sprint_created') return;
    const now = deps.now();
    if (event.kind === 'sprint_created') s.sprintCreatedAt.set(event.channelId, now);
    for (const [key, p] of [...s.pending]) {
      if (p.channelId !== event.channelId || now > p.deadline) continue;
      const hit = event.kind === 'sprint_created'
        ? p.kind === 'feature'
        : p.kind === 'delivery' && p.taskId === event.taskId && (event.status !== p.statusAtNote || (event.hasHowItWorks && !p.hadHowItWorks));
      if (!hit) continue;
      s.pending.delete(key);
      p.cancel?.();
      void writeActed(deps, p, event.by);
    }
  } catch { /* the board's own work must never fail because of overwatch */ }
}

/** One-line helpers for the board code paths. */
export function noteTaskChanged(task: Pick<CollabTask, 'id' | 'channelId' | 'status' | 'howItWorks'>, by?: string): void {
  recordBoardEvent({ kind: 'task_changed', channelId: task.channelId, taskId: task.id, status: task.status, hasHowItWorks: !!task.howItWorks, by });
}
export function noteSprintCreated(channelId: string, by?: string): void {
  recordBoardEvent({ kind: 'sprint_created', channelId, by });
}

// ─── Entry point used by the message handlers ────────────────────────────────

/**
 * Called beside scheduleSkillScoring for every posted message. Copies what it needs now (the channel object changes under the lock), then does
 * everything in a detached chain that first waits for the sender's channels transaction to end, so it can never be mistaken for a nested one.
 */
export function scheduleOverwatch(senderId: string, message: CollabMessage, channel: CollabChannel): void {
  void startOverwatch(senderId, message, channel);
}

/** The body of scheduleOverwatch, returning the promise of the detached work so a test can wait for it. Never throws, never rejects. */
export function startOverwatch(senderId: string, message: CollabMessage, channel: CollabChannel, deps: OverwatchDeps = defaultDeps, wait: () => Promise<void> = whenChannelsTransactionEnds): Promise<LogRecord[]> {
  try {
    const s = st();
    const before = (s.recent.get(channel.id) ?? []).filter(m => m.id !== message.id);
    const fromName = message.from?.name || '?';
    s.recent.set(channel.id, [...before, { id: message.id, from: fromName, text: (message.content || '').slice(0, 350) }].slice(-EARLIER_KEPT - 1));
    if (s.recent.size > 500) s.recent.delete(s.recent.keys().next().value as string);
    const people = peopleOf(channel);       // carries the channel's teamLeadId and each agent's status
    for (const person of people) s.names.set(person.id, person.name);
    if (s.names.size > 2000) s.names.delete(s.names.keys().next().value as string);
    if (message.metadata && (message.metadata as Record<string, unknown>).overwatch) return Promise.resolve([]);     // never score our own notes
    const input: OverwatchInput = {
      message: {
        id: message.id, channelId: channel.id, from: fromName, fromId: senderId, fromType: messageKind(senderId, channel, fromName),
        text: message.content || '', at: message.timestamp || new Date().toISOString(),
        crossChannel: !!message.metadata?.crossChannel,
      },
      earlier: before.slice(-EARLIER_KEPT).map(m => ({ from: m.from, text: m.text })),
      channelName: channel.name,
      people,
    };
    return (async () => {
      await wait();
      return runOverwatch(input, deps);
    })().catch(error => { console.error('[SprintOverwatch] skipped:', error instanceof Error ? error.message : error); return []; });
  } catch (error) {
    console.error('[SprintOverwatch] skipped:', error instanceof Error ? error.message : error);
    return Promise.resolve([]);
  }
}
