/**
 * Standard sprint and task codes (Board codes, plan standard-sprint-task-ids-20261120, card 16ba97c3).
 *
 * One way of naming sprints and tasks that people and agents can type, read aloud and quote:
 *   channel  SG-1                (stored once on the channel, never changed by a rename)
 *   sprint   SG-1-K7M4P          (channel code, then 5 characters from an alphabet without 0, O, 1 and I)
 *   task     SG-1-K7M4P-0014     (sprint code, then a number the sprint counts up and never reuses)
 * The UUID stays the internal key: no foreign key (sprintId, phaseId, receipts, Drive operations) is rewritten. The code is stored on the record and is never
 * recomputed on a read, a status change, a reorder or a rename. A card carried into another sprint takes that sprint's next code and keeps the old ones in
 * `formerCodes`, so any code it ever had still finds it.
 *
 * Pure of files and the clock: the routes, the CLI and the one-off backfill (scripts/backfill-board-codes.ts) pass the board in and write it back.
 */
import { createHash, randomInt } from 'node:crypto';
import type { CollabSprint, CollabTask } from '@/lib/types';

import { CODE_ALPHABET, SPRINT_CODE_LENGTH } from './board-code-refs';

export { CODE_ALPHABET, SPRINT_CODE_LENGTH, resolveTaskRef, resolveTaskRefs, resolveSprintRef } from './board-code-refs';
export type { TaskRefResult } from './board-code-refs';

type ChannelLike = { id: string; name?: string; code?: string };
type SprintCodeFields = Pick<CollabSprint, 'id' | 'code' | 'nextTaskSeq'>;
type TaskCodeFields = Pick<CollabTask, 'id' | 'code' | 'formerCodes'>;

// ------------------------------------------------------------------------------------------------ channel codes

/**
 * The code for a channel's name. A name that already is a short code (SG-1, SG-2, OPS) is kept, in capitals. Any other name gives its initials (up to four
 * words), or, for one word, its first four letters. A code another channel already holds gets 2, 3 and so on added.
 */
export function deriveChannelCode(name: string | undefined, taken: Iterable<string> = []): string {
  const used = new Set([...taken].map(code => code.toUpperCase()));
  const words = (name ?? '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  const raw = (name ?? '').trim();
  let base: string;
  if (/^[A-Za-z0-9][A-Za-z0-9-]{1,5}$/.test(raw) && /[A-Za-z]/.test(raw)) base = raw.toUpperCase();
  else if (words.length >= 2) base = words.slice(0, 4).map(w => w[0]).join('').toUpperCase();
  else if (words.length === 1) base = words[0].slice(0, 4).toUpperCase();
  else base = 'CH';
  if (base.length < 2) base = (words[0] ?? base).slice(0, 4).toUpperCase().padEnd(2, 'X');
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const next = `${base}${n}`;
    if (!used.has(next)) return next;
  }
}

// ------------------------------------------------------------------------------------------------ sprint codes

