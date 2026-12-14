/**
 * Firebase Cloud Messaging (FCM) sender for the DevFlow Android app. HTTP v1 API, no extra dependency:
 * the service-account key signs a short JWT (RS256, node:crypto), Google trades it for an access token, and the
 * message goes to https://fcm.googleapis.com/v1/projects/<project>/messages:send.
 *
 * The key file is read by path from FCM_SERVICE_ACCOUNT_PATH (kept outside the repository, mode 600). Nothing in the key
 * is ever logged or returned. The access token is fetched when a send needs it and reused until it is about to expire:
 * there is no timer and no background refresh.
 *
 * A token FCM reports as UNREGISTERED or NOT_FOUND belongs to an uninstalled app, so the caller removes it.
 */
import crypto from 'node:crypto';

export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
export const FCM_DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';
/** The notification channel the Android app creates (see services/devflow-android). */
export const FCM_CHANNEL_ID = 'reminders';

/**
 * The key file lives outside the project and its path is only known at run time. Turbopack treats a static `fs` call with a
 * path it cannot see as a dependency on the whole directory tree (the build then ran out of memory, 30 Oct 2026), so the file
 * system module is fetched at run time instead. Same module, nothing for the build to trace.
 */
function readTextFile(file: string): Promise<string> {
  const nodeFs = process.getBuiltinModule('node:fs');
  return nodeFs.promises.readFile(file, 'utf8');
}

const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_LIFETIME_SECONDS = 3600;
/** Fetch a new access token when the cached one has less than this left. */
const TOKEN_SAFETY_SECONDS = 120;

export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export interface FcmMessage {
  title: string;
  body: string;
  /** A path on the DevFlow site, opened when the notification is tapped. */
  url?: string;
  tag?: string;
  urgency?: 'normal' | 'high';
}

export type FcmOutcome =
  | { result: 'sent' }
  | { result: 'removed' }
  | { result: 'failed'; error: string };

export interface FcmOptions {
  fetchImpl?: typeof fetch;
  /** Path to the service-account JSON. Defaults to FCM_SERVICE_ACCOUNT_PATH. */
  serviceAccountPath?: string;
  /** Seconds FCM keeps the message while the phone is offline. */
  ttl?: number;
  /** Test hook: the current time in ms. */
  now?: () => number;
}

export class FcmNotConfiguredError extends Error {
  constructor(message = 'Phone app push is not set up on the server') { super(message); this.name = 'FcmNotConfiguredError'; }
}

export function serviceAccountPath(options: FcmOptions = {}): string | null {
  return options.serviceAccountPath || process.env.FCM_SERVICE_ACCOUNT_PATH || null;
}

