/**
 * The "how it works" note on a task: three to eight plain sentences saying what the finished work does for a person, where it lives or how it is used,
 * how it is set up, and what it does not do. Close and Summarize joins these notes in task order, so the feature article starts from what the owner
 * wrote instead of from a task title (sprint overwatch, Design.md "Where the how-it-works note lives").
 *
 * Commit hashes and file lists belong in `resolution`, not here. This module only checks the shape; the words are the owner's.
 */
export const HOW_IT_WORKS_MAX = 1500;

export type HowItWorksParse = { ok: true; value: string | undefined } | { ok: false; error: string };

/** `undefined` / `null` / empty text clears the note; anything else must be plain text of a sensible size. */
export function parseHowItWorks(raw: unknown): HowItWorksParse {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false, error: 'howItWorks must be text: 3 to 8 plain sentences about what the work does and how a person uses it' };
  const text = raw.replace(/\r\n/g, '\n').trim();
  if (text === '') return { ok: true, value: undefined };
  if (text.length > HOW_IT_WORKS_MAX) return { ok: false, error: `howItWorks is too long (${text.length} characters, most ${HOW_IT_WORKS_MAX}). Keep it to 3 to 8 sentences` };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { ok: false, error: 'howItWorks must be plain text without control characters' };
  return { ok: true, value: text };
}
