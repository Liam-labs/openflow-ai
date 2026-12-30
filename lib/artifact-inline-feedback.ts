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

/**
 * An answer to a question card, from a page made with a `questionId` (packages/nimbus-artifact-kit). Same rules as a comment: the page can
 * only ask, with `{ devflow: 'artifact', v: 1, type: 'answer', id, questionId, label }`. The panel replies `answer-pending` at once (the page
 * gives up after 3 seconds) and then `answer-result`. Nimbus speaks the same messages, so one page works in both (ENGI-GLDHK-0312).
 */
export interface PageAnswer {
  id: string;
  questionId: string;
  label: string;
}

const MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function readPageAnswer(value: unknown): PageAnswer | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.devflow !== 'artifact' || v.v !== 1 || v.type !== 'answer') return null;
  if (typeof v.id !== 'string' || !MESSAGE_ID.test(v.id)) return null;
  if (typeof v.questionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.questionId)) return null;
  if (typeof v.label !== 'string' || !v.label.trim() || v.label.length > 200 || CONTROL.test(v.label)) return null;
  return { id: v.id, questionId: v.questionId, label: v.label.trim() };
}

/** A message in our format that the panel can't use: which reply to send, so the page isn't left waiting. Null for the inspector's own messages, which have no id. */
export function unusablePageMessage(value: unknown): { id: string; type: string } | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.devflow !== 'artifact' || typeof v.type !== 'string' || typeof v.id !== 'string' || !MESSAGE_ID.test(v.id)) return null;
  if (/-(pending|result)$/.test(v.type)) return null;
  return { id: v.id, type: v.type === 'answer' || v.type === 'feedback' ? `${v.type}-result` : 'unsupported-result' };
}

const ALREADY_ANSWERED = 'This question was already answered.';

/** The words of the confirm box. The question comes from DevFlow's own card, never from the page. */
export function pageAnswerPrompt(card: { questionText: string; askedBy?: string; channelName?: string }, label: string): string {
  const question = card.questionText.split(/\n\s*\n/)[0].replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  const to = [card.askedBy, card.channelName].filter(Boolean).join(' in ');
  return `Send this answer${to ? ` to ${to}` : ''}?\n\n${question.length > 400 ? `${question.slice(0, 400)}…` : question}\n\nYour answer: ${label}`;
}

/** Load the card, ask the person, then use the same route as the card itself. Resolves only when DevFlow has saved this answer; otherwise throws a plain reason. */
export async function sendPageAnswer(
  item: PageAnswer,
  confirm: (prompt: string) => boolean,
  onPhone: (body: unknown) => Promise<boolean> = async () => false,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `/api/ask-owner/${encodeURIComponent(item.questionId)}`;
  const offline = () => { throw new Error('Could not reach DevFlow. Nothing was sent.'); };
  const read = await fetchImpl(url, { cache: 'no-store', credentials: 'same-origin' }).catch(offline);
  const card = await read.json().catch(() => ({})) as { questionText?: unknown; askedBy?: string; channelName?: string; status?: string; message?: string };
  if (!read.ok || typeof card.questionText !== 'string') throw new Error(card.message || 'Could not load the question. Answer on the question card instead.');
  if (card.status === 'answered') throw new Error(ALREADY_ANSWERED);
  if (!confirm(pageAnswerPrompt({ questionText: card.questionText, askedBy: card.askedBy, channelName: card.channelName }, item.label))) throw new Error('Not sent. You cancelled.');
  const sent = await fetchImpl(`${url}/answer`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ optionLabel: item.label }),
  }).catch(offline);
  const body = await sent.json().catch(() => ({})) as { success?: boolean; alreadyAnswered?: boolean; message?: string };
  if (!sent.ok || !body.success) {
    if (await onPhone(body)) throw new Error('Finish with your fingerprint. The question stays open until then.');
    throw new Error(body.message || `DevFlow did not take that answer (${sent.status}). Answer on the question card instead.`);
  }
  // DevFlow keeps the first answer and says yes to a later one, so say which happened.
  if (body.alreadyAnswered) throw new Error(ALREADY_ANSWERED);
}
