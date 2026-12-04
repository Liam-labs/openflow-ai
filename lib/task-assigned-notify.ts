/**
 * A task got an owner: tell that owner's session manager (M4c finding, Jack, 15 Nov 2026).
 *
 * The manager watches a seat that has a task in progress and has not started it (a reminder to the owner after 30 minutes, a note to the Team Lead after
 * 60). That watch was armed only by a turn end and by a seat's first idle, so a task handed to a seat that was already resting and took no turn was never
 * watched: Dixon sat idle for two hours on M4c. The assignment is the event. This module turns the board's `collab:task` event into one call to the manager
 * that holds the owner's seat (`seat.task_assigned`), which arms the same one-shot watch. No timer lives here and nothing polls.
 *
 * What counts as a hand-out: `assign`, a `create` that names an owner, and an `update` that changed the owner. A claim is the owner starting, so it never
 * is one. Only a todo or in-progress task counts, and a paused channel is left alone. Only a running seat on the manager has anything to tell: a wrapper
 * seat has no manager, and a sleeping owner is woken by the hand-over itself (lib/sprint-driver-runtime.ts wakeOwnerOnHandOver).
 */
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { eventBus } from '@/lib/event-bus';
import { isChannelPaused } from '@/lib/channel-paused';
import type { CollabChannelsData, CollabTask } from '@/lib/types';

export interface AssignedEvent {
  action?: string;
  task?: CollabTask;
  channelId?: string;
  assigned?: boolean;
}

export interface ManagerTarget {
  seatId: string;
  /** The machine whose manager holds the seat, when it is not this one. */
  host?: string;
}

export interface AssignedDeps {
  channels: () => Promise<CollabChannelsData>;
  tell: (target: ManagerTarget, taskId: string) => Promise<{ ok: boolean; error?: string }>;
  warn?: (message: string) => void;
}

export const isHandOut = (event: AssignedEvent): boolean => {
  const owner = event.task?.assigneeId;
  if (typeof owner !== 'string' || owner.trim() === '') return false;
  if (event.task?.status !== 'todo' && event.task?.status !== 'in_progress') return false;
  return event.action === 'assign' || event.action === 'create' || (event.action === 'update' && event.assigned === true);
};

/** The manager seat that runs the owner of this task, or null when there is none to tell. */
export function managerTargetFor(data: CollabChannelsData, channelId: string, ownerId: string): ManagerTarget | null {
  const channel = data.channels.find(c => c.id === channelId);
  if (!channel || isChannelPaused(channel)) return null;
  const agent = channel.roster?.agents?.find(a => a.participantId === ownerId);
  if (!agent || agent.runtime !== 'manager' || !agent.managerSeatId || agent.status !== 'running') return null;
  return { seatId: agent.managerSeatId, ...(agent.managerHost ? { host: agent.managerHost } : {}) };
}

export async function notifyManagerOfAssignment(event: AssignedEvent, deps: AssignedDeps): Promise<'told' | 'skipped' | 'failed'> {
  if (!isHandOut(event) || !event.task) return 'skipped';
  const channelId = event.channelId ?? event.task.channelId;
  if (!channelId) return 'skipped';
  try {
    const target = managerTargetFor(await deps.channels(), channelId, event.task.assigneeId as string);
    if (!target) return 'skipped';
    const answer = await deps.tell(target, event.task.id);
    if (answer.ok) return 'told';
    (deps.warn ?? console.warn)(`[task-assigned] the session manager did not take the assignment of ${event.task.id.slice(0, 8)}: ${answer.error ?? 'no reason'}`);
    return 'failed';
  } catch (err) {
    (deps.warn ?? console.warn)(`[task-assigned] could not tell the session manager: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

export const isTaskCompletion = (event: AssignedEvent): boolean => {
  const owner = event.task?.assigneeId;
  if (typeof owner !== 'string' || owner.trim() === '') return false;
  if (event.task?.status !== 'done') return false;
  return event.action === 'complete' || event.action === 'update';
};

export async function notifyManagerOfTaskCompletion(event: AssignedEvent, deps: AssignedDeps): Promise<'told' | 'skipped' | 'failed'> {
  if (!isTaskCompletion(event) || !event.task) return 'skipped';
  const channelId = event.channelId ?? event.task.channelId;
  if (!channelId) return 'skipped';
  try {
    const target = managerTargetFor(await deps.channels(), channelId, event.task.assigneeId as string);
    if (!target) return 'skipped';
    const answer = await deps.tell(target, event.task.id);
    if (answer.ok) return 'told';
    (deps.warn ?? console.warn)(`[task-completed] the session manager did not take the completion of ${event.task.id.slice(0, 8)}: ${answer.error ?? 'no reason'}`);
    return 'failed';
  } catch (err) {
    (deps.warn ?? console.warn)(`[task-completed] could not tell the session manager: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

async function realDeps(method: 'seat.task_assigned' | 'seat.task_completed' = 'seat.task_assigned'): Promise<AssignedDeps> {
  const { agentdCall } = await import('@/lib/agentd-client');
  return {
    channels: () => readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' }),
    tell: (target, taskId) => agentdCall(method, { seat_id: target.seatId, task_id: taskId }, { host: target.host }),
  };
}

let registered = false;

/** Idempotent boot registration on the event bus (`collab:task`). */
export function registerTaskAssignedNotify(): void {
  if (registered) return;
  registered = true;
  eventBus.on('sse-event', (event: { type: string; data: unknown }) => {
    if (event.type !== 'collab:task') return;
    const data = event.data as AssignedEvent | undefined;
    if (!data?.task?.id) return;
    if (isHandOut(data)) {
      void realDeps('seat.task_assigned').then(deps => notifyManagerOfAssignment(data, deps)).catch(err =>
        console.warn('[task-assigned] failed:', err instanceof Error ? err.message : err));
    } else if (isTaskCompletion(data)) {
      void realDeps('seat.task_completed').then(deps => notifyManagerOfTaskCompletion(data, deps)).catch(err =>
        console.warn('[task-completed] failed:', err instanceof Error ? err.message : err));
    }
  });
}
