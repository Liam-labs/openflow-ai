/**
 * Giving a task an owner (sprint discipline, piece C support).
 *
 * `tasks.claim` only lets a participant take work for themselves, and `tasks.update` never changed the owner, so a
 * Team Lead could not hand a task to someone. `assign` does: it names one member of the channel as the owner.
 * The reminders (lib/task-nudge.ts) go to that owner, so a task with no owner is the one thing the chain cannot reach.
 *
 * Pure over the tasks file contents. The caller holds the task-store lock and writes `data` only when the result is ok.
 * Assigning never marks work started: a task handed to a new owner is `todo` until that owner claims it.
 */

import { nextTaskRevision } from './task-completion';
import type { CollabTask, CollabTasksData } from './types';

export interface AssignRequest {
  channelId: string;
  taskId: string;
  /** Who is handing the task over. */
  participantId: string;
  /** Who will own it. */
  assigneeId: unknown;
  /** Ids of everyone in the channel (the owner must be one of them). */
  memberIds: readonly string[];
  /** Set when the caller acts from another channel as its Team Lead, already allowed by assignAuthority (SG-1-PSS7M-0404). */
  actingFromChannelId?: string;
}

export type AssignResult =
  | { ok: true; task: CollabTask; changed: boolean }
  | { ok: false; statusCode: 400 | 404 | 409; error: string };

export interface ChannelRosterLike {
  participants?: Array<{ id: string; name?: string; type?: string }>;
  roster?: {
    agents?: Array<{
      id?: string;
      participantId?: string;
      name: string;
      status?: string;
      managerSeatId?: string;
    }>;
  };
}

/**
 * Warn when a card is assigned to a roster agent that has no live running seat (ENGI-GLDHK-0068).
 * Returns undefined for running/starting agents and for human/non-roster participants.
 */
export function offlineAssigneeWarning(
  channel: ChannelRosterLike | undefined,
  assigneeId: string | undefined,
  task: { id: string; code?: string; title?: string },
): string | undefined {
  if (!channel || !assigneeId) return undefined;
  const agent = (channel.roster?.agents ?? []).find(
    a => a.participantId === assigneeId || a.id === assigneeId,
  );
  if (!agent) return undefined;
  if (agent.status === 'running' || agent.status === 'starting') return undefined;
  const cardRef = task.code || task.id;
  const state = agent.status || 'stopped';
  return `${agent.name} has no running seat (status: ${state}), so ${cardRef} will stay unclaimed until ${agent.name} is woken or the card is moved to a running agent.`;
}

/** Channel participants plus stopped/hibernating roster seats (still channel members; join when started). */
export function channelMemberIds(channel: { participants?: Array<{ id: string }>; roster?: { agents?: Array<{ participantId?: string }> } } | undefined): string[] {
  return Array.from(new Set([
    ...(channel?.participants ?? []).map(p => p.id),
    ...(channel?.roster?.agents ?? []).map(a => a.participantId).filter((id): id is string => !!id),
  ]));
}

export const ASSIGN_EMPTY_MESSAGE =
  'assigneeId is required to assign a task: name the channel member who will own it. To release a task use tasks.unclaim.';

export function applyTaskAssign(data: CollabTasksData, req: AssignRequest, nowMs: number = Date.now()): AssignResult {
  const task = data.tasks.find(t => t.id === req.taskId && t.channelId === req.channelId);
  if (!task) {
    return { ok: false, statusCode: 404, error: `Task not found: ${req.taskId}. Fetch current state via /api/collab/tasks?channelId=${req.channelId}` };
  }
  // A Team Lead acting from its own channel for a channel whose lead is stopped is not a member here; lib/task-assign-authority.ts allowed it (SG-1-PSS7M-0404).
  if (!req.actingFromChannelId && !req.memberIds.includes(req.participantId)) {
    return { ok: false, statusCode: 400, error: `participantId ${req.participantId} is not a member of this channel.` };
  }
  if (typeof req.assigneeId !== 'string' || req.assigneeId.trim() === '') {
    return { ok: false, statusCode: 400, error: ASSIGN_EMPTY_MESSAGE };
  }
  if (!req.memberIds.includes(req.assigneeId)) {
    return { ok: false, statusCode: 400, error: `assigneeId ${req.assigneeId} is not a member of this channel, so they could not see the task.` };
  }
  if (task.status === 'done' || task.status === 'cancelled') {
    return { ok: false, statusCode: 409, error: `Task is ${task.status}; only unfinished work can be assigned. Reopen it first (tasks.update with status 'todo').` };
  }
  if (task.assigneeId === req.assigneeId) {
    return { ok: true, task, changed: false };
  }

  const at = new Date(nowMs).toISOString();
  task.assigneeId = req.assigneeId;
  task.assignedAt = at;
  task.assignedBy = req.participantId;
  // The new owner has not started it. They claim it (tasks.claim) when they do.
  task.status = 'todo';
  task.updatedAt = nextTaskRevision(task.updatedAt, nowMs);
  return { ok: true, task, changed: true };
}

export type CreateOwnerAndStatusResult =
  | { ok: true; assigneeId?: string; assignedAt?: string; assignedBy?: string; status: 'todo' | 'in_progress' }
  | { ok: false; statusCode: 400; error: string };

/** Validate optional initial owner (`assigneeId`) and initial status (`'todo' | 'in_progress'`) when creating a task (P29 b71d7420). */
export function resolveCreateOwnerAndStatus(input: {
  assigneeId?: unknown;
  status?: unknown;
  participantId: string;
  memberIds: readonly string[];
  nowIso: string;
}): CreateOwnerAndStatusResult {
  let assigneeId: string | undefined;
  if (input.assigneeId !== undefined && input.assigneeId !== null && input.assigneeId !== '') {
    if (typeof input.assigneeId !== 'string' || input.assigneeId.trim() === '') {
      return { ok: false, statusCode: 400, error: 'assigneeId must be a non-empty participant id.' };
    }
    if (!input.memberIds.includes(input.assigneeId)) {
      return { ok: false, statusCode: 400, error: `assigneeId ${input.assigneeId} is not a member of this channel, so they could not see the task.` };
    }
    assigneeId = input.assigneeId;
  }

  let status: 'todo' | 'in_progress' = 'todo';
  if (input.status !== undefined && input.status !== null) {
    if (input.status !== 'todo' && input.status !== 'in_progress') {
      return { ok: false, statusCode: 400, error: 'Initial status when creating a task must be "todo" or "in_progress".' };
    }
    status = input.status;
  }

  if (status === 'in_progress' && !assigneeId) {
    return { ok: false, statusCode: 400, error: 'assigneeId is required when creating a task with status "in_progress".' };
  }

  if (!assigneeId) return { ok: true, status };
  return {
    ok: true,
    assigneeId,
    assignedAt: input.nowIso,
    ...(assigneeId !== input.participantId ? { assignedBy: input.participantId } : {}),
    status,
  };
}
