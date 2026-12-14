import type { AgentRosterEntry } from '@/lib/types';
import { agentdCall } from '@/lib/agentd-client';

export async function sendManagerSeatText(seatId: string, text: string, host?: string | null): Promise<void> {
  const sent = await agentdCall('seat.keys', { seat_id: seatId, keys: [{ text }, 'Enter'] }, { host });
  if (!sent.ok) throw new Error(sent.error || 'the session manager could not type into the seat');
}

/**
 * Manual "Compact Context" for a manager-owned Codex seat is NATIVE: the manager asks Codex's own app-server to compact the seat's running thread (`seat.compact`).
 * Nothing is typed into the terminal and no /compact prompt is ever sent in its place. The manager answers only once Codex has accepted the request, and a refusal
 * (busy, no connection, unsupported by this Codex version, rejected by Codex) comes back as its own plain sentence.
 */
export type NativeCompactTarget =
  | { kind: 'native'; seatId: string; host: string | null }
  | { kind: 'none'; error: string };

/** null = not a manager-owned Codex or Antigravity seat: the caller keeps the harness's usual compact route. */
export function nativeCompactTarget(agent: Pick<AgentRosterEntry, 'name' | 'agentType' | 'runtime' | 'managerSeatId' | 'managerHost'>): NativeCompactTarget | null {
  if (agent.runtime !== 'manager' || (agent.agentType !== 'codex' && agent.agentType !== 'antigravity')) return null;
  return agent.managerSeatId
    ? { kind: 'native', seatId: agent.managerSeatId, host: agent.managerHost ?? null }
    : { kind: 'none', error: `${agent.name} has no running seat in the session manager to compact` };
}

/** Ask the manager to compact the seat natively. Resolves only when the runtime accepted; throws the manager's plain reason otherwise. */
export async function compactManagerSeatNative(seatId: string, host?: string | null, requestId?: string): Promise<void> {
  const answer = await agentdCall<{ accepted?: boolean }>('seat.compact', {
    seat_id: seatId, ...(requestId ? { compaction_id: requestId } : {}),
  }, { host });
  if (!answer.ok) throw new Error(answer.error || 'the session manager did not accept the compact request');
  if (answer.result?.accepted !== true) throw new Error('the session manager did not confirm that the runtime accepted the compaction');
}
