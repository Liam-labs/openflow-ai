/** OpenFlow stand-in for DevFlow's server-screen computer-use helper. */
import type { ComputerUseSession } from '@/lib/types';

export const SERVER_SCREEN_MODE = 'server-screen' as const;
export const SERVER_SCREEN_VIEWER_URL = '';
export const ACTIVE_SESSION_IDLE_MS = 30 * 60 * 1000;

export function isServerScreen(_s: { mode?: string }): boolean {
  return false;
}

function isFresh(s: ComputerUseSession, now: number): boolean {
  if (s.status !== 'active') return false;
  const last = Date.parse(s.lastActionAt || s.createdAt || '');
  return !Number.isFinite(last) || now - last < ACTIVE_SESSION_IDLE_MS;
}

export function countActivePcSessions(sessions: ComputerUseSession[], now = Date.now()): number {
  return sessions.filter((s) => !isServerScreen(s) && isFresh(s, now)).length;
}

export function summarizeServerScreen(_sessions: ComputerUseSession[], _now = Date.now()): null {
  return null;
}

export type TouchResult =
  | { ok: true; session: ComputerUseSession }
  | { ok: false; reason: 'not_found' | 'not_active' };

export async function beginServerScreenSession(_agent: unknown): Promise<ComputerUseSession> {
  throw Object.assign(new Error('Server screen is not enabled in OpenFlow.'), { statusCode: 501 });
}

export async function touchServerScreenSession(_sessionId: unknown, _command: unknown): Promise<TouchResult> {
  return { ok: false, reason: 'not_found' };
}

export async function endServerScreenSession(_sessionId: unknown): Promise<boolean> {
  return false;
}
