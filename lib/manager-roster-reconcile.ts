/** Reconcile a stale launch status from one proven native seat. Never starts or stops a runtime. */
import { agentdCall } from '@/lib/agentd-client';
import { mutateChannels, saveChannels } from '@/lib/collab-channel-store';
import { defaultHost } from '@/lib/host-executor';
import { bindingForStart } from '@/lib/native-conversation';
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import type { AgentRosterEntry, CollabChannelsData } from '@/lib/types';

export interface NativeLaunchSeat {
  seat_id: string; agent: string; runtime?: string; state: string; session_ref?: string;
  owner?: string; observe?: boolean; job?: unknown; service?: unknown; start_problem?: string;
  bridge?: { channel_id?: string };
}

export function matchingNativeLaunch(agent: AgentRosterEntry, channelId: string, seats: NativeLaunchSeat[], expectedSession = bindingForStart(agent) ?? agent.lastClaudeSessionId): NativeLaunchSeat | null {
  if (agent.runtime !== 'manager' || !expectedSession) return null;
  const live = seats.filter(s => s.state !== 'ended' && s.agent.toLowerCase() === agent.name.toLowerCase() && s.bridge?.channel_id === channelId && !s.observe && !s.job && !s.service && s.owner === 'manager');
  if (live.length !== 1) return null;
  const seat = live[0];
  if (seat.runtime !== (agent.agentType ?? 'claude') || seat.session_ref !== expectedSession || ['starting', 'blocked'].includes(seat.state) || seat.start_problem) return null;
  if (agent.stoppedOnPurpose && (!agent.lastStartedAt || !agent.lastStoppedAt || Date.parse(agent.lastStoppedAt) >= Date.parse(agent.lastStartedAt))) return null;
  return seat;
}

export async function reconcileManagerLaunches(channelId: string, agentIds: string[], expected: Record<string, string> = {}, previousSeats: Record<string, string> = {}, deps: { call?: typeof agentdCall } = {}): Promise<number> {
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const agents = data.channels.find(c => c.id === channelId)?.roster?.agents.filter(a => agentIds.includes(a.id) && a.runtime === 'manager') ?? [];
  let count = 0;
  for (const agent of agents) {
    if (!['stopped', 'starting', 'restarting'].includes(agent.status)) continue;
    const host = agent.managerHost ?? (agent.runLocation === 'server' ? null : defaultHost());
    const native = await (deps.call ?? agentdCall)<{ seats?: NativeLaunchSeat[] }>('seat.list', {}, { host });
    if (!native.ok || !native.result?.seats) continue;
    const proof = matchingNativeLaunch(agent, channelId, native.result.seats, expected[agent.id]);
    if (!proof || previousSeats[agent.id] === proof.seat_id) continue;
    await mutateChannels('fleet-restart:native-readback', async fresh => {
      const roster = fresh.channels.find(c => c.id === channelId)?.roster;
      const current = roster?.agents.find(a => a.id === agent.id);
      if (!current || current.runtime !== 'manager' || current.name !== agent.name || current.managerHost !== agent.managerHost
          || current.lastClaudeSessionId !== agent.lastClaudeSessionId || current.lastStoppedAt !== agent.lastStoppedAt
          || current.managerSeatId !== agent.managerSeatId || !matchingNativeLaunch(current, channelId, [proof], expected[current.id])) return;
      current.status = 'running';
      current.managerSeatId = proof.seat_id;
      current.managerHost = host ?? undefined;
      delete current.stoppedOnPurpose;
      roster!.lastUpdated = new Date().toISOString();
      await saveChannels(fresh);
      count++;
    });
  }
  return count;
}
