/**
 * "Waiting on" mark for a task (task B1, 18 Nov 2026): who the task waits on and why. A task with the mark is waiting, not idle, so the session
 * manager sends it no idle reminder and does not hand it out again (scripts/agentd/taskwatch.py `blocked_on`). It replaces guessing from a free-text
 * "Blocked on:" line, which the team kept writing in a form the matcher did not read (958c432b waited on the owner's hold and was reminded every 30 minutes).
 * One validation, used by both doors: POST /api/collab/tasks (action update) and the agent action tasks.update.
 */
/**
 * What the name in `who` resolved to when the wait was written (Hard Blocked On, 21 Nov 2026). Set by DevFlow, never taken from the caller:
 * a person in this channel, the owner, a person in another channel, or no one DevFlow could find (a legacy free-text wait, shown as such).
 */
export type WaitTargetKind = 'participant' | 'owner' | 'cross_channel' | 'unresolved';
export interface WaitingOn {
  who: string; why: string; since: string; by: string; questionId?: string; until?: string;
  taskId?: string; taskCode?: string;
  whoParticipantId?: string; whoChannelId?: string; targetKind?: WaitTargetKind;
}

/** One try at reaching whoever a task waits on, and how it went: a failure is recorded with its reason, never left as silence. */
export type WaitContactKind = 'wait_note' | 'idle_surface' | 'lead_fallback' | 'owner_card';
export interface WaitContact { at: string; to: string; toChannelId?: string; kind: WaitContactKind; ok: boolean; error?: string }
export const WAIT_CONTACTS_MAX = 10;
const WAIT_CONTACT_KINDS: ReadonlySet<string> = new Set(['wait_note', 'idle_surface', 'lead_fallback', 'owner_card']);

/** Add a receipt to a task, keeping the newest ten. */
export function addWaitContact(task: { waitContacts?: WaitContact[] }, contact: WaitContact): void {
  task.waitContacts = [...(task.waitContacts ?? []), contact].slice(-WAIT_CONTACTS_MAX);
}

/** Read a receipt a caller sent (the session manager): only the known fields, clipped, with the time filled in here when it is missing or not a date. */
export function readWaitContact(input: unknown, nowIso: string): { ok: true; value: WaitContact } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'contact must be an object with to, kind and ok' };
  const raw = input as Record<string, unknown>;
  const to = typeof raw.to === 'string' ? raw.to.trim().slice(0, 80) : '';
  if (!to) return { ok: false, error: 'contact.to names who was contacted' };
  if (typeof raw.kind !== 'string' || !WAIT_CONTACT_KINDS.has(raw.kind)) return { ok: false, error: 'contact.kind must be wait_note, idle_surface, lead_fallback or owner_card' };
  if (typeof raw.ok !== 'boolean') return { ok: false, error: 'contact.ok must be true or false' };
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) ? new Date(raw.at).toISOString() : nowIso;
  const toChannelId = typeof raw.toChannelId === 'string' && raw.toChannelId.trim() ? raw.toChannelId.trim().slice(0, 80) : undefined;
  const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 300) : undefined;
  return { ok: true, value: { at, to, kind: raw.kind as WaitContactKind, ok: raw.ok, ...(toChannelId ? { toChannelId } : {}), ...(error ? { error } : {}) } };
}

