/**
 * SM-B2: the update-sprint action reads its fields from an `updates` object. A call that put them at the top level (`{ action, sprintId, status }`) used to be
 * merged as an empty change and answered `success: true`, so the sprint stayed as it was and the caller thought it had changed. It is refused now, with the
 * fields it found named and the right shape shown.
 */
const ENVELOPE = new Set(['action', 'channelId', 'participantId', 'sprintId', 'updates']);

export type SprintUpdatesInput = { ok: true; updates: Record<string, unknown> } | { ok: false; error: string };

export function readSprintUpdates(body: Record<string, unknown>): SprintUpdatesInput {
  const updates = body.updates;
  if (typeof updates === 'object' && updates !== null && !Array.isArray(updates)) return { ok: true, updates: updates as Record<string, unknown> };
  const stray = Object.keys(body).filter(k => !ENVELOPE.has(k) && body[k] !== undefined);
  const found = stray.length > 0 ? ` Found at the top level: ${stray.join(', ')}.` : '';
  const example = stray.length > 0
    ? `{ "action": "update-sprint", "sprintId": "...", "updates": { ${stray.map(k => `"${k}": ...`).join(', ')} } }`
    : '{ "action": "update-sprint", "sprintId": "...", "updates": { "status": "completed" } }';
  return { ok: false, error: `update-sprint needs its fields inside an "updates" object, and nothing was changed.${found} Send ${example}.` };
}

/** Fields of a sprint that only DevFlow's own operations write: drive mode (sprints.drive) and the activation stamp. */
export const MANAGED_SPRINT_FIELDS = ['drive', 'driveUndoneAt', 'activatedAt'] as const;

/**
 * 30 Nov 2026: update-sprint merged `updates.drive` into an active sprint, so `{ "drive": { "on": true } }` replaced the real drive record with one
 * that had no goals and broke every drive call. Managed fields never come from an update. One that only repeats the stored value (a caller sending
 * the whole sprint back) is dropped quietly. One that would change it is refused, with the right route named.
 */
export function withoutManagedSprintFields(
  updates: Record<string, unknown>, current: Record<string, unknown>,
): { ok: true; updates: Record<string, unknown> } | { ok: false; error: string } {
  const rest = { ...updates };
  const changing: string[] = [];
  for (const field of MANAGED_SPRINT_FIELDS) {
    if (!(field in rest)) continue;
    if (JSON.stringify(rest[field]) !== JSON.stringify(current[field])) changing.push(field);
    delete rest[field];
  }
  if (changing.length === 0) return { ok: true, updates: rest };
  const how = changing.includes('drive') || changing.includes('driveUndoneAt')
    ? ' Switch drive mode with the sprints.drive action (on: true or false) or the Drive switch on the sprint.'
    : ' DevFlow stamps activatedAt itself when the sprint becomes active.';
  return { ok: false, error: `update-sprint cannot set ${changing.join(', ')}, and nothing was changed.${how}` };
}
