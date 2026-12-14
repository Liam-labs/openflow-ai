/**
 * Inline feedback from a sandboxed HTML artifact (for example a per-row comment box).
 *
 * The page runs with `sandbox allow-scripts`, no `connect-src` and no DevFlow credentials, so it cannot post by itself. It asks the
 * panel with postMessage: `{ devflow: 'artifact', v: 1, type: 'feedback', id, path, text, images? }`. The panel answers with
 * `{ devflow: 'artifact', v: 1, type: 'feedback-result', id, ok, imagesDelivered?, error? }`.
 * The page supplies only the entry path, the text and optional bounded screenshots. The channel, the sender and the recipient
 * (the artifact's publisher) are bound by the panel, and the person confirms each send, so a page cannot post as them on its own.
 */
export type InlineFeedbackImageType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface InlineFeedbackImage {
  name: string;
  type: InlineFeedbackImageType;
  data: string;
}

export interface InlineFeedback {
  id: string;
  path: string;
  text: string;
  images?: InlineFeedbackImage[];
}

export const INLINE_FEEDBACK_TEXT_MAX = 10000;
export const INLINE_FEEDBACK_IMAGES_MAX = 8;
export const INLINE_FEEDBACK_IMAGE_DATA_MAX = 2 * 1024 * 1024;
export const INLINE_FEEDBACK_IMAGES_TOTAL_MAX = 8 * 1024 * 1024;
const PATH_MAX = 512;
const IMAGE_NAME_MAX = 128;
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const ALLOWED_IMAGE_TYPES = new Set<InlineFeedbackImageType>(['image/png', 'image/jpeg', 'image/webp']);
const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+=*)$/;

function readInlineFeedbackImages(raw: unknown): InlineFeedbackImage[] | null {
  if (!Array.isArray(raw) || raw.length > INLINE_FEEDBACK_IMAGES_MAX) return null;
  const out: InlineFeedbackImage[] = [];
  let totalDataLength = 0;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return null;
    const img = entry as Record<string, unknown>;
    if (typeof img.name !== 'string' || !img.name.trim() || img.name.length > IMAGE_NAME_MAX || CONTROL.test(img.name)) return null;
    if (typeof img.type !== 'string' || !ALLOWED_IMAGE_TYPES.has(img.type as InlineFeedbackImageType)) return null;
    if (typeof img.data !== 'string' || img.data.length > INLINE_FEEDBACK_IMAGE_DATA_MAX) return null;
    const match = IMAGE_DATA_URL.exec(img.data);
    if (!match || match[1] !== img.type || !match[2]) return null;
    totalDataLength += img.data.length;
    if (totalDataLength > INLINE_FEEDBACK_IMAGES_TOTAL_MAX) return null;
    out.push({ name: img.name.trim(), type: img.type as InlineFeedbackImageType, data: img.data });
  }
  return out;
}

/** Untrusted sandbox data: validate the sender frame separately, then copy only the bounded fields. */
export function readInlineFeedback(value: unknown): InlineFeedback | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.devflow !== 'artifact' || v.v !== 1 || v.type !== 'feedback') return null;
  if (typeof v.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v.id)) return null;
  if (typeof v.path !== 'string' || !v.path.trim() || v.path.length > PATH_MAX || CONTROL.test(v.path)) return null;
  if (typeof v.text !== 'string' || !v.text.trim() || v.text.length > INLINE_FEEDBACK_TEXT_MAX) return null;
  let images: InlineFeedbackImage[] | undefined;
  if (v.images !== undefined) {
    const parsed = readInlineFeedbackImages(v.images);
    if (!parsed) return null;
    if (parsed.length > 0) images = parsed;
  }
  return { id: v.id, path: v.path.trim(), text: v.text, ...(images ? { images } : {}) };
}

/** The sender is the sandbox frame itself (an opaque origin shows as the string "null"). */
export function isSandboxFrameMessage(event: { source: unknown; origin: string }, frameWindow: unknown): boolean {
  return !!frameWindow && event.source === frameWindow && event.origin === 'null';
}

export const inlineFeedbackComment = (item: Pick<InlineFeedback, 'path' | 'text'>) => `Entry path: ${item.path}\n\n${item.text.trim()}`;

export function inlineFeedbackPrompt(recipientName: string, item: Pick<InlineFeedback, 'path' | 'text' | 'images'>): string {
  const preview = item.text.trim();
  const count = item.images?.length ?? 0;
  const shots = count > 0 ? `\n\nPlus ${count} screenshot${count === 1 ? '' : 's'} attached.` : '';
  return `Send this comment to ${recipientName} for review only?\n\nEntry path: ${item.path}\n\n${preview.length > 600 ? `${preview.slice(0, 600)}…` : preview}${shots}\n\nNothing will be changed.`;
}
