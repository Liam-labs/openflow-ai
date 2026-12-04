/**
 * The Claude session id of a seat, read from its own folder (hibernation H0, 9 Nov 2026).
 *
 * The SessionStart hook (scripts/hooks/session-scratch-init.sh) writes `<agent folder>/.session-scratch/session-id` on every
 * boot, on whichever machine the seat runs. The folder is shared, so DevFlow can read it from the server. DevFlow's own
 * capture (captureClaudeSessionId) lists the transcript folder on the machine DevFlow runs on, so it never sees a seat that
 * runs on the desktop. That is why almost no roster entry has a session id.
 */
import { promises as fs } from 'fs';
import path from 'path';
import type { StreamFs } from '@/lib/agent-stream-fs';

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id the seat's last boot recorded, or null when the file is missing or not a session id. */
export async function readSeatSessionId(agentDir: string | undefined): Promise<string | null> {
  if (!agentDir) return null;
  try {
    const text = (await fs.readFile(path.join(/*turbopackIgnore: true*/ agentDir, '.session-scratch', 'session-id'), 'utf8')).trim();
    return SESSION_ID.test(text) ? text.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * The same file, read through the machine that holds the seat's files (lib/agent-stream-source.ts). A seat that runs on the desktop keeps its
 * folder there, so the server's own disk has no such file and `readSeatSessionId` finds nothing (the "no conversation id" of Costa Vida, Flooring
 * and others, 11 Nov 2026). Null when the file is missing, unreadable or not a session id.
 */
export async function readSeatSessionIdVia(fsx: Pick<StreamFs, 'readRange'>, agentDir: string | undefined): Promise<string | null> {
  if (!agentDir) return null;
  try {
    const got = await fsx.readRange(path.posix.join(/*turbopackIgnore: true*/ agentDir, '.session-scratch', 'session-id'), 0, 200);
    const text = got?.data.toString('utf8').trim() ?? '';
    return SESSION_ID.test(text) ? text.toLowerCase() : null;
  } catch {
    return null;
  }
}
