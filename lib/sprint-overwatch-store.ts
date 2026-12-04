/**
 * Sprint overwatch: the files. The config (what each project wants) and the decision log (what was scored and what came of it).
 *
 *   .AppData/sprint-overwatch/config.json      per-project settings (lib/sprint-overwatch-config.ts)
 *   .AppData/sprint-overwatch/decisions.jsonl  one line per scored message; append-only; one older file kept at 5 MB
 *   .AppData/sprint-overwatch/knowledge-candidates.jsonl  one line per message tagged as a knowledge candidate (ids and topic, never text); append-only
 *   .AppData/sprint-overwatch/auto-writes.jsonl  every change the board writer applied, and every Undo; append-only; never trimmed
 *
 * The log holds message ids, never message text. The panel shows a short snippet, looked up from the channel at read time.
 * "Acted on" is a second kind of line (`event: 'acted'`) so the log stays append-only; reading merges it onto the decision.
 * Every function takes an optional `dir` so tests never touch the real files.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { appPath } from '@/lib/app-paths';
import { withFileLock } from '@/lib/data-io';
import { readChannelMessages } from '@/lib/collab-message-io';
import {
  DEFAULT_CONFIG, parseConfigText, validateProject, type OverwatchConfig, type ProjectConfig,
} from '@/lib/sprint-overwatch-config';
import { cleanText, knowledgeCandidateLine, logRecord, selfGateLine, type KnowledgeCandidateRecord, type LogRecord, type SelfGateRecord } from '@/lib/sprint-overwatch-score';
import type { AutoWriteRecord } from '@/lib/sprint-overwatch-writer';

const LOG_MAX_BYTES = 5 * 1024 * 1024;
const defaultDir = () => appPath('.AppData', 'sprint-overwatch');
const configPath = (dir: string) => path.join(/*turbopackIgnore: true*/ dir, 'config.json');
const logPath = (dir: string) => path.join(/*turbopackIgnore: true*/ dir, 'decisions.jsonl');

// ─── Config ──────────────────────────────────────────────────────────────────

export interface LoadedConfig { config: OverwatchConfig; problem: string | null; updatedAt: string }

/** A missing or broken file means nothing is on. The broken file is left alone so it can be read and fixed. */
export async function loadConfig(dir = defaultDir()): Promise<LoadedConfig> {
  const file = configPath(dir);
  let text: string | null = null;
  let updatedAt = new Date(0).toISOString();
  try {
    text = await fs.readFile(file, 'utf8');
    updatedAt = (await fs.stat(file)).mtime.toISOString();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { config: structuredClone(DEFAULT_CONFIG), problem: 'The overwatch config cannot be read. Overwatch is off.', updatedAt };
  }
  const { config, problem } = parseConfigText(text);
  return { config, problem, updatedAt };
}

export type SaveResult = { ok: true; project: ProjectConfig; updatedAt: string } | { ok: false; field: string; error: string; status: number };

/**
 * Validates and stores one project's settings, leaving every other project as it was. Written to a temp file and renamed, so a
 * reader never sees half a file. A broken file on disk is not overwritten blindly: the save is refused and says why.
 */
export async function saveProject(channelId: string, input: unknown, dir = defaultDir()): Promise<SaveResult> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(channelId)) return { ok: false, field: 'channelId', error: 'That channel id is not valid.', status: 400 };
  const v = validateProject(input);
  if (!v.ok) return { ok: false, field: v.field, error: v.error, status: 400 };
  const file = configPath(dir);
  return withFileLock(file, async (): Promise<SaveResult> => {
    const current = await loadConfig(dir);
    if (current.problem) return { ok: false, field: '', error: `${current.problem} Fix or remove the file first, so nothing else is lost.`, status: 409 };
    // The panel does not know the board writer's switch: a save that does not mention it keeps what is on disk.
    const previous = current.config.projects[channelId];
    const mentionsAutoWrite = typeof input === 'object' && input !== null && 'autoWrite' in input;
    const mentionsSelfGate = typeof input === 'object' && input !== null && 'selfGate' in input;
    const project = { ...v.project, ...(previous && !mentionsAutoWrite ? { autoWrite: previous.autoWrite } : {}), ...(previous && !mentionsSelfGate ? { selfGate: previous.selfGate ?? 'shadow' } : {}) };
    const next: OverwatchConfig = { version: 1, projects: { ...current.config.projects, [channelId]: project } };
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, file);
    return { ok: true, project, updatedAt: (await fs.stat(file)).mtime.toISOString() };
  });
}

// ─── Log ─────────────────────────────────────────────────────────────────────

/** Appends one decision. Never throws: logging must not break a message. */
export async function appendLog(rec: LogRecord, dir = defaultDir()): Promise<void> {
  await appendLine(logRecord(rec), dir);
}

export interface ActedEvent { event: 'acted'; ts: string; channelId: string; messageId: string; kind: 'feature' | 'delivery'; actedBy: string }

/** Records that a nudge led to something: a sprint was created, or a task changed. */
export async function appendActed(e: Omit<ActedEvent, 'event'>, dir = defaultDir()): Promise<void> {
  await appendLine(JSON.stringify({ event: 'acted', ...e }), dir);
}

