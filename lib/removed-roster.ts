import type { AgentRosterEntry, CollabParticipant } from './types';

/** Removal changes channel membership, not the saved seat configuration. */
export function isRemovedRosterSeat(
  agent: Pick<AgentRosterEntry, 'participantId' | 'name'>,
  removed: readonly Pick<CollabParticipant, 'id' | 'name'>[],
  blockedIds: readonly string[] = [],
): boolean {
  return blockedIds.includes(agent.participantId)
    || blockedIds.includes(`name:${agent.name}`)
    || removed.some(p => p.id === agent.participantId);
}
