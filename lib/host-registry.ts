/** In-memory queue between DevFlow and agent-hostd (which dials out). Commands are ephemeral by design. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { readFileSync, promises as fsp } from 'fs';
import { DataPaths } from './data-paths';

export interface HostCommand { id: string; op: string; args: Record<string, unknown>; expiresAt?: number }
export interface HostResult { id: string; ok: boolean; result?: unknown; error?: string }
interface Host {
  id: string; lastSeen: number; version?: number; status?: unknown;
  queue: HostCommand[]; waiters: Array<() => void>;
  results: Map<string, { r?: HostResult; resolve?: (r: HostResult) => void }>;
}

const g = globalThis as unknown as { __hosts?: Map<string, Host> };
const hosts = (g.__hosts ??= new Map<string, Host>());
export const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_POLL_COMMANDS = 32;
const RESULT_TTL_MS = 10 * 60_000;

function pruneQueue(h: Host) {
  const now = Date.now();
  h.queue = h.queue.filter(cmd => cmd.expiresAt === undefined || cmd.expiresAt > now);
}

function host(id: string): Host {
  let h = hosts.get(id);
  if (!h) { h = { id, lastSeen: 0, queue: [], waiters: [], results: new Map() }; hosts.set(id, h); }
  return h;
}

export function listHosts() {
  return [...hosts.values()].map(h => ({
    id: h.id, lastSeen: h.lastSeen, online: Date.now() - h.lastSeen < 60_000,
    version: h.version, status: h.status, queued: h.queue.length,
  }));
}

export async function pollHost(id: string, status: unknown, version: number | undefined, waitSec: number) {
  const h = host(id);
  h.lastSeen = Date.now(); h.status = status; h.version = version;
  pruneQueue(h);
  if (!h.queue.length && waitSec > 0) {
    await new Promise<void>(res => {
      const t = setTimeout(() => { h.waiters = h.waiters.filter(w => w !== done); res(); }, Math.min(waitSec, 30) * 1000);
      const done = () => { clearTimeout(t); res(); };
      h.waiters.push(done);
    });
  }
  h.lastSeen = Date.now();
  pruneQueue(h);
  // Return to polling regularly: an entire stale backlog can otherwise keep the
  // synchronous daemon busy for minutes and strand bridge startup behind it.
  return h.queue.splice(0, MAX_POLL_COMMANDS);
}

export function enqueue(id: string, op: string, args: Record<string, unknown>, waitMs: number): Promise<HostResult | { id: string; queued: true }> {
  const h = host(id);
  const cmd: HostCommand = { id: randomUUID(), op, args, expiresAt: Date.now() + (waitMs > 0 ? waitMs : RESULT_TTL_MS) };
  const slot: { r?: HostResult; resolve?: (r: HostResult) => void } = {};
  h.results.set(cmd.id, slot);
  setTimeout(() => {
    h.results.delete(cmd.id);
    h.queue = h.queue.filter(c => c.id !== cmd.id);
  }, RESULT_TTL_MS).unref?.();
  h.queue.push(cmd);
  h.waiters.splice(0).forEach(w => w());
  if (waitMs <= 0) return Promise.resolve({ id: cmd.id, queued: true as const });
  return new Promise(res => {
    const t = setTimeout(() => {
      // Once the caller has timed out, never start its abandoned command later.
      // Already-dispatched commands carry the same deadline for hostd to check.
      h.queue = h.queue.filter(c => c.id !== cmd.id);
      slot.resolve = undefined;
      res({ id: cmd.id, queued: true as const });
    }, waitMs);
    slot.resolve = r => { clearTimeout(t); res(r); };
  });
}

/** Events a host pushes on its own (agent-hostd file watches), handed to whoever asked for the watch. */
type HostEventListener = (host: string, ev: Record<string, unknown>) => void;
const gl = globalThis as unknown as { __hostEventListeners?: Set<HostEventListener> };
const hostEventListeners = (gl.__hostEventListeners ??= new Set<HostEventListener>());
export function onHostEvent(fn: HostEventListener): () => void {
  hostEventListeners.add(fn);
  return () => { hostEventListeners.delete(fn); };
}
export function recordHostEvent(id: string, ev: Record<string, unknown>): number {
  for (const fn of [...hostEventListeners]) { try { fn(id, ev); } catch { /* one listener's failure never reaches the host or the others */ } }
  return hostEventListeners.size;
}

export function recordResult(id: string, r: HostResult) {
  const slot = host(id).results.get(r.id);
  if (!slot) return false;
  slot.r = r; slot.resolve?.(r);
  return true;
}

