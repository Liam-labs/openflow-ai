/**
 * Who may hand a card to someone (tasks.assign), one rule for every route (SG-1-PSS7M-0404, 7 Dec 2026).
 *
 * - A person may assign in any channel they belong to.
 * - The channel's Team Lead may assign in its own channel.
 * - When that Team Lead is stopped or crashed (a sleeping lead is woken by a message, so it still counts), the same agent leading another channel may
 *   assign this channel's cards from there, without joining it. Coffee Shop App's Jack seat was stopped on purpose and nobody could move its cards
 *   (incident #66): Jack in SG-1 can now do it by the supported route.
 * - Everyone else is refused, with the names of who can act.
 *
 * The Session Manager applies its own first check (the seat must be its channel's Team Lead); DevFlow decides the rest here, on the seat route and the
 * agent API route alike.
 */
import type { CollabChannel } from '@/lib/types';

type Ch = Pick<CollabChannel, 'id' | 'name' | 'teamLeadId' | 'participants' | 'roster'>;

export type AssignDecision =
  | { ok: true; as: 'person' | 'lead' | 'lead-elsewhere' }
  | { ok: false; statusCode: 403 | 404; error: string };

/** A lead that is stopped or crashed cannot assign. Every other state (running, away, starting, asleep, restarting) can, or will once woken. */
const DOWN = new Set(['stopped', 'crashed', 'shutting-down']);

interface Lead { participantId: string; name: string; down: boolean }

/** The channel's agent Team Lead and whether it is down. A person as lead, or no lead, gives null. */
export function channelLead(ch: Ch | undefined): Lead | null {
  const id = ch?.teamLeadId;
  if (!ch || !id) return null;
  const p = ch.participants?.find(x => x.id === id);
  if (p?.type === 'user') return null;
  const r = ch.roster?.agents?.find(a => a.participantId === id);
  const name = p?.name ?? r?.name;
  if (!name) return null;
  return { participantId: id, name, down: r ? DOWN.has(r.status) : !p };
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Other channels led by the same agent as `target`'s down lead, whose lead there is not down. */
function leadsElsewhere(channels: readonly Ch[], target: Ch, lead: Lead): Array<{ channel: Ch; lead: Lead }> {
  const out: Array<{ channel: Ch; lead: Lead }> = [];
  for (const ch of channels) {
    if (ch.id === target.id) continue;
    const l = channelLead(ch);
    if (l && !l.down && same(l.name, lead.name)) out.push({ channel: ch, lead: l });
  }
  return out;
}

/** Who can reassign `target`'s cards right now, in words. `owner` is the person's display name. */
export function whoCanAssign(channels: readonly Ch[], target: Ch, owner: string): string {
  const lead = channelLead(target);
  if (lead && !lead.down) return `${lead.name} (this channel's Team Lead) or ${owner} from the board`;
  const elsewhere = lead ? leadsElsewhere(channels, target, lead).map(e => `${e.lead.name} in ${e.channel.name}`) : [];
  const why = lead ? `this channel's Team Lead, ${lead.name}, is stopped` : 'this channel has no Team Lead';
  return `${[...elsewhere, `${owner} from the board`].join(' or ')} (${why})`;
}

/**
 * May `actorId` assign a card of channel `targetId`? `fromChannelId` is the channel the actor is acting from when it is not the card's own channel.
 */
export function assignAuthority(channels: readonly Ch[], targetId: string, actorId: string, owner: string, fromChannelId?: string): AssignDecision {
  const target = channels.find(c => c.id === targetId);
  if (!target) return { ok: false, statusCode: 404, error: 'Channel not found' };
  const refuse = (first: string): AssignDecision => ({ ok: false, statusCode: 403, error: `${first} Who can assign here: ${whoCanAssign(channels, target, owner)}.` });
  const lead = channelLead(target);

  if (fromChannelId && fromChannelId !== targetId) {
    const fromLead = channelLead(channels.find(c => c.id === fromChannelId));
    if (!fromLead || fromLead.participantId !== actorId) return refuse(`Only a channel's Team Lead may assign cards in another channel.`);
    if (!lead || !same(lead.name, fromLead.name)) return refuse(`${fromLead.name} does not lead ${target.name}.`);
    if (!lead.down) return refuse(`${lead.name} is running in ${target.name}: assign from there.`);
    return { ok: true, as: 'lead-elsewhere' };
  }

  const member = target.participants?.find(p => p.id === actorId);
  if (member?.type === 'user') return { ok: true, as: 'person' };
  if (actorId === target.teamLeadId) return { ok: true, as: 'lead' };
  return refuse(`Only this channel's Team Lead may assign cards.`);
}
