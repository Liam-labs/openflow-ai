/**
 * The sprint driver's decisions (closing plan section 40, R40+ `22b8952e`). PURE: no files, no network, no clock of its own. Each function answers one question
 * from the board's state. The runtime (lib/sprint-driver-runtime.ts) feeds it board events and carries out what it decides.
 *
 *   - ready:         the last build task of a phase closes -> the sign-off owner is told once.
 *   - next phase:    a sign-off closes -> the lead is told the next phase is open.
 *   - stale phase:   a phase has open tasks and no task event for a working day -> the lead gets one note (phases marked after cutover or optional are skipped).
 *   - sprint closes: the last task of a sprint is done -> the lead is told to close it.
 * It NEVER chooses or writes a task owner (no automatic owner writes by sprint automation, in any project). An unowned task is reported to the Team Lead,
 * else the channel's manager agent, else Riley by lib/unowned-task-watch.ts, and a person or an agent assigns it. Done stays honest: nothing here marks a task done.
 */
import type { CollabPhase, CollabTask } from '@/lib/types';
import { displayTaskId } from '@/lib/board-codes';

export const WORKING_DAY_MS = 24 * 3_600_000;

export type RoleLabel = 'backend' | 'frontend' | 'tests' | 'architecture' | 'voice' | 'lead';
export const ROLE_LABELS: readonly RoleLabel[] = ['backend', 'frontend', 'tests', 'architecture', 'voice', 'lead'];

/** What the role of a roster member is called (the done-wake picks the tester by it). Unknown roles match nobody. */
export function roleOfSlug(slug: string | undefined | null): RoleLabel | null {
  const s = (slug ?? '').toLowerCase();
  if (!s) return null;
  if (/team-?lead|^lead$/.test(s)) return 'lead';
  if (/backend|back-end|server/.test(s)) return 'backend';
  if (/frontend|front-end|ui|ux/.test(s)) return 'frontend';
  if (/qa|test|tester/.test(s)) return 'tests';
  if (/architect/.test(s)) return 'architecture';
  if (/voice/.test(s)) return 'voice';
  return null;
}

const isOpen = (t: CollabTask) => t.status !== 'done' && t.status !== 'cancelled';
const isClosed = (t: CollabTask) => !isOpen(t);
export const isSignOffTask = (t: Pick<CollabTask, 'title'>) => /\bsign[- ]?off\b/i.test(t.title);

export interface Member { id: string; name: string; roleSlug?: string; online?: boolean; asleep?: boolean }

/** The phase's last build task has closed and its sign-off is still open: the sign-off owner(s) to tell. */
export function phaseReadyForSignoff(phase: CollabPhase, tasks: CollabTask[]): { ready: boolean; signOffOwners: string[]; signOffTasks: CollabTask[] } {
  const inPhase = tasks.filter(t => t.phaseId === phase.id && t.status !== 'cancelled');
  const signOff = inPhase.filter(isSignOffTask);
  const build = inPhase.filter(t => !isSignOffTask(t));
  const signOffOpen = signOff.filter(isOpen);
  const ready = build.length > 0 && build.every(isClosed) && signOffOpen.length > 0;
  return { ready, signOffTasks: signOffOpen, signOffOwners: [...new Set(signOffOpen.map(t => t.assigneeId).filter((x): x is string => !!x))] };
}

/** A sign-off task just closed: if that finished its phase, the next phase of the sprint (by order) and its unowned open tasks. */
export function nextPhaseAfterSignoff(closed: CollabTask, phases: CollabPhase[], tasks: CollabTask[]): { phase: CollabPhase; allocatable: CollabTask[] } | null {
  if (closed.status !== 'done' || !isSignOffTask(closed) || !closed.phaseId || !closed.sprintId) return null;
  const mine = tasks.filter(t => t.phaseId === closed.phaseId && t.status !== 'cancelled');
  if (!mine.every(isClosed)) return null;
  const ordered = phases.filter(p => p.sprintId === closed.sprintId).sort((a, b) => a.sortOrder - b.sortOrder);
  const i = ordered.findIndex(p => p.id === closed.phaseId);
  const next = i >= 0 ? ordered[i + 1] : undefined;
  if (!next) return null;
  return { phase: next, allocatable: tasks.filter(t => t.phaseId === next.id && isOpen(t) && !t.assigneeId) };
}

/** The phase work is on now: the earliest phase of the sprint that still has an open task (a phase whose tasks, sign-off included, are all closed is signed off). Null when none is open. */
export function openPhase(sprintId: string, phases: CollabPhase[], tasks: CollabTask[]): CollabPhase | null {
  return phases.filter(p => p.sprintId === sprintId).sort((a, b) => a.sortOrder - b.sortOrder).find(p => tasks.some(t => t.phaseId === p.id && isOpen(t))) ?? null;
}

export const SKIPPED_PHASE_NAME = /after\s+cutover|\boptional\b/i;

