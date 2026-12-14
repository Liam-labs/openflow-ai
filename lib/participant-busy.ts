import type { CollabParticipant } from '@/lib/types';

/** How fresh a "working" or "typing" report must be to count as busy. A wrapper reports every 5 s while working and the session manager's bridge every 10 s. */
export const BUSY_FRESH_MS = 15_000;

/**
 * Is this participant busy right now? The one rule the Ctrl-C and Escape gates share (recall-interrupt, and the same shape in message-inject):
 * a working or typing report that is still fresh. Whoever writes the fields (a wrapper or the bridge of a seat the session manager owns), the
 * answer is the same, and a seat whose reports stopped is never called busy.
 */
export function isParticipantBusy(
  participant: Pick<CollabParticipant, 'activityStatus' | 'activityUpdatedAt'> | undefined,
  now: number = Date.now(),
  freshMs: number = BUSY_FRESH_MS,
): boolean {
  if (!participant?.activityUpdatedAt) return false;
  const updated = Date.parse(participant.activityUpdatedAt);
  if (!Number.isFinite(updated)) return false;
  return now - updated < freshMs && (participant.activityStatus === 'working' || participant.activityStatus === 'typing');
}
