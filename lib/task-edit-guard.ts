/**
 * Stale-edit guard for task text (board bug, 18 Nov 2026: an open detail pane sent an old description back and wiped an edit).
 *
 * A client that edits task text can say what it started from (`baseTitle`, `baseDescription`, `baseNotes`, `baseResolution`). The update is refused
 * when the stored text is no longer that, so a client holding an old copy can never silently overwrite a newer one. A caller that sends no base
 * (agents, scripts) is not checked, exactly as before. Pure: the route calls it inside the task-store lock on the live task.
 */
export const GUARDED_FIELDS = ['title', 'description', 'notes', 'resolution'] as const;
export type GuardedField = (typeof GUARDED_FIELDS)[number];

const baseKey = (f: GuardedField) => `base${f[0].toUpperCase()}${f.slice(1)}`;

/** The fields this update would overwrite although they changed since the client opened them. A field the client sets to what is already stored is not stale. */
export function staleFields(task: Partial<Record<GuardedField, string | null | undefined>>, body: Record<string, unknown>): GuardedField[] {
  return GUARDED_FIELDS.filter(f => {
    const sent = body[f];
    const base = body[baseKey(f)];
    if (sent === undefined || typeof base !== 'string') return false;
    const stored = task[f] ?? '';
    return stored !== base && stored !== (typeof sent === 'string' ? sent : '');
  });
}

export function staleEditAnswer(task: Partial<Record<GuardedField, string | null | undefined>>, fields: GuardedField[]) {
  return {
    success: false as const,
    code: 'STALE_EDIT' as const,
    fields,
    error: `${fields.join(', ')} changed since you opened this task, so your edit was not saved. Reload the task and apply it again.`,
    current: Object.fromEntries(GUARDED_FIELDS.map(f => [f, task[f] ?? ''])),
  };
}
