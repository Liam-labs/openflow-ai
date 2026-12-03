/**
 * Resolves the display label for an agent's current activity.
 *
 * When `activityDetail` is present (from the granular status pipeline),
 * use it directly ("Reading file...", "Editing...", etc.).
 * Otherwise fall back to the generic "Working..." label.
 *
 * Returns null when the agent is not actively working (no typing entry).
 */
const HANDOVER_DETAIL = /^working on (?:a|the) message from\b/i;

export function resolveActivityLabel(
  activityDetail: string | null | undefined,
  isWorking: boolean,
): string | null {
  if (!isWorking) return null;
  // "Working on a message from Jack (1 waiting)" says who sent the work, which the card does not need: just Working.
  if (activityDetail && !HANDOVER_DETAIL.test(activityDetail)) return activityDetail;
  return 'Working...';
}

export function chatActivityText(participants: readonly {
  participantName: string;
  activity?: 'typing' | 'working';
  activityDetail?: string | null;
}[]): string {
  const typing: string[] = [];
  const working: string[] = [];
  const parts: string[] = [];
  for (const participant of participants) {
    if (participant.activity === 'typing') {
      typing.push(participant.participantName);
      continue;
    }
    const detail = resolveActivityLabel(participant.activityDetail, true);
    if (detail && detail !== 'Working...') parts.push(`${participant.participantName} · ${detail}`);
    else working.push(participant.participantName);
  }
  if (typing.length) parts.unshift(`${typing.join(', ')} ${typing.length === 1 ? 'is typing' : 'are typing'}...`);
  if (working.length) parts.push(`${working.join(', ')} ${working.length === 1 ? 'is working' : 'are working'}...`);
  return parts.join(' · ');
}
