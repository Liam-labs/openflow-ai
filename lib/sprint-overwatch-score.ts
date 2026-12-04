/**
 * Sprint overwatch: the scoring, the rules and the wording. Pure: no files, no network except the `call` it is given.
 *
 * Two scorers, one Jev request each (TypeSafe System One, model pinned by the caller's JevCall):
 *   feature   does this message ask for NEW work that no open sprint covers?
 *   delivery  does this message deliver or update one of the channel's tasks?
 * Both fail open: any malformed answer returns null and the caller sends nothing.
 *
 * The caller (an agent's hook) reads the board, calls these, applies the decision and writes the log.
 * Design, thresholds and backtest: the main project/Team/an agent/plans/sprint-overwatch/Design.md.
 * Questions here are the ones the backtest used. Changing a word changes the scores: rerun plans/sprint-overwatch first.
 */

export type JevCall = (args: Record<string, unknown>, signal: AbortSignal) => Promise<Record<string, unknown>>;
const SENSITIVE_CRED = [
  /\bdvf_[A-Za-z0-9]{8,}/, /\bsk-[A-Za-z0-9_-]{16,}/, /\b(?:ghp|gho|ghs|github_pat|xox[bapr]|AKIA)[A-Za-z0-9_-]{12,}/,
  /\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/])/, /\b[0-9a-fA-F]{32,}\b/,
  /\b(?:password|passwd|passphrase|secret|api[ _-]?key|token|bearer)\s*[:=]\s*\S{6,}/i, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
function looksSensitive(text: string): boolean {
  return SENSITIVE_CRED.some(re => re.test(text));
}
import {
  DELIVERY_GATE, DELIVERY_MATCH, FEATURE_THRESHOLD, KNOWLEDGE_MIN, SELF_GATE_MIN, MAX_NOTES_PER_PERSON_PER_HOUR, NONE_COVERS_MIN,
  type DeliveryTarget, type FeatureRole, type ProjectConfig,
} from '@/lib/sprint-overwatch-config';

// ─── Inputs ──────────────────────────────────────────────────────────────────

export interface OverwatchMessage {
  id: string;
  channelId: string;
  from: string;
  /** The poster's participant id, used to pick the recipient of a delivery note. */
  fromId: string;
  fromType: 'user' | 'agent' | 'system';
  text: string;
  at: string;
  /** True when DevFlow's cross-channel relay delivered the message into this channel (`metadata.crossChannel` is set). */
  crossChannel?: boolean;
}
export interface EarlierMessage { from: string; text: string }
/** An open sprint (one with at least one unfinished task) and the titles of its first tasks. */
export interface SprintView { id: string; name: string; tasks: string[] }
export interface TaskView {
  id: string;
  title: string;
  status: 'todo' | 'in_progress' | 'done' | 'cancelled';
  assigneeId?: string;
  completedAt?: string;
  hasHowItWorks: boolean;
}

export const MIN_CHARS = 80;
export const MAX_TEXT = 1200;
export const MAX_EARLIER_TEXT = 300;
export const MAX_CANDIDATES = 90;
export const RECENT_DONE_MS = 60 * 60 * 1000;
const SYSTEM_SENDERS = new Set(['System', 'DevFlow', 'Daily Summary', 'Sprint Automation', 'DevFlow Scheduled Jobs']);

// ─── Skips: no Jev call is made for any of these ─────────────────────────────

export type SkipReason = 'too_short' | 'automated_sender' | 'question_card' | 'looks_like_credential' | 'other_owner' | 'cross_channel' | 'redaction';

const OWNER_WORD = (process.env.NEXT_PUBLIC_DEVFLOW_OWNER_NAME?.trim() || 'owner').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const QUESTION_CARD = new RegExp(`^\\s*(?:@\\S+\\s+)*(?:\\[Ask-(?:${OWNER_WORD}|owner)\\]|Question for (?:the )?(?:${OWNER_WORD}|owner)\\b)`, 'i');

export function cleanText(raw: string): string {
  let t = raw ?? '';
  if (t.includes('Original cross-channel message:')) t = t.split('Original cross-channel message:', 2)[1];
  return t.replace(/\n?\(@you\)\s*$/, '').replace(/\[DevFlow hint\][^\n]*/g, '').trim();
}

