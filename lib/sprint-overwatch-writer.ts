/**
 * Sprint overwatch: the board writer's decisions. Pure: no files, no network, no clock except the `now` it is given.
 *
 * The scorers (sprint-overwatch-score.ts) say what a message means. This module decides what the board may do about it:
 *
 *   High confidence   create a draft task in the Backlog, or add a progress note to a task (and move todo to in progress)
 *   Medium            suggest (the quiet notes that already exist)
 *   Low               nothing
 *
 * Fixed limits, from the design (plans/sprint-overwatch/Auto-board-design.md):
 *   - Automation never marks a task done, blocked or deleted. Jev cannot tell finished from in progress.
 *   - Only the owner, the Team Lead and the Architect can cause a new draft task.
 *   - One automatic action per message, 5 drafts per channel per day, 1 automatic note per task per 30 minutes.
 *   - A draft nobody touches for 7 days is cancelled by automation (and can be undone).
 *   - Every input text must already have passed sprint-overwatch-redact.ts. Nothing here sends anything anywhere.
 *
 * Changing a threshold means rerunning the backtest first (plans/sprint-overwatch).
 */

import { cleanText, MAX_TEXT, stripQuotedExamples, type DeliveryScore, type FeatureScore, type TaskView } from '@/lib/sprint-overwatch-score';
import { DELIVERY_GATE, NONE_COVERS_MIN } from '@/lib/sprint-overwatch-config';

// ─── Thresholds ──────────────────────────────────────────────────────────────

export const WRITER = {
  /** Question A, high tier: both new-work scores and "no sprint covers this". */
  A_HIGH_FEATURE: 0.8,
  /** 0.9, not 0.8 (1 Nov): the three live drafts that were follow-ups on a running thread all scored 0.81 to 0.89; every real new-work draft scored 0.90 or more. The 25 Oct backtest is unchanged (6 of 6). */
  A_HIGH_NONE: 0.9,
  /** Question A, medium tier: today's "normal" feature setting. */
  A_MEDIUM_FEATURE: 0.5,
  /** Question B, high tier: delivery score, task match, and the lead over the second-best task. */
  B_HIGH_DELIVERY: 0.9,
  B_HIGH_MATCH: 0.7,
  B_HIGH_MARGIN: 0.2,
  /** Question B, medium tier: the live delivery gate and today's "normal" match. */
  B_MEDIUM_DELIVERY: DELIVERY_GATE,
  B_MEDIUM_MATCH: 0.5,
  /** When a task code or id is named in the message, the delivery question alone decides. */
  B_CODE_HIGH_DELIVERY: 0.9,
  MAX_DRAFTS_PER_CHANNEL_PER_DAY: 5,
  NOTE_COOLDOWN_MINUTES: 30,
  /** A task its poster created less than this long ago is never the target of that poster's progress note: the message announces the task, it does not report on it. */
  JUST_CREATED_MINUTES: 30,
  DRAFT_STALE_DAYS: 7,
  TITLE_MAX: 100,
  QUOTE_MAX: 300,
  NOTE_SNIPPET_MAX: 200,
  /** Share of words two titles must have in common to count as the same piece of work. */
  DUPLICATE_OVERLAP: 0.6,
  /** ...and at least this many words, so a two-word task title cannot absorb a longer message that shares two words. */
  DUPLICATE_MIN_SHARED: 3,
} as const;

export const AUTO_TAG = 'auto';
export const BACKLOG = 'backlog';

// ─── Inputs ──────────────────────────────────────────────────────────────────

/** Who posted. `owner` is the human owner, `team_lead` the channel's lead, `architect` the Architect role. */
export type PosterRole = 'owner' | 'team_lead' | 'architect' | 'other';

export interface Poster {
  id: string;
  name: string;
  role: PosterRole;
}

/** A task as the writer sees it. `tags` and `sprintId` are needed to find automatic drafts and Backlog work. */
export interface BoardTask extends TaskView {
  tags?: string[];
  /** 'backlog' for the Backlog sprint, otherwise a sprint id. */
  sprintId?: string;
  createdAt?: string;
  /** Participant id of whoever created the task. */
  createdBy?: string;
  updatedAt?: string;
  /** When automation last wrote to this task. */
  lastAutoWriteAt?: string;
}

export interface WriterContext {
  poster: Poster;
  /** The message text AFTER redaction. */
  text: string;
  /** A link to the source message, for the audit line. */
  messageLink: string;
  now: number;
  /** Every task in the channel, including Backlog drafts. */
  tasks: BoardTask[];
  /** Drafts automation has created in this channel since the start of the current day. */
  draftsToday: number;
}

