/**
 * Twins: two roster entries (usually in two channels) that use the same agent folder.
 * They are one agent: same memory, same transcripts. A second live copy of it is never wanted.
 *
 * Pure rules only. The callers pass in the effects (is a tmux session alive) so every branch is tested without tmux.
 * Used by the spawn guard (`handleRosterSpawn`), the respawn guard, wake on mention and the duplicate check in `detectOrphanedAgents`.
 */
import path from 'path';
import type { AgentRosterEntry, CollabChannelsData } from '@/lib/types';
import { isWindowsPerMessageAgent } from '@/lib/roster-spawn-mode';

/** A twin that is still 'starting' and has no session yet counts as live for this long after it began. */
export const TWIN_STARTING_FRESH_MS = 120_000;

/**
 * The folder an agent works from: the project's `Team/<name>` folder, unless the base already is that folder.
 * The name is made safe for a folder first, so "Dr. Who" becomes "Dr-Who" and an empty name becomes "agent".
 */
export function agentWorkspaceDir(baseWorkDir: string, agentName: string): string {
  const safeName = agentName
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'agent';
  const baseNormalized = baseWorkDir.replace(/\/+$/, '');
  const alreadyAgentDir =
    baseNormalized.endsWith(`/Team/${safeName}`) || baseNormalized.endsWith(`/${safeName}`);
  return alreadyAgentDir ? baseNormalized : path.join(/*turbopackIgnore: true*/ baseWorkDir, 'Team', safeName);
}

/** The absolute agent folder of a roster entry. Two entries with the same value are the same agent. */
export function agentFolderOf(agent: Pick<AgentRosterEntry, 'name' | 'workingDirectory'>): string {
  return path.resolve(/*turbopackIgnore: true*/ agentWorkspaceDir(agent.workingDirectory, agent.name));
}

export interface LiveTwin {
  channelId: string;
  channelName: string;
  agentId: string;
  name: string;
  folder: string;
}

const LIVE_STATUSES = new Set(['running', 'away', 'starting']);

/**
 * Checks whether a manager-owned roster entry's seat is live in the session manager.
 * Returns true if live, false if confirmed ended/absent, or null (or throws) when the manager cannot be reached (treated as live — fail closed).
 */
export type ManagerSeatAliveCheck = (
  seatId: string,
  host?: string,
  runLocation?: 'desktop' | 'server',
) => Promise<boolean | null>;

/**
 * Finds another roster entry for the same agent folder that is live now, or null.
 * Live means the entry says running, away or starting AND its tmux session (or manager seat via seat.list) exists.
 * For manager seats, an unreachable manager fails closed (counts as live) so a second copy is never started blind.
 * A 'starting' entry that has no session yet counts as live while it is younger than `TWIN_STARTING_FRESH_MS`, because the session is created a few seconds after the status is set.
 * Windows per-message agents have no tmux session and are never twins.
 */
export async function findLiveTwin(
  data: CollabChannelsData,
  agent: AgentRosterEntry,
  sessionAlive: (tmuxName: string) => Promise<boolean>,
  nowMs = Date.now(),
  managerSeatAlive?: ManagerSeatAliveCheck,
): Promise<LiveTwin | null> {
  if (isWindowsPerMessageAgent(agent) || !agent.workingDirectory) return null;
  const folder = agentFolderOf(agent);
  for (const channel of data.channels ?? []) {
    for (const entry of channel.roster?.agents ?? []) {
      if (entry.id === agent.id) continue;
      if (isWindowsPerMessageAgent(entry) || !entry.workingDirectory) continue;
      if (!LIVE_STATUSES.has(entry.status)) continue;
      if (agentFolderOf(entry) !== folder) continue;
      let live = false;
      if (entry.runtime === 'manager' && entry.managerSeatId) {
        if (managerSeatAlive) {
          try {
            const alive = await managerSeatAlive(entry.managerSeatId, entry.managerHost, entry.runLocation);
            // Fail closed: null (manager unreachable) counts as live.
            live = alive !== false;
          } catch {
            live = true;
          }
        } else if (entry.status === 'running' || entry.status === 'away') {
          live = true;
        }
      } else if (entry.tmuxSessionName) {
        live = await sessionAlive(entry.tmuxSessionName);
      }
      if (!live && entry.status === 'starting' && entry.lastStartedAt) {
        const startedAt = Date.parse(entry.lastStartedAt);
        live = Number.isFinite(startedAt) && nowMs - startedAt < TWIN_STARTING_FRESH_MS;
      }
      if (live) return { channelId: channel.id, channelName: channel.name, agentId: entry.id, name: entry.name, folder };
    }
  }
  return null;
}

/**
 * Of several live copies of one agent, keep the one that started first and stop the rest.
 * The older copy may be in the middle of a task, and after the spawn guard a newer copy can only come from a race or a start outside DevFlow.
 * An entry with no usable start time counts as the newest, so it is stopped before any dated one. Ties keep the first in input order.
 */
export function pickDuplicatesToStop<T extends { agent: AgentRosterEntry }>(alive: T[]): { keep: T; stop: T[] } | null {
  if (alive.length < 2) return null;
  const startedAt = (item: T): number => {
    const t = item.agent.lastStartedAt ? Date.parse(item.agent.lastStartedAt) : NaN;
    return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
  };
  let keep = alive[0];
  for (const item of alive) {
    if (startedAt(item) < startedAt(keep)) keep = item;
  }
  return { keep, stop: alive.filter(item => item !== keep) };
}

/** The sentence a person or agent reads when a start is refused because a twin is live. */
export function twinRefusalText(name: string, twin: { channelName: string; folder: string }): string {
  return `${name} is already running in ${twin.channelName}. This roster entry uses the same agent folder (${twin.folder}), so starting it would make a second copy. Message ${name} in ${twin.channelName}, or stop it there first.`;
}
