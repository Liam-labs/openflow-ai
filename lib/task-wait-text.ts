import type { CollabTask } from '@/lib/types';

/**
 * The one reader of a "what this task waits on" line. It is a faithful port of `_BLOCKED_ON` in scripts/agentd/taskwatch.py (keep the two in step): a line that STARTS
 * with "Blocked on", "Blocked-on", "Blocked_on" or "Waiting on" (optional leading markdown `>*_`#-`, optional bold), then optionally a short name of up to three words
 * ("Waiting on Jack: X") and/or a bracket ("Waiting on (15 Nov, Reviewer): X"), then `:`, `=` or `-`, then at least three characters. A mid-sentence "... blocked on: x" never matches.
 */
const BLOCKED_ON_LINE = /^[\s>*_`#-]*(?:blocked|waiting)[\s_-]*on\b(?:[ \t]+([A-Za-z][\w'-]{0,30}(?:[ \t]+[A-Za-z][\w'-]{0,30}){0,2}))?(?:[ \t]*\([^)\n]{0,60}\))?[\s*_`]*[:=\-]\s*\**\s*(\S.{2,})$/gim;

/**
 * "Ready for <Name>:", "Needs <Name>:" and "Handover to <Name>:" (SG-1-SSZXN-0052). The team writes these as often as "Blocked on". They only count when the name resolves to a real
 * person (decideNoteWait checks that), so "Needs review: x" is left alone. Kept out of BLOCKED_ON_LINE so the board badges and taskwatch.py keep reading only the strict form.
 */
const HANDOVER_LINE = /^[\s>*_`#-]*(?:ready[\s_-]+for|handover[\s_-]+to|needs)\b[ \t]+([A-Za-z][\w'-]{0,30}(?:[ \t]+in[ \t]+[A-Za-z][\w'-]{0,30})?)[\s*_`]*[:=\-]\s*\**\s*(\S.{2,})$/gim;

/** The newest handover line in a text, as the "Name: what" value a wait uses, with where it sits. */
export function lastHandoverLine(text: string | undefined): { index: number; value: string } | null {
  if (!text) return null;
  let last: { index: number; value: string } | null = null;
  for (const m of text.matchAll(HANDOVER_LINE)) last = { index: m.index ?? 0, value: `${m[1]}: ${m[2].trim().replace(/\.+$/, '')}` };
  return last;
}

