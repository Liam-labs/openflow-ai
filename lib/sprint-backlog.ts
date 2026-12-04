/**
 * A task must belong to a sprint (sprint discipline, piece E).
 *
 * Tasks created with no sprint were invisible to every progress bar, reminder and sweep. Creating one now needs
 * a sprint id, or the word "backlog": each channel can have one backlog sprint, a parking place for work that
 * has no sprint yet. It is created the first time something is parked there, stays planned, is never nudged or
 * swept as stale, and cannot be activated or auto-completed.
 */

import { randomUUID } from 'crypto';
import type { CollabSprint, CollabTasksData } from './types';
import { stampNewSprint } from './board-codes';

export const BACKLOG_SENTINEL = 'backlog';
export const BACKLOG_SPRINT_NAME = 'Backlog';
export const SPRINT_REQUIRED = 'SPRINT_REQUIRED';

export type NewTaskSprint =
  | { ok: true; sprintId: string; createdBacklog: boolean }
  | { ok: false; statusCode: 400; code: typeof SPRINT_REQUIRED; error: string };

export const BACKLOG_NO_PHASE_MESSAGE = 'A task parked in the backlog cannot be in a phase: phases belong to real sprints.';

export const SPRINT_REQUIRED_MESSAGE =
  `A task must belong to a sprint. Pass sprintId, or sprintId "${BACKLOG_SENTINEL}" to park it in this channel's backlog sprint. ` +
  'List sprints via /api/collab/tasks?channelId=<id>&includeHierarchy=true.';

export function findBacklogSprint(data: CollabTasksData, channelId: string): CollabSprint | undefined {
  return (data.sprints || []).find(s => s.channelId === channelId && s.backlog === true);
}

/**
 * The sprint a new task goes into. Validation of a real sprint id (exists, same channel) stays with the caller's
 * existing check; this only decides "which id", and creates the backlog sprint on first use.
 */
export function resolveNewTaskSprint(
  data: CollabTasksData,
  channelId: string,
  sprintId: unknown,
  createdBy: string,
  phaseId?: unknown,
  nowMs: number = Date.now(),
  channelCode?: string,
): NewTaskSprint {
  if (typeof sprintId !== 'string' || sprintId.trim() === '') {
    return { ok: false, statusCode: 400, code: SPRINT_REQUIRED, error: SPRINT_REQUIRED_MESSAGE };
  }
  if (sprintId !== BACKLOG_SENTINEL) return { ok: true, sprintId, createdBacklog: false };
  // Checked before anything is created, so a refusal leaves the board exactly as it was.
  if (phaseId) return { ok: false, statusCode: 400, code: SPRINT_REQUIRED, error: BACKLOG_NO_PHASE_MESSAGE };

  const existing = findBacklogSprint(data, channelId);
  if (existing) {
    // Whatever happened to it, the parking place is always open for parking.
    if (existing.status !== 'planned') {
      existing.status = 'planned';
      existing.updatedAt = new Date(nowMs).toISOString();
    }
    return { ok: true, sprintId: existing.id, createdBacklog: false };
  }

  const at = new Date(nowMs).toISOString();
  const channelSprints = (data.sprints || []).filter(s => s.channelId === channelId);
  const backlog: CollabSprint = {
    id: randomUUID(),
    channelId,
    name: BACKLOG_SPRINT_NAME,
    description: 'Work that has no sprint yet. Not a plan: nothing here is expected to move until it is carried into a sprint.',
    status: 'planned',
    createdBy,
    createdAt: at,
    updatedAt: at,
    sortOrder: channelSprints.reduce((max, s) => Math.max(max, s.sortOrder ?? 0), -1) + 1,
    backlog: true,
  };
  if (!data.sprints) data.sprints = [];
  stampNewSprint(data, backlog, channelCode);
  data.sprints.push(backlog);
  return { ok: true, sprintId: backlog.id, createdBacklog: true };
}
