/**
 * Channel membership helpers for @mentions (autocomplete, prompt enhancement, and the "Unknown mention" check).
 *
 * A member is anyone in the channel's participant list AND anyone on its roster, whatever the roster entry's state. An agent that is asleep
 * (hibernating) has no live participant row, only its roster entry, so checking participants alone hid sleeping agents from autocomplete and
 * called them "not in this channel". Sending to a sleeping agent is fine: the server wakes it (lib/wake-on-mention.ts).
 */
export interface NamedMember { name?: string | null }

export interface MentionSuggestion {
  id: string;
  name: string;
  color?: string;
  source: string;
}

export interface MentionParticipantLike extends NamedMember {
  id: string;
  color?: string;
  source?: string;
}

export interface MentionRosterLike extends NamedMember {
  id: string;
  participantId?: string;
  color?: string;
  status?: string;
}

function rosterStatusSource(status?: string): string {
  if (status === 'hibernating') return 'Asleep';
  if (status === 'starting') return 'Starting…';
  return 'Offline';
}

/**
 * Deduplicated channel members for @mention autocomplete and prompt enhancement.
 * Includes every live participant plus every roster agent (hibernating/stopped/starting) not already present as a live participant.
 */
export function channelMentionMembers(
  participants: readonly MentionParticipantLike[] | null | undefined,
  rosterAgents: readonly MentionRosterLike[] | null | undefined,
): MentionSuggestion[] {
  const members: MentionSuggestion[] = [];
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();

  for (const p of participants ?? []) {
    const trimmed = typeof p?.name === 'string' ? p.name.trim() : '';
    const key = trimmed.toLowerCase();
    if (!trimmed || seenNames.has(key)) continue;
    seenNames.add(key);
    if (p.id) seenIds.add(p.id);
    members.push({
      id: p.id,
      name: trimmed,
      color: p.color,
      source: p.source || '',
    });
  }

  for (const agent of rosterAgents ?? []) {
    const trimmed = typeof agent?.name === 'string' ? agent.name.trim() : '';
    const key = trimmed.toLowerCase();
    const id = agent?.participantId || agent?.id || '';
    if (!trimmed || seenNames.has(key) || (id && seenIds.has(id))) continue;
    seenNames.add(key);
    if (id) seenIds.add(id);
    members.push({
      id: id || `roster-${key}`,
      name: trimmed,
      color: agent.color,
      source: rosterStatusSource(agent.status),
    });
  }

  return members;
}

/** Prefix-match @mention suggestions against all channel members (awake and sleeping). */
export function matchMentionSuggestions(
  query: string,
  participants: readonly MentionParticipantLike[] | null | undefined,
  rosterAgents: readonly MentionRosterLike[] | null | undefined,
  limit = 6,
): MentionSuggestion[] {
  const q = query.trim().toLowerCase();
  return channelMentionMembers(participants, rosterAgents)
    .filter(member => member.name.toLowerCase().startsWith(q))
    .slice(0, limit);
}

export function invalidMentionNames(
  mentionNames: readonly string[],
  participants: readonly NamedMember[] | null | undefined,
  rosterAgents: readonly NamedMember[] | null | undefined,
): string[] {
  const known = new Set<string>();
  for (const member of [...(participants ?? []), ...(rosterAgents ?? [])]) {
    const name = typeof member?.name === 'string' ? member.name.trim().toLowerCase() : '';
    if (name) known.add(name);
  }
  return mentionNames.filter(name => !known.has(name.trim().toLowerCase()));
}