// ─── Outputs ─────────────────────────────────────────────────────────────────

export type SuggestReason =
  | 'medium_confidence'
  | 'poster_not_allowed'
  | 'title_unclear'
  | 'daily_cap'
  | 'lead_unproven'
  | 'match_not_clear'
  | 'task_closed'
  | 'someone_elses_task'
  | 'cooldown'
  | 'just_created'
  | 'no_task'
  | 'narrow_rule';

export type WriterAction =
  | { kind: 'create_draft'; title: string; description: string; tags: string[]; sprint: typeof BACKLOG }
  | { kind: 'append_note'; taskId: string; line: string; startTask: boolean; becauseDuplicate?: boolean }
  | { kind: 'suggest'; question: 'feature' | 'delivery'; reason: SuggestReason }
  | { kind: 'none'; question: 'feature' | 'delivery'; reason: 'below_threshold' | 'covered' | 'disabled' };

// ─── Poster permission ───────────────────────────────────────────────────────

/** Only the owner, the Team Lead and the Architect can cause a draft. Anyone else gets a suggestion. */
export function canCauseDraft(role: PosterRole): boolean {
  return role === 'owner' || role === 'team_lead' || role === 'architect';
}

/**
 * The narrow switch-on rule (Jack, 9 Nov, task 8c86f708). It runs AFTER the two decisions, so every other rule (top tier, duplicate, cool-down,
 * daily cap) has already had its say. The only change the writer may make by itself is an unassigned Backlog draft from a message by the owner.
 * Anything else it would have done becomes a suggestion for an agent: a draft caused by a lead or an architect, and every note on an existing
 * task (a duplicate of one, a progress line, a start). It never closes, assigns, blocks or unblocks, and it never reaches the owner as a question.
 */
export function narrowRule(action: WriterAction, poster: Pick<Poster, 'role'>): WriterAction {
  if (action.kind === 'create_draft') {
    return poster.role === 'owner' ? action : { kind: 'suggest', question: 'feature', reason: 'poster_not_allowed' };
  }
  if (action.kind === 'append_note') {
    return { kind: 'suggest', question: action.becauseDuplicate ? 'feature' : 'delivery', reason: 'narrow_rule' };
  }
  return action;
}

// ─── Words and duplicates ────────────────────────────────────────────────────

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'then', 'have', 'has', 'are', 'was', 'will', 'can', 'not', 'but', 'its', 'our', 'you', 'your', 'all', 'new', 'add', 'make', 'need', 'needs', 'please', 'should', 'would', 'could', 'when', 'what', 'which', 'also', 'one', 'out']);