/**
 * Remove quoted examples (long "..." / “...” passages, Markdown blockquotes, fenced code blocks)
 * so pasted reminders or logs are never scored or turned into draft task titles (SG-1-PSS7M-0219).
 */
export function stripQuotedExamples(raw: string): string {
  return (raw ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/["“][^"”]{40,}["”]/g, ' ')
    .replace(/^\s*>.*$/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function skipReason(m: Pick<OverwatchMessage, 'from' | 'fromType' | 'text'> & { crossChannel?: boolean }): SkipReason | null {
  if (m.fromType === 'system' || SYSTEM_SENDERS.has(m.from)) return 'automated_sender';
  const t = cleanText(m.text);
  if (t.length < MIN_CHARS) return 'too_short';
  // A message relayed from another channel: its sender is not working this channel's board.
  if (m.crossChannel) return 'cross_channel';
  if (QUESTION_CARD.test(t)) return 'question_card';
  if (looksSensitive(t)) return 'looks_like_credential';
  if (stripQuotedExamples(t).length < MIN_CHARS) return 'too_short';
  return null;
}

// ─── Jev helpers ─────────────────────────────────────────────────────────────

interface Choice { probabilities?: Record<string, number> }

/** A Jev probability map is usable only when every value is a finite number from 0 to 1. */
function validProbabilities(p: unknown): p is Record<string, number> {
  return !!p && typeof p === 'object' && Object.values(p as object).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1);
}
function gate(a: Record<string, any>, key: string): number | null {
  const v = a?.[key]?.noul;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : null;
}

const state = (m: OverwatchMessage, earlier: EarlierMessage[]) => ({
  from: m.from,
  message: stripQuotedExamples(cleanText(m.text)).slice(0, MAX_TEXT),
  // Earlier messages get the same credential screen as the scored one: a message skipped as a credential must not
  // reach Jev as context either.
  earlier_messages: earlier.filter((e) => !looksSensitive(e.text)).slice(-3).map((e) => ({ from: e.from, text: cleanText(e.text).slice(0, MAX_EARLIER_TEXT) })),
});

// ─── Feature detection ───────────────────────────────────────────────────────

const FEATURE_QUESTION = 'Does this message ask for, propose, agree or start NEW work big enough to plan and later document: a feature, tool, integration, wizard, workflow, report, or a real change to how a system works?';
const KINDS: Record<string, string> = {
  new_work: 'The sender asks for, proposes, agrees or starts NEW planned work: a feature, tool, integration, wizard, workflow, report or a real change to how a system works. It will take more than a quick fix and the result should later be documented.',
  small_fix: 'A bug report, a small fix, a wording or configuration tweak, or feedback on work that already exists.',
  done_report: 'A report that work is finished, live or verified, or a progress update on work already underway.',
  question: 'A question, an answer, a request for an opinion, or a choice between options.',
  decision: 'A decision, approval or instruction about work that is already planned or underway.',
  knowledge: 'A fact, limit, policy, rule, root cause or lesson that people will need again later and that belongs in a knowledge article: how something works, what a setting or limit is, why something failed, what the rule is from now on. It is not a request for work and not a progress report.',
  chat: 'Chat, thanks, acknowledgement, coordination, or an automated notice.',
};
/** The fixed topic areas for a knowledge candidate. Jev cannot write free text, so it picks one. */
export const KNOWLEDGE_TOPICS: Record<string, string> = {
  platform: 'DevFlow itself: the app, dashboard, channels, board, sprints, tasks, settings, updates.',
  agents: 'Agents, roles, personalities, skills, scaffolding, how agents start, remember or talk.',
  tools: 'MCP tools, connectors, the gateway, command-line tools, browser control, integrations.',
  security: 'Accounts, passwords, 1Password, access, approvals, permissions, anything about who may do what.',
  backups: 'Backups, restore, recovery, disaster plans.',
  servers: 'Machines and services: the server, the desktop, networks, tunnels, domains, ports, performance, memory, builds.',
  knowledge_base: 'The knowledge base, search, RAG, memory files, documentation and how they are kept.',
  models: 'AI models, credits, spend, limits, usage, costs, model changes.',
  clients: 'A client project, website, SEO, invoices, business systems.',
  openflow: 'The open source product: install, docs, trial, publishing, public repository.',
  preferences: 'How the owner wants to work, communication rules, standing preferences and rules for the team.',
  other: 'None of the other areas.',
};
const NONE_SPRINT = 'No open sprint covers this work.';
const SELF_GATE_QUESTION = 'Is the sender holding back its own assigned work for no real blocker? Say yes only if the sender itself announces that it will wait, hold or pause, asks permission to start or continue work it was already given, or hands its own work to a review or check that nobody asked for. Say no if the message reports work done or what other people did, says someone is NOT waiting, names a dependency on another person\'s unfinished work or on a real approval, asks the Team Lead to approve a risky window or pick a product or priority option, or answers someone else.';

export function buildFeatureRequest(m: OverwatchMessage, earlier: EarlierMessage[], sprints: SprintView[], selfGate = true) {
  const questions: Record<string, unknown> = {
    feature: { type: 'noul', instructions: FEATURE_QUESTION },
    kind: { type: 'choice', instructions: 'What is the main purpose of this message? Choose the single best fit.', criteria: KINDS },
    topic: { type: 'choice', instructions: 'Which area of our systems is this message mainly about? Choose the single best fit.', criteria: KNOWLEDGE_TOPICS },
  };
  // Only an agent can impose a gate on its own assigned work. People's messages are not asked.
  if (selfGate && m.fromType === 'agent') questions.self_gate = { type: 'noul', instructions: SELF_GATE_QUESTION };
  if (sprints.length > 0) {
    const criteria: Record<string, string> = { none: NONE_SPRINT };
    sprints.forEach((s, i) => { criteria[`s${i + 1}`] = `${s.name}: ${s.tasks.slice(0, 8).map((t) => t.slice(0, 90)).join('; ')}`.slice(0, 320); });
    questions.which = {
      type: 'choice',
      instructions: 'Which open sprint already covers the work this message asks for or proposes? Choose none when no listed sprint covers it, or when the message is not new work.',
      criteria,
    };
  }
  return { state: state(m, earlier), questions };
}

export interface FeatureScore {
  /** The yes/no question. */
  feature: number;
  /** Probability that the purpose is new work. */
  newWork: number;
  /** Probability that no open sprint covers it; 1 when there is no open sprint. */
  noneCovers: number;
  /** Name of the sprint Jev thinks covers it, when one is likelier than none. */
  coveredBy: string | null;
  /** Probability that the purpose is a knowledge update (a fact, limit, policy, rule or lesson). 0 when Jev did not answer it. */
  knowledge?: number;
  /** The topic area Jev found likeliest, or null when it did not answer or the answer was not valid. */
  topic?: string | null;
  /** Agent senders only: how likely the message is a self-imposed gate. Absent when not asked or not answered. */
  selfGate?: number;
}

export async function scoreFeature(call: JevCall, m: OverwatchMessage, earlier: EarlierMessage[], sprints: SprintView[], signal: AbortSignal, includeSelfGate = true): Promise<FeatureScore | null> {
  const a = await call(buildFeatureRequest(m, earlier, sprints, includeSelfGate), signal);
  const feature = gate(a, 'feature');
  const kind = (a?.kind as Choice | undefined)?.probabilities;
  if (feature === null || !validProbabilities(kind) || typeof kind.new_work !== 'number') return null;
  let noneCovers = 1;
  let coveredBy: string | null = null;
  if (sprints.length > 0) {
    const which = (a?.which as Choice | undefined)?.probabilities;
    if (!validProbabilities(which) || typeof which.none !== 'number') return null;
    noneCovers = which.none;
    const best = Object.entries(which).filter(([k]) => k !== 'none').sort((x, y) => y[1] - x[1])[0];
    if (best && best[1] > which.none) coveredBy = sprints[Number(best[0].slice(1)) - 1]?.name ?? null;
  }
  // A missing or broken topic answer never fails the score: the feature note does not need it.
  const topics = (a?.topic as Choice | undefined)?.probabilities;
  const topic = validProbabilities(topics) ? (Object.entries(topics).filter(([k]) => k in KNOWLEDGE_TOPICS).sort((x, y) => y[1] - x[1])[0]?.[0] ?? null) : null;
  const selfGate = gate(a, 'self_gate');
  return { feature, newWork: kind.new_work, noneCovers, coveredBy, knowledge: typeof kind.knowledge === 'number' ? kind.knowledge : 0, topic, ...(selfGate === null ? {} : { selfGate }) };
}

export type KnowledgeDecision = { candidate: true; topic: string; confidence: number } | { candidate: false; why: 'below_threshold' | 'no_topic' };

/**
 * A knowledge candidate is only tagged, never written. Unlike the feature note it does not need "no sprint covers this": a finding about
 * work that is already planned is still a finding. Messages that were also scored as new work are left to the feature path.
 */
export function decideKnowledge(s: FeatureScore): KnowledgeDecision {
  if (!((s.knowledge ?? 0) >= KNOWLEDGE_MIN)) return { candidate: false, why: 'below_threshold' };
  if (!s.topic) return { candidate: false, why: 'no_topic' };
  return { candidate: true, topic: s.topic, confidence: s.knowledge! };
}

/** One line of the knowledge-candidate log. It holds ids and the topic area, never the message text. */
export interface KnowledgeCandidateRecord { ts: string; channelId: string; messageId: string; from: string; topic: string; confidence: number; model: string }

export function knowledgeCandidateLine(r: KnowledgeCandidateRecord): string {
  // Named fields only: a stray `text` on the object can never reach the file.
  return JSON.stringify({ ts: r.ts, channelId: r.channelId, messageId: r.messageId, from: r.from, topic: r.topic, confidence: r.confidence, model: r.model });
}

/** Score threshold only. The runtime applies the independent mode, cooldown and recipient limits before a quiet note. */
export function decideSelfGate(s: FeatureScore): { candidate: boolean; confidence: number } {
  const confidence = s.selfGate ?? 0;
  return { candidate: confidence >= SELF_GATE_MIN, confidence };
}

export const SELF_GATE_COOLDOWN_MINUTES = 120;
export const selfGateKey = (channelId: string, personId: string): string => `self-gate:${channelId}:${personId}`;
export const selfGateNote = (): string => 'Sprint overwatch: your last message may add a hold or review that was not required. Carry on with your assigned work, or record the real dependency or required approval on its task. If the hold was required, ignore this note.';
export interface SelfGateRecord {
  ts: string; channelId: string; messageId: string; from: string; confidence: number; model: string;
  wording?: 'B2'; mode?: 'shadow' | 'on'; to?: string; toId?: string;
  decision?: 'claimed' | 'shadow' | 'fired' | 'cooldown' | 'person_limit' | 'no_recipient' | 'disabled' | 'error';
}

export function selfGateLine(r: SelfGateRecord): string {
  return JSON.stringify({ ts: r.ts, channelId: r.channelId, messageId: r.messageId, from: r.from, confidence: r.confidence, model: r.model, wording: r.wording, mode: r.mode, decision: r.decision, to: r.to, toId: r.toId });
}

export type FeatureDecision =
  | { fire: true; value: number }
  | { fire: false; why: 'disabled' | 'below_threshold' | 'covered'; value: number };

export function decideFeature(s: FeatureScore, project: ProjectConfig): FeatureDecision {
  const value = Math.min(s.feature, s.newWork);
  if (!project.feature.enabled) return { fire: false, why: 'disabled', value };
  if (!(value >= FEATURE_THRESHOLD[project.feature.sensitivity])) return { fire: false, why: 'below_threshold', value };
  if (!(s.noneCovers >= NONE_COVERS_MIN)) return { fire: false, why: 'covered', value };
  return { fire: true, value };
}

// ─── Delivery tracking ───────────────────────────────────────────────────────

const DELIVERY_QUESTIONS = {
  delivery: 'Does the message report that work was finished, shipped, live, fixed or verified, or real progress or a blocker on named work?',
  request: 'Is the message mainly a request, instruction or question to someone else, rather than a report of work done?',
  chat: 'Is the message mainly chat, an acknowledgement, thanks or a coordination note?',
};
const NONE_TASK = 'No listed task is delivered or updated by this message.';

/** Open tasks plus tasks finished in the last hour, newest first within each group, at most MAX_CANDIDATES. */
export function deliveryCandidates(tasks: TaskView[], now: number): TaskView[] {
  const open = tasks.filter((t) => t.status === 'todo' || t.status === 'in_progress');
  const recent = tasks
    .filter((t) => t.status === 'done' && t.completedAt && now - Date.parse(t.completedAt) <= RECENT_DONE_MS && Date.parse(t.completedAt) <= now)
    .sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!));
  return [...open, ...recent].slice(0, MAX_CANDIDATES);
}

export function buildDeliveryRequest(m: OverwatchMessage, earlier: EarlierMessage[], candidates: TaskView[]) {
  const criteria: Record<string, string> = { none: NONE_TASK };
  candidates.forEach((t, i) => { criteria[`t${i + 1}`] = `${t.title.slice(0, 110)} (${t.status === 'done' ? 'done<60min' : 'open'})`; });
  const questions: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(DELIVERY_QUESTIONS)) questions[k] = { type: 'noul', instructions: v };
  questions.which = {
    type: 'choice',
    instructions: 'Which listed task does this message deliver or update? Choose none if it is a request, a question, chat, or work no listed task covers.',
    criteria,
  };
  return { state: state(m, earlier), questions };
}