/** Explicit `Depends on:` line in a task description. Only explicit board task codes (e.g. `LPP-H2UWQ-0003`, `X-0003`) count; plain prose never blocks. */
const DEPENDS_ON_LINE = /^[\s>*_`#-]*depends[\s_-]*on\b[\s*_`]*[:=\-]\s*(.+)$/gim;
const DEPENDENCY_CODE_RE = /\b([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d{4})\b/g;

/**
 * True when `task.description` names an explicit board task code on a `Depends on:` line
 * that matches a still-open (`status !== 'done' && status !== 'cancelled'`) sibling task
 * in the same channel (SG-1-PSS7M-0196). Mirrors `has_open_dependency` in `scripts/agentd/taskwatch.py`.
 */
export function hasOpenDependency(
  task: Pick<CollabTask, 'id' | 'description'>,
  channelTasks: ReadonlyArray<Pick<CollabTask, 'id' | 'code' | 'formerCodes' | 'status'>>,
): boolean {
  const desc = task.description ?? '';
  if (!desc) return false;
  const codes = new Set<string>();
  for (const m of desc.matchAll(DEPENDS_ON_LINE)) {
    const rest = m[1] ?? '';
    for (const cm of rest.matchAll(DEPENDENCY_CODE_RE)) {
      codes.add(cm[1].toUpperCase());
    }
  }
  if (codes.size === 0) return false;
  for (const sib of channelTasks) {
    if (sib.id === task.id) continue;
    if (sib.status === 'done' || sib.status === 'cancelled') continue;
    if (sib.code && codes.has(sib.code.toUpperCase())) return true;
    if (Array.isArray(sib.formerCodes) && sib.formerCodes.some(c => codes.has(c.toUpperCase()))) return true;
  }
  return false;
}

/** Explicit clear line at the start of a note line ("Unblocked: ...", "Blocker cleared: ...", "Not blocked: ..."). Overrides stale description blockers. */
const UNBLOCKED_LINE = /^[\s>*_`#-]*(?:unblocked|blocker[\s_-]*cleared|not[\s_-]*blocked)\b[\s*_`]*[:=\-]/gim;

/** Non-blocker / self-reopen values after "Blocked on:" or "Waiting on:" (without an explicit person name before the colon) that mean the task is actionable, not blocked. */
const NON_BLOCKER_VALUE = /^(?:none|nothing(?:\s+(?:external|else|left|pending|blocking))?|n\/a|cleared|resolved|unblocked|no\s+longer\s+blocked|no\s+recorded\s+result)\b/i;

type WaitStatus = { kind: 'blocked'; value: string } | { kind: 'cleared' };

export function statusLineInText(text: string | undefined): WaitStatus | null {
  return statusLineWithIndex(text)?.status ?? null;
}

function statusLineWithIndex(text: string | undefined): { index: number; status: WaitStatus } | null {
  if (!text) return null;
  let last: { index: number; status: WaitStatus } | null = null;
  for (const m of text.matchAll(BLOCKED_ON_LINE)) {
    const idx = m.index ?? 0;
    const who = m[1];
    const what = (m[2] ?? '').trim().replace(/\.+$/, '');
    if (!who && NON_BLOCKER_VALUE.test(what)) {
      last = { index: idx, status: { kind: 'cleared' } };
    } else {
      const value = (who ? `${who}: ${what}` : what).trim();
      last = { index: idx, status: { kind: 'blocked', value } };
    }
  }
  for (const m of text.matchAll(UNBLOCKED_LINE)) {
    const idx = m.index ?? 0;
    if (last === null || idx > last.index) {
      last = { index: idx, status: { kind: 'cleared' } };
    }
  }
  return last;
}

/**
 * Every active waiting-on line in a text, in order, as taskwatch's `blocked_on` returns it: the text after the separator, with a leading short name kept ("Waiting on Jack: X"
 * gives "Jack: X") so a caller can still see who it names. Trailing dots are dropped. Explicit non-blocker phrases ("Blocked on: none", "nothing external", "no recorded result") are omitted.
 */
export function blockedOnValues(text: string | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(BLOCKED_ON_LINE)) {
    const who = m[1];
    const what = (m[2] ?? '').trim().replace(/\.+$/, '');
    if (!who && NON_BLOCKER_VALUE.test(what)) continue;
    out.push((who ? `${who}: ${what}` : what).trim());
  }
  return out;
}

/** Return the newest entry from `task.notes` (handling `---` note separators used by task actions). */
export function newestTaskNote(notes: string | undefined): string {
  const raw = (notes ?? '').trim();
  if (!raw) return '';
  const parts = raw.split(/\r?\n\s*---\s*\r?\n/);
  return (parts[parts.length - 1] ?? '').trim();
}

export type TaskBlockerSource = 'waitingOn' | 'notes' | 'description';

export interface TaskBlocker {
  source: TaskBlockerSource;
  /** Who the task is waiting on, when set via structured waitingOn. */
  who?: string;
  /** Plain-English reason the card is blocked. */
  reason: string;
  /** Present when waitingOn.until is a valid future timestamp (scheduled park, not an active stall). */
  parkedUntil?: string;
  /** Present when waitingOn.questionId is set (owner has already been asked via Question Card, SG-1-PSS7M-0178). */
  questionId?: string;
  /** Present when waitingOn.taskId is set (card waits on another card and clears automatically when that card finishes, SG-1-PSS7M-0233). */
  taskId?: string;
}

/**
 * Single shared blocked-state reader used by the board badges (TaskColumn, TaskDetailPane) and Sprint Drive.
 * Precedence matches `scripts/agentd/taskwatch.py`:
 *   1. Structured `task.waitingOn` (when `who` or `why` is set) -> source `'waitingOn'`
 *   2. Newest note's last `Blocked on:` / `Waiting on:` line (unless cleared by `Unblocked:` / `Blocked on: none`) -> source `'notes'`
 *   3. Description's last `Blocked on:` / `Waiting on:` line -> source `'description'`
 * Returns `null` when the task is not blocked.
 */
