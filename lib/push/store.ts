/**
 * Web Push storage: the server's VAPID key pair and the list of subscribed devices.
 *
 * Files (mode 0600), under <app data dir>/push/:
 *   vapid.json          { publicKey, privateKey, subject, createdAt }
 *   subscriptions.json  { subscriptions: [{ id, endpoint, keys, label, createdAt, lastSentAt, lastError }],
 *                         fcmTokens: [{ id, token, label, createdAt, lastSentAt, lastError }] }
 *
 * `subscriptions` are browsers (Web Push). `fcmTokens` are phones running the DevFlow Android app (Firebase Cloud Messaging).
 *
 * Every function takes an optional `dir` so tests can point it at a temp folder.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { APP_DATA_DIR } from '@/lib/app-paths';
import { readJsonFile, withFileLock, writeJsonFile } from '@/lib/data-io';
import { b64urlDecode, generateVapidKeys, type VapidKeys } from './crypto';

export interface VapidRecord extends VapidKeys {
  subject: string;
  createdAt: string;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  label: string;
  createdAt: string;
  lastSentAt: string | null;
  lastError: string | null;
}

export interface DeviceSummary {
  id: string;
  /** 'web' for a browser, 'android' for the DevFlow Android app. */
  kind: 'web' | 'android';
  label: string;
  createdAt: string;
  lastSentAt: string | null;
  lastError: string | null;
}

/** A phone running the DevFlow Android app. The token comes from Firebase Cloud Messaging (FCM). */
export interface FcmTokenRecord {
  id: string;
  token: string;
  label: string;
  createdAt: string;
  lastSentAt: string | null;
  lastError: string | null;
}

interface SubscriptionsFile {
  subscriptions: PushSubscriptionRecord[];
  /** Added with the Android app. Files written before that have no such list. */
  fcmTokens?: FcmTokenRecord[];
}

export const MAX_SUBSCRIPTIONS = 25;
export const MAX_LABEL_LENGTH = 60;

/** The default folder for push data. */
export function pushDir(): string {
  return path.join(/*turbopackIgnore: true*/ APP_DATA_DIR, 'push');
}

function vapidPath(dir: string): string {
  return path.join(/*turbopackIgnore: true*/ dir, 'vapid.json');
}

function subscriptionsPath(dir: string): string {
  return path.join(/*turbopackIgnore: true*/ dir, 'subscriptions.json');
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

function vapidSubject(): string {
  return process.env.PUSH_VAPID_SUBJECT || 'https://localhost';
}

function isVapidRecord(value: unknown): value is VapidRecord {
  const v = value as Partial<VapidRecord> | null;
  return !!v && typeof v.publicKey === 'string' && typeof v.privateKey === 'string' && b64urlDecode(v.publicKey)?.length === 65;
}

/** The VAPID key pair. Generated on first use and kept. */
export async function getVapid(dir: string = pushDir()): Promise<VapidRecord> {
  const file = vapidPath(dir);
  return withFileLock(file, async () => {
    const existing = await readJsonFile<VapidRecord | null>(file, null);
    if (isVapidRecord(existing)) {
      // The subject can be changed through the environment without losing the keys.
      return { ...existing, subject: vapidSubject() };
    }
    await ensureDir(dir);
    const created: VapidRecord = { ...generateVapidKeys(), subject: vapidSubject(), createdAt: new Date().toISOString() };
    await writeJsonFile(file, created);
    return created;
  });
}

// --- Subscription validation ---------------------------------------------------------------------------------------

const EXACT_PUSH_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

/** The server POSTs to this URL, so only the known push services are allowed (blocks server-side request forgery). */
export function isAllowedPushEndpoint(endpoint: unknown): boolean {
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return false;
  let url: URL;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  return EXACT_PUSH_HOSTS.has(host) || PUSH_HOST_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length);
}

export type SubscriptionInput =
  | { ok: true; endpoint: string; keys: { p256dh: string; auth: string }; label: string }
  | { ok: false; error: string };