export interface DeliveryScore {
  delivery: number;
  /** Best task and its probability; null when "none" is likeliest or there are no tasks. */
  task: TaskView | null;
  match: number;
  none: number;
  /** Probability of the second-best task. Absent in scores made before the writer existed; the writer then treats the lead as unproven. */
  second?: number;
}

export async function scoreDelivery(call: JevCall, m: OverwatchMessage, earlier: EarlierMessage[], candidates: TaskView[], signal: AbortSignal): Promise<DeliveryScore | null> {
  if (candidates.length === 0) return null;
  const a = await call(buildDeliveryRequest(m, earlier, candidates), signal);
  const delivery = gate(a, 'delivery');
  const which = (a?.which as Choice | undefined)?.probabilities;
  if (delivery === null || !validProbabilities(which) || typeof which.none !== 'number') return null;
  const best = Object.entries(which).filter(([k]) => k !== 'none').sort((x, y) => y[1] - x[1])[0];
  if (!best) return null;
  const task = candidates[Number(best[0].slice(1)) - 1] ?? null;
  const second = Object.entries(which).filter(([k]) => k !== 'none').sort((x, y) => y[1] - x[1])[1]?.[1] ?? 0;
  return { delivery, task, match: best[1], none: which.none, second };
}

export type NoteAsk = 'status' | 'howItWorks';
export type DeliveryDecision =
  | { fire: true; task: TaskView; ask: NoteAsk[]; match: number }
  | { fire: false; why: 'disabled' | 'below_threshold' | 'no_task' | 'nothing_missing'; match: number };

