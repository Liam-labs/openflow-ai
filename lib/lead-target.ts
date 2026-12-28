/**
 * Single shared resolver for driver/team notices meant for "the lead":
 * 1) the channel's non-user Team Lead in the participants; with `sleepingLead`, also one that is asleep on the roster (a sleeping agent has left the participants),
 * 2) else the first running/away manager seat,
 * 3) else fallback operator (never the owner, never a message with no recipient).
 */

export type AskLeadTarget =
  | { kind: 'lead'; participantId: string }
  | { kind: 'manager'; participantId: string; name: string }
  | { kind: 'riley'; channelName: string };

export type AskLeadChannel = {
  id?: string;
  name?: string;
  teamLeadId?: string;
  settings?: { paused?: boolean };
  participants?: Array<{ id: string; type?: string; name?: string }>;
  roster?: { agents?: Array<{ id?: string; name?: string; participantId?: string; runtime?: string; status?: string }> };
};

/** A stopped, crashed or closing lead cannot take a notice; every other state on the roster can, or will in a moment. */
const LEAD_REACHABLE = new Set(['hibernating', 'running', 'away', 'starting', 'restarting']);

/**
 * Who receives a lead-bound notice: valid non-user Team Lead, else first running manager seat (`running` or `away`), else fallback operator (never the owner).
 * `sleepingLead`: ask for it only where the caller also wakes the lead. A system notice wakes nobody by itself, so a sleeping lead would not see it.
 */
export function selectAskLeadTarget(channel: AskLeadChannel | undefined, options: { sleepingLead?: boolean } = {}): AskLeadTarget {
  const participants = channel?.participants ?? [];
  const lead = channel?.teamLeadId ? participants.find(p => p.id === channel.teamLeadId && p.type !== 'user') : undefined;
  if (lead) return { kind: 'lead', participantId: lead.id };
  const onRoster = options.sleepingLead && channel?.teamLeadId && (channel.roster?.agents ?? []).some(a => a.participantId === channel.teamLeadId && LEAD_REACHABLE.has(a.status ?? ''));
  if (onRoster && channel?.teamLeadId) return { kind: 'lead', participantId: channel.teamLeadId };
  const mgr = (channel?.roster?.agents ?? []).find(a =>
    a.runtime === 'manager'
    && (a.status === 'running' || a.status === 'away')
    && !!a.participantId
    && participants.some(p => p.id === a.participantId && p.type !== 'user'));
  if (mgr?.participantId) return { kind: 'manager', participantId: mgr.participantId, name: mgr.name ?? 'manager' };
  return { kind: 'riley', channelName: channel?.name ?? channel?.id ?? 'unknown' };
}