export function taskBlocker(
  task: Pick<CollabTask, 'waitingOn' | 'description' | 'notes'> & { assigneeId?: string | null },
  options?: { structuredOnly?: boolean; nowMs?: number },
): TaskBlocker | null {
  const w = task.waitingOn;
  if (w && (w.who?.trim() || w.why?.trim())) {
    const who = w.who?.trim() || undefined;
    const why = w.why?.trim() || '';
    const untilRaw = typeof w.until === 'string' ? w.until.trim() : '';
    const untilMs = untilRaw ? Date.parse(untilRaw) : NaN;
    const nowMs = options?.nowMs ?? Date.now();
    const isFuturePark = Number.isFinite(untilMs) && untilMs > nowMs;
    const isSelfPark = Boolean(
      w.whoParticipantId && task.assigneeId && w.whoParticipantId === task.assigneeId,
    );
    // An expired self-park (waitingOn.until <= now on the task's own assignee) unblocks
    // automatically so Sprint Drive immediately offers the card again (audit, 25 Nov).
    if (isSelfPark && Number.isFinite(untilMs) && untilMs <= nowMs) {
      return null;
    }
    const questionId = typeof w.questionId === 'string' && w.questionId.trim() ? w.questionId.trim() : undefined;
    const taskId = typeof w.taskId === 'string' && w.taskId.trim() ? w.taskId.trim() : undefined;
    return {
      source: 'waitingOn',
      ...(who ? { who } : {}),
      reason: why || who || 'Waiting',
      ...(isFuturePark ? { parkedUntil: untilRaw } : {}),
      ...(questionId ? { questionId } : {}),
      ...(taskId ? { taskId } : {}),
    };
  }
  if (options?.structuredOnly) return null;
  const sources: Array<[Exclude<TaskBlockerSource, 'waitingOn'>, string]> = [
    ['notes', newestTaskNote(task.notes)],
    ['description', task.description ?? ''],
  ];
  for (const [source, text] of sources) {
    const status = statusLineInText(text);
    if (!status) continue;
    if (status.kind === 'cleared') return null;
    if (status.value) {
      // Staged-card `Blocked on: stage K` lines are evaluated by isUnreachableStagedTask (SG-1-PSS7M-0177)
      // so completing sibling Stage K automatically unblocks Stage K+1 without editing prose.
      if (parseTaskStage(task) && /^stage\s+\d+\b/i.test(status.value)) continue;
      return { source, reason: status.value };
    }
  }
  return null;
}

/** True when a task's description has a `Done when:` line (same rule Drive uses before handing a card over). */
export function hasDoneWhenLine(task: Pick<CollabTask, 'description'>): boolean {
  return /done\s+when\s*:\s*\S/i.test(task.description ?? '');
}

const STAGE_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?stage(?:\*\*)?\s*:\s*(\d+)\s+of\s+(\d+)\b/im;
const STAGE_BLOCKER_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:blocked|waiting)[\s_-]*on(?:\*\*)?\s*[:=\-]\s*\**\s*stage\s+(\d+)\b/im;

export interface TaskStageInfo {
  current: number;
  total: number;
}

/** Parse an explicit `Stage: M of N` marker from a card's description (SG-1-PSS7M-0177). */
export function parseTaskStage(task: Pick<CollabTask, 'description'>): TaskStageInfo | null {
  const m = (task.description ?? '').match(STAGE_LINE_RE);
  if (!m) return null;
  const current = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isInteger(current) || !Number.isInteger(total) || current < 1 || total < 2 || current > total) {
    return null;
  }
  return { current, total };
}

/**
 * True when a card declares an explicit staged sequence (`Stage: M of N`) AND names an incomplete stage blocker
 * (`Blocked on: stage K`) that has not been cleared by a newer `Unblocked:` note or a completed sibling `Stage: K of N`
 * card in the same sprint/channel (SG-1-PSS7M-0177). Reachable staged cards return `false`.
 */
