/**
 * Roster change audit (the main project task 29434a5e, 23 Oct 2026): who changed where an agent runs, and when.
 *
 * The roster field `runLocation` decides which machine starts the agent ('server' = the laptop, unset = the desktop). Until now a
 * change left no record: an agent ran on the laptop for 21 hours and nobody could say who had set it. Every change of that field now
 * appends one JSON line to .AppData/roster-changes.jsonl and writes the same facts to the server log. The caller identity is what
 * the request carried: the API token's name and participant id for /api/agent, 'ui' for the dashboard (which has no sign-in
 * identity beyond its owner). Nothing secret is recorded.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { withFileLock } from '@/lib/data-io';
import { logEvent } from '@/lib/log-writer';

export type RunLocationValue = 'server' | 'desktop';

export interface RunLocationChange {
  channelId: string;
  channelName: string;
  agentId: string;
  agentName: string;
  /** What the roster held before and after, normalised: 'server' = the laptop, 'desktop' = unset. */
  from: RunLocationValue;
  to: RunLocationValue;
  /** Token name or participant id of the caller, when the request carried one. */
  by?: string;
  /** The door the change came in by: 'agent-api' or 'ui'. */
  via?: string;
  /** 'update' (the usual) or 'add' (an agent created with the laptop chosen). */
  event?: 'update' | 'add';
}

export interface RosterAuditEntry extends RunLocationChange {
  t: string;
  field: 'runLocation';
  by: string;
  via: string;
  event: 'update' | 'add';
}

/** The audit file, resolved when used so a test can point DataPaths elsewhere. */
export function rosterAuditPath(): string {
  return path.join(/*turbopackIgnore: true*/ DataPaths.appData, 'roster-changes.jsonl');
}

export function normalizeRunLocation(value: unknown): RunLocationValue {
  return value === 'server' ? 'server' : 'desktop';
}

/** How a request names its caller: the API token's name and the participant id it carried, whichever it has. */
export function callerLabel(name?: string, participantId?: string): string | undefined {
  const parts = [name?.trim(), participantId?.trim() ? `(${participantId.trim()})` : ''].filter(Boolean);
  return parts.length ? parts.join(' ') : undefined;
}

/** One line per change: {t, channelId, channelName, agentId, agentName, field:'runLocation', from, to, by, via, event}. Never throws. */
export async function recordRunLocationChange(change: RunLocationChange, now: string = new Date().toISOString()): Promise<RosterAuditEntry | null> {
  const via = (change.via || 'ui').slice(0, 40);
  const entry: RosterAuditEntry = {
    t: now,
    channelId: change.channelId,
    channelName: change.channelName,
    agentId: change.agentId,
    agentName: change.agentName,
    field: 'runLocation',
    from: change.from,
    to: change.to,
    by: (change.by || (via === 'ui' ? 'dashboard (no sign-in identity)' : 'unknown')).slice(0, 120),
    via,
    event: change.event ?? 'update',
  };
  const file = rosterAuditPath();
  try {
    await withFileLock(file, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, JSON.stringify(entry) + '\n', 'utf-8');
    });
  } catch (error) {
    console.error('[RosterAudit] could not write', file, error instanceof Error ? error.message : error);
  }
  const line = `${entry.agentName} in ${entry.channelName}: run location ${entry.from} -> ${entry.to} (by ${entry.by}, via ${entry.via})`;
  console.info(`[RosterAudit] ${line}`);
  try {
    await logEvent('agent', 'info', `Run location changed: ${line}`, { ...entry, event: 'run-location-change', change: entry.event });
  } catch { /* the audit file is the record; a log failure must not fail the roster update */ }
  return entry;
}
