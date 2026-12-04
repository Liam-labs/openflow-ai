/**
 * A task goes to done: wake the owners it unblocks and the tester ("No sprint sits idle"; plan: Phase29-contracts.md, "Done event wakes the unblocked owner
 * and the tester"). Cause being fixed: a recorded test waited on a build another agent was still writing, and nothing woke the tester or the blocked owner when the build
 * was marked done. Pure decisions only: the driver sends the messages, once per done event, from the board event itself (no polling).
 */
import type { CollabTask } from '@/lib/types';
import { isOwnerWait } from '@/lib/task-waiting';
import { blockedOnLine, newestTaskNote } from '@/lib/task-wait-text';
import { STANDING_TEXT, isSignOffTask, roleOfSlug, type Member } from '@/lib/sprint-driver';

export { blockedOnLine } from '@/lib/task-wait-text';

const WAITING_TASK_ID_RE = /\b([0-9a-f]{8}(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|(?:[A-Za-z0-9]+-)+[A-Za-z0-9]{5}-\d{4})\b/gi;   // a hex id, or a board code like SG-1-N425U-0021

/**
 * When `finished` goes to `done`, find every open task in the same channel whose structured `waitingOn`
 * names one or more task IDs (including `finished`) and where ALL referenced task IDs are now `done` or `cancelled`.
 * Clears `waitingOn` on those tasks in place (never clearing waits that name the owner or fallback operator) and returns them
 * so the caller can persist and emit `collab:task` (`action: 'update'`) to re-trigger Drive for each owner.
 */
export function clearResolvedWaitingOn(finished: CollabTask, tasks: CollabTask[], now = new Date().toISOString()): CollabTask[] {
  if (finished.status !== 'done' && finished.status !== 'cancelled') return [];
  const finishedId = finished.id.toLowerCase();
  const finishedShort = finishedId.slice(0, 8);
  const finishedCode = finished.code?.toLowerCase();
  const finishedFormer = new Set((finished.formerCodes ?? []).map(c => c.toLowerCase()));
  const byId = new Map<string, CollabTask>();
  for (const t of tasks) {
    byId.set(t.id.toLowerCase(), t);
    if (t.id.length >= 8) byId.set(t.id.slice(0, 8).toLowerCase(), t);
    if (t.code) byId.set(t.code.toLowerCase(), t);                      // a wait may name the card by its board code (SG-1-N425U-0021)
    for (const fc of t.formerCodes ?? []) byId.set(fc.toLowerCase(), t);
  }
  const matchesFinished = (ref: string): boolean =>
    ref === finishedId ||
    ref === finishedShort ||
    (!!finishedCode && ref === finishedCode) ||
    finishedFormer.has(ref) ||
    (ref.length >= 8 && finishedId.startsWith(ref));

  const verb = finished.status === 'cancelled' ? 'cancelled' : 'completed';
  const unblocked: CollabTask[] = [];
  for (const t of tasks) {
    if (t.id === finished.id || t.channelId !== finished.channelId || !isOpen(t) || !t.waitingOn) continue;
    // Guard: dated waits (`until`) are parked on a date, not waiting on a card, so never auto-clear them.
    if (t.waitingOn.until) continue;
    const who = (t.waitingOn.who ?? '').trim();
    const why = (t.waitingOn.why ?? '').trim();
    if (isOwnerWait(who) || WAITING_ON_HUMAN.test(who) || /\b(?:owner|riley)\b/i.test(who)) continue;

    // Structured waitingOn.taskId takes precedence (SG-1-PSS7M-0201): only clears when that exact card closes.
    const explicitTaskId = (t.waitingOn.taskId ?? '').trim().toLowerCase();
    if (explicitTaskId) {
      if (!matchesFinished(explicitTaskId)) continue;
      delete t.waitingOn;
      const label = finished.code ?? finished.id.slice(0, 8);
      const noteLine = `Unblocked: referenced task ${label} ${verb}.`;
      t.notes = t.notes ? `${t.notes}\n---\n${noteLine}` : noteLine;
      t.updatedAt = now;
      unblocked.push(t);
      continue;
    }

    // Legacy fallback: explicit task IDs / board codes in who/why (never plain person waits without a code).
    const refText = `${who} ${why}`;
    const refs = Array.from(new Set(Array.from(refText.matchAll(WAITING_TASK_ID_RE), m => m[1].toLowerCase())))
      .filter(ref => byId.has(ref));
    if (refs.length === 0) continue;
    const touchesFinished = refs.some(matchesFinished);
    if (!touchesFinished) continue;
    const allResolved = refs.every(ref => {
      const target = byId.get(ref);
      return target && (target.status === 'done' || target.status === 'cancelled');
    });
    if (!allResolved) continue;
    delete t.waitingOn;
    const noteLine = `Unblocked: referenced task${refs.length === 1 ? '' : 's'} ${refs.map(r => (byId.get(r)?.code ?? '').toLowerCase() === r ? byId.get(r)!.code! : r.slice(0, 8)).join(', ')} ${verb}.`;
    t.notes = t.notes ? `${t.notes}\n---\n${noteLine}` : noteLine;
    t.updatedAt = now;
    unblocked.push(t);
  }
  return unblocked;
}

const isOpen = (t: CollabTask) => t.status !== 'done' && t.status !== 'cancelled';
const STOP = new Set(['owner', 'riley', 'plays', 'while', 'their', 'there', 'about', 'after', 'before', 'the', 'and', 'for', 'with', 'task', 'tasks', 'from', 'that', 'this', 'when', 'then', 'into', 'its', 'are', 'not', 'phase', 'sprint', 'done', 'blocked', 'live', 'system', 'file', 'files', 'review', 'check', 'update']);
const words = (text: string) => new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9-]{3,}/g) ?? []).filter(w => !STOP.has(w)));
/** Two titles or lines share a word that carries meaning (four letters or more, not a filler word). */
export function sharesAWord(a: string, b: string): boolean { const wb = words(b); for (const w of words(a)) if (wb.has(w)) return true; return false; }
const WAITING_ON_HUMAN = /^\s*@?(owner|the\s+owner|riley)\b/i;

