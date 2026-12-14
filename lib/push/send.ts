/**
 * Send one push message to every stored device: browsers through Web Push, and phones running the DevFlow Android app
 * through Firebase Cloud Messaging (lib/push/fcm.ts).
 * 404 and 410 from a push service (or UNREGISTERED / NOT_FOUND from FCM) mean the device is gone, so it is removed.
 * Any other failure is kept as that device's lastError.
 */
import { encryptPayload, b64urlDecode, vapidAuthorization } from './crypto';
import { FcmNotConfiguredError, sendFcmBatch, type FcmOutcome } from './fcm';
import {
  applyFcmOutcomes, applySendOutcomes, getVapid, listFcmTokens, listSubscriptions, pushDir,
  type FcmSendOutcome, type PushSubscriptionRecord, type SendOutcome,
} from './store';

export interface PushMessage {
  title: string;
  body: string;
  /** A path on this site, opened when the notification is tapped. */
  url?: string;
  tag?: string;
  urgency?: 'normal' | 'high';
}

export interface SendResult {
  sent: number;
  failed: number;
  removed: number;
}

export interface SendOptions {
  dir?: string;
  fetchImpl?: typeof fetch;
  /** Seconds the push service keeps the message while the phone is offline. */
  ttl?: number;
  /** Path to the FCM service-account key. Defaults to FCM_SERVICE_ACCOUNT_PATH. */
  fcmServiceAccountPath?: string;
}

const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_SECONDS = 86_400;

export const MAX_TITLE = 120;
export const MAX_BODY = 400;
export const MAX_URL = 300;
export const MAX_TAG = 64;

/** Check a send request body. Returns the clean message or a plain-English error. */
export function validateMessage(input: unknown): { ok: true; message: PushMessage } | { ok: false; error: string } {
  const m = input as Record<string, unknown> | null;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, error: 'A JSON body is required' };
  if (typeof m.title !== 'string' || m.title.length < 1 || m.title.length > MAX_TITLE) return { ok: false, error: `title must be text of 1 to ${MAX_TITLE} characters` };
  if (typeof m.body !== 'string' || m.body.length > MAX_BODY) return { ok: false, error: `body must be text of at most ${MAX_BODY} characters` };
  let url: string | undefined;
  if (m.url !== undefined) {
    if (typeof m.url !== 'string' || m.url.length > MAX_URL || !m.url.startsWith('/') || m.url.startsWith('//') || /[\\\u0000-\u001f]/.test(m.url)) {
      return { ok: false, error: `url must be a path on this site, starting with "/", at most ${MAX_URL} characters` };
    }
    url = m.url;
  }
  let tag: string | undefined;
  if (m.tag !== undefined) {
    if (typeof m.tag !== 'string' || m.tag.length > MAX_TAG) return { ok: false, error: `tag must be text of at most ${MAX_TAG} characters` };
    tag = m.tag;
  }
  let urgency: 'normal' | 'high' | undefined;
  if (m.urgency !== undefined) {
    if (m.urgency !== 'normal' && m.urgency !== 'high') return { ok: false, error: 'urgency must be "normal" or "high"' };
    urgency = m.urgency;
  }
  return { ok: true, message: { title: m.title, body: m.body, url, tag, urgency } };
}

async function sendOne(
  sub: PushSubscriptionRecord,
  plaintext: Buffer,
  urgency: 'normal' | 'high',
  ttl: number,
  vapid: Awaited<ReturnType<typeof getVapid>>,
  fetchImpl: typeof fetch,
): Promise<SendOutcome> {
  try {
    const uaPublic = b64urlDecode(sub.keys.p256dh);
    const auth = b64urlDecode(sub.keys.auth);
    if (!uaPublic || !auth) return { endpoint: sub.endpoint, result: 'failed', error: 'Stored keys are invalid' };
    const body = encryptPayload(plaintext, uaPublic, auth);
    const response = await fetchImpl(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: vapidAuthorization(sub.endpoint, vapid, vapid.subject),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
      },
      body: new Uint8Array(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (response.status === 404 || response.status === 410) return { endpoint: sub.endpoint, result: 'removed' };
    if (response.status >= 200 && response.status < 300) return { endpoint: sub.endpoint, result: 'sent' };
    return { endpoint: sub.endpoint, result: 'failed', error: `Push service answered ${response.status}` };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return { endpoint: sub.endpoint, result: 'failed', error: name === 'TimeoutError' || name === 'AbortError' ? 'Push service timed out' : 'Could not reach the push service' };
  }
}

async function sendToAndroidApps(message: PushMessage, dir: string, options: SendOptions): Promise<FcmSendOutcome[]> {
  const records = await listFcmTokens(dir);
  if (records.length === 0) return [];
  const tokens = records.map(r => r.token);
  let outcomes: Map<string, FcmOutcome>;
  try {
    outcomes = await sendFcmBatch(tokens, message, {
      fetchImpl: options.fetchImpl, ttl: options.ttl, serviceAccountPath: options.fcmServiceAccountPath,
    });
  } catch (error) {
    const reason = error instanceof FcmNotConfiguredError ? error.message : 'Could not sign in to Google for phone app push';
    return tokens.map(token => ({ token, result: 'failed' as const, error: reason }));
  }
  return tokens.map((token): FcmSendOutcome => {
    const outcome = outcomes.get(token);
    if (!outcome) return { token, result: 'failed', error: 'No answer from FCM' };
    return outcome.result === 'failed' ? { token, result: 'failed', error: outcome.error } : { token, result: outcome.result };
  });
}

async function sendToBrowsers(message: PushMessage, dir: string, options: SendOptions): Promise<SendOutcome[]> {
  const subs = await listSubscriptions(dir);
  if (subs.length === 0) return [];
  const vapid = await getVapid(dir);
  const plaintext = Buffer.from(JSON.stringify({
    title: message.title,
    body: message.body,
    url: message.url ?? '/',
    tag: message.tag ?? '',
  }));
  const urgency = message.urgency ?? 'normal';
  const ttl = options.ttl ?? DEFAULT_TTL_SECONDS;
  const fetchImpl = options.fetchImpl ?? fetch;
  return Promise.all(subs.map(sub => sendOne(sub, plaintext, urgency, ttl, vapid, fetchImpl)));
}

export async function sendToAll(message: PushMessage, options: SendOptions = {}): Promise<SendResult> {
  const dir = options.dir ?? pushDir();
  const [browser, android] = await Promise.all([sendToBrowsers(message, dir, options), sendToAndroidApps(message, dir, options)]);
  await applySendOutcomes(browser, dir);
  await applyFcmOutcomes(android, dir);
  const all = [...browser, ...android];
  return {
    sent: all.filter(o => o.result === 'sent').length,
    failed: all.filter(o => o.result === 'failed').length,
    removed: all.filter(o => o.result === 'removed').length,
  };
}