/** Each host id is bound to its own secret; only the SHA-256 is stored in .AppData/host-tokens.json. */
export function verifyHostToken(id: string, presented: string | null): boolean {
  if (!presented) return false;
  try {
    const map = JSON.parse(readFileSync(`${DataPaths.base}/host-tokens.json`, 'utf8')) as Record<string, string>;
    const want = map[id];
    if (!want) return false;
    const got = createHash('sha256').update(presented).digest('hex');
    return want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got));
  } catch { return false; }
}

/** Async version of verifyHostToken for hot /api/hosts/[id]/* route handlers. */
export async function verifyHostTokenAsync(id: string, presented: string | null): Promise<boolean> {
  if (!presented) return false;
  try {
    const map = JSON.parse(await fsp.readFile(`${DataPaths.base}/host-tokens.json`, 'utf8')) as Record<string, string>;
    const want = map[id];
    if (!want) return false;
    const got = createHash('sha256').update(presented).digest('hex');
    return want.length === got.length && timingSafeEqual(Buffer.from(want), Buffer.from(got));
  } catch { return false; }
}

export function getHostInfo(id: string) {
  const h = hosts.get(id);
  if (!h) return null;
  const st = (h.status ?? {}) as { sessions?: string[]; memMB?: { MemTotal?: number; MemAvailable?: number }; bootId?: string | null; tmuxStart?: number | null };
  return {
    id, lastSeen: h.lastSeen, fresh: Date.now() - h.lastSeen < 45_000, sessions: st.sessions ?? [], memMB: st.memMB ?? {},
    bootId: st.bootId ?? undefined, tmuxStart: typeof st.tmuxStart === 'number' ? st.tmuxStart : undefined,
  };
}

export function hostIds(): string[] { return [...hosts.keys()]; }

export interface HostOpGrant {
  token: string;
  hostId: string;
  op: string;
  session?: string;
  expiresAt: number;
}

interface StoredHostOpGrant {
  hostId: string;
  op: string;
  session?: string;
  expiresAt: number;
}

const SESSION_BOUND_OPS = new Set(['inject', 'send-keys', 'kill', 'interrupt', 'capture', 'has', 'spawn']);
const gOp = globalThis as unknown as { __hostOpTokens?: Map<string, StoredHostOpGrant> };
const hostOpTokens = (gOp.__hostOpTokens ??= new Map<string, StoredHostOpGrant>());

function pruneOpTokens(now = Date.now()) {
  for (const [hash, grant] of hostOpTokens) {
    if (grant.expiresAt <= now) hostOpTokens.delete(hash);
  }
}

/** Issue a single-use, short-lived per-op host token bound to one host, op, and (for session ops) session. */
export function issueHostOpToken(input: {
  hostId: string;
  op: string;
  session?: string;
  ttlMs?: number;
}): HostOpGrant {
  const now = Date.now();
  pruneOpTokens(now);
  const token = randomBytes(32).toString('hex');
  const hash = createHash('sha256').update(token).digest('hex');
  const ttlMs = Math.min(Math.max(input.ttlMs ?? 30_000, 1_000), 120_000);
  const expiresAt = now + ttlMs;
  const session = typeof input.session === 'string' && input.session.trim() ? input.session.trim() : undefined;
  hostOpTokens.set(hash, { hostId: input.hostId, op: input.op, session, expiresAt });
  return { token, hostId: input.hostId, op: input.op, session, expiresAt };
}

/**
 * Consume a single-use per-op host token. Refuses missing, expired, replayed, wrong-host,
 * wrong-op, or wrong-session tokens (and for session-bound ops, refuses any grant without a bound session).
 */
export function consumeHostOpToken(
  presented: string | null,
  expected: { hostId: string; op: string; session?: string },
): boolean {
  if (!presented || presented.length < 32 || presented.length > 256) return false;
  const now = Date.now();
  pruneOpTokens(now);
  const hash = createHash('sha256').update(presented).digest('hex');
  const grant = hostOpTokens.get(hash);
  if (!grant) return false;
  if (grant.expiresAt <= now) {
    hostOpTokens.delete(hash);
    return false;
  }
  if (grant.hostId !== expected.hostId || grant.op !== expected.op) return false;
  const reqSession = typeof expected.session === 'string' && expected.session.trim() ? expected.session.trim() : undefined;
  if (SESSION_BOUND_OPS.has(expected.op)) {
    if (!grant.session || !reqSession || grant.session !== reqSession) return false;
  } else if (grant.session && grant.session !== reqSession) {
    return false;
  }
  hostOpTokens.delete(hash);
  return true;
}