export interface OwnerState { name: string; state: string }
/** One note for the lead: the phase has open tasks and nothing has happened to any of them for a working day. */
export function phaseStaleNote(phase: CollabPhase, tasks: CollabTask[], lastEventMs: number, nowMs: number, ownerStates: Map<string, OwnerState>, workingDayMs = WORKING_DAY_MS): string | null {
  if (SKIPPED_PHASE_NAME.test(phase.name)) return null;
  const open = tasks.filter(t => t.phaseId === phase.id && isOpen(t));
  if (!open.length) return null;
  if (!Number.isFinite(lastEventMs) || nowMs - lastEventMs < workingDayMs) return null;
  const lines = open.slice(0, 12).map(t => {
    const o = t.assigneeId ? ownerStates.get(t.assigneeId) : undefined;
    return `- ${t.title.slice(0, 80)} (${displayTaskId(t)}): ${o ? `${o.name}, ${o.state}` : 'no owner'}`;
  });
  const hours = Math.floor((nowMs - lastEventMs) / 3_600_000);
  return `${phase.name} has ${open.length} open task${open.length === 1 ? '' : 's'} and no task has moved for ${hours} hours:\n${lines.join('\n')}${open.length > 12 ? `\n(and ${open.length - 12} more)` : ''}`;
}

// ── what is said, in plain words ──────────────────────────────────────────────

/** Owner standing text (14 Nov), on every hand-over: the same words as scripts/agentd/taskwatch.py STANDING. */
export const STANDING_TEXT = 'The only thing that should block you is a decision from the owner: then send them a question card (it pushes their phone). Anything else, find a solution or a workaround and keep going.';

const lineAfterLabel = (text: string | undefined, label: string): string | null => {
  const m = new RegExp(`${label}\\s*:\\s*(.+?)(?:\\.\\s+(?:[A-Z][A-Za-z ]{2,24}:)|\\n|$)`, 'i').exec(text ?? '');
  return m ? m[1].trim().replace(/\.$/, '') : null;
};

/** A task says what done is only when its description has a `Done when:` line. Without one the owner is not handed it: the lead is asked once to add it (Phase29 contract S3). */
export const hasDoneWhen = (t: Pick<CollabTask, 'description'>): boolean => lineAfterLabel(t.description, 'done when') !== null;

export function handOverKey(task: Pick<CollabTask, 'id' | 'assigneeId' | 'assignedAt'>): string {
  return `handover:${task.id}:${task.assigneeId}:${task.assignedAt ?? ''}`;
}

export function hasCurrentHandOver(task: Pick<CollabTask, 'handOverAt' | 'assignedAt'>): boolean {
  return !!task.handOverAt && (!task.assignedAt || Date.parse(task.handOverAt) >= Date.parse(task.assignedAt));
}

/** The hand-over to an owner a person or an agent just gave a task (explicit assignment; the driver never picks one): the sprint and the task number, "you own this task and it is not complete", the first step, what done looks like, the standing text. */
export function handOverText(task: CollabTask, sprintName: string | undefined, why: string): string {
  const where = sprintName ? `sprint "${sprintName.slice(0, 80)}", task ${displayTaskId(task)}` : `task ${displayTaskId(task)}`;
  const doneWhen = lineAfterLabel(task.description, 'done when') ?? 'the task says nothing: ask the Team Lead what done means before you start';
  const test = lineAfterLabel(task.description, 'test') ?? 'none written: write the check that proves it and record the result in the task';
  return `Next: ${where}: ${task.title.slice(0, 120)}. You own this task and it is not complete. First step: claim it and start. Done looks like: ${doneWhen}. Test: ${test}. ` +
    `Write the result in the task and mark it complete: the driver then hands you the next one. ${STANDING_TEXT} (Given to you because ${why}. The lead can undo this.)`;
}

export const notices = {
  ready: (phase: CollabPhase, owner: string) => `@${owner} ${phase.name} is ready for your sign-off: every build task in it is closed.`,
  nextPhase: (done: CollabPhase, next: CollabPhase) => `${done.name} is signed off. ${next.name} is open now.`,
  noDoneWhen: (task: CollabTask) => `"${task.title.slice(0, 90)}" (${displayTaskId(task)}) has an owner but no "Done when:" line, so I did not hand it over. Please add what done looks like to the task.`,
  sprintFinished: (name: string, owner?: string, planLink?: string) =>
    `${owner ? `@${owner} ` : ''}Every task in ${name} is closed and the sprint is already marked completed. Please run the sprint close-out: write the summary article, archive the sprint, and take it off the board${planLink ? ` (plan: ${planLink})` : ''}.`,
  sprintCloseoutOverdue: (name: string, owner?: string) =>
    `${owner ? `@${owner} ` : ''}Sprint "${name}" is still on the board after close-out was requested. Still missing: the summary article, sprint archive, and removal from the board.`,
};

/** Say each thing once: a ledger of keys already said. */
export function shouldSay(said: Record<string, number>, key: string, nowMs: number, repeatMs = Infinity): boolean {
  const at = said[key];
  return at === undefined || nowMs - at >= repeatMs;
}
