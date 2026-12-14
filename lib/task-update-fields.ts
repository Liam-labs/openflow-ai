/**
 * An update that names no field is refused, not answered as success (B6, 18 Nov 2026).
 *
 * Jack sent `{"action":"update","taskId":...,"updates":{"notes":...}}` to POST /api/collab/tasks. The route reads fields at the top level, ignored `updates`, stamped
 * `updatedAt` and answered success: the card looked touched and the notes were never stored. The same shape is a trap for every caller (a roster update did it too).
 * Both doors that update a task (the dashboard route and the agent action tasks.update) call this before changing anything.
 */
export const UPDATE_FIELDS = ['title', 'description', 'priority', 'status', 'tags', 'waitingOn', 'reminderProgress', 'sprintId', 'phaseId', 'notes', 'resolution', 'howItWorks', 'assigneeId'] as const;
const WRAPPERS = ['updates', 'fields', 'changes', 'data', 'patch', 'update'] as const;

/** The update fields this request names at its top level. */
export function namedUpdateFields(body: Record<string, unknown>): string[] {
  return UPDATE_FIELDS.filter(key => body[key] !== undefined);
}

/** A plain refusal when the request names no field to change, else null. Says so when the fields are nested in a wrapper object. */
export function nothingToUpdateMessage(body: Record<string, unknown>): string | null {
  if (namedUpdateFields(body).length > 0) return null;
  const wrapper = WRAPPERS.find(key => body[key] !== null && typeof body[key] === 'object' && !Array.isArray(body[key]));
  const where = wrapper ? ` It has fields inside '${wrapper}': put them at the top level of the request, next to action and taskId.` : '';
  return `Nothing to update: this request names none of ${UPDATE_FIELDS.filter(f => f !== 'assigneeId').join(', ')}.${where} Nothing was changed.`;
}