/** Read and check the service-account file. Throws FcmNotConfiguredError with a message that never contains key material. */
export async function loadServiceAccount(options: FcmOptions = {}): Promise<ServiceAccount> {
  const file = serviceAccountPath(options);
  if (!file) throw new FcmNotConfiguredError('FCM_SERVICE_ACCOUNT_PATH is not set');
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(await readTextFile(file)) as Record<string, unknown>;
  } catch {
    throw new FcmNotConfiguredError('The FCM service-account file could not be read');
  }
  const projectId = parsed.project_id;
  const clientEmail = parsed.client_email;
  const privateKey = parsed.private_key;
  if (typeof projectId !== 'string' || !/^[a-z][a-z0-9-]{4,29}$/.test(projectId)
    || typeof clientEmail !== 'string' || !clientEmail.includes('@')
    || typeof privateKey !== 'string' || !privateKey.includes('PRIVATE KEY')) {
    throw new FcmNotConfiguredError('The FCM service-account file is not a valid key');
  }
  const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://') ? parsed.token_uri : FCM_DEFAULT_TOKEN_URL;
  return { projectId, clientEmail, privateKey, tokenUri };
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** A signed OAuth assertion for the service account (RFC 7523). */
export function signAssertion(account: ServiceAccount, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: account.clientEmail,
    scope: FCM_SCOPE,
    aud: account.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + TOKEN_LIFETIME_SECONDS,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claims}`);
  return `${header}.${claims}.${b64url(signer.sign(account.privateKey))}`;
}

interface CachedToken { key: string; token: string; expiresAtMs: number }
let cached: CachedToken | null = null;

/** Forget the cached access token (tests). */
export function resetFcmAuthCache(): void { cached = null; }

async function getAccessToken(account: ServiceAccount, fetchImpl: typeof fetch, nowMs: number): Promise<string> {
  const key = `${account.clientEmail}|${account.projectId}`;
  if (cached && cached.key === key && cached.expiresAtMs - TOKEN_SAFETY_SECONDS * 1000 > nowMs) return cached.token;
  const assertion = signAssertion(account, Math.floor(nowMs / 1000));
  const response = await fetchImpl(account.tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Google sign-in answered ${response.status}`);
  const data = await response.json().catch(() => null) as { access_token?: unknown; expires_in?: unknown } | null;
  if (!data || typeof data.access_token !== 'string' || !data.access_token) throw new Error('Google sign-in gave no access token');
  const lifetime = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : TOKEN_LIFETIME_SECONDS;
  cached = { key, token: data.access_token, expiresAtMs: nowMs + lifetime * 1000 };
  return data.access_token;
}

/** The FCM v1 request body for one device. A `notification` message is shown by Android itself, even when the app is closed. */
export function buildFcmBody(token: string, message: FcmMessage, ttl: number): Record<string, unknown> {
  return {
    message: {
      token,
      notification: { title: message.title, body: message.body },
      data: { url: message.url ?? '/', tag: message.tag ?? '' },
      android: {
        priority: message.urgency === 'normal' ? 'NORMAL' : 'HIGH',
        ttl: `${ttl}s`,
        notification: {
          channel_id: FCM_CHANNEL_ID,
          ...(message.tag ? { tag: message.tag } : {}),
        },
      },
    },
  };
}

/** Does this FCM error reply mean the token is dead? Only UNREGISTERED and NOT_FOUND do. */
export function isDeadTokenReply(status: number, body: unknown): boolean {
  const error = (body as { error?: { status?: unknown; details?: unknown } } | null)?.error;
  if (!error) return false;
  if (error.status === 'NOT_FOUND') return true;
  if (Array.isArray(error.details)) {
    return error.details.some(d => (d as { errorCode?: unknown })?.errorCode === 'UNREGISTERED');
  }
  return status === 404 && error.status === undefined;
}

/**
 * Send one message to many tokens. Throws FcmNotConfiguredError when the key is missing or invalid, or an Error when Google
 * sign-in fails; the caller turns either into a per-device 'failed' outcome.
 */
export async function sendFcmBatch(tokens: string[], message: FcmMessage, options: FcmOptions = {}): Promise<Map<string, FcmOutcome>> {
  const outcomes = new Map<string, FcmOutcome>();
  if (tokens.length === 0) return outcomes;
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = (options.now ?? Date.now)();
  const account = await loadServiceAccount(options);
  const accessToken = await getAccessToken(account, fetchImpl, nowMs);
  const ttl = options.ttl ?? 86_400;
  const url = `https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`;

  await Promise.all(tokens.map(async token => {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildFcmBody(token, message, ttl)),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) { outcomes.set(token, { result: 'sent' }); return; }
      const body = await response.json().catch(() => null);
      if (response.status === 401) cached = null; // the access token was refused: fetch a new one on the next send
      if (isDeadTokenReply(response.status, body)) outcomes.set(token, { result: 'removed' });
      else outcomes.set(token, { result: 'failed', error: `FCM answered ${response.status}` });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      outcomes.set(token, { result: 'failed', error: name === 'TimeoutError' || name === 'AbortError' ? 'FCM timed out' : 'Could not reach FCM' });
    }
  }));
  return outcomes;
}