function randomSuffix(): string {
  let out = '';
  for (let i = 0; i < SPRINT_CODE_LENGTH; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

/** The same five characters for the same sprint id and attempt, so a dry run of the backfill and the live run agree. */
function seededSuffix(seed: string, attempt: number): string {
  const digest = createHash('sha256').update(`${seed}:${attempt}`).digest();
  let out = '';
  for (let i = 0; i < SPRINT_CODE_LENGTH; i += 1) out += CODE_ALPHABET[digest[i] % CODE_ALPHABET.length];
  return out;
}

/** A new sprint code under `channelCode`, unique among `taken`. With `seed` (the sprint id) the answer is the same every time. */
export function generateSprintCode(channelCode: string, taken: Iterable<string>, seed?: string): string {
  const used = new Set([...taken].map(code => code.toUpperCase()));
  for (let attempt = 0; attempt < 10_000; attempt += 1) {
    const code = `${channelCode.toUpperCase()}-${seed === undefined ? randomSuffix() : seededSuffix(seed, attempt)}`;
    if (!used.has(code)) return code;
  }
  throw new Error('Could not find a free sprint code.');
}

// ------------------------------------------------------------------------------------------------ task codes

const SEQ_AT_END = /-(\d{4,})$/;

/** The number a task code ends with, or null. */
export function codeSequence(code: string | undefined): number | null {
  const match = code ? SEQ_AT_END.exec(code) : null;
  return match ? Number(match[1]) : null;
}

const pad = (n: number) => String(n).padStart(4, '0');

/**
 * The next task code of a sprint, counted up once and never reused (a deleted or carried-away card keeps its number). Returns undefined when the sprint has no
 * code yet. `tasks` is read only when the sprint has no counter: the counter then starts after the highest number a task of that sprint already holds.
 */
export function allocateTaskCode(sprint: SprintCodeFields, tasks: Array<Pick<CollabTask, 'code' | 'sprintId'>> = []): string | undefined {
  if (!sprint.code) return undefined;
  if (sprint.nextTaskSeq === undefined) {
    const highest = tasks.filter(t => t.sprintId === sprint.id).reduce((max, t) => Math.max(max, codeSequence(t.code) ?? 0), 0);
    sprint.nextTaskSeq = highest + 1;
  }
  const seq = sprint.nextTaskSeq;
  sprint.nextTaskSeq = seq + 1;
  return `${sprint.code}-${pad(seq)}`;
}

/** What a notice, a command line or a card shows for a task: its code, or the first eight characters of its id for one that has none (older cards outside any sprint). */
export function displayTaskId(task: Pick<CollabTask, 'id' | 'code'>): string {
  return task.code ?? task.id.slice(0, 8);
}

// ------------------------------------------------------------------------------------------------ carry

/**
 * The card moves to `target`: it takes the target's next code and keeps every code it had in `formerCodes` (a card can be carried twice and still answers to the
 * first). A target with no code yet gives the card no code (it shows its id's first eight characters) but its old code is still kept.
 * Returns the old code that was pushed, if any.
 */
export function applyCarryCode(task: TaskCodeFields & Pick<CollabTask, 'sprintId'>, target: SprintCodeFields, tasks: Array<Pick<CollabTask, 'code' | 'sprintId'>> = []): void {
  const former = new Set(task.formerCodes ?? []);
  if (task.code) former.add(task.code);
  const next = allocateTaskCode(target, tasks);
  former.delete(next ?? '');
  task.formerCodes = former.size > 0 ? [...former] : undefined;
  task.code = next;
}

// ------------------------------------------------------------------------------------------------ stamping new records

/** The channel code a channel's sprints already carry (their code minus its last five characters), for a caller that has no channel record at hand. */
export function channelCodeFromSprints(sprints: CollabSprint[] | undefined, channelId: string): string | undefined {
  for (const s of sprints ?? []) {
    if (s.channelId !== channelId || !s.code) continue;
    const cut = s.code.lastIndexOf('-');
    if (cut > 0 && s.code.length - cut - 1 === SPRINT_CODE_LENGTH) return s.code.slice(0, cut);
  }
  return undefined;
}

const allSprintCodes = (sprints: CollabSprint[] | undefined) => (sprints ?? []).flatMap(s => (s.code ? [s.code] : []));

/** A sprint just made: give it its code (when the channel's code is known) and a counter that starts at 1. */
export function stampNewSprint(data: { sprints?: CollabSprint[] }, sprint: CollabSprint, channelCode: string | undefined): void {
  const code = channelCode ?? channelCodeFromSprints(data.sprints, sprint.channelId);
  if (!code) return;
  sprint.code = generateSprintCode(code, allSprintCodes(data.sprints));
  sprint.nextTaskSeq = 1;
}

/**
 * A task just made in its sprint: give it the sprint's next code. A sprint that has no code yet (made before codes existed and not yet backfilled) is given one
 * first, so the first card created in it does not go without.
 */
export function stampNewTask(data: { sprints?: CollabSprint[]; tasks: CollabTask[] }, task: CollabTask, channelCode?: string): void {
  const sprint = (data.sprints ?? []).find(s => s.id === task.sprintId);
  if (!sprint) return;
  if (!sprint.code) {
    const code = channelCode ?? channelCodeFromSprints(data.sprints, sprint.channelId);
    if (!code) return;
    sprint.code = generateSprintCode(code, allSprintCodes(data.sprints), sprint.id);
  }
  task.code = allocateTaskCode(sprint, data.tasks);
}

// ------------------------------------------------------------------------------------------------ backfill

export interface BackfillCounts {
  channelsStamped: number;
  channelsAlready: number;
  sprintsStamped: number;
  sprintsAlready: number;
  /** A sprint whose channel is not on the list: left without a code. */
  sprintsSkipped: number;
  tasksStamped: number;
  tasksAlready: number;
  /** Tasks that belong to no sprint: never touched. */
  tasksUnsprinted: number;
  /** Every field this run wrote: 0 means the run changed nothing. */
  writes: number;
}

/**
 * Gives every channel, every sprint and every sprinted task its code, once. Existing codes are never overwritten, so a second run writes nothing. A sprint's
 * code comes from its id (the same on every run); a sprint's tasks are numbered in the order they were created, after the highest number already in use.
 * Tasks outside any sprint are left alone: they keep showing the first eight characters of their id until a sprint takes them.
 */
export function backfillBoardCodes(channels: ChannelLike[], sprints: CollabSprint[], tasks: CollabTask[]): BackfillCounts {
  const counts: BackfillCounts = { channelsStamped: 0, channelsAlready: 0, sprintsStamped: 0, sprintsAlready: 0, sprintsSkipped: 0, tasksStamped: 0, tasksAlready: 0, tasksUnsprinted: 0, writes: 0 };

  const channelCodes = new Set(channels.flatMap(c => (c.code ? [c.code.toUpperCase()] : [])));
  for (const channel of channels) {
    if (channel.code) { counts.channelsAlready += 1; continue; }
    channel.code = deriveChannelCode(channel.name, channelCodes);
    channelCodes.add(channel.code);
    counts.channelsStamped += 1;
    counts.writes += 1;
  }
  const codeOfChannel = new Map(channels.map(c => [c.id, c.code as string]));

  const sprintCodes = new Set(sprints.flatMap(s => (s.code ? [s.code.toUpperCase()] : [])));
  for (const sprint of sprints) {
    if (sprint.code) { counts.sprintsAlready += 1; continue; }
    const channelCode = codeOfChannel.get(sprint.channelId);
    if (!channelCode) { counts.sprintsSkipped += 1; continue; }
    sprint.code = generateSprintCode(channelCode, sprintCodes, sprint.id);
    sprintCodes.add(sprint.code);
    counts.sprintsStamped += 1;
    counts.writes += 1;
  }

  const sprintById = new Map(sprints.map(s => [s.id, s]));
  const bySprint = new Map<string, CollabTask[]>();
  for (const task of tasks) {
    if (!task.sprintId) { counts.tasksUnsprinted += 1; continue; }
    bySprint.set(task.sprintId, [...(bySprint.get(task.sprintId) ?? []), task]);
  }
  for (const [sprintId, group] of bySprint) {
    const sprint = sprintById.get(sprintId);
    if (!sprint?.code) { continue; }
    group.sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id));
    const highest = group.reduce((max, t) => Math.max(max, codeSequence(t.code) ?? 0), 0);
    let next = Math.max(highest + 1, sprint.nextTaskSeq ?? 1);
    for (const task of group) {
      if (task.code) { counts.tasksAlready += 1; continue; }
      task.code = `${sprint.code}-${pad(next)}`;
      next += 1;
      counts.tasksStamped += 1;
      counts.writes += 1;
    }
    if (sprint.nextTaskSeq !== next) { sprint.nextTaskSeq = next; counts.writes += 1; }
  }
  return counts;
}
