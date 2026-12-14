/**
 * What the crash detector may say after a pass (SG-1-PSS7M-0399).
 *
 * 7 Dec 2026: Riley (a Session Manager seat) was reported "stuck in starting state" at 14:40:14, two seconds after it joined, and
 * "session gone" at 15:53:39, while its wake was still in progress. The pass works on a snapshot. When a newer write has changed
 * an agent, commitMonitorChanges leaves that agent's status alone, yet the pass had already logged a critical crash, written a
 * crash report and recorded a drop. Those alarms now follow the saved status change, never the snapshot.
 */
import type { MonitorMergeReport } from './collab-roster-merge';

/** Ordinary seats must reach "running" within 30 s. A Session Manager wake measured 41 s on 7 Dec, and the manager reports a failed
 *  start itself (seat.ended), so a manager seat gets 120 s before the detector calls it stuck. */
export const STARTING_TIMEOUT_MS = 30_000;
export const MANAGER_STARTING_TIMEOUT_MS = 120_000;

export function startingTimeoutMs(agent: { runtime?: string }): number {
  return agent.runtime === 'manager' ? MANAGER_STARTING_TIMEOUT_MS : STARTING_TIMEOUT_MS;
}

/** Keep only the items whose agent's change was actually saved: an agent left for the next pass raises nothing. */
export function committedOnly<T extends { agentId: string; channelId: string }>(items: T[], report: Pick<MonitorMergeReport, 'skipped'> | null): T[] {
  if (!report || report.skipped.length === 0) return items;
  const skipped = new Set(report.skipped.map(s => `${s.channelId}\u0000${s.agentId}`));
  return items.filter(i => !skipped.has(`${i.channelId}\u0000${i.agentId}`));
}
