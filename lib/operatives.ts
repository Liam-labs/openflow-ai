/**
 * DevFlow operatives (task D9 bee693c6, plan Tray-app.md, 13 Nov 2026): the agents on the roster of the Engineering and SG-1 channels, who build and
 * maintain DevFlow and act as its DevOps. `data/scaffolding/operatives.json` is the one list (channel ids plus named extras). This module resolves it
 * against the roster. PURE: no files, no network. The route (app/api/operatives) and the runtime (lib/operatives-runtime.ts) feed it.
 */
import type { AgentRosterEntry, CollabChannel } from '@/lib/types';

export interface OperativesSource { channels: Array<{ id: string; name?: string }>; extras: string[] }
export type OperativeState = 'running' | 'working' | 'idle' | 'away' | 'sleeping' | 'stopped';

export interface Operative {
  name: string;
  channelId: string;
  channel: string;
  /** The harness program (claude, codex, grok, antigravity) as the roster records it. */
  program: string;
  /** Where the seat runs, when the roster says (desktop or server). */
  host: string | null;
  /** What it is doing now, from the roster status and the participant's activity. */
  state: OperativeState;
  runtime: string | null;
}

export interface OperativesDoc {
  group: string;
  updatedAt: string;
  channels: Array<{ id: string; name: string }>;
  operatives: Operative[];
}

export const GROUP_NAME = 'DevFlow operatives (DevOps)';

export function parseSource(raw: unknown): OperativesSource {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const channels = Array.isArray(o.channels)
    ? o.channels.filter((c): c is { id: string; name?: string } => !!c && typeof (c as { id?: unknown }).id === 'string' && !!(c as { id: string }).id.trim())
        .map(c => ({ id: c.id.trim(), name: typeof c.name === 'string' ? c.name : undefined }))
    : [];
  const extras = Array.isArray(o.extras) ? o.extras.filter((x): x is string => typeof x === 'string' && !!x.trim()).map(x => x.trim()) : [];
  return { channels, extras };
}

function stateOf(agent: AgentRosterEntry, activity: string | undefined): OperativeState {
  if (agent.status === 'hibernating') return 'sleeping';
  if (agent.status === 'away') return 'away';
  if (agent.status !== 'running') return 'stopped';
  const a = (activity ?? '').toLowerCase();
  return !a || /^(idle|online|ready)$/.test(a) ? 'idle' : 'working';
}

/**
 * The operatives: every roster agent of each listed channel, plus each named extra found on any roster. One entry per name (an agent on several of the
 * rosters is listed once, under the first channel in the list). Sorted by name so the file does not change when nothing else did.
 */
export function resolveOperatives(source: OperativesSource, channels: CollabChannel[], now: string): OperativesDoc {
  const byId = new Map(channels.map(c => [c.id, c]));
  const best = new Map<string, Operative>();
  const RANK: Record<OperativeState, number> = { working: 5, idle: 5, away: 3, sleeping: 2, stopped: 1, running: 5 };
  const add = (agent: AgentRosterEntry, channel: CollabChannel) => {
    const key = agent.name.toLowerCase();
    const activity = channel.participants.find(p => p.id === agent.participantId)?.activityStatus;
    const next: Operative = {
      name: agent.name, channelId: channel.id, channel: channel.name ?? channel.id, program: agent.agentType ?? 'claude',
      host: (agent as { runLocation?: string }).runLocation ?? null, state: stateOf(agent, activity as string | undefined), runtime: agent.runtime ?? null,
    };
    const have = best.get(key);
    if (!have || RANK[next.state] > RANK[have.state]) best.set(key, next);          // an agent on two rosters is one operative: the entry that is actually running wins, else the first channel
  };
  const listed: Array<{ id: string; name: string }> = [];
  for (const c of source.channels) {
    const channel = byId.get(c.id);
    listed.push({ id: c.id, name: channel?.name ?? c.name ?? c.id });
    for (const agent of channel?.roster?.agents ?? []) add(agent, channel!);
  }
  for (const wanted of source.extras) {
    for (const channel of channels) {
      const agent = (channel.roster?.agents ?? []).find(a => a.name.toLowerCase() === wanted.toLowerCase());
      if (agent) { add(agent, channel); break; }
    }
  }
  const out: Operative[] = [...best.values()];
  out.sort((a, b) => a.name.localeCompare(b.name));
  return { group: GROUP_NAME, updatedAt: now, channels: listed, operatives: out };
}

/** What a copy on disk holds: names and where they belong. No live state, so a copy changes only when the roster changes (and not at every heartbeat). */
export function copyDoc(doc: OperativesDoc): { group: string; channels: OperativesDoc['channels']; operatives: Array<Pick<Operative, 'name' | 'channelId' | 'channel' | 'program'>> } {
  return { group: doc.group, channels: doc.channels, operatives: doc.operatives.map(o => ({ name: o.name, channelId: o.channelId, channel: o.channel, program: o.program })) };
}

/** Does a roster change touch the operatives? The channel ids it names, or an extra. Cheap: no roster read. */
export function touchesOperatives(source: OperativesSource, changedChannelIds: string[]): boolean {
  const ids = new Set(source.channels.map(c => c.id));
  return changedChannelIds.some(id => ids.has(id)) || source.extras.length > 0;
}