/** Check a browser subscription (PushSubscription.toJSON()) and an optional label. */
export function validateSubscriptionInput(subscription: unknown, label?: unknown): SubscriptionInput {
  const sub = subscription as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!sub || typeof sub !== 'object') return { ok: false, error: 'subscription is required' };
  if (!isAllowedPushEndpoint(sub.endpoint)) return { ok: false, error: 'That push address is not from a known push service' };
  const p256dh = typeof sub.keys?.p256dh === 'string' ? sub.keys.p256dh : '';
  const auth = typeof sub.keys?.auth === 'string' ? sub.keys.auth : '';
  const p256dhBytes = b64urlDecode(p256dh);
  if (!p256dhBytes || p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) return { ok: false, error: 'keys.p256dh must be a 65-byte P-256 key' };
  if (b64urlDecode(auth)?.length !== 16) return { ok: false, error: 'keys.auth must be 16 bytes' };
  if (label !== undefined && label !== null && (typeof label !== 'string' || label.length > MAX_LABEL_LENGTH)) {
    return { ok: false, error: `label must be text of at most ${MAX_LABEL_LENGTH} characters` };
  }
  return { ok: true, endpoint: sub.endpoint as string, keys: { p256dh, auth }, label: (typeof label === 'string' ? label.trim() : '') };
}

// --- Subscriptions -------------------------------------------------------------------------------------------------

async function readSubscriptions(dir: string): Promise<{ subscriptions: PushSubscriptionRecord[]; fcmTokens: FcmTokenRecord[] }> {
  const data = await readJsonFile<SubscriptionsFile>(subscriptionsPath(dir), { subscriptions: [] });
  return {
    subscriptions: Array.isArray(data?.subscriptions) ? data.subscriptions : [],
    fcmTokens: Array.isArray(data?.fcmTokens) ? data.fcmTokens : [],
  };
}

/** Run `mutate` on both lists under the lock and write them back. */
async function updateStore<T>(
  dir: string,
  mutate: (data: { subscriptions: PushSubscriptionRecord[]; fcmTokens: FcmTokenRecord[] }) => T,
): Promise<T> {
  const file = subscriptionsPath(dir);
  return withFileLock(file, async () => {
    const data = await readSubscriptions(dir);
    const result = mutate(data);
    await ensureDir(dir);
    await writeJsonFile(file, data);
    return result;
  });
}

/** Run `mutate` on the browser list under the lock and write it back. */
async function updateSubscriptions<T>(dir: string, mutate: (list: PushSubscriptionRecord[]) => T): Promise<T> {
  return updateStore(dir, data => mutate(data.subscriptions));
}

export class TooManyDevicesError extends Error {
  constructor() { super(`At most ${MAX_SUBSCRIPTIONS} devices can be signed up`); this.name = 'TooManyDevicesError'; }
}

/** Add a device, or refresh its keys and label when the same endpoint is already stored. Returns the device id. */
export async function upsertSubscription(
  input: { endpoint: string; keys: { p256dh: string; auth: string }; label?: string },
  dir: string = pushDir(),
): Promise<string> {
  return updateStore(dir, data => {
    const list = data.subscriptions;
    const existing = list.find(s => s.endpoint === input.endpoint);
    if (existing) {
      existing.keys = { p256dh: input.keys.p256dh, auth: input.keys.auth };
      if (input.label) existing.label = input.label;
      existing.lastError = null;
      return existing.id;
    }
    if (list.length + data.fcmTokens.length >= MAX_SUBSCRIPTIONS) throw new TooManyDevicesError();
    const record: PushSubscriptionRecord = {
      id: crypto.randomUUID(),
      endpoint: input.endpoint,
      keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
      label: input.label || 'Device',
      createdAt: new Date().toISOString(),
      lastSentAt: null,
      lastError: null,
    };
    list.push(record);
    return record.id;
  });
}

/** Remove a device by endpoint. Returns whether one was removed. */
export async function removeSubscription(endpoint: string, dir: string = pushDir()): Promise<boolean> {
  return updateSubscriptions(dir, list => {
    const index = list.findIndex(s => s.endpoint === endpoint);
    if (index === -1) return false;
    list.splice(index, 1);
    return true;
  });
}

/** All stored subscriptions, including keys. For sending only: never return these to a caller. */
export async function listSubscriptions(dir: string = pushDir()): Promise<PushSubscriptionRecord[]> {
  return (await readSubscriptions(dir)).subscriptions.map(s => ({ ...s, keys: { ...s.keys } }));
}

/** The safe view of the stored devices (no endpoint, no keys). */
export async function listDevices(dir: string = pushDir()): Promise<DeviceSummary[]> {
  const { subscriptions, fcmTokens } = await readSubscriptions(dir);
  return [
    ...subscriptions.map((s): DeviceSummary => ({
      id: s.id, kind: 'web', label: s.label, createdAt: s.createdAt, lastSentAt: s.lastSentAt ?? null, lastError: s.lastError ?? null,
    })),
    ...fcmTokens.map((t): DeviceSummary => ({
      id: t.id, kind: 'android', label: t.label, createdAt: t.createdAt, lastSentAt: t.lastSentAt ?? null, lastError: t.lastError ?? null,
    })),
  ];
}