export function decideDelivery(s: DeliveryScore, project: ProjectConfig): DeliveryDecision {
  if (!project.delivery.enabled) return { fire: false, why: 'disabled', match: s.match };
  if (!s.task) return { fire: false, why: 'no_task', match: s.match };
  if (!(s.delivery >= DELIVERY_GATE) || !(s.match >= DELIVERY_MATCH[project.delivery.sensitivity])) return { fire: false, why: 'below_threshold', match: s.match };
  // Ask only for what is missing, so a note is never a pure repeat of the board.
  const ask: NoteAsk[] = [];
  if (project.delivery.ask.status && (s.task.status === 'todo' || s.task.status === 'in_progress')) ask.push('status');
  if (project.delivery.ask.howItWorks && !s.task.hasHowItWorks) ask.push('howItWorks');
  if (ask.length === 0) return { fire: false, why: 'nothing_missing', match: s.match };
  return { fire: true, task: s.task, ask, match: s.match };
}

// ─── Cooldowns and limits (plain maps: the caller keeps them) ────────────────

export type Ledger = Map<string, number>;
const MINUTE = 60_000;

export const featureKey = (channelId: string) => `feature|${channelId}`;
export const deliveryKey = (taskId: string) => `delivery|${taskId}`;

/** An entry stamped later than `now` means the clock stepped back: it is still active, never expired. */
export function onCooldown(ledger: Ledger, key: string, now: number, minutes: number): boolean {
  const at = ledger.get(key);
  return at !== undefined && (now < at || now - at < minutes * MINUTE);
}
export function markNote(ledger: Ledger, key: string, now: number): void {
  ledger.set(key, now);
  if (ledger.size > 5000) for (const [k, t] of ledger) if (now - t > 24 * 60 * MINUTE) ledger.delete(k);
}
/** Puts a cooldown slot back as it was before `markNote` (`previous` is the value `ledger.get(key)` had then). Used when a send fails. */
export function restoreNote(ledger: Ledger, key: string, previous: number | undefined): void {
  if (previous === undefined) ledger.delete(key); else ledger.set(key, previous);
}