/** Lower-case words of three or more letters or digits, without common filler. */
export function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of (text ?? '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** Share of the smaller word set found in the larger one, 0 to 1. Zero when either side has no words. */
export function overlap(a: string, b: string): number {
  return overlapStats(a, b).ratio;
}

/** Words in common, and that number as a share of the smaller word set. */
export function overlapStats(a: string, b: string): { common: number; ratio: number } {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return { common: 0, ratio: 0 };
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return { common, ratio: common / Math.min(wa.size, wb.size) };
}

const MENTION_OR_MARKUP = /(?:@\w[\w.-]*|[*_`>#]+|\[[^\]]*\]\([^)]*\))/g;

const ADDRESS = /^(?:[A-Z][A-Za-z]+(?:\s*(?:,|and|&)\s*[A-Z][A-Za-z]+)*),\s+/;
const _OWNER_RE = (process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || 'owner').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FROM_OWNER = new RegExp(`,?\\s*from (?:${_OWNER_RE}|the owner|owner)\\b`, 'gi');
const REQUEST = /\b(?:please|need|needs|want|wants|would like|should|must|build|create|add|fix|design|redesign|write|set up|resume|check|assess|research|make|remove|move|replace|rework|investigate|document|test)\b/i;
const IMPERATIVE = /^(?:build|create|add|fix|design|redesign|write|set up|resume|check|assess|research|make|remove|move|replace|rework|investigate|document|test|update|extend|stop|put|use|give|show)\b/i;
const ABOUT_A_PERSON = new RegExp(`^(?:he|she|they|it|i|we|${_OWNER_RE}|in the|for decision|here|new task)\\b`, 'i');
const NOT_A_TASK = /^(?:yes|yeah|thanks|thank you|agreed?|ok(?:ay)?|great|done|noted|sure)\b/i;

function sentences(text: string): string[] {
  const cleaned = (text ?? '').replace(MENTION_OR_MARKUP, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.split(/(?<=[.!?])\s+|\n/).map((x) => x.trim()).filter(Boolean);
}

function tidySentence(raw: string): string {
  let t = raw.trim();
  while (ADDRESS.test(t)) t = t.replace(ADDRESS, '');
  t = t.replace(FROM_OWNER, '').replace(/^please\s+/i, '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  return t[0].toUpperCase() + t.slice(1);
}

/** A title worth putting on the board: at least five words and 25 characters, and not a greeting or an acknowledgement. */
export function titleIsUsable(title: string): boolean {
  const t = (title ?? '').trim();
  if (t.length < 25) return false;
  if (t.split(/\s+/).length < 5) return false;
  if (NOT_A_TASK.test(t)) return false;
  if (/\bhere\.?$/i.test(t)) return false;
  return true;
}

/**
 * The best sentence among the first four, without names, mentions, markdown or "from the owner": the first one that asks for something,
 * else the first usable one, at most TITLE_MAX characters. Empty when none is usable.
 */
export function draftTitle(text: string): string {
  const candidates = sentences(stripQuotedExamples(text)).slice(0, 4).map(tidySentence).filter(titleIsUsable);
  // 1) a sentence that starts with a request verb ("Redesign the PA page"), 2) one that asks for something and is not about a person,
  // 3) the first usable one.
  const pick = candidates.find((c) => IMPERATIVE.test(c))
    ?? candidates.find((c) => REQUEST.test(c) && !ABOUT_A_PERSON.test(c))
    ?? candidates[0] ?? '';
  if (pick.length <= WRITER.TITLE_MAX) return pick;
  const cut = pick.slice(0, WRITER.TITLE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 40 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function quote(text: string): string {
  const cleaned = (text ?? '').replace(/\s+/g, ' ').trim();
  return cleaned.length <= WRITER.QUOTE_MAX ? cleaned : `${cleaned.slice(0, WRITER.QUOTE_MAX - 1).trimEnd()}…`;
}

/** The task whose title is closest to the draft, when it passes DUPLICATE_OVERLAP. Searches open work, the Backlog and recent automatic drafts. */
export function findDuplicate(title: string, tasks: BoardTask[]): BoardTask | null {
  let best: { t: BoardTask; o: number } | null = null;
  for (const t of tasks) {
    if (t.status === 'cancelled') continue;
    if (t.status === 'done') continue;
    const { common, ratio: o } = overlapStats(title, t.title);
    if (common >= WRITER.DUPLICATE_MIN_SHARED && o >= WRITER.DUPLICATE_OVERLAP && (!best || o > best.o)) best = { t, o };
  }
  return best ? best.t : null;
}

// ─── Naming a task in the message (code first, no Jev) ───────────────────────

/** Task codes such as OW7, SA2, W2 or BUG-51 at the start of a title, followed by a colon or a space. */
const CODE_AT_START = /^([A-Z]{1,6}-?\d{1,3}[a-z]?)(?=[:\s])/;

export function taskCode(title: string): string | null {
  const m = CODE_AT_START.exec(title ?? '');
  return m ? m[1] : null;
}

/**
 * The one task a message names by id (the first 8 characters) or by code. Returns null when none is named, or when the
 * name fits two or more tasks (never guess between them).
 */
export function taskNamedIn(text: string, tasks: BoardTask[]): BoardTask | null {
  const found = new Map<string, BoardTask>();
  const t = text ?? '';
  for (const task of tasks) {
    if (task.status === 'cancelled') continue;
    const idPrefix = task.id.slice(0, 8);
    if (idPrefix.length === 8 && new RegExp(`\\b${idPrefix}\\b`, 'i').test(t)) found.set(task.id, task);
    const code = taskCode(task.title);
    if (code && new RegExp(`(?<![A-Za-z0-9-])${code.replace(/[-]/g, '[- ]?')}(?![A-Za-z0-9])`).test(t)) found.set(task.id, task);
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

// ─── Question A: new work ────────────────────────────────────────────────────

export function decideFeatureWrite(score: FeatureScore, ctx: WriterContext, enabled = true): WriterAction {
  const value = Math.min(score.feature, score.newWork);
  if (!enabled) return { kind: 'none', question: 'feature', reason: 'disabled' };
  if (!(value >= WRITER.A_MEDIUM_FEATURE)) return { kind: 'none', question: 'feature', reason: 'below_threshold' };
  if (!(score.noneCovers >= NONE_COVERS_MIN)) return { kind: 'none', question: 'feature', reason: 'covered' };

  const high = score.feature >= WRITER.A_HIGH_FEATURE && score.newWork >= WRITER.A_HIGH_FEATURE && score.noneCovers >= WRITER.A_HIGH_NONE;
  if (!high) return { kind: 'suggest', question: 'feature', reason: 'medium_confidence' };
  if (!canCauseDraft(ctx.poster.role)) return { kind: 'suggest', question: 'feature', reason: 'poster_not_allowed' };

  const title = draftTitle(ctx.text);
  if (!titleIsUsable(title)) return { kind: 'suggest', question: 'feature', reason: 'title_unclear' };

  // A close match to existing work becomes a note on that task, never a second task.
  const dup = findDuplicate(title, ctx.tasks);
  if (dup) {
    if (isCoolingDown(dup, ctx.now)) return { kind: 'suggest', question: 'feature', reason: 'cooldown' };
    return {
      kind: 'append_note',
      taskId: dup.id,
      line: noteLine(ctx, score.feature),
      startTask: false,
      becauseDuplicate: true,
    };
  }
  if (ctx.draftsToday >= WRITER.MAX_DRAFTS_PER_CHANNEL_PER_DAY) return { kind: 'suggest', question: 'feature', reason: 'daily_cap' };

  return {
    kind: 'create_draft',
    title,
    description: `${quote(ctx.text)}\n\nSource: ${ctx.messageLink}\nCreated by sprint automation from a message by ${ctx.poster.name} (new-work score ${value.toFixed(2)}). Review, assign or move it to a sprint, or cancel it.`,
    tags: [AUTO_TAG],
    sprint: BACKLOG,
  };
}

// ─── Question B: progress on a task ──────────────────────────────────────────

/** The lead of the best task over the second, rounded to three places so that 0.7 - 0.5 counts as 0.2 and not 0.19999999999999996. */
export function lead(best: number, second: number): number {
  return Math.round((best - second) * 1000) / 1000;
}

function isOpen(t: TaskView): boolean {
  return t.status === 'todo' || t.status === 'in_progress';
}

function isCoolingDown(t: BoardTask, now: number): boolean {
  if (!t.lastAutoWriteAt) return false;
  const at = Date.parse(t.lastAutoWriteAt);
  if (!Number.isFinite(at)) return false;
  // A time in the future means the clock stepped back: still cooling down.
  return now < at || now - at < WRITER.NOTE_COOLDOWN_MINUTES * 60_000;
}

export function noteLine(ctx: Pick<WriterContext, 'text' | 'messageLink' | 'poster'>, score: number): string {
  const snippet = (ctx.text ?? '').replace(/\s+/g, ' ').trim().slice(0, WRITER.NOTE_SNIPPET_MAX);
  return `Sprint automation, from a message by ${ctx.poster.name} (score ${score.toFixed(2)}): "${snippet}" ${ctx.messageLink}`;
}

/**
 * Decide the board action for a progress report.
 * `score` is Jev's reading (null when the scorer found nothing to rank); `named` is the task the text names by code or id.
 */
export function decideDeliveryWrite(score: DeliveryScore | null, ctx: WriterContext, enabled = true): WriterAction {
  if (!enabled) return { kind: 'none', question: 'delivery', reason: 'disabled' };
  const delivery = score?.delivery ?? 0;
  if (!(delivery >= WRITER.B_MEDIUM_DELIVERY)) return { kind: 'none', question: 'delivery', reason: 'below_threshold' };

  // Only the part of the message Jev scored may name a task: a task mentioned after the cut was never part of what was judged
  // (the 25 Oct end-of-day summary named OW4 in its last line, "still open, not started").
  const named = taskNamedIn(cleanText(ctx.text).slice(0, MAX_TEXT), ctx.tasks);
  const task: BoardTask | null = named ?? (score?.task ? ctx.tasks.find((t) => t.id === score.task!.id) ?? null : null);
  if (!task) return { kind: 'suggest', question: 'delivery', reason: 'no_task' };
  // A named task needs only the delivery question. A Jev-chosen task also needs the match.
  const match = named ? 1 : score?.match ?? 0;
  if (!named && !(match >= WRITER.B_MEDIUM_MATCH)) return { kind: 'none', question: 'delivery', reason: 'below_threshold' };

  // Automation never writes to a task that is already closed.
  if (!isOpen(task)) return { kind: 'suggest', question: 'delivery', reason: 'task_closed' };

  // The message that announces a task its poster has just created reports no progress on it.
  if (task.createdBy && task.createdBy === ctx.poster.id && Number.isFinite(Date.parse(task.createdAt ?? '')) && ctx.now - Date.parse(task.createdAt!) < WRITER.JUST_CREATED_MINUTES * 60_000) {
    return { kind: 'suggest', question: 'delivery', reason: 'just_created' };
  }

  const highDelivery = named ? delivery >= WRITER.B_CODE_HIGH_DELIVERY : delivery >= WRITER.B_HIGH_DELIVERY;
  if (!highDelivery) return { kind: 'suggest', question: 'delivery', reason: 'medium_confidence' };

  if (!named) {
    if (!(match >= WRITER.B_HIGH_MATCH)) return { kind: 'suggest', question: 'delivery', reason: 'medium_confidence' };
    // The lead over the second-best task must be proven. A score without it is not proof.
    if (typeof score?.second !== 'number') return { kind: 'suggest', question: 'delivery', reason: 'lead_unproven' };
    if (!(lead(match, score.second) >= WRITER.B_HIGH_MARGIN)) return { kind: 'suggest', question: 'delivery', reason: 'match_not_clear' };
  }

  // Whose task? The owner of the task, an unowned task, the Team Lead and the owner may write to it.
  const posterOwns = !!task.assigneeId && task.assigneeId === ctx.poster.id;
  const mayWrite = posterOwns || !task.assigneeId || ctx.poster.role === 'team_lead' || ctx.poster.role === 'owner';
  if (!mayWrite) return { kind: 'suggest', question: 'delivery', reason: 'someone_elses_task' };

  if (isCoolingDown(task, ctx.now)) return { kind: 'suggest', question: 'delivery', reason: 'cooldown' };

  return {
    kind: 'append_note',
    taskId: task.id,
    line: noteLine(ctx, delivery),
    // Only the task's own assignee starting work moves it. The status never goes further than in progress.
    startTask: task.status === 'todo' && posterOwns,
  };
}

// ─── Clean-up of untouched automatic drafts ──────────────────────────────────

/** Backlog tasks created by automation, still todo, with no owner, and not touched for DRAFT_STALE_DAYS. */
export function staleAutoDrafts(tasks: BoardTask[], now: number): BoardTask[] {
  const limit = WRITER.DRAFT_STALE_DAYS * 24 * 60 * 60_000;
  return tasks.filter((t) => {
    if (!t.tags?.includes(AUTO_TAG)) return false;
    if (t.status !== 'todo' || t.assigneeId) return false;
    if (t.sprintId !== BACKLOG) return false;
    const touched = Date.parse(t.updatedAt ?? t.createdAt ?? '');
    if (!Number.isFinite(touched)) return false;
    return now >= touched && now - touched >= limit;
  });
}

export const STALE_CANCEL_REASON = 'Not picked up in 7 days (sprint automation). Undo restores it.';

// ─── Audit record and undo ───────────────────────────────────────────────────

export interface AutoWriteRecord {
  ts: string;
  channelId: string;
  messageId: string;
  question: 'feature' | 'delivery' | 'cleanup';
  scores: Record<string, number>;
  action: 'create_draft' | 'append_note' | 'start_task' | 'cancel_stale';
  taskId: string;
  before: { status?: TaskView['status']; notes?: string | null; existed: boolean } | null;
  after: { status?: TaskView['status']; noteLine?: string };
  undoneAt?: string;
  undoneBy?: string;
}

export type UndoStep =
  | { kind: 'cancel_task'; taskId: string; reason: string }
  | { kind: 'restore_task'; taskId: string; status: TaskView['status']; removeNoteLine?: string }
  | { kind: 'nothing'; reason: 'already_undone' | 'no_before' };

/** What the board must do to take an automatic change back. Deletes nothing: a created draft is cancelled with a reason. */
export function undoStep(record: AutoWriteRecord): UndoStep {
  if (record.undoneAt) return { kind: 'nothing', reason: 'already_undone' };
  if (record.action === 'create_draft') return { kind: 'cancel_task', taskId: record.taskId, reason: 'Undone by a person (sprint automation draft).' };
  if (!record.before) return { kind: 'nothing', reason: 'no_before' };
  if (record.action === 'cancel_stale') return { kind: 'restore_task', taskId: record.taskId, status: record.before.status ?? 'todo' };
  return {
    kind: 'restore_task',
    taskId: record.taskId,
    status: record.before.status ?? 'todo',
    removeNoteLine: record.after.noteLine,
  };
}
