import { taskBlocker } from '@/lib/task-wait-text';
import { hasDoneWhen } from '@/lib/sprint-driver';
import type { AgentRosterEntry, CollabTask } from '@/lib/types';

export type DriveWaitingCategory = 'unassigned' | 'waiting' | 'missing-done-when' | 'owner-unavailable';

export interface DriveWaitingTask {
  id: string;
  /** The card's board code, when it has one: the notice quotes it instead of the first 8 characters of the id. */
  code?: string;
  title: string;
  ownerId?: string;
  reason: string;
  category?: DriveWaitingCategory;
}

/**
 * Report concrete blockers only when every open card is waiting. A running owner with eligible work keeps the Drive badge neutral.
 * Defaults to `structuredOnly: true` to match Session Manager Drive (`scripts/agentd/taskwatch.py`), which ignores prose-only
 * `Blocked on:` lines on driven sprints when structured `waitingOn` is not set.
 */
export function driveWaitingTasks(
  tasks: CollabTask[],
  roster: AgentRosterEntry[],
  options?: { structuredOnly?: boolean },
): DriveWaitingTask[] {
  const structuredOnly = options?.structuredOnly ?? true;
  const agents = new Map(roster.map(agent => [agent.participantId, agent]));
  const waiting: DriveWaitingTask[] = [];
  for (const task of tasks) {
    if (task.status !== 'todo' && task.status !== 'in_progress') continue;
    const agent = task.assigneeId ? agents.get(task.assigneeId) : undefined;
    const owner = agent?.name;
    const blocker = taskBlocker(task, { structuredOnly })?.reason ?? null;
    let reason: string;
    let category: DriveWaitingCategory;
    if (!task.assigneeId) {
      reason = 'Needs an owner';
      category = 'unassigned';
    } else if (blocker) {
      reason = `${owner ? owner + ' is waiting' : 'Waiting'} — ${blocker}`;
      category = 'waiting';
    } else if (!agent) {
      reason = 'The assigned owner has no seat on this roster';
      category = 'owner-unavailable';
    } else if (!hasDoneWhen(task)) {
      reason = `${agent.name} needs a Done when line`;
      category = 'missing-done-when';
    } else if (agent.status === 'hibernating') {
      reason = `${agent.name} is asleep`;
      category = 'owner-unavailable';
    } else if (agent.status === 'stopped') {
      reason = `${agent.name} is offline`;
      category = 'owner-unavailable';
    } else if (agent.status !== 'running' && agent.status !== 'away') {
      reason = `${agent.name} has no ready seat`;
      category = 'owner-unavailable';
    } else {
      return [];
    }
    waiting.push({ id: task.id, ...(task.code ? { code: task.code } : {}), title: task.title, ownerId: task.assigneeId, reason, category });
  }
  return waiting;
}

/** Short breakdown for the "Drive waiting" badge tooltip (e.g. "2 waiting, 3 missing Done when, 1 unassigned"). */
export function driveWaitingSummary(waiting: DriveWaitingTask[]): string {
  if (waiting.length === 0) return 'No open card is ready for a roster agent to start';
  const counts: Record<DriveWaitingCategory, number> = {
    waiting: 0,
    'missing-done-when': 0,
    unassigned: 0,
    'owner-unavailable': 0,
  };
  for (const item of waiting) {
    const cat = item.category ?? (
      item.reason === 'Needs an owner' ? 'unassigned'
        : item.reason.includes('Done when') ? 'missing-done-when'
          : item.reason.includes('waiting') || item.reason.startsWith('Waiting') ? 'waiting'
            : 'owner-unavailable'
    );
    counts[cat] += 1;
  }
  const parts: string[] = [];
  if (counts.waiting > 0) parts.push(`${counts.waiting} waiting`);
  if (counts['missing-done-when'] > 0) parts.push(`${counts['missing-done-when']} missing Done when`);
  if (counts.unassigned > 0) parts.push(`${counts.unassigned} unassigned`);
  if (counts['owner-unavailable'] > 0) parts.push(`${counts['owner-unavailable']} owner offline`);
  return parts.length > 0 ? `Drive waiting: ${parts.join(', ')}` : 'No open card is ready for a roster agent to start';
}

/** Count open cards in a sprint that lack a line-start `Done when:` and will be skipped by Drive (SG-1-PSS7M-0186). */
export function countMissingDoneWhen(tasks: CollabTask[]): number {
  let count = 0;
  for (const task of tasks) {
    if (task.status !== 'todo' && task.status !== 'in_progress') continue;
    if (!hasDoneWhen(task)) count += 1;
  }
  return count;
}

/** Plain-English warning when an open card has no line-start `Done when:` (SG-1-PSS7M-0186). */
export function missingDoneWhenWarning(task: Pick<CollabTask, 'description' | 'status'>): string | undefined {
  if (task.status !== 'todo' && task.status !== 'in_progress') return undefined;
  if (hasDoneWhen(task)) return undefined;
  return 'Card has no line-start "Done when:" line, so Drive will skip it until one is added.';
}
