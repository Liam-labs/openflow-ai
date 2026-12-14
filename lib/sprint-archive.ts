/**
 * Moves finished sprints off the board into an archive file, never deleting anything first.
 *
 * Order for every sprint: write the sprint, its phases and its tasks into
 * .AppData/sprint-archive/<channelId>-<YYYY-MM-DD>.json (append-only, atomic write), read the file back and check it,
 * and only then remove them from collab-tasks.json. A sprint with any open task (todo or in_progress) is left exactly
 * as it is and reported. Running it again is safe: a sprint already gone from the board is skipped, and one already in
 * the archive file is not added twice.
 *
 * Put an archived sprint back with scripts/sprint-archive-restore.js.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { readJsonFile, writeJsonFile, withFileLock } from '@/lib/data-io';
import { logEvent } from '@/lib/log-writer';
import type { CollabTasksData, CollabSprint, CollabPhase, CollabTask } from '@/lib/types';

export interface SprintArchiveEntry {
  archivedAt: string;
  reason: string;
  docId?: string;
  articlePath?: string;
  sprint: CollabSprint;
  phases: CollabPhase[];
  tasks: CollabTask[];
}

export interface SprintArchiveFile {
  channelId: string;
  entries: SprintArchiveEntry[];
  lastUpdated: string;
}

export interface ArchiveOutcome {
  archived: Array<{ sprintId: string; sprintName: string; archiveFile: string; tasks: number }>;
  skipped: Array<{ sprintId: string; sprintName: string; reason: string; openTasks?: number }>;
}

const EMPTY_BOARD = (): CollabTasksData => ({ tasks: [], sprints: [], phases: [], lastUpdated: new Date().toISOString() });

export function isOpenTask(t: Pick<CollabTask, 'status'>): boolean {
  return t.status !== 'done' && t.status !== 'cancelled';
}

/** The phases and tasks that belong to one sprint (a task counts through its sprint or through one of its phases). */
export function sprintMembers(data: CollabTasksData, sprintId: string): { phases: CollabPhase[]; tasks: CollabTask[] } {
  const phases = (data.phases ?? []).filter(p => p.sprintId === sprintId);
  const phaseIds = new Set(phases.map(p => p.id));
  const tasks = data.tasks.filter(t => t.sprintId === sprintId || (t.phaseId !== undefined && phaseIds.has(t.phaseId)));
  return { phases, tasks };
}

export function archiveFilePath(channelId: string, when: Date = new Date()): string {
  return path.join(/*turbopackIgnore: true*/ DataPaths.sprintArchiveDir, `${channelId}-${when.toISOString().slice(0, 10)}.json`);
}

async function readArchiveFromDisk(file: string): Promise<SprintArchiveFile | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as SprintArchiveFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Archive then remove the given completed sprints of one channel. Throws if the archive cannot be written and verified;
 * in that case the board is untouched.
 */
export async function archiveCompletedSprints(
  channelId: string,
  sprintIds: string[],
  info: { reason: string; docIds?: Record<string, string>; articlePaths?: Record<string, string> },
): Promise<ArchiveOutcome> {
  const tasksPath = DataPaths.collabTasks;
  return withFileLock(tasksPath, async () => {
    const data = await readJsonFile<CollabTasksData>(tasksPath, EMPTY_BOARD());
    const outcome: ArchiveOutcome = { archived: [], skipped: [] };
    const toMove: Array<{ sprint: CollabSprint; phases: CollabPhase[]; tasks: CollabTask[] }> = [];

    for (const sprintId of sprintIds) {
      const sprint = (data.sprints ?? []).find(s => s.id === sprintId && s.channelId === channelId);
      if (!sprint) {
        outcome.skipped.push({ sprintId, sprintName: sprintId, reason: 'already off the board' });
        continue;
      }
      if (sprint.status !== 'completed') {
        outcome.skipped.push({ sprintId, sprintName: sprint.name, reason: `sprint is ${sprint.status}, not completed` });
        continue;
      }
      const members = sprintMembers(data, sprintId);
      const open = members.tasks.filter(isOpenTask);
      if (open.length > 0) {
        outcome.skipped.push({ sprintId, sprintName: sprint.name, reason: 'sprint has open tasks, left on the board', openTasks: open.length });
        continue;
      }
      toMove.push({ sprint, ...members });
    }
    if (toMove.length === 0) return outcome;

    // 1. Archive first.
    const file = archiveFilePath(channelId);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await withFileLock(file, async () => {
      const existing = (await readArchiveFromDisk(file)) ?? { channelId, entries: [], lastUpdated: '' };
      const have = new Set(existing.entries.map(e => e.sprint.id));
      const now = new Date().toISOString();
      for (const m of toMove) {
        if (have.has(m.sprint.id)) continue;
        existing.entries.push({
          archivedAt: now,
          reason: info.reason,
          docId: info.docIds?.[m.sprint.id],
          articlePath: info.articlePaths?.[m.sprint.id],
          sprint: m.sprint,
          phases: m.phases,
          tasks: m.tasks,
        });
      }
      existing.lastUpdated = now;
      await writeJsonFile(file, existing);

      // 2. Verify by reading the file back from disk (not the cache).
      const back = await readArchiveFromDisk(file);
      for (const m of toMove) {
        const entry = back?.entries.find(e => e.sprint.id === m.sprint.id);
        if (!entry || entry.tasks.length !== m.tasks.length || entry.phases.length !== m.phases.length) {
          throw new Error(`Sprint archive check failed for "${m.sprint.name}" in ${file}. Nothing was removed from the board.`);
        }
      }
    });

    // 3. Only now remove from the board.
    const sprintSet = new Set(toMove.map(m => m.sprint.id));
    const phaseSet = new Set(toMove.flatMap(m => m.phases.map(p => p.id)));
    const taskSet = new Set(toMove.flatMap(m => m.tasks.map(t => t.id)));
    data.sprints = (data.sprints ?? []).filter(s => !sprintSet.has(s.id));
    data.phases = (data.phases ?? []).filter(p => !phaseSet.has(p.id));
    data.tasks = data.tasks.filter(t => !taskSet.has(t.id));
    data.lastUpdated = new Date().toISOString();
    await writeJsonFile(tasksPath, data);

    for (const m of toMove) {
      outcome.archived.push({ sprintId: m.sprint.id, sprintName: m.sprint.name, archiveFile: file, tasks: m.tasks.length });
      logEvent('api', 'info', `Sprint archived: ${m.sprint.name}`, { channelId, sprintId: m.sprint.id, tasks: m.tasks.length, archiveFile: file }).catch(() => {});
    }
    return outcome;
  });
}