async function appendLine(line: string, dir: string): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = logPath(dir);
    const size = await fs.stat(file).then((st) => st.size).catch(() => 0);
    if (size > LOG_MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => undefined);
    await fs.appendFile(file, `${line}\n`);
  } catch { /* logging must never break delivery */ }
}

export type LogFilter = 'all' | 'flagged' | 'acted' | 'other';

/** The writer reasons for which a person can still say yes: the change has a clear target and only confidence, role, owner or timing held it back. */
export const SUGGESTION_REASONS = new Set(['medium_confidence', 'poster_not_allowed', 'lead_unproven', 'match_not_clear', 'someone_elses_task', 'cooldown', 'daily_cap', 'just_created', 'narrow_rule']);

/** A row a person can accept or dismiss: a suggestion with one of those reasons, or an action the writer would have taken in shadow mode. */
export function isSuggestion(r: Pick<LogRecord, 'auto'>): boolean {
  const a = r.auto;
  if (!a || a.applied) return false;
  if (a.action === 'suggest') return !!a.reason && SUGGESTION_REASONS.has(a.reason);
  return a.action === 'create_draft' || a.action === 'append_note' || a.action === 'start_task';
}

export interface SuggestionEvent { event: 'suggestion'; ts: string; channelId: string; messageId: string; kind: 'feature' | 'delivery'; state: 'accepted' | 'dismissed'; by: string }

/** Records a person's answer to a suggestion. Throws: an answer that is not saved must not look saved. */
export async function appendSuggestion(e: Omit<SuggestionEvent, 'event'>, dir = defaultDir()): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(logPath(dir), `${JSON.stringify({ event: 'suggestion', ...e })}\n`);
}
export interface LogRow extends LogRecord { snippet: string | null }
export interface LogView {
  rows: LogRow[];
  /** Counts over every line read for this channel, before the filter and the limit. */
  counts: { scored: number; flagged: number; actedOn: number; feature: number; delivery: number };
}

const FLAGGED = new Set(['fired', 'shadow']);
const SNIPPET_CHARS = 160;

async function readLines(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const file of [`${logPath(dir)}.1`, logPath(dir)]) {
    try { out.push(...(await fs.readFile(/*turbopackIgnore: true*/ file, 'utf8')).split('\n').filter(Boolean)); } catch { /* none yet */ }
  }
  return out;
}

/** Newest first. A damaged line is skipped. Snippets are looked up for the returned rows only. */
export async function readLog(channelId: string, opts: { filter?: LogFilter; limit?: number; dir?: string; snippets?: boolean } = {}): Promise<LogView> {
  const dir = opts.dir ?? defaultDir();
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const rows = new Map<string, LogRecord>();
  const acted = new Map<string, ActedEvent>();
  const answers = new Map<string, SuggestionEvent>();
  for (const line of await readLines(dir)) {
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.channelId !== channelId || typeof r.messageId !== 'string') continue;
    if (r.event === 'acted') { acted.set(`${r.kind}|${r.messageId}`, r as ActedEvent); continue; }
    if (r.event === 'suggestion') { answers.set(`${r.kind}|${r.messageId}`, r as SuggestionEvent); continue; }
    if (r.kind !== 'feature' && r.kind !== 'delivery') continue;
    rows.set(`${r.kind}|${r.messageId}`, r as LogRecord);
  }
  const all: LogRecord[] = [];
  for (const [key, r] of rows) {
    const a = acted.get(key);
    const base = a ? { ...r, actedOn: true, actedAt: a.ts, actedBy: a.actedBy } : r;
    const answer = answers.get(key);
    all.push(isSuggestion(r) ? { ...base, suggestion: answer ? answer.state : 'open', ...(answer ? { suggestionBy: answer.by } : {}) } : base);
  }
  all.sort((x, y) => (x.ts < y.ts ? 1 : x.ts > y.ts ? -1 : 0));
  const counts = {
    scored: all.length,
    flagged: all.filter((r) => FLAGGED.has(r.decision)).length,
    actedOn: all.filter((r) => r.actedOn).length,
    feature: all.filter((r) => r.kind === 'feature').length,
    delivery: all.filter((r) => r.kind === 'delivery').length,
  };
  const f = opts.filter ?? 'all';
  const shown = all
    .filter((r) => (f === 'flagged' ? FLAGGED.has(r.decision) : f === 'acted' ? !!r.actedOn : f === 'other' ? !FLAGGED.has(r.decision) : true))
    .slice(0, limit);

  let text = new Map<string, string>();
  if (opts.snippets !== false && shown.length > 0) {
    try {
      const want = new Set(shown.map((r) => r.messageId));
      const { messages } = await readChannelMessages(channelId);
      text = new Map(messages.filter((m) => want.has(m.id)).map((m) => [m.id, m.content ?? '']));
    } catch { /* the rows still show without a snippet */ }
  }
  return {
    rows: shown.map((r) => {
      const t = text.get(r.messageId);
      return { ...r, snippet: t === undefined ? null : cleanText(t).replace(/\s+/g, ' ').slice(0, SNIPPET_CHARS) };
    }),
    counts,
  };
}