export function isUnreachableStagedTask(
  task: Pick<CollabTask, 'id' | 'sprintId' | 'description' | 'notes'>,
  siblingTasks?: ReadonlyArray<Pick<CollabTask, 'id' | 'sprintId' | 'status' | 'description'>>,
): boolean {
  const stage = parseTaskStage(task);
  if (!stage) return false;
  const newest = newestTaskNote(task.notes);
  if (newest && UNBLOCKED_LINE.test(newest)) return false;
  const blockerMatch = (newest && newest.match(STAGE_BLOCKER_RE)) || (task.description ?? '').match(STAGE_BLOCKER_RE);
  if (!blockerMatch) return false;
  const reqStage = Number(blockerMatch[1]);
  if (!Number.isInteger(reqStage) || reqStage < 1) return false;
  if (siblingTasks && siblingTasks.length > 0) {
    const reqDone = siblingTasks.some(s => {
      if (s.id === task.id || s.status !== 'done') return false;
      if (task.sprintId && s.sprintId && s.sprintId !== task.sprintId) return false;
      const st = parseTaskStage(s);
      return st !== null && st.current === reqStage && st.total === stage.total;
    });
    if (reqDone) return false;
  }
  return true;
}

/**
 * What the task says it waits on: the newest note first, then the description; the LAST matching status line in a text wins.
 * Explicit clear lines ("Unblocked: ...", "Blocker cleared: ...", "Blocked on: none/nothing/nothing external/cleared") in the newest note
 * stop fallback to stale "Blocked on:" lines left in the description. Matches `scripts/agentd/taskwatch.py`.
 */
export function blockedOnLine(task: Pick<CollabTask, 'description' | 'notes'>): string | null {
  const blocker = taskBlocker({ waitingOn: undefined, description: task.description, notes: task.notes });
  return blocker ? blocker.reason : null;
}


// ---- Who a note says the task waits on (21 Nov 2026: a blocked mark must name a person) -------------------------------------------------------------

/** A person a wait can name: someone in the task's channel, or someone in another channel ("Riley in Engineering"). */
export interface WaitPerson { id: string; name: string; type?: string; channelName?: string; channelId?: string }

export type NoteWait =
  | { kind: 'none' }
  | { kind: 'clear'; reason: 'unblocked' | 'self-block'; line?: string }
  | { kind: 'set'; who: string; why: string; person: WaitPerson | null; owner: boolean }
  | { kind: 'refuse'; message: string };

export const WAIT_NAME_HELP = 'Write "Blocked on: <Name>: what you need from them" for someone in this channel, "Blocked on: <Name> in <Channel>: ..." for someone in another channel, or "Blocked on: Owner: the exact step they must take" (DevFlow then raises his question card). A blocked mark must name a person, so it can tell them. Nothing was changed.';

const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const OWNER_WORD = /^(?:the\s+owner|owner)$/i;

