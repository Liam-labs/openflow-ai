/**
 * Inline feedback from a sandboxed HTML artifact (for example a per-row comment box).
 *
 * The page runs with `sandbox allow-scripts`, no `connect-src` and no DevFlow credentials, so it cannot post by itself. It asks the
 * panel with postMessage: `{ devflow: 'artifact', v: 1, type: 'feedback', id, path, text }`. The panel answers with
 * `{ devflow: 'artifact', v: 1, type: 'feedback-result', id, ok, error? }`.
 * The page supplies only the entry path and the text. The channel, the sender and the recipient (the artifact's publisher)
 * are bound by the panel, and the person confirms each send, so a page cannot post as them on its own.
 */
export interface InlineFeedback { id: string; path: string; text: string }

export const INLINE_FEEDBACK_TEXT_MAX = 10000;
const PATH_MAX = 512;
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;

/** Untrusted sandbox data: validate the sender frame separately, then copy only the bounded fields. */
export function readInlineFeedback(value: unknown): InlineFeedback | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.devflow !== 'artifact' || v.v !== 1 || v.type !== 'feedback') return null;
  if (typeof v.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.id)) return null;
  if (typeof v.path !== 'string' || !v.path.trim() || v.path.length > PATH_MAX || CONTROL.test(v.path)) return null;
  if (typeof v.text !== 'string' || !v.text.trim() || v.text.length > INLINE_FEEDBACK_TEXT_MAX) return null;
  return { id: v.id, path: v.path.trim(), text: v.text };
}

/** The sender is the sandbox frame itself (an opaque origin shows as the string "null"). */
export function isSandboxFrameMessage(event: { source: unknown; origin: string }, frameWindow: unknown): boolean {
  return !!frameWindow && event.source === frameWindow && event.origin === 'null';
}

export const inlineFeedbackComment = (item: Pick<InlineFeedback, 'path' | 'text'>) => `Entry path: ${item.path}\n\n${item.text.trim()}`;

export function inlineFeedbackPrompt(recipientName: string, item: Pick<InlineFeedback, 'path' | 'text'>): string {
  const preview = item.text.trim();
  return `Send this comment to ${recipientName} for review only?\n\nEntry path: ${item.path}\n\n${preview.length > 600 ? `${preview.slice(0, 600)}…` : preview}\n\nNothing will be changed.`;
}
