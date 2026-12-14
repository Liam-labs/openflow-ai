/**
 * lib/test-approvals.ts — isolated persistence for `kind: 'test'` approvals (`6a93d8b5`).
 *
 * Stored in `.AppData/test-approvals.json`, completely separate from `native-approvals.json`,
 * the PC gate approval copy (`lib/approvals.ts`), and `ApprovalCore.KINDS`.
 * Items here always carry IDs matching `/^T[0-9A-Za-z_-]{1,63}$/` and `kind === 'test'`.
 */

import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { appPath } from '@/lib/app-paths';
import { readJsonFile, withFileLock, writeJsonFile } from '@/lib/data-io';
import { eventBus } from '@/lib/event-bus';

export const TEST_APPROVAL_ID = /^T[0-9A-Za-z_-]{1,63}$/;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_TTL_MS = 30 * 60 * 1000;

export interface TestApprovalRecord {
  id: string;
  kind: 'test';
  channelId: string;
  runId: string;
  title: string;
  body: string;
  who: string;
  status: 'pending' | 'approved' | 'denied';
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  decidedBy?: string;
}

interface TestApprovalsStore {
  items: Record<string, TestApprovalRecord>;
  lastUpdated: string;
}

const emptyStore = (): TestApprovalsStore => ({ items: {}, lastUpdated: '' });

function resolveAppDataDir(): string {
  const configured = process.env.DEVFLOW_APP_DATA_DIR?.trim();
  if (configured) {
    return path.isAbsolute(configured) ? configured : appPath(configured);
  }
  return appPath('.AppData');
}

export function getTestApprovalsPath(): string {
  return path.join(/*turbopackIgnore: true*/ resolveAppDataDir(), 'test-approvals.json');
}

function generateTestApprovalId(): string {
  return `T${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

export async function createTestApproval(input: {
  channelId: string;
  runId: string;
  title: string;
  body?: string;
  who?: string;
  ttlMs?: number;
}): Promise<TestApprovalRecord> {
  const storePath = getTestApprovalsPath();
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  const now = Date.now();
  const ttlMs = Math.min(Math.max(Number(input.ttlMs) || DEFAULT_TTL_MS, 5_000), MAX_TTL_MS);
  const record: TestApprovalRecord = {
    id: generateTestApprovalId(),
    kind: 'test',
    channelId: input.channelId,
    runId: input.runId,
    title: input.title.trim() || 'Test approval',
    body: (input.body ?? '').trim(),
    who: (input.who ?? 'Test harness').trim() || 'Test harness',
    status: 'pending',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };

  await withFileLock(storePath, async () => {
    const store = await readJsonFile<TestApprovalsStore>(storePath, emptyStore());
    store.items[record.id] = record;
    store.lastUpdated = new Date().toISOString();
    await writeJsonFile(storePath, store);
  });

  eventBus.emitEvent('approval:change', { id: record.id, status: 'pending' });
  return record;
}

export async function getTestApproval(id: string): Promise<TestApprovalRecord | null> {
  if (!TEST_APPROVAL_ID.test(id)) return null;
  const store = await readJsonFile<TestApprovalsStore>(getTestApprovalsPath(), emptyStore());
  return store.items?.[id] ?? null;
}

export async function listPendingTestApprovals(channelId?: string): Promise<TestApprovalRecord[]> {
  const store = await readJsonFile<TestApprovalsStore>(getTestApprovalsPath(), emptyStore());
  const now = Date.now();
  return Object.values(store.items ?? {}).filter(item => {
    if (!item || item.kind !== 'test' || item.status !== 'pending') return false;
    if (channelId && item.channelId !== channelId) return false;
    const exp = Date.parse(item.expiresAt);
    return Number.isFinite(exp) && exp > now;
  });
}

export async function decideTestApproval(
  id: string,
  decision: 'approved' | 'denied',
  by: string,
): Promise<{ ok: true; approval: TestApprovalRecord } | { ok: false; status: number; error: string }> {
  if (!TEST_APPROVAL_ID.test(id)) {
    return { ok: false, status: 400, error: 'That is not a test approval id.' };
  }
  const storePath = getTestApprovalsPath();
  await fs.mkdir(path.dirname(storePath), { recursive: true });

  const result = await withFileLock(storePath, async () => {
    const store = await readJsonFile<TestApprovalsStore>(storePath, emptyStore());
    const rec = store.items?.[id];
    if (!rec) return { ok: false as const, status: 404, error: 'Test approval request not found.' };
    if (rec.kind !== 'test') {
      return { ok: false as const, status: 403, error: 'Refused: approval record kind is not test.' };
    }
    const exp = Date.parse(rec.expiresAt);
    if (!Number.isFinite(exp) || exp <= Date.now()) {
      return { ok: false as const, status: 410, error: 'Test approval request expired.' };
    }
    if (rec.status !== 'pending') {
      return { ok: false as const, status: 409, error: `Test approval request already ${rec.status}.` };
    }
    rec.status = decision;
    rec.decidedAt = new Date().toISOString();
    rec.decidedBy = by;
    store.items[id] = rec;
    store.lastUpdated = new Date().toISOString();
    await writeJsonFile(storePath, store);
    return { ok: true as const, approval: rec };
  });

  if (result.ok) {
    eventBus.emitEvent('approval:change', { id, status: decision });
  }
  return result;
}

export async function removeTestApprovalsForChannel(channelId: string): Promise<void> {
  const storePath = getTestApprovalsPath();
  try {
    await fs.access(storePath);
  } catch {
    return;
  }
  await withFileLock(storePath, async () => {
    const store = await readJsonFile<TestApprovalsStore>(storePath, emptyStore());
    let changed = false;
    for (const [id, item] of Object.entries(store.items ?? {})) {
      if (item?.channelId === channelId) {
        delete store.items[id];
        changed = true;
      }
    }
    if (changed) {
      store.lastUpdated = new Date().toISOString();
      await writeJsonFile(storePath, store);
    }
  });
}

export function toUiTestApproval(rec: TestApprovalRecord) {
  return {
    id: rec.id,
    kind: 'test',
    title: rec.title,
    agent: rec.who,
    reason: rec.body || 'Synthetic test-channel approval item',
    urgent: false,
    sha256: null,
    program: null,
    hidden: 0,
    nonAscii: 0,
    createdAt: rec.createdAt,
    expiresAt: rec.expiresAt,
    phoneReady: false,
  };
}
