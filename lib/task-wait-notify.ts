/**
 * A wait set from the web must tell the person it waits on (SG-1-SSZXN-0052). A seat that sets a wait goes through the session manager, which messages the waited-on
 * person (`_tell_waited_on`, scripts/agentd/manager.py). POST /api/collab/tasks has no seat in it, so that notice never went out: SG-1-SSZXN-0007 waited on Riley
 * with no receipt at all. The board's `collab:task` event carries `waitSet: true` when the route set the wait, and this module hands it to the manager that holds the
 * task owner's seat (`seat.task_waiting`), which sends the same notice and records the same waitContacts receipt. No timer, no polling. The manager sends one
 * notice per wait in 24 hours, so a wait a seat already announced is not sent twice.
 */
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { eventBus } from '@/lib/event-bus';
import { managerTargetFor, type ManagerTarget } from '@/lib/task-assigned-notify';
import type { CollabChannelsData, CollabTask } from '@/lib/types';

export interface WaitSetEvent { action?: string; task?: CollabTask; channelId?: string; waitSet?: boolean }

export interface WaitNoticeDeps {
  channels: () => Promise<CollabChannelsData>;
  tell: (target: ManagerTarget, taskId: string) => Promise<{ ok: boolean; error?: string }>;
  warn?: (message: string) => void;
}

export const isWebWait = (event: WaitSetEvent): boolean =>
  event.action === 'update' && event.waitSet === true && !!event.task?.waitingOn && !!event.task.assigneeId
  && event.task.status !== 'done' && event.task.status !== 'cancelled';

export async function notifyManagerOfWait(event: WaitSetEvent, deps: WaitNoticeDeps): Promise<'told' | 'skipped' | 'failed'> {
  if (!isWebWait(event) || !event.task) return 'skipped';
  const channelId = event.channelId ?? event.task.channelId;
  if (!channelId) return 'skipped';
  try {
    const target = managerTargetFor(await deps.channels(), channelId, event.task.assigneeId as string);
    if (!target) return 'skipped';
    const answer = await deps.tell(target, event.task.id);
    if (answer.ok) return 'told';
    (deps.warn ?? console.warn)(`[task-wait] the session manager did not send the wait notice for ${event.task.id.slice(0, 8)}: ${answer.error ?? 'no reason'}`);
    return 'failed';
  } catch (err) {
    (deps.warn ?? console.warn)(`[task-wait] could not tell the session manager: ${err instanceof Error ? err.message : String(err)}`);
    return 'failed';
  }
}

async function realDeps(): Promise<WaitNoticeDeps> {
  const { agentdCall } = await import('@/lib/agentd-client');
  return {
    channels: () => readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' }),
    tell: (target, taskId) => agentdCall('seat.task_waiting', { seat_id: target.seatId, task_id: taskId }, { host: target.host }),
  };
}

let registered = false;

/** Idempotent boot registration on the event bus (`collab:task`). */
export function registerTaskWaitNotify(): void {
  if (registered) return;
  registered = true;
  eventBus.on('sse-event', (event: { type: string; data: unknown }) => {
    if (event.type !== 'collab:task') return;
    const data = event.data as WaitSetEvent | undefined;
    if (!data?.task?.id || !isWebWait(data)) return;
    void realDeps().then(deps => notifyManagerOfWait(data, deps)).catch(err => console.warn('[task-wait] failed:', err instanceof Error ? err.message : err));
  });
}