// ─── Automatic board changes (the audit trail and Undo) ──────────────────────

const autoPath = (dir: string) => path.join(/*turbopackIgnore: true*/ dir, 'auto-writes.jsonl');

/** One applied change, as stored: the writer's record plus its id, the mode, and the limits in force when it was made. */
export interface StoredAutoWrite extends AutoWriteRecord {
  id: string;
  thresholds: Record<string, number>;
  /** The message text is never stored; the link and message id are enough to find it. */
  messageLink: string;
  /** Set when a person said yes to a suggestion; absent for fully automatic changes. */
  acceptedBy?: string;
}
export interface UndoneEvent { event: 'undone'; id: string; ts: string; by: string }
export interface AutoWriteView extends StoredAutoWrite { undone: boolean }

/** Appends one applied change. Unlike the decision log this one throws: a change the board made must not go unrecorded. */
export async function appendAutoWrite(rec: StoredAutoWrite, dir = defaultDir()): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(autoPath(dir), `${JSON.stringify(rec)}\n`);
}

export async function appendUndone(e: Omit<UndoneEvent, 'event'>, dir = defaultDir()): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(autoPath(dir), `${JSON.stringify({ event: 'undone', ...e })}\n`);
}

/** Every applied change for a channel (or all channels when channelId is null), newest first, with undone marked. A damaged line is skipped. */
export async function readAutoWrites(channelId: string | null, opts: { limit?: number; dir?: string } = {}): Promise<AutoWriteView[]> {
  const dir = opts.dir ?? defaultDir();
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 500));
  const written: StoredAutoWrite[] = [];
  const undone = new Map<string, UndoneEvent>();
  let text = '';
  try { text = await fs.readFile(autoPath(dir), 'utf8'); } catch { /* none yet */ }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let r: any;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r !== 'object' || typeof r.id !== 'string') continue;
    if (r.event === 'undone') { undone.set(r.id, r as UndoneEvent); continue; }
    if (typeof r.channelId !== 'string' || (channelId !== null && r.channelId !== channelId)) continue;
    written.push(r as StoredAutoWrite);
  }
  return written
    .map((r) => { const u = undone.get(r.id); return { ...r, undone: !!u, ...(u ? { undoneAt: u.ts, undoneBy: u.by } : {}) }; })
    .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
    .slice(0, limit);
}

/** Appends a line that is not a scored message (for example what the writer's clean-up would have done in shadow mode). Never throws. */
export async function appendEvent(event: Record<string, unknown>, dir = defaultDir()): Promise<void> {
  await appendLine(JSON.stringify(event), dir);
}

const knowledgePath = (dir: string) => path.join(/*turbopackIgnore: true*/ dir, 'knowledge-candidates.jsonl');

type KnowledgeCandidateListener = (rec: KnowledgeCandidateRecord, dir: string) => void;
const knowledgeListeners = new Set<KnowledgeCandidateListener>();

/** Subscribe to newly logged knowledge candidates (event-driven trigger for the batch runner; no polling). */
export function onKnowledgeCandidate(listener: KnowledgeCandidateListener): () => void {
  knowledgeListeners.add(listener);
  return () => { knowledgeListeners.delete(listener); };
}

/** Appends one knowledge candidate. The batch step that writes the article reads this file and the channel; nothing here polls. */
export async function appendKnowledgeCandidate(rec: KnowledgeCandidateRecord, dir = defaultDir()): Promise<void> {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(knowledgePath(dir), `${knowledgeCandidateLine(rec)}\n`);
    for (const listener of knowledgeListeners) {
      try { listener(rec, dir); } catch { /* a listener error must never break a message */ }
    }
  } catch { /* like the decision log: a failed write must not break a message */ }
}

export async function readKnowledgeCandidates(dir = defaultDir()): Promise<KnowledgeCandidateRecord[]> {
  let text: string;
  try { text = await fs.readFile(knowledgePath(dir), 'utf8'); } catch { return []; }
  const out: KnowledgeCandidateRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as KnowledgeCandidateRecord); } catch { /* a torn line is skipped, never fatal */ }
  }
  return out;
}

const selfGatePath = (dir: string) => path.join(/*turbopackIgnore: true*/ dir, 'self-gates.jsonl');

/** Appends one self-imposed-gate candidate (ids and score only). Read by the shadow review; nothing here polls. */
export async function appendSelfGate(rec: SelfGateRecord, dir = defaultDir()): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.appendFile(selfGatePath(dir), `${selfGateLine(rec)}\n`);
}

/** Bounded commissioning history for restart-safe self-gate cooldowns. No message text is stored. */
export async function readSelfGateTail(dir = defaultDir()): Promise<string[]> {
  try {
    const handle = await fs.open(selfGatePath(dir), 'r');
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - 512 * 1024);
      const buf = Buffer.alloc(size - start);
      await handle.read(buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      return (start ? lines.slice(1) : lines).filter(Boolean);
    } finally { await handle.close(); }
  } catch { return []; }
}