/** How a `Blocked on:` line names a finished task: by its id or title (always), by its owner (only the same sprint counts), or not at all. */
export function matchBlockedOn(line: string, finished: Pick<CollabTask, 'id' | 'title'>, finishedOwnerName: string | undefined): 'task' | 'owner' | null {
  if (!line || WAITING_ON_HUMAN.test(line.replace(/^(?:task\s+)/i, ''))) return null;      // Owner and fallback operator never match a finished task
  const low = line.toLowerCase();
  const id = finished.id.toLowerCase();
  if (low.includes(id) || (id.length >= 8 && new RegExp(`\\b${id.slice(0, 8)}`).test(low))) return 'task';
  const title = finished.title.trim().toLowerCase();
  if (title.length >= 8 && low.includes(title)) return 'task';
  if (finishedOwnerName && new RegExp(`\\b${finishedOwnerName.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(low)) return 'owner';
  return null;
}

const lineAfterLabel = (text: string | undefined, label: string): string | null => {
  const m = new RegExp(`(?:^|\\n)\\s*(?:[-*]\\s*)?${label}\\s*:\\s*(.+?)\\s*(?:\\n|$)`, 'i').exec(text ?? '');
  return m ? m[1].replace(/\.$/, '').trim() : null;
};
const inLine = (text: string | undefined, label: string): string | null => {
  const m = new RegExp(`${label}\\s*:\\s*(.+?)(?:\\.\\s+(?:[A-Z][A-Za-z ]{2,24}:)|\\n|$)`, 'i').exec(text ?? '');
  return m ? m[1].trim().replace(/\.$/, '') : null;
};
const doneWhen = (t: CollabTask) => inLine(t.description, 'done when') ?? 'what the task says it should do';
const nextStep = (t: CollabTask) => (t.notes ? lineAfterLabel(newestTaskNote(t.notes), 'next') : null) ?? `start from the Done when and write the result in the task`;

/**
 * A task whose notes already carry a tester's recorded result: a line that starts with `RECORDED RESULT` (the form Thorne writes, "RECORDED RESULT 2 (Thorne, 21 Nov ...)").
 * The tester nudge asks for exactly that, so it is not sent again (BUG S3, 18 Nov: more than 60 "recorded test not complete" wakes for tasks that already carried one). The
 * builder's own `resolution` does not count: it describes the build, and the test is still owed.
 */
export function hasRecordedResult(task: Pick<CollabTask, 'notes'>): boolean {
  return /(?:^|\n)\s*(?:[-*>]\s*)?\**\s*recorded result\b/i.test(task.notes ?? '');
}

/** The tester of a build: the name on the task's `Tester:` line, else the channel's member with the tester role. */
export function testerOf(task: CollabTask, members: Member[]): Member | null {
  const named = lineAfterLabel(task.description, 'tester') ?? lineAfterLabel(newestTaskNote(task.notes), 'tester');
  if (named) {
    const n = named.replace(/^@/, '').toLowerCase();
    const hit = members.find(m => m.name.toLowerCase() === n || n.startsWith(m.name.toLowerCase()));
    if (hit) return hit;
  }
  return members.find(m => roleOfSlug(m.roleSlug) === 'tests') ?? null;
}

export interface DoneWake { to?: string; text: string; key: string; kind: 'unblocked' | 'tester' | 'tester_no_test'; wake: boolean }

/**
 * Everything one done event owes: a hand-over for each owner of an open task that was blocked on it, and the message for the tester. `n` counts how often this task has gone
 * done (a reopened task that is done again is a new done event, so its keys change).
 */
export function doneWakes(finished: CollabTask, board: { tasks: CollabTask[]; sprints: Array<{ id: string; name: string }> }, members: Member[], n = 0): DoneWake[] {
  const out: DoneWake[] = [];
  const sprintName = (t: CollabTask) => board.sprints.find(s => s.id === t.sprintId)?.name;
  const where = (t: CollabTask) => (sprintName(t) ? `Sprint "${sprintName(t)!.slice(0, 80)}", task ${t.id.slice(0, 8)} ${t.title.slice(0, 100)}` : `Task ${t.id.slice(0, 8)} ${t.title.slice(0, 100)}`);
  const stamp = `${finished.id}:${finished.completedAt ?? ''}:${n}`;
  const ownerName = members.find(m => m.id === finished.assigneeId)?.name;

  for (const t of board.tasks) {
    if (t.id === finished.id || t.channelId !== finished.channelId || !isOpen(t) || !t.assigneeId) continue;
    const line = blockedOnLine(t);
    const how = line ? matchBlockedOn(line, finished, ownerName) : null;
    if (!how) continue;
    if (how === 'owner' && (!finished.sprintId || finished.sprintId !== t.sprintId || !sharesAWord(finished.title, line ?? ''))) continue;     // a name alone wakes nobody: the same sprint and a concrete word in the dependency line (Thorne, 14 Nov: every finished task of a person woke every task waiting on that person)
    const head = `${where(t)}: task ${finished.id.slice(0, 8)} ${finished.title.slice(0, 100)} is now done${how === 'owner' ? ` (${ownerName} finished it, and your "Blocked on:" line names ${ownerName})` : ', which you were blocked on'}.`;
    const body = how === 'owner'
      ? ` If you are no longer blocked, carry on: you own this task and it is not complete. If you still are, update your "Blocked on:" line with what you are waiting for. Done looks like: ${doneWhen(t)}.`
      : ` You own this task and it is not complete. Next step: ${nextStep(t)}. Done looks like: ${doneWhen(t)}.`;
    out.push({ to: t.assigneeId, text: `${head}${body} ${STANDING_TEXT}`, key: `done-unblock:${t.id}:${stamp}`, kind: 'unblocked', wake: true });
  }

  const isBuild = !!finished.assigneeId && !isSignOffTask(finished) && roleOfSlug(members.find(m => m.id === finished.assigneeId)?.roleSlug) !== 'tests';
  if (isBuild) {
    const test = inLine(finished.description, 'test');
    const tester = testerOf(finished, members);
    if (!test) {
      out.push({ text: `${where(finished)} is done by ${ownerName ?? 'its owner'} but it has no Test line, so nobody can record its test. Please add a "Test:" line to the task.`, key: `done-notest:${stamp}`, kind: 'tester_no_test', wake: false });
    } else if (tester && tester.id !== finished.assigneeId && !hasRecordedResult(finished)) {
      out.push({ to: tester.id, text: `${where(finished)} is done by ${ownerName ?? 'its owner'}. You own the recorded test and it is not complete. Next step: run the task's Test: ${test}. Done looks like: the result is written in the task. ${STANDING_TEXT}`, key: `done-tester:${stamp}`, kind: 'tester', wake: true });
    }
  }
  return out;
}
