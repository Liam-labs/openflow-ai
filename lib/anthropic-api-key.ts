/**
 * The Anthropic API key the owner saves in the Logins dialog, so Claude agents can bill the API instead of the Max plan.
 *
 * It lives in the secret store (lib/secret-store.ts) under ANTHROPIC_API_KEY, encrypted at rest (lib/secret-vault.ts). Nothing in this
 * file returns the key to a browser, a log or an error message: status() gives {configured, last4}, test() gives ok/failed.
 * readForSpawn() is the only way to get the clear key, and only the spawn code calls it.
 */
import { SecretStoreError, resolveSecretStore, type SecretStore } from './secret-store';
import { isAnthropicApiKeyShape } from './claude-spawn-env';
import { isEncryptedValue } from './secret-vault';
import fs from 'fs';

export const API_KEY_NAME = 'ANTHROPIC_API_KEY';
export const MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1';

export interface ApiKeyStatus {
  configured: boolean;
  /** Last four characters of the saved key, or '' when none is saved or it cannot be read. */
  last4: string;
  /** Where saving works: 'file' (this install's private store) or 'env' (read-only; keys come from the environment). */
  store: string;
  /** Encrypted at rest. false means a legacy plain-text copy exists in the store and is only replaced by saving the key again. */
  encrypted: boolean;
  /** The key is saved but cannot be decrypted right now (no or wrong encryption key). */
  locked: boolean;
  /** An old plain-text copy of ANTHROPIC_API_KEY is still in the secrets file. */
  legacyPlaintext: boolean;
  /** Where the encryption key comes from: 'env' (DEVFLOW_SECRETS_KEY), 'file' (key file), or null when none exists yet. */
  keySource: 'env' | 'file' | null;
}

export class ApiKeyError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'ApiKeyError';
  }
}

export type StoreFactory = () => SecretStore;
const defaultStore: StoreFactory = () => resolveSecretStore();

/** Never throws for "locked" or "missing": the dialog needs an answer either way. */
export function status(makeStore: StoreFactory = defaultStore, env: Record<string, string | undefined> = process.env): ApiKeyStatus {
  const out: ApiKeyStatus = { configured: false, last4: '', store: 'file', encrypted: false, locked: false, legacyPlaintext: false, keySource: keySource(env) };
  let store: SecretStore;
  try {
    store = makeStore();
  } catch {
    return out;
  }
  out.store = store.kind;
  try {
    if (!store.names().includes(API_KEY_NAME)) return out;
    out.configured = true;
    out.encrypted = store.isEncrypted?.(API_KEY_NAME) === true;
    out.legacyPlaintext = !out.encrypted && store.kind === 'file';
    const key = store.get(API_KEY_NAME);
    out.last4 = key ? key.slice(-4) : '';
  } catch {
    out.locked = true;
  }
  return out;
}

function keySource(env: Record<string, string | undefined>): 'env' | 'file' | null {
  if ((env.DEVFLOW_SECRETS_KEY || '').trim()) return 'env';
  const file = env.DEVFLOW_SECRETS_KEY_FILE || `${env.XDG_CONFIG_HOME || `${env.HOME || ''}/.config`}/devflow/secrets.key`;
  try {
    return fs.existsSync(/*turbopackIgnore: true*/ file) ? 'file' : null;
  } catch {
    return null;
  }
}

/** Save or replace. The value is checked for shape, then encrypted by the store; a plain-text entry that was there is overwritten by the encrypted one. */
export function save(rawKey: unknown, makeStore: StoreFactory = defaultStore): ApiKeyStatus {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!isAnthropicApiKeyShape(key)) throw new ApiKeyError('That does not look like an Anthropic API key. It starts with sk-ant- and has no spaces.', 'BAD_KEY');
  const store = makeStore();
  if (store.kind !== 'file') throw new ApiKeyError('This install keeps keys in the environment, so the key cannot be saved here.', 'READ_ONLY_STORE');
  try {
    store.set(API_KEY_NAME, key);
  } catch (error) {
    throw new ApiKeyError(error instanceof SecretStoreError ? error.message : 'The key could not be saved.', 'NOT_SAVED');
  }
  return status(() => store);
}