/** At most MAX_NOTES_PER_PERSON_PER_HOUR notes to one person in any hour. `sent` maps a person to the times of their recent notes. */
export function underPersonLimit(sent: Map<string, number[]>, personId: string, now: number): boolean {
  // Only an entry a full hour old (or more) is dropped. One stamped later than `now` (clock stepped back) still counts.
  const recent = (sent.get(personId) ?? []).filter((t) => now < t || now - t < 60 * MINUTE);
  sent.set(personId, recent);
  return recent.length < MAX_NOTES_PER_PERSON_PER_HOUR;
}
export function recordPersonNote(sent: Map<string, number[]>, personId: string, now: number): void {
  sent.set(personId, [...(sent.get(personId) ?? []), now]);
}
/** Takes back one `recordPersonNote(sent, personId, at)`. Used when a send fails. */
export function unrecordPersonNote(sent: Map<string, number[]>, personId: string, at: number): void {
  const list = [...(sent.get(personId) ?? [])];
  const i = list.indexOf(at);
  if (i >= 0) list.splice(i, 1);
  sent.set(personId, list);
}

// ─── Who gets the note ───────────────────────────────────────────────────────

/** First characters of the roster role ids (data/roles/roles.json). */
export const ROLE_ID_PREFIX: Record<FeatureRole | 'team_lead', string> = { team_lead: '04eecdef', backend_dev: '42ebd7dd' };
export interface Person {
  id: string;
  name: string;
  type?: string;
  roleId?: string | null;
  /** The channel's designated Team Lead (`teamLeadId`). */
  isTeamLead?: boolean;
  /** Roster status when known, else the participant's presence. */
  status?: string | null;
}