// --- Android app (FCM) tokens --------------------------------------------------------------------------------------

/** An FCM registration token is a long string of letters, digits and a few separators. */
export function isValidFcmToken(token: unknown): token is string {
  return typeof token === 'string' && token.length >= 20 && token.length <= 4096 && /^[A-Za-z0-9_:.\-]+$/.test(token);
}

export type FcmTokenInput = { ok: true; token: string; label: string } | { ok: false; error: string };

/** Check the body of POST /api/push/fcm/subscribe. */
export function validateFcmTokenInput(token: unknown, label?: unknown): FcmTokenInput {
  if (!isValidFcmToken(token)) return { ok: false, error: 'token must be the FCM device token (20 to 4096 letters, digits, "-", "_", ":" or ".")' };
  if (label !== undefined && label !== null && (typeof label !== 'string' || label.length > MAX_LABEL_LENGTH)) {
    return { ok: false, error: `label must be text of at most ${MAX_LABEL_LENGTH} characters` };
  }
  return { ok: true, token, label: typeof label === 'string' ? label.trim() : '' };
}

/** Add an Android app device, or refresh its label when the same token is already stored. Returns the device id. */
export async function upsertFcmToken(input: { token: string; label?: string }, dir: string = pushDir()): Promise<string> {
  return updateStore(dir, data => {
    const existing = data.fcmTokens.find(t => t.token === input.token);
    if (existing) {
      if (input.label) existing.label = input.label;
      existing.lastError = null;
      return existing.id;
    }
    if (data.subscriptions.length + data.fcmTokens.length >= MAX_SUBSCRIPTIONS) throw new TooManyDevicesError();
    const record: FcmTokenRecord = {
      id: crypto.randomUUID(),
      token: input.token,
      label: input.label || 'Android app',
      createdAt: new Date().toISOString(),
      lastSentAt: null,
      lastError: null,
    };
    data.fcmTokens.push(record);
    return record.id;
  });
}

/** Remove an Android app device by token. Returns whether one was removed. */
export async function removeFcmToken(token: string, dir: string = pushDir()): Promise<boolean> {
  return updateStore(dir, data => {
    const index = data.fcmTokens.findIndex(t => t.token === token);
    if (index === -1) return false;
    data.fcmTokens.splice(index, 1);
    return true;
  });
}

/** All stored FCM tokens. For sending only: never return these to a caller. */
export async function listFcmTokens(dir: string = pushDir()): Promise<FcmTokenRecord[]> {
  return (await readSubscriptions(dir)).fcmTokens.map(t => ({ ...t }));
}

export interface FcmSendOutcome {
  token: string;
  result: 'sent' | 'removed' | 'failed';
  error?: string;
}

/** Record the result of an FCM send round: drop tokens FCM says are gone, stamp lastSentAt or lastError on the rest. */
export async function applyFcmOutcomes(outcomes: FcmSendOutcome[], dir: string = pushDir()): Promise<void> {
  if (outcomes.length === 0) return;
  const now = new Date().toISOString();
  await updateStore(dir, data => {
    for (const outcome of outcomes) {
      const index = data.fcmTokens.findIndex(t => t.token === outcome.token);
      if (index === -1) continue;
      if (outcome.result === 'removed') { data.fcmTokens.splice(index, 1); continue; }
      if (outcome.result === 'sent') { data.fcmTokens[index].lastSentAt = now; data.fcmTokens[index].lastError = null; }
      else data.fcmTokens[index].lastError = (outcome.error || 'Send failed').slice(0, 120);
    }
  });
}

export interface SendOutcome {
  endpoint: string;
  /** 'sent', 'removed' (push service said the device is gone) or 'failed'. */
  result: 'sent' | 'removed' | 'failed';
  error?: string;
}

/** Record the result of a send round: drop gone devices, stamp lastSentAt or lastError on the rest. */
export async function applySendOutcomes(outcomes: SendOutcome[], dir: string = pushDir()): Promise<void> {
  if (outcomes.length === 0) return;
  const now = new Date().toISOString();
  await updateSubscriptions(dir, list => {
    for (const outcome of outcomes) {
      const index = list.findIndex(s => s.endpoint === outcome.endpoint);
      if (index === -1) continue;
      if (outcome.result === 'removed') { list.splice(index, 1); continue; }
      if (outcome.result === 'sent') { list[index].lastSentAt = now; list[index].lastError = null; }
      else list[index].lastError = (outcome.error || 'Send failed').slice(0, 120);
    }
  });
}
