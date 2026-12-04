/**
 * Closing a task without finishing it (sprint discipline, piece A).
 *
 * A task used to be todo, in progress or done, so a sprint with leftover work could only be closed by
 * marking unfinished work "done". Two honest exits now exist:
 *   - cancel: the task will not be done; a written reason is required and kept on the task.
 *   - carry:  the task moves to a named, unfinished sprint in the same channel; where it came from is kept.
 *
 * Both are pure over the tasks file contents. The caller holds the task-store lock, writes `data` only
 * when the result is ok, and fires its own effects. "Done" is never inferred: only an owner's complete
 * (or an explicit update to done) puts a task in that state.
 */

import { applyCarryCode, resolveTaskRef } from '@/lib/board-codes';
import { nextTaskRevision } from './task-completion';
import type { CollabSprint, CollabTask, CollabTasksData } from './types';

export const MAX_CANCEL_REASON_LENGTH = 1000;

export type ClosureResult =
  | { ok: true; task: CollabTask; completedSprintId?: string }
  | { ok: false; statusCode: 400 | 404 | 409; error: string };

/** A task that needs no more work: finished or deliberately cancelled. */
export function isFinishedTask(task: Pick<CollabTask, 'status'>): boolean {
  return task.status === 'done' || task.status === 'cancelled';
}

/**
 * The board and the sprint driver use the same finished-work rule.
 * A persisted completion is still eligible for its notice after the board commits.
 */
export function sprintWorkFinished(
  sprint: Pick<CollabSprint, 'id' | 'channelId' | 'status' | 'backlog'>,
  tasks: CollabTask[],
): boolean {
  if (sprint.backlog || sprint.status === 'cancelled') return false;
  const sprintTasks = tasks.filter(task => task.channelId === sprint.channelId && task.sprintId === sprint.id);
  return sprintTasks.some(task => task.status === 'done') && sprintTasks.every(isFinishedTask);
}

/**
 * Complete the sprint when its last open task has just been finished, cancelled or carried away.
 * It needs at least one done task: a sprint whose every task was cancelled did no work, so closing it is a
 * deliberate act (sprints.complete or cancelling the sprint), not a side effect. Returns the id when it closed one.
 */
export function autoCompleteSprint(data: CollabTasksData, sprintId: string | undefined, nowMs: number = Date.now()): string | undefined {
  if (!sprintId) return undefined;
  const sprint = (data.sprints || []).find(s => s.id === sprintId);
  if (!sprint || sprint.status === 'completed' || !sprintWorkFinished(sprint, data.tasks)) return undefined;

  sprint.status = 'completed';
  sprint.updatedAt = new Date(nowMs).toISOString();
  return sprint.id;
}

/** The reason as it will be stored, or an error message when it is missing, blank or too long. */
export function normaliseCancelReason(reason: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  if (typeof reason !== 'string' || reason.trim() === '') {
    return { ok: false, error: 'reason is required to cancel a task: say in a sentence why it will not be done.' };
  }
  const trimmed = reason.trim();
  if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
    return { ok: false, error: `reason is too long (${trimmed.length} characters, the limit is ${MAX_CANCEL_REASON_LENGTH}).` };
  }
  return { ok: true, reason: trimmed };
}

export interface CancelRequest {
  channelId: string;
  taskId: string;
  participantId: string;
  reason: unknown;
}

export function applyTaskCancel(data: CollabTasksData, req: CancelRequest, nowMs: number = Date.now()): ClosureResult {
  const task = data.tasks.find(t => t.id === req.taskId && t.channelId === req.channelId);
  if (!task) {
    return { ok: false, statusCode: 404, error: `Task not found: ${req.taskId}. Fetch current state via /api/collab/tasks?channelId=${req.channelId}` };
  }
  if (task.status === 'cancelled') {
    return { ok: false, statusCode: 409, error: 'Task is already cancelled.' };
  }
  if (task.status === 'done') {
    return { ok: false, statusCode: 409, error: 'Task is already done; only unfinished work can be cancelled.' };
  }
  const reason = normaliseCancelReason(req.reason);
  if (!reason.ok) return { ok: false, statusCode: 400, error: reason.error };

  const at = new Date(nowMs).toISOString();
  task.status = 'cancelled';
  task.cancelReason = reason.reason;
  task.cancelledAt = at;
  task.cancelledBy = req.participantId;
  task.updatedAt = nextTaskRevision(task.updatedAt, nowMs);
  const completedSprintId = autoCompleteSprint(data, task.sprintId, nowMs);
  return { ok: true, task, completedSprintId };
}

export interface CarryRequest {
  channelId: string;
  taskId: string;
  participantId: string;
  targetSprintId: unknown;
}

export function applyTaskCarry(data: CollabTasksData, req: CarryRequest, nowMs: number = Date.now()): ClosureResult {
  // The card may be named by its id, its code or a code it used to have (lib/board-codes.ts).
  const found = resolveTaskRef(data.tasks, req.channelId, req.taskId);
  const task = found.ok ? found.task : undefined;
  if (!task) {
    return { ok: false, statusCode: 404, error: `Task not found: ${req.taskId}. Fetch current state via /api/collab/tasks?channelId=${req.channelId}` };
  }
  if (isFinishedTask(task)) {
    return { ok: false, statusCode: 409, error: `Task is already ${task.status}; only unfinished work can be carried to another sprint.` };
  }
  if (typeof req.targetSprintId !== 'string' || req.targetSprintId === '') {
    return { ok: false, statusCode: 400, error: 'targetSprintId is required to carry a task: name the sprint that takes it.' };
  }

  const target = (data.sprints || []).find(s => s.id === req.targetSprintId);
  if (!target) {
    return { ok: false, statusCode: 400, error: `targetSprintId references an unknown sprint: ${req.targetSprintId}.` };
  }
  if (target.channelId !== req.channelId) {
    return { ok: false, statusCode: 400, error: 'A task can only be carried to a sprint in its own channel.' };
  }
  if (target.status === 'completed' || target.status === 'cancelled') {
    return { ok: false, statusCode: 409, error: `Sprint "${target.name}" is ${target.status}; carry the task to a planned or active sprint.` };
  }
  if (task.sprintId === target.id) {
    return { ok: false, statusCode: 409, error: `Task is already in sprint "${target.name}".` };
  }

  const fromSprint = task.sprintId ? (data.sprints || []).find(s => s.id === task.sprintId) : undefined;
  const fromSprintId = task.sprintId;
  const at = new Date(nowMs).toISOString();
  if (fromSprintId) {
    task.carriedFrom = { sprintId: fromSprintId, sprintName: fromSprint?.name ?? '', at, by: req.participantId };
  }
  task.sprintId = target.id;
  // The card takes the new sprint's next code and keeps the old ones, so any code it ever had still finds it.
  applyCarryCode(task, target, data.tasks);
  // A phase belongs to one sprint, so the task arrives without one; the new sprint's owner places it.
  task.phaseId = undefined;
  task.updatedAt = nextTaskRevision(task.updatedAt, nowMs);
  // The source sprint may have just lost its last open task.
  const completedSprintId = autoCompleteSprint(data, fromSprintId, nowMs);
  return { ok: true, task, completedSprintId };
}