const UNAVAILABLE = new Set(['stopped', 'crashed', 'shutting-down', 'offline']);
const reachable = (p: Person) => p.type !== 'user' && !UNAVAILABLE.has(p.status ?? '');

/**
 * The agent holding a role. For the Team Lead the channel's designated lead comes first; otherwise the first role holder.
 * A stopped or offline agent is never picked.
 */
export function pickRoleHolder(people: Person[], role: FeatureRole | 'team_lead'): Person | null {
  if (role === 'team_lead') {
    const designated = people.find((p) => p.isTeamLead && reachable(p));
    if (designated) return designated;
  }
  return people.find((p) => reachable(p) && typeof p.roleId === 'string' && p.roleId.startsWith(ROLE_ID_PREFIX[role])) ?? null;
}

/** The person a delivery note goes to, or null. A human poster is never nudged: the note goes to the Team Lead instead. */
export function pickDeliveryRecipient(target: DeliveryTarget, m: Pick<OverwatchMessage, 'fromId' | 'fromType'>, task: TaskView, people: Person[]): Person | null {
  const byId = (id?: string) => people.find((p) => p.id === id && p.type !== 'user') ?? null;
  const lead = () => pickRoleHolder(people, 'team_lead');
  if (target === 'team_lead') return lead();
  if (target === 'assignee') return byId(task.assigneeId) ?? (m.fromType === 'agent' ? byId(m.fromId) : null) ?? lead();
  return (m.fromType === 'agent' ? byId(m.fromId) : null) ?? lead();
}

/**
 * A hand-off: an agent posted "X, please do this task" and the note would go back to that agent, although the task belongs to X.
 * Only the poster route can do this. A note to the Team Lead keeps the board for everyone, so it is never skipped.
 */
