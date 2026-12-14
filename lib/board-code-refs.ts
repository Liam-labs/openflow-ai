import type { CollabSprint, CollabTask } from '@/lib/types';

/** 32 characters, none of which can be mistaken for another when read aloud or copied by eye. */
export const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const SPRINT_CODE_LENGTH = 5;

// Match complete codes without treating a fragment of a longer token as a reference.
export const BOARD_CODE_RE = new RegExp(
  `(?<![\\w-])[A-Z0-9][A-Z0-9-]+-[${CODE_ALPHABET}]{${SPRINT_CODE_LENGTH}}(?:-\\d{4,})?(?![\\w-])`,
  'gi',
);

export const OPEN_BOARD_REF_EVENT = 'devflow:open-board-ref';

let pending: string | null = null;

export function requestOpenBoardRef(code: string): void {
  if (typeof window === 'undefined') return;
  pending = code;
  window.dispatchEvent(new CustomEvent(OPEN_BOARD_REF_EVENT));
}

export function takePendingBoardRef(): string | null {
  const code = pending;
  pending = null;
  return code;
}

export type TaskRefResult =
  | { ok: true; task: CollabTask; via: 'id' | 'code' | 'former code' | 'id prefix' }
  | { ok: false; reason: 'not found' | 'ambiguous'; matches?: CollabTask[] };

const HEX_PREFIX = /^[0-9a-f][0-9a-f-]{7,}$/;     // 8 or more characters of a UUID: hex digits and the dashes between them

/**
 * Finds a task of this channel from whatever a person or agent typed: its exact id, its code, a code it used to have, or the start of its id (8 or more hex
 * characters, so a short typo cannot match by luck). Case does not matter for codes. An id prefix that fits two tasks is refused as ambiguous.
 */
export function resolveTaskRef(tasks: CollabTask[], channelId: string, ref: unknown): TaskRefResult {
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (!text) return { ok: false, reason: 'not found' };
  const mine = tasks.filter(t => t.channelId === channelId);
  const byId = mine.find(t => t.id === text);
  if (byId) return { ok: true, task: byId, via: 'id' };
  const lower = text.toLowerCase();
  const byCode = mine.find(t => t.code?.toLowerCase() === lower);
  if (byCode) return { ok: true, task: byCode, via: 'code' };
  const former = mine.filter(t => (t.formerCodes ?? []).some(code => code.toLowerCase() === lower));
  if (former.length === 1) return { ok: true, task: former[0], via: 'former code' };
  if (former.length > 1) return { ok: false, reason: 'ambiguous', matches: former };
  if (HEX_PREFIX.test(lower)) {
    const prefixed = mine.filter(t => t.id.toLowerCase().startsWith(lower));
    if (prefixed.length === 1) return { ok: true, task: prefixed[0], via: 'id prefix' };
    if (prefixed.length > 1) return { ok: false, reason: 'ambiguous', matches: prefixed };
  }
  return { ok: false, reason: 'not found' };
}

/**
 * A wait can name several cards ("A,B", SG-1-PSS7M-0608): resolve each one. Fails on the first that is not found or is ambiguous,
 * naming it. Duplicates (the same card named twice) collapse to one.
 */
export function resolveTaskRefs(tasks: CollabTask[], channelId: string, raw: unknown): { ok: true; tasks: CollabTask[] } | { ok: false; ref: string } {
  const parts = (typeof raw === 'string' ? raw : '').split(/[\s,;]+/).map(r => r.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: false, ref: String(raw ?? '') };
  const found: CollabTask[] = [];
  for (const part of parts) {
    const r = resolveTaskRef(tasks, channelId, part);
    if (!r.ok) return { ok: false, ref: part };
    if (!found.includes(r.task)) found.push(r.task);
  }
  return { ok: true, tasks: found };
}

export type SprintRefResult =
  | { ok: true; sprint: CollabSprint; via: 'id' | 'code' | 'short code' }
  | { ok: false; reason: 'not found' | 'ambiguous'; matches?: CollabSprint[] };

const SHORT_SPRINT_CODE_RE = new RegExp(`^[${CODE_ALPHABET}]{${SPRINT_CODE_LENGTH}}$`, 'i');

/**
 * Finds a sprint of this channel by exact id, full displayed code (e.g. SG-1-N425U), or channel-scoped short code (e.g. N425U).
 * Case does not matter for codes. Ambiguous short codes are reported explicitly instead of guessing.
 */
export function resolveSprintRefDetailed(sprints: CollabSprint[], channelId: string, ref: unknown): SprintRefResult {
  const text = typeof ref === 'string' ? ref.trim() : '';
  if (!text) return { ok: false, reason: 'not found' };
  const mine = sprints.filter(s => s.channelId === channelId);
  const byId = mine.find(s => s.id === text);
  if (byId) return { ok: true, sprint: byId, via: 'id' };
  const lower = text.toLowerCase();
  const byCode = mine.filter(s => s.code?.toLowerCase() === lower);
  if (byCode.length === 1) return { ok: true, sprint: byCode[0], via: 'code' };
  if (byCode.length > 1) return { ok: false, reason: 'ambiguous', matches: byCode };
  if (SHORT_SPRINT_CODE_RE.test(text)) {
    const suffix = `-${lower}`;
    const byShort = mine.filter(s => s.code?.toLowerCase().endsWith(suffix));
    if (byShort.length === 1) return { ok: true, sprint: byShort[0], via: 'short code' };
    if (byShort.length > 1) return { ok: false, reason: 'ambiguous', matches: byShort };
  }
  return { ok: false, reason: 'not found' };
}

/** A sprint of this channel from its exact id, full code, or channel-scoped short code (case does not matter for codes). */
export function resolveSprintRef(sprints: CollabSprint[], channelId: string, ref: unknown): CollabSprint | undefined {
  const res = resolveSprintRefDetailed(sprints, channelId, ref);
  return res.ok ? res.sprint : undefined;
}