/** The words a wait value can use to name someone: its leading phrase, up to the first colon, comma, bracket or spaced dash. "Reviewer or Operator - how..." gives Reviewer, or, Operator. */
export function leadingNameWords(value: string): string[] {
  const phrase = (value ?? '').replace(/^[@*_`\s]+/, '').split(/\s[-\u2013\u2014]\s|[:,;(]/)[0] ?? '';
  return phrase.split(/\s+/).map(w => w.replace(/['\u2019]s$/i, '').replace(/^@/, '').replace(/[^\p{L}\p{N}'-]/gu, '')).filter(Boolean);
}

/** The text after the name (and its "in Channel"), used as the reason the task waits. */
export function waitReason(value: string): string {
  const rest = (value ?? '').replace(/^[@*_`\s]+/, '').replace(/^[\p{L}\p{N}'\u2019-]+(?:\s+in\s+.+?(?=\s*[:(,;\u2013\u2014]|\s+-\s*|$))?\s*(?:\([^)]*\)\s*)?[:,;\u2013\u2014-]*\s*/u, '').trim();
  return (rest || (value ?? '').trim()).slice(0, 200);
}

const samePerson = (a: string, b: string): boolean => {
  const x = norm(a).split(' ')[0]; const y = norm(b).split(' ')[0];
  return !!x && x === y;
};

const sameTarget = (a: string, b: string): boolean => {
  if (/\sin\s/i.test(a) || /\sin\s/i.test(b)) return norm(a) === norm(b);
  return samePerson(a, b);
};

/**
 * What the NEWEST note says about who the task waits on, against the mark it has now. Pure: the caller supplies the people.
 *   - an "Unblocked:" or "Blocked on: none" line clears the mark;
 *   - "Blocked on: <the card's own owner>" is not a dependency: it clears the mark and asks the caller to add an explicit Unblocked line;
 *   - "Blocked on: <someone>" sets the mark to that person (Owner is the owner, and the caller raises a question card); the same person again changes nothing;
 *   - "Blocked on: <no one who can be found>" is refused with how to write it.
 * A note with no such line changes nothing.
 */
export function decideNoteWait(input: {
  note: string;
  current?: { who: string; why?: string } | null;
  ownerNames: string[];
  here: WaitPerson[];
  elsewhere: (name: string, channelName?: string) => WaitPerson[];
  /** True when the words name a channel other than the card's own. Such a wait never falls back to a namesake here. */
  isOtherChannel?: (name: string) => boolean;
}): NoteWait {
  const strict = statusLineWithIndex(input.note);
  const handover = lastHandoverLine(input.note);
  const useHandover = !!handover && (!strict || handover.index > strict.index);
  const status: WaitStatus | undefined = useHandover ? { kind: 'blocked', value: handover.value } : strict?.status;
  if (!status) return { kind: 'none' };
  if (status.kind === 'cleared') return input.current ? { kind: 'clear', reason: 'unblocked' } : { kind: 'none' };
  const value = status.value;
  const owners = new Set(input.ownerNames.map(n => norm(n).split(' ')[0]).filter(Boolean));
  const words = leadingNameWords(value);
  let target: { who: string; person: WaitPerson | null; owner: boolean } | null = null;
  let namesTheOwner = false;
  const inChannel = value.replace(/^[@*_`\s]+/, '').match(/^([\p{L}][\p{L}\p{N}'\u2019-]*)\s+in\s+(.+?)(?:\s*[:(,;\u2013\u2014]|\s+-\s*|$)/u);
  if (inChannel && !OWNER_WORD.test(inChannel[1])) {
    const found = input.elsewhere(inChannel[1].replace(/['\u2019]s$/i, ''), inChannel[2].trim());
    if (found.length === 1) target = { who: `${found[0].name} in ${found[0].channelName ?? inChannel[2].trim()}`.slice(0, 40), person: found[0], owner: false };
    // The note names another channel and the person is not found there: refuse, never pick a namesake in this channel.
    else if (input.isOtherChannel?.(inChannel[2].trim())) return { kind: 'refuse', message: `"Blocked on: ${value.slice(0, 60)}" names no one DevFlow can find in that channel. ${WAIT_NAME_HELP}` };
  }
  if (!target) {
    for (const w of words) {
      const key = norm(w);
      if (!key || ['or', 'and', 'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for'].includes(key)) continue;
      if (owners.has(key)) { namesTheOwner = true; continue; }
      if (OWNER_WORD.test(w)) { target = { who: process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || 'Owner', person: null, owner: true }; break; }
      const here = input.here.filter(p => samePerson(p.name, w));
      if (here.length === 1) { target = { who: here[0].name.slice(0, 40), person: here[0], owner: false }; break; }
    }
    if (!target && !namesTheOwner && words.length > 0) {                  // a first word that no one here answers to may be a person in one other channel
      const found = input.elsewhere(words[0]);
      if (found.length === 1) target = { who: `${found[0].name} in ${found[0].channelName ?? ''}`.trim().slice(0, 40), person: found[0], owner: false };
    }
  }
  if (!target && namesTheOwner) {
    return { kind: 'clear', reason: 'self-block', line: 'Unblocked: the person named above is this card\'s own owner, so it is not a dependency (DevFlow, automatic).' };
  }
  if (!target && useHandover) return { kind: 'none' };                    // "Needs review: x" names no person: it is not a wait, and is not refused
  if (!target) return { kind: 'refuse', message: `"Blocked on: ${value.slice(0, 60)}" names no one DevFlow can find. ${WAIT_NAME_HELP}` };
  const why = waitReason(value);
  if (input.current && sameTarget(input.current.who, target.who) && (input.current.why === undefined || input.current.why === why)) return { kind: 'none' };
  return { kind: 'set', who: target.who, why, person: target.person, owner: target.owner };
}