export function isHandOff(target: DeliveryTarget, m: Pick<OverwatchMessage, 'fromId' | 'fromType'>, task: TaskView, to: Person): boolean {
  return target === 'poster' && m.fromType === 'agent' && to.id === m.fromId && !!task.assigneeId && task.assigneeId !== to.id;
}

/** The name to put in the note when the task belongs to someone other than the recipient, else null. */
export function otherOwnerName(task: TaskView, to: Person, people: Person[]): string | null {
  if (!task.assigneeId || task.assigneeId === to.id) return null;
  return people.find((p) => p.id === task.assigneeId)?.name ?? 'someone else';
}

// ─── The notes ───────────────────────────────────────────────────────────────

const snippet = (t: string, n: number) => {
  const s = cleanText(t).replace(/\s+/g, ' ');
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
};

export function featureNote(m: Pick<OverwatchMessage, 'from' | 'text'>): string {
  return `Sprint overwatch: ${m.from} asked for something that looks like new work: "${snippet(m.text, 120)}". One task goes in an existing sprint or the Backlog. A sprint needs three or more tasks and a deliverable in flight. A finding, limit or lesson is a knowledge update. If none fits, ignore this note.`;
}

/** `poster` is the poster's name when the note goes to someone other than the poster (the Team Lead); null or absent when it goes to the poster. */
export function deliveryNote(task: TaskView, ask: NoteAsk[], otherOwner?: string | null, poster?: string | null): string {
  const parts: string[] = [];
  if (ask.includes('status')) {
    if (otherOwner) parts.push(`make sure its status is right (it belongs to ${otherOwner})`);
    else parts.push(`set its status (${task.status === 'todo' ? 'claim it, then complete it when it is done' : 'complete it when it is done'})`);
  }
  if (ask.includes('howItWorks')) parts.push('add a short how-it-works note: 3 to 8 sentences on what it does, how a person uses it, how it is set up and what it does not do');
  const verb = task.status === 'done' ? 'covers' : 'delivers or updates';
  return `Sprint overwatch: ${poster ? `${poster}'s` : 'your'} last message looks like it ${verb} the task "${task.title.slice(0, 110)}". Please ${parts.join(' and ')}. If it is a different task, ignore this note.`;
}

// ─── The log ─────────────────────────────────────────────────────────────────

export type LogDecision = 'fired' | 'shadow' | 'below_threshold' | 'covered' | 'disabled' | 'cooldown' | 'person_limit' | 'no_recipient' | 'no_task' | 'nothing_missing' | 'timeout' | 'error' | `skipped:${SkipReason}`;

export interface LogRecord {
  ts: string;
  channelId: string;
  messageId: string;
  kind: 'feature' | 'delivery';
  from: string;
  mode: 'shadow' | 'on';
  scores: { feature?: number; newWork?: number; noneCovers?: number; delivery?: number; match?: number; second?: number };
  picked: { sprint?: string | null; task?: string | null; taskId?: string | null };
  decision: LogDecision;
  to?: string;
  model: string;
  ms: number;
  actedOn?: boolean;
  actedAt?: string;
  actedBy?: string;
  /** What the board writer decided for this message (lib/sprint-overwatch-writer.ts). Absent when the writer is off. */
  auto?: AutoLogEntry;
  /** Set on read for a row a person can accept or dismiss (see SUGGESTION_REASONS in the store). Never written to the log itself. */
  suggestion?: 'open' | 'accepted' | 'dismissed';
  suggestionBy?: string;
}

/** The board writer's part of a decision. `applied` is false in shadow mode: the action is what would have been done. */
export interface AutoLogEntry {
  mode: 'shadow' | 'on';
  action: 'create_draft' | 'append_note' | 'start_task' | 'suggest' | 'none';
  reason?: string;
  taskId?: string;
  title?: string;
  applied: boolean;
  /** Id of the stored change (auto-writes.jsonl), for Undo. */
  writeId?: string;
}

/** One log line. It holds the message id, never the message text. */
export function logRecord(r: LogRecord): string {
  return JSON.stringify(r);
}
