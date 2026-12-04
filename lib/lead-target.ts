/**
 * Single shared resolver for driver/team notices meant for "the lead":
 * 1) the channel's non-user Team Lead if currently active in participants,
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

/** Who receives a lead-bound notice: valid non-user Team Lead, else first running manager seat (`running` or `away`), else fallback operator (never the owner). */
export function selectAskLeadTarget(channel: AskLeadChannel | undefined): AskLeadTarget {
  const participants = channel?.participants ?? [];
  const lead = channel?.teamLeadId ? participants.find(p => p.id === channel.teamLeadId && p.type !== 'user') : undefined;
  if (lead) return { kind: 'lead', participantId: lead.id };
  const mgr = (channel?.roster?.agents ?? []).find(a =>
    a.runtime === 'manager'
    && (a.status === 'running' || a.status === 'away')
    && !!a.participantId
    && participants.some(p => p.id === a.participantId && p.type !== 'user'));
  if (mgr?.participantId) return { kind: 'manager', participantId: mgr.participantId, name: mgr.name ?? 'manager' };
  return { kind: 'riley', channelName: channel?.name ?? channel?.id ?? 'unknown' };
}
