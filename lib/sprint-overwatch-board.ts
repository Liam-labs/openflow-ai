/**
 * Sprint overwatch: the board side of the writer. This is where a decision from lib/sprint-overwatch-writer.ts becomes a change to the task file.
 *
 *   One lock, one fresh read. The decision is made again inside the tasks-file lock from the board as it is NOW, because Jev took seconds to answer
 *   and the board may have moved (a person made the task, closed it, or the daily cap was reached). Only that second decision is applied.
 *   Only three things are ever written: a new task in the Backlog sprint, a progress line on an open task (and todo to in progress for the task's own
 *   owner), and the cancelling of a draft nobody touched for 7 days. Nothing is deleted, nothing is marked done or blocked, no owner is set.
 *   Every change is returned with the record the caller stores for the audit trail and for Undo.
 *
 * All file access goes through `BoardIo`, so tests run with a plain object and never touch the real task file.
 */
import type { CollabTask, CollabTasksData } from '@/lib/types';
import { resolveNewTaskSprint, BACKLOG_SENTINEL } from '@/lib/sprint-backlog';
import {
  AUTO_TAG, BACKLOG, STALE_CANCEL_REASON, staleAutoDrafts, undoStep,
  type AutoWriteRecord, type BoardTask, type WriterAction,
} from '@/lib/sprint-overwatch-writer';

/** The name written into `createdBy` and `cancelledBy` for what automation does. It is not a participant. */
export const OVERWATCH_ACTOR = 'sprint-overwatch';

export interface BoardIo {
  /** Runs `fn` while holding the tasks-file lock. */
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  read(): Promise<CollabTasksData>;
  write(data: CollabTasksData): Promise<void>;
  /** Tells the rest of DevFlow (live views) that a task changed. */
  emit(event: { action: 'create' | 'update'; task: CollabTask; channelId: string; statusChanged?: boolean }): void;
  now(): number;
  newId(): string;
}

/** What the writer sees of a channel's board. The Backlog sprint's id is shown to it as the word 'backlog'. */
export function boardTasks(data: CollabTasksData, channelId: string, lastWrites: ReadonlyMap<string, number>): BoardTask[] {
  const backlogIds = new Set((data.sprints ?? []).filter((s) => s.channelId === channelId && s.backlog === true).map((s) => s.id));
  return (data.tasks ?? []).filter((t) => t.channelId === channelId).map((t) => {
    const at = lastWrites.get(t.id);
    return {
      id: t.id, title: t.title, status: t.status, assigneeId: t.assigneeId, completedAt: t.completedAt, hasHowItWorks: !!t.howItWorks,
      tags: t.tags, sprintId: t.sprintId && backlogIds.has(t.sprintId) ? BACKLOG : t.sprintId, createdAt: t.createdAt, createdBy: t.createdBy, updatedAt: t.updatedAt,
      ...(at !== undefined ? { lastAutoWriteAt: new Date(at).toISOString() } : {}),
    };
  });
}

/** Drafts automation made in this channel since 00:00 UTC of the day `now` falls in. */
export function draftsMadeToday(data: CollabTasksData, channelId: string, now: number): number {
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return (data.tasks ?? []).filter((t) => t.channelId === channelId && t.tags?.includes(AUTO_TAG) && Date.parse(t.createdAt) >= midnight).length;
}

export interface WriteMeta {
  channelId: string;
  messageId: string;
  messageLink: string;
  question: 'feature' | 'delivery';
  scores: Record<string, number>;
  thresholds: Record<string, number>;
  /** Last automatic write per task id, in ms. */
  lastWrites: ReadonlyMap<string, number>;
  /** Drafts counted on top of the file, for shadow runs (a shadow draft is not in the file). */
  extraDraftsToday?: number;
}

export interface Applied {
  id: string;
  record: AutoWriteRecord;
  thresholds: Record<string, number>;
  messageLink: string;
  taskId: string;
}
export interface AppliedResult {
  /** The decision made under the lock. May differ from the one made before it. */
  action: WriterAction;
  /** Present only when something was written. */
  applied: Applied | null;
}

/**
 * Decide again under the lock, then apply. `decide` is the writer's decision function closed over the message and scores; it is called with the
 * fresh board and the fresh draft count.
 */