/** A wait on the owner must be backed by a pending Ask Owner card routed to the task owner: see lib/task-owner-wait.ts. */
const OWNER_WHO = /^@?(?:the owner|owner)(?:\b|[\s:—\-,.(]|$)/i;
/**
 * "the owner's accountant" is a wait on somebody else, not on the owner. A possessive that names another person or business ("the owner's accountant", "the owner's bank") is
 * not an owner wait; a possessive that names the owner's own thing to give ("the owner's go-ahead", "the owner's phone") still is. "Owner via phone" is the owner.
 */
const OTHER_PARTY_OF_OWNER = /^@?(?:the owner|owner)['’]s?\s+(?:accountants?|bookkeepers?|solicitors?|lawyers?|advis[eo]rs?|agents?|assistants?|banks?|bankers?|brokers?|clients?|customers?|colleagues?|team|staff|suppliers?|vendors?|landlords?|wife|husband|partner|mum|mom|dad|brother|sister|friends?|family|doctor|dentist|insurer|insurers)\b/i;
const OWNER_WHY = /(?:^|[^A-Za-z0-9_])@?(?:the owner|owner)(?=['’]s?\b|\b)/i;
const OTHER_PARTY_IN_WHY = /(?:^|[^A-Za-z0-9_])@?(?:the owner|owner)['’]s?\s+(?:accountants?|bookkeepers?|solicitors?|lawyers?|advis[eo]rs?|agents?|assistants?|banks?|bankers?|brokers?|clients?|customers?|colleagues?|team|staff|suppliers?|vendors?|landlords?|wife|husband|partner|mum|mom|dad|brother|sister|friends?|family|doctor|dentist|insurer|insurers)\b/gi;
export function isOwnerWait(who: string | undefined, ownerName = process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || ''): boolean {
  const text = (who ?? '').trim();
  const name = text.replace(/^@/, '').toLowerCase();
  if (!name) return false;
  if (OTHER_PARTY_OF_OWNER.test(text)) return false;
  return OWNER_WHO.test(text) || (ownerName !== '' && name === ownerName.toLowerCase());
}

/**
 * True when waitingOn.why names the owner (SG-1-PSS7M-0193), preventing an agent from bypassing
 * OWNER_WAIT_NEEDS_CARD by putting its own name in `who` and "the owner's decision" in `why`.
 * Strips "the owner's accountant" / "the owner's bank" spans first so third parties stay non-owner.
 */
export function whyMentionsOwner(why: string | undefined, ownerName = process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || ''): boolean {
  const text = (why ?? '').trim();
  if (!text) return false;
  const cleaned = text.replace(OTHER_PARTY_IN_WHY, ' ');
  if (OWNER_WHY.test(cleaned)) return true;
  if (ownerName && ownerName.toLowerCase() !== 'owner') {
    const escaped = ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^A-Za-z0-9_])@?${escaped}(?=['’]s?\\b|\\b)`, 'i').test(cleaned);
  }
  return false;
}

/** True when either waitingOn.who or waitingOn.why names the owner. */
export function isOwnerWaitMark(
  mark: Pick<WaitingOn, 'who' | 'why'> | null | undefined,
  ownerName = process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || '',
): boolean {
  return Boolean(mark && (isOwnerWait(mark.who, ownerName) || whyMentionsOwner(mark.why, ownerName)));
}

/** The card a wait on the owner may ask DevFlow to create (waitingOn.question). The card gate (category and evidence, then the model review) judges it. */
export interface WaitCardSpec {
  text: string;
  header: string;
  options: Array<{ id: string; label: string; description?: string }>;
  category?: string;
  evidence?: Record<string, string>;
  /** Set only by DevFlow when it raises the card itself from a note (lib/task-wait-note.ts); never read from a caller's input. */
  auto?: boolean;
}
export const CARD_TEXT_MAX = 2000;
export const CARD_HEADER_MAX = 12;
export const CARD_OPTION_LABEL_MAX = 60;
export const CREATE_WAIT_REFUSAL = 'waitingOn cannot be set when a task is created. Create the task, then update it with waitingOn (a wait on the owner also needs its Question Card).';

export type WaitCardSpecResult = { ok: true; value: WaitCardSpec | null } | { ok: false; error: string };

/** Reads waitingOn.question. Absent: null. Present but malformed: a plain-English error, before anything is created. */
export function readWaitCardSpec(input: unknown, why: string): WaitCardSpecResult {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).question : undefined;
  if (raw === undefined) return { ok: true, value: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'waitingOn.question must be an object: { options, category, evidence } (text and header are optional)' };
  const q = raw as Record<string, unknown>;
  const text = (q.text === undefined ? why : typeof q.text === 'string' ? q.text : '').trim();
  if (!text || text.length > CARD_TEXT_MAX) return { ok: false, error: `waitingOn.question.text is the question put to the owner, 1 to ${CARD_TEXT_MAX} characters (it defaults to waitingOn.why)` };
  const header = (q.header === undefined ? 'Task wait' : typeof q.header === 'string' ? q.header : '').trim();
  if (!header || header.length > CARD_HEADER_MAX) return { ok: false, error: `waitingOn.question.header is a short label, 1 to ${CARD_HEADER_MAX} characters` };
  if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return { ok: false, error: 'waitingOn.question.options must list 2 to 4 real choices' };
  const options: WaitCardSpec['options'] = [];
  const seen = new Set<string>();
  for (const item of q.options) {
    const o = typeof item === 'string' ? { label: item } : item as Record<string, unknown> | null;
    const label = o && typeof o.label === 'string' ? o.label.trim() : '';
    if (!label || label.length > CARD_OPTION_LABEL_MAX) return { ok: false, error: `each waitingOn.question option needs a label of 1 to ${CARD_OPTION_LABEL_MAX} characters` };
    const description = o && typeof o.description === 'string' && o.description.trim() ? o.description.trim().slice(0, 200) : undefined;
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || `option-${options.length + 1}`;
    if (seen.has(id)) return { ok: false, error: 'waitingOn.question options must have different labels' };
    seen.add(id);
    // The recommended option (o.recommended: true, or a label that already says so) goes first and is marked, so the owner sees what the agent would pick (22 Nov 2026).
    const recommended = (o as Record<string, unknown> | null)?.recommended === true || /\(recommended\)/i.test(label);
    options.push({ id, label: recommended && !/\(recommended\)/i.test(label) ? `${label} (Recommended)` : label, ...(description ? { description } : {}) });
    if (recommended && options.length > 1 && !/\(recommended\)/i.test(options[0].label)) options.unshift(options.pop()!);
  }
  let category: string | undefined;
  if (q.category !== undefined) {
    if (typeof q.category !== 'string' || !q.category.trim()) return { ok: false, error: 'waitingOn.question.category must be text' };
    category = q.category.trim();
  }
  let evidence: Record<string, string> | undefined;
  if (q.evidence !== undefined) {
    if (!q.evidence || typeof q.evidence !== 'object' || Array.isArray(q.evidence)) return { ok: false, error: 'waitingOn.question.evidence must be an object of text values' };
    evidence = {};
    for (const [k, v] of Object.entries(q.evidence as Record<string, unknown>)) {
      if (typeof v !== 'string' && typeof v !== 'number') return { ok: false, error: `waitingOn.question.evidence.${k} must be text` };
      evidence[k] = String(v);
    }
  }
  return { ok: true, value: { text, header, options, ...(category ? { category } : {}), ...(evidence ? { evidence } : {}) } };
}

export const WAITING_WHO_MAX = 40;
export const WAITING_WHY_MAX = 200;

export type WaitingResult = { ok: true; value: WaitingOn | null } | { ok: false; error: string };

/**
 * `null` clears the mark. An object `{ who, why }` sets it; `since` and `by` are filled in here, never taken from the caller. A finished or cancelled
 * task waits on nothing, so setting the mark on one is refused.
 */
export function readWaitingOn(input: unknown, by: string, nowIso: string, finalStatus: string): WaitingResult {
  if (input === null) return { ok: true, value: null };
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'waitingOn must be null (to clear it) or an object with who and why' };
  const raw = input as Record<string, unknown>;
  const who = typeof raw.who === 'string' ? raw.who.trim() : '';
  const why = typeof raw.why === 'string' ? raw.why.trim() : '';
  const questionId = typeof raw.questionId === 'string' ? raw.questionId.trim() : '';
  const taskId = typeof raw.taskId === 'string' ? raw.taskId.trim() : '';
  const taskCode = typeof raw.taskCode === 'string' ? raw.taskCode.trim() : '';
  if (!who || who.length > WAITING_WHO_MAX) return { ok: false, error: `waitingOn.who is the person or thing the task waits on, 1 to ${WAITING_WHO_MAX} characters` };
  if (!why || why.length > WAITING_WHY_MAX) return { ok: false, error: `waitingOn.why says what is being waited for, 1 to ${WAITING_WHY_MAX} characters` };
  if (finalStatus === 'done' || finalStatus === 'cancelled') return { ok: false, error: 'a finished or cancelled task waits on nothing: set waitingOn only on a task that is still open' };
  if (raw.questionId !== undefined && (!questionId || questionId.length > 128)) {
    return { ok: false, error: 'waitingOn.questionId must identify the linked Question Card' };
  }
  if (raw.taskId !== undefined && raw.taskId !== null && raw.taskId !== '' && (!taskId || taskId.length > 128)) {
    return { ok: false, error: 'waitingOn.taskId must identify the blocking task (id or board code)' };
  }
  if (raw.taskCode !== undefined && raw.taskCode !== null && raw.taskCode !== '' && (!taskCode || taskCode.length > 64)) {
    return { ok: false, error: 'waitingOn.taskCode must be a valid board code' };
  }
  let until: string | undefined;
  if (raw.until !== undefined && raw.until !== null && raw.until !== '') {
    if (typeof raw.until !== 'string') {
      return { ok: false, error: 'waitingOn.until must be a future ISO timestamp (for example 2026-11-23T00:50:00Z)' };
    }
    const parsedUntil = Date.parse(raw.until.trim());
    const parsedNow = Date.parse(nowIso);
    if (Number.isNaN(parsedUntil) || (!Number.isNaN(parsedNow) && parsedUntil <= parsedNow)) {
      return { ok: false, error: 'waitingOn.until must be a future ISO timestamp (for example 2026-11-23T00:50:00Z)' };
    }
    until = new Date(parsedUntil).toISOString();
  }
  return {
    ok: true,
    value: {
      who, why, since: nowIso, by,
      ...(questionId ? { questionId } : {}),
      ...(until ? { until } : {}),
      ...(taskId ? { taskId } : {}),
      ...(taskCode ? { taskCode } : {}),
    },
  };
}

/** The mark does not outlive the work: a task that is finished or cancelled is not waiting. */
export const endsWaiting = (status: string | undefined): boolean => status === 'done' || status === 'cancelled';

/** True for a task that carries the mark. The Team Lead's board checks only ask about open tasks, so a finished task never reaches this. */
export const isWaiting = (task: { waitingOn?: unknown }): boolean => !!task.waitingOn;

/**
 * A pending Question Card in the same channel that asks the owner for a physical or live step
 * (credentials or live-system) can be linked from another task waiting on that same step so
 * DevFlow does not double-ask the owner (SG-1-SSZXN-0061, 22 Nov 2026).
 */
export const SHARED_OWNER_ACTION_CATEGORIES: ReadonlySet<string> = new Set(['credentials', 'live-system']);

export function isSharedOwnerActionCard(
  card: { status?: string; channelId?: string; category?: string; topic?: string } | null | undefined,
  channelId: string,
): boolean {
  return Boolean(
    card &&
    card.status === 'pending' &&
    card.channelId === channelId &&
    !card.topic?.startsWith('task-blocked:') &&
    typeof card.category === 'string' &&
    SHARED_OWNER_ACTION_CATEGORIES.has(card.category),
  );
}

export async function validWaitingQuestion(mark: WaitingOn | null, taskId: string, channelId: string): Promise<boolean> {
  if (!mark?.questionId) return true;
  const { getQuestion } = await import('@/lib/ask-owner/store');
  const question = await getQuestion(mark.questionId);
  if (!question || question.status !== 'pending' || question.channelId !== channelId) return false;
  if (question.taskId === taskId) return true;
  return isOwnerWait(mark.who) && isSharedOwnerActionCard(question, channelId);
}