export function remove(makeStore: StoreFactory = defaultStore): ApiKeyStatus {
  const store = makeStore();
  if (store.kind !== 'file') throw new ApiKeyError('This install keeps keys in the environment, so there is nothing to remove here.', 'READ_ONLY_STORE');
  store.delete(API_KEY_NAME);
  return status(() => store);
}

/** The clear key for a spawn, or undefined when none is saved. Throws ApiKeyError when one is saved but cannot be read. */
export function readForSpawn(makeStore: StoreFactory = defaultStore): string | undefined {
  const store = makeStore();
  if (store.kind !== 'file') return undefined;
  try {
    const key = store.get(API_KEY_NAME);
    if (!key) return undefined;
    if (isEncryptedValue(key) || !isAnthropicApiKeyShape(key)) throw new ApiKeyError('The saved API key is not usable.', 'UNUSABLE');
    return key;
  } catch (error) {
    if (error instanceof ApiKeyError) throw error;
    throw new ApiKeyError(error instanceof SecretStoreError ? error.message : 'The saved API key cannot be read.', 'LOCKED');
  }
}

export interface TestResult {
  ok: boolean;
  /** Plain words for the dialog. Never holds the key. */
  message: string;
  httpStatus?: number;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean }>;

/** One read-only GET of the model list with the saved key. Reports ok or failed, nothing else about the answer. */
export async function test(makeStore: StoreFactory = defaultStore, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<TestResult> {
  let key: string | undefined;
  try {
    key = readForSpawn(makeStore);
  } catch (error) {
    return { ok: false, message: error instanceof ApiKeyError ? error.message : 'The saved key cannot be read.' };
  }
  if (!key) return { ok: false, message: 'No API key is saved.' };
  try {
    const response = await fetchImpl(MODELS_URL, {
      method: 'GET',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { ok: true, message: 'The key works.', httpStatus: response.status };
    if (response.status === 401 || response.status === 403) return { ok: false, message: 'Anthropic refused this key. Check it and save it again.', httpStatus: response.status };
    return { ok: false, message: `Anthropic answered with an error (HTTP ${response.status}). Try again later.`, httpStatus: response.status };
  } catch {
    return { ok: false, message: 'Could not reach Anthropic to test the key.' };
  }
}

// ── Can this key run Claude Code sessions? ────────────────────────────────────

/**
 * Found 1 Nov 2026: the saved key answers a plain API call and a headless `claude -p` call, but Anthropic refuses the same key with
 * HTTP 400 "Your credit balance is too low" when the request is labelled as an interactive Claude Code session (User-Agent
 * "claude-cli/x (external, cli)" or the claude-code beta). The org's $200 is PROMOTIONAL credit ("applies to Agent SDK, API, Batch API,
 * Playground, Managed Agents"); only purchased credit covers Claude Code. An agent moved onto such a key would answer every message with
 * "Credit balance too low". This probe asks the question before anyone is moved, with one 1-token Haiku call (a thousandth of a cent).
 * It sends the same labels Claude Code sends so the answer is the one Claude Code would get; it does not hide what it is.
 */
export const CLAUDE_CODE_PROBE_USER_AGENT = 'claude-cli/2.1.316 (external, cli)';
export type RouteLabel = 'interactive' | 'headless';
export const HEADLESS_PROBE_USER_AGENT = 'claude-cli/2.1.316 (external, sdk-cli)';
export const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const PROMO_CREDIT_NOTE = 'API promo credit does not cover Claude Code interactive sessions (it covers Agent SDK, API, Batch API and Playground). Purchased credit is needed for that.';

export type RouteKind = 'ok' | 'billing' | 'invalid-key' | 'unknown';
export interface RouteResult { ok: boolean; kind: RouteKind; message: string; httpStatus?: number; checkedAt: string }

type PostLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** Pure: turn an HTTP answer into a verdict. 'unknown' (rate limit, overload, network) never blocks anyone. */
export function classifyRouteAnswer(status: number, bodyText: string, now: Date = new Date()): RouteResult {
  const checkedAt = now.toISOString();
  const text = bodyText.toLowerCase();
  if (status >= 200 && status < 300) return { ok: true, kind: 'ok', message: 'Claude Code sessions can use this key.', httpStatus: status, checkedAt };
  if (status === 400 && text.includes('credit balance')) {
    return { ok: false, kind: 'billing', message: `Anthropic refuses Claude Code sessions on this key ("credit balance is too low"). ${PROMO_CREDIT_NOTE}`, httpStatus: status, checkedAt };
  }
  if (status === 401 || status === 403) return { ok: false, kind: 'invalid-key', message: 'Anthropic refused the key itself (invalid or revoked).', httpStatus: status, checkedAt };
  return { ok: true, kind: 'unknown', message: `Could not tell (HTTP ${status}); not blocking.`, httpStatus: status, checkedAt };
}

export async function probeClaudeCodeRoute(makeStore: StoreFactory = defaultStore, postImpl: PostLike = fetch as unknown as PostLike, now: () => Date = () => new Date(), label: RouteLabel = 'interactive'): Promise<RouteResult> {
  let key: string | undefined;
  try {
    key = readForSpawn(makeStore);
  } catch {
    return { ok: true, kind: 'unknown', message: 'The saved key cannot be read, so it was not checked.', checkedAt: now().toISOString() };
  }
  if (!key) return { ok: true, kind: 'unknown', message: 'No key is saved.', checkedAt: now().toISOString() };
  try {
    const response = await postImpl(MESSAGES_URL, {
      method: 'POST',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', 'user-agent': label === 'headless' ? HEADLESS_PROBE_USER_AGENT : CLAUDE_CODE_PROBE_USER_AGENT, 'x-app': 'cli', 'anthropic-beta': 'claude-code-20250219' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'ok' }] }),
      signal: AbortSignal.timeout(10_000),
    });
    return classifyRouteAnswer(response.status, await response.text().catch(() => ''), now());
  } catch {
    return { ok: true, kind: 'unknown', message: 'Could not reach Anthropic to check.', checkedAt: now().toISOString() };
  }
}

// One answer is reused for a while so a burst of limit reports asks Anthropic once. A refusal is remembered longer, and a failure seen on a
// real agent (markRouteFailed) is remembered as a refusal too. Memory only: a restart simply asks again.
const ROUTE_OK_TTL_MS = 10 * 60_000;
const ROUTE_REFUSED_TTL_MS = 60 * 60_000;
const routeState = globalThis as unknown as { __claudeCodeRoutes?: Partial<Record<RouteLabel, RouteResult>> };

export async function claudeCodeRoute(probe: (() => Promise<RouteResult>) | undefined = undefined, nowMs: number = Date.now(), label: RouteLabel = 'interactive'): Promise<RouteResult> {
  const cached = cachedRoute(label);
  if (cached) {
    const age = nowMs - Date.parse(cached.checkedAt);
    if (age < (cached.ok ? (cached.kind === 'unknown' ? 60_000 : ROUTE_OK_TTL_MS) : ROUTE_REFUSED_TTL_MS)) return cached;
  }
  const fresh = await (probe ? probe() : probeClaudeCodeRoute(undefined, undefined, undefined, label));
  (routeState.__claudeCodeRoutes ??= {})[label] = fresh;
  return fresh;
}

/** A real agent on the key just failed with a billing or key error: believe it for the next hour. */
export function markRouteFailed(kind: 'billing' | 'invalid-key', now: Date = new Date(), label: RouteLabel = 'interactive'): RouteResult {
  const result: RouteResult = kind === 'billing'
    ? { ok: false, kind, message: `An agent on the API key got "credit balance is too low". ${PROMO_CREDIT_NOTE}`, checkedAt: now.toISOString() }
    : { ok: false, kind, message: 'An agent on the API key was told the key is invalid.', checkedAt: now.toISOString() };
  (routeState.__claudeCodeRoutes ??= {})[label] = result;
  return result;
}

export function resetRouteCache(): void { delete routeState.__claudeCodeRoutes; }
export function cachedRoute(label: RouteLabel = 'interactive'): RouteResult | undefined { return routeState.__claudeCodeRoutes?.[label]; }