export async function decideAndApply(
  io: BoardIo,
  meta: WriteMeta,
  decide: (tasks: BoardTask[], draftsToday: number) => WriterAction,
): Promise<AppliedResult> {
  return io.withLock(async () => {
    const data = await io.read();
    const now = io.now();
    const tasks = boardTasks(data, meta.channelId, meta.lastWrites);
    const action = decide(tasks, draftsMadeToday(data, meta.channelId, now) + (meta.extraDraftsToday ?? 0));
    if (action.kind !== 'create_draft' && action.kind !== 'append_note') return { action, applied: null };

    const at = new Date(now).toISOString();
    const base = { ts: at, channelId: meta.channelId, messageId: meta.messageId, question: meta.question, scores: meta.scores };

    if (action.kind === 'create_draft') {
      const target = resolveNewTaskSprint(data, meta.channelId, BACKLOG_SENTINEL, OVERWATCH_ACTOR, undefined, now);
      if (!target.ok) return { action: { kind: 'suggest', question: meta.question, reason: 'daily_cap' }, applied: null };
      const maxSort = (data.tasks ?? []).filter((t) => t.channelId === meta.channelId && t.status === 'todo').reduce((m, t) => Math.max(m, t.sortOrder ?? 0), 0);
      const task: CollabTask = {
        id: io.newId(), channelId: meta.channelId, title: action.title, description: action.description, status: 'todo', priority: 'normal',
        sortOrder: maxSort + 1, createdBy: OVERWATCH_ACTOR, createdAt: at, updatedAt: at, tags: action.tags, sprintId: target.sprintId,
      };
      data.tasks.push(task);
      await io.write(data);
      io.emit({ action: 'create', task, channelId: meta.channelId });
      const record: AutoWriteRecord = { ...base, action: 'create_draft', taskId: task.id, before: { existed: false }, after: { status: 'todo' } };
      return { action, applied: { id: io.newId(), record, thresholds: meta.thresholds, messageLink: meta.messageLink, taskId: task.id } };
    }

    const task = (data.tasks ?? []).find((t) => t.id === action.taskId && t.channelId === meta.channelId);
    if (!task) return { action: { kind: 'suggest', question: meta.question, reason: 'no_task' }, applied: null };
    const before = { status: task.status, notes: task.notes ?? null, existed: true };
    task.notes = task.notes ? `${task.notes}\n${action.line}` : action.line;
    if (action.startTask && task.status === 'todo') task.status = 'in_progress';
    task.updatedAt = at;
    await io.write(data);
    io.emit({ action: 'update', task, channelId: meta.channelId, statusChanged: task.status !== before.status });
    const record: AutoWriteRecord = {
      ...base, action: action.startTask ? 'start_task' : 'append_note', taskId: task.id, before,
      after: { status: task.status, noteLine: action.line },
    };
    return { action, applied: { id: io.newId(), record, thresholds: meta.thresholds, messageLink: meta.messageLink, taskId: task.id } };
  });
}

// ─── Clean-up of untouched drafts ────────────────────────────────────────────

export interface StaleResult { found: string[]; cancelled: Applied[] }

/** Finds automatic drafts untouched for 7 days. With `apply` it cancels them (reason given, nothing deleted); without it only reports which. */
export async function sweepStale(io: BoardIo, channelId: string, apply: boolean): Promise<StaleResult> {
  return io.withLock(async () => {
    const data = await io.read();
    const now = io.now();
    const stale = staleAutoDrafts(boardTasks(data, channelId, new Map()), now);
    if (!apply || stale.length === 0) return { found: stale.map((t) => t.id), cancelled: [] };
    const at = new Date(now).toISOString();
    const cancelled: Applied[] = [];
    for (const s of stale) {
      const task = (data.tasks ?? []).find((t) => t.id === s.id);
      if (!task) continue;
      const before = { status: task.status, notes: task.notes ?? null, existed: true };
      task.status = 'cancelled';
      task.cancelReason = STALE_CANCEL_REASON;
      task.cancelledAt = at;
      task.cancelledBy = OVERWATCH_ACTOR;
      task.updatedAt = at;
      cancelled.push({
        id: io.newId(), taskId: task.id, thresholds: {}, messageLink: '',
        record: { ts: at, channelId, messageId: `cleanup:${task.id}`, question: 'cleanup', scores: {}, action: 'cancel_stale', taskId: task.id, before, after: { status: 'cancelled' } },
      });
    }
    if (cancelled.length > 0) {
      await io.write(data);
      for (const c of cancelled) {
        const task = data.tasks.find((t) => t.id === c.taskId);
        if (task) io.emit({ action: 'update', task, channelId, statusChanged: true });
      }
    }
    return { found: stale.map((t) => t.id), cancelled };
  });
}

// ─── Undo ────────────────────────────────────────────────────────────────────

export type UndoResult =
  | { ok: true; taskId: string }
  | { ok: false; reason: 'already_undone' | 'no_before' | 'task_missing' | 'task_changed' };

/**
 * Takes one automatic change back. A person's later work wins: if the task is no longer in the state the automation left it in (it was
 * assigned, moved, started or closed since), Undo refuses and changes nothing.
 */
export async function undoWrite(io: BoardIo, record: AutoWriteRecord): Promise<UndoResult> {
  const step = undoStep(record);
  if (step.kind === 'nothing') return { ok: false, reason: step.reason };
  return io.withLock(async () => {
    const data = await io.read();
    const task = (data.tasks ?? []).find((t) => t.id === step.taskId && t.channelId === record.channelId);
    if (!task) return { ok: false, reason: 'task_missing' } as const;
    const at = new Date(io.now()).toISOString();

    const previousStatus = task.status;
    if (step.kind === 'cancel_task') {
      const untouched = task.status === 'todo' && !task.assigneeId && task.tags?.includes(AUTO_TAG) && task.createdBy === OVERWATCH_ACTOR;
      if (!untouched) return { ok: false, reason: 'task_changed' } as const;
      task.status = 'cancelled';
      task.cancelReason = step.reason;
      task.cancelledAt = at;
      task.cancelledBy = OVERWATCH_ACTOR;
    } else {
      const left = record.after.status ?? record.before?.status;
      if (task.status !== left) return { ok: false, reason: 'task_changed' } as const;
      if (record.action === 'cancel_stale' && task.cancelledBy !== OVERWATCH_ACTOR) return { ok: false, reason: 'task_changed' } as const;
      task.status = step.status;
      if (record.action === 'cancel_stale') {
        delete task.cancelReason;
        delete task.cancelledAt;
        delete task.cancelledBy;
      }
      if (step.removeNoteLine && task.notes) {
        const kept = task.notes.split('\n').filter((l) => l !== step.removeNoteLine);
        if (kept.length > 0) task.notes = kept.join('\n'); else delete task.notes;
      }
    }
    task.updatedAt = at;
    await io.write(data);
    io.emit({ action: 'update', task, channelId: record.channelId, statusChanged: task.status !== previousStatus });
    return { ok: true, taskId: task.id } as const;
  });
}
