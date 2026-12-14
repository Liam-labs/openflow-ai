/**
 * The owner's canonical participant in every channel (SG-1-PSS7M-0413).
 *
 * The owner's canonical id (`user-<email prefix>`, lib/webgate-identity.ts) was added to a channel only when the
 * owner opened it through WebGate. A channel the owner had never opened had only the browser user, so a voice post
 * addressed to the owner there failed ("Participant not found"). The join guard rightly refuses agents that ask to
 * join as type 'user', so the owner is added by DevFlow itself: at creation, and once at start-up for older channels.
 *
 * The canonical entry is copied from the channels that already have it (the `user-*` participant of type 'user'
 * found in the most channels), so no owner name or address is written in code.
 */
import type { CollabChannel, CollabChannelsData, CollabParticipant } from '@/lib/types';
import { PRODUCT_NAME } from '@/lib/brand';

/** A channel whose people are scoped on purpose (a hearing rehearsal admits named actors only) is left as it is. */
function isScopedChannel(channel: CollabChannel): boolean {
  return channel.participants.some(p => typeof p.id === 'string' && p.id.startsWith('hearing-'));
}

function isCanonicalUser(p: CollabParticipant): boolean {
  return p.type === 'user' && typeof p.id === 'string' && p.id.startsWith('user-');
}

/** The owner's canonical participant as recorded in other channels, or null when no channel has one yet. */
export function canonicalOwnerParticipant(data: CollabChannelsData): CollabParticipant | null {
  const counts = new Map<string, { n: number; p: CollabParticipant }>();
  for (const ch of data.channels) {
    const seen = new Set<string>();
    for (const p of ch.participants) {
      if (!isCanonicalUser(p) || seen.has(p.id)) continue;
      seen.add(p.id);
      const row = counts.get(p.id);
      if (row) row.n += 1;
      else counts.set(p.id, { n: 1, p });
    }
  }
  let best: { n: number; p: CollabParticipant } | null = null;
  for (const row of counts.values()) if (!best || row.n > best.n) best = row;
  return best ? best.p : null;
}

/** Add the owner's canonical participant to `channel` when it is missing. Returns true when it was added. */
export function ensureOwnerInChannel(channel: CollabChannel, data: CollabChannelsData, now: string,
  owner: CollabParticipant | null = canonicalOwnerParticipant(data)): boolean {
  if (!owner || isScopedChannel(channel) || channel.participants.some(p => p.id === owner.id)) return false;
  channel.participants.push({
    id: owner.id,
    type: 'user',
    name: owner.name,
    source: owner.source || `${PRODUCT_NAME} Browser`,
    ...(owner.color ? { color: owner.color } : {}),
    joinedAt: now,
    lastSeen: owner.lastSeen && owner.lastSeen < now ? owner.lastSeen : now,
  });
  return true;
}

/** Add the owner to every channel that lacks it. Never removes or duplicates a participant. Returns the changed channel ids. */
export function backfillOwnerParticipants(data: CollabChannelsData, now: string): string[] {
  const owner = canonicalOwnerParticipant(data);
  const changed: string[] = [];
  for (const ch of data.channels) {
    if (ensureOwnerInChannel(ch, data, now, owner)) changed.push(ch.id);
  }
  return changed;
}

/** Start-up pass: backfill under the channels lock and save only when something changed. */
export async function registerOwnerParticipantBackfill(): Promise<number> {
  const { mutateChannels, saveChannels } = await import('@/lib/collab-channel-store');
  return mutateChannels('owner-participant:backfill', async data => {
    const changed = backfillOwnerParticipants(data, new Date().toISOString());
    if (changed.length) {
      await saveChannels(data);
      console.log(`[owner-participant] added the owner to ${changed.length} channel(s)`);
    }
    return changed.length;
  });
}
