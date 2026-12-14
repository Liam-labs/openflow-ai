import { readJsonFileStrict, writeJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import type { CollabTasksData } from '@/lib/types';

/**
 * Purge only rows belonging to a verified fixture channel. The caller holds
 * the board lock and has independently verified the channel's provenance.
 */
export async function removeTestChannelBoardLocked(channelId: string) {
  const data = await readJsonFileStrict<CollabTasksData>(DataPaths.collabTasks, { tasks: [], lastUpdated: '' });
  const tasks = data.tasks.filter(task => task.channelId !== channelId);
  const phases = data.phases?.filter(phase => phase.channelId !== channelId);
  const sprints = data.sprints?.filter(sprint => sprint.channelId !== channelId);
  const receipts = Object.entries(data.completionReceipts ?? {});
  const keptReceipts = receipts.filter(([, receipt]) => receipt.channelId !== channelId);
  const removed = {
    tasks: data.tasks.length - tasks.length,
    phases: (data.phases?.length ?? 0) - (phases?.length ?? 0),
    sprints: (data.sprints?.length ?? 0) - (sprints?.length ?? 0),
    completionReceipts: receipts.length - keptReceipts.length,
  };

  if (Object.values(removed).some(count => count > 0)) {
    await writeJsonFile(DataPaths.collabTasks, {
      ...data,
      tasks,
      phases,
      sprints,
      completionReceipts: data.completionReceipts ? Object.fromEntries(keptReceipts) : undefined,
      lastUpdated: new Date().toISOString(),
    } satisfies CollabTasksData);
  }
  return removed;
}
