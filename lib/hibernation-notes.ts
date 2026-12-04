/**
 * H6: a sleeping agent that holds an in-progress task is not "abandoned" the moment it sleeps. It counts only after a whole day asleep, and the
 * note to the Team Lead says it is asleep and wakes on a message (Hibernation.md, phase 17 rule).
 * One note per sleep, nothing is cancelled. A timer is set when the seat goes to sleep and again after a DevFlow restart, so nothing polls.
 */
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { mutateChannels, saveChannels } from '@/lib/collab-channel-store';
import type { AgentRosterEntry, CollabChannel, CollabChannelsData, CollabTask } from '@/lib/types';

export const ASLEEP_DAY_MS = 24 * 60 * 60_000;
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** The note, in plain words. Pure so it is tested on its own. */
export function sleepingOwnerNote(lead: string, agentName: string, tasks: Array<{ id: string; title: string }>, sinceIso: string, now: number): string {
  const days = Math.max(1, Math.floor((now - Date.parse(sinceIso)) / ASLEEP_DAY_MS));
  const names = tasks.slice(0, 3).map(t => `"${t.title.slice(0, 60)}" (${t.id.slice(0, 8)})`).join('; ');
  return `@${lead} ${agentName} has been asleep for ${days === 1 ? 'a day' : `${days} days`} and still holds in-progress ${tasks.length > 1 ? 'tasks' : 'task'}: ${names}. `
    + `It is asleep, not gone: a message to ${agentName} wakes it into the same conversation. Nothing was changed.`;
}

/** In-progress tasks held by this seat. The board assigns by the seat's participant id. */
export function openTasksOf(tasks: CollabTask[], channelId: string, participantId: string): CollabTask[] {
  return tasks.filter(t => t.channelId === channelId && t.status === 'in_progress' && t.assigneeId === participantId);
}

export interface NoteDeps {
  readChannels(): Promise<CollabChannelsData>;
  readTasks(): Promise<CollabTask[]>;
  markNoted(channelId: string, agentId: string, sinceIso: string): Promise<void>;
  post(channel: CollabChannel, leadId: string, leadName: string, text: string): Promise<void>;
  now(): number;
}

/** What happens when a sleeper's day is up. Returns what it did, for the test and the log. */
export async function noteIfStillAsleep(channelId: string, agentId: string, deps: NoteDeps): Promise<'noted' | 'awake' | 'no-task' | 'no-lead' | 'already' | 'gone'> {
  const data = await deps.readChannels();
  const channel = data.channels.find(c => c.id === channelId);
  const agent = channel?.roster?.agents.find(a => a.id === agentId);
  if (!channel || !agent) return 'gone';
  if (agent.status !== 'hibernating' || !agent.hibernatedAt) return 'awake';                  // it woke: nothing to say
  if (Date.parse(agent.hibernatedAt) + ASLEEP_DAY_MS > deps.now() + 1000) return 'awake';     // slept again later: that sleep has its own timer
  if (agent.sleepNoteFor === agent.hibernatedAt) return 'already';
  const tasks = openTasksOf(await deps.readTasks(), channelId, agent.participantId);
  if (tasks.length === 0) return 'no-task';
  const lead = channel.participants.find(p => p.id === channel.teamLeadId);
  if (!lead) return 'no-lead';
  await deps.markNoted(channelId, agentId, agent.hibernatedAt);                              // before posting: a failed post is not retried into a double note
  await deps.post(channel, lead.id, lead.name, sleepingOwnerNote(lead.name, agent.name, tasks, agent.hibernatedAt, deps.now()));
  return 'noted';
}

async function realDeps(): Promise<NoteDeps> {
  const { notify } = await import('@/lib/wake-on-mention-runtime');
  return {
    readChannels: () => readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' }),
    readTasks: async () => (await readJsonFile<{ tasks: CollabTask[] }>(DataPaths.collabTasks, { tasks: [] })).tasks ?? [],
    markNoted: async (channelId, agentId, sinceIso) => {
      await mutateChannels('hibernation:note', async data => {
        const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
        if (!entry) return;
        entry.sleepNoteFor = sinceIso;
        await saveChannels(data);
      });
    },
    post: (channel, leadId, leadName, text) => notify(channel, { id: leadId, name: leadName, type: 'claude' }, text.replace(new RegExp(`^@${leadName}\\s+`), ''), true),
    now: () => Date.now(),
  };
}

/** Called when a seat goes to sleep: one timer for the day it will have been asleep. */
export function armSleepingOwnerNote(channelId: string, agentId: string, hibernatedAtIso: string, nowMs = Date.now(), deps?: NoteDeps): void {
  const key = `${channelId}:${agentId}`;
  const old = timers.get(key);
  if (old) clearTimeout(old);
  const delay = Math.max(1000, Date.parse(hibernatedAtIso) + ASLEEP_DAY_MS - nowMs);
  const timer = setTimeout(() => {
    timers.delete(key);
    void (async () => { await noteIfStillAsleep(channelId, agentId, deps ?? await realDeps()); })().catch(err => console.warn('[hibernation] sleeping-owner note failed:', (err as Error)?.message ?? err));
  }, Math.min(delay, 2 ** 31 - 1));
  timer.unref?.();
  timers.set(key, timer);
}

/** After a DevFlow restart: every seat that is asleep gets its day timer again (one already past is noted at once). */
export async function armSleepingOwnerNotesAtStartup(): Promise<number> {
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  let n = 0;
  for (const channel of data.channels) {
    for (const agent of channel.roster?.agents ?? []) {
      if (agent.status === 'hibernating' && agent.hibernatedAt && agent.sleepNoteFor !== agent.hibernatedAt) {
        armSleepingOwnerNote(channel.id, agent.id, agent.hibernatedAt);
        n++;
      }
    }
  }
  return n;
}

export const _clearNoteTimers = () => { for (const t of timers.values()) clearTimeout(t); timers.clear(); };
export const _noteTimerCount = () => timers.size;
export type { AgentRosterEntry };
