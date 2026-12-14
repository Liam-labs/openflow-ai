/**
 * Stop sharing an agent's desktop folders when the agent is gone (task ce8df641, 15 Nov 2026).
 *
 * A server-run agent gets its working folder and memory folder shared by the desktop (hostd op `share-agent`). Nothing ever took them back, so every throwaway
 * agent and test channel left two shares behind. After weeks the share service held 348 sshfs mounts and 347 ssh children, grew past its 512 MB cap and
 * was OOM-killed in a loop, which stopped running seats. Removing an agent from a roster, or deleting its channel, now asks the desktop to stop sharing its
 * folders, one request for the whole list (the desktop writes its policy once and reloads once).
 *
 * Never for an archive (the channel can come back, and the share is granted again at the next start anyway) and never for a folder that another
 * agent of the same name still has in a roster.
 */
import { defaultHost, hostCall } from './host-executor';
import type { CollabChannel } from './types';

export interface RemovedAgent {
  name: string;
  workingDirectory?: string | null;
  effectiveWorkingDirectory?: string | null;
}
export interface ShareRelease { agent: string; cwd: string }

/** What to ask the desktop to stop sharing: each removed agent's folder, unless an agent of the same name and folder is still in some roster. */
export function sharesToRelease(removed: RemovedAgent[], remainingChannels: Pick<CollabChannel, 'roster'>[]): ShareRelease[] {
  const keep = new Set<string>();
  for (const c of remainingChannels) {
    for (const a of c.roster?.agents ?? []) {
      for (const directory of [a.workingDirectory, a.effectiveWorkingDirectory]) {
        if (a.name && directory) keep.add(`${a.name}\0${directory}`);
      }
    }
  }
  const out = new Map<string, ShareRelease>();
  for (const r of removed) {
    // Provisioned seats share their effective per-agent folder. The configured path may be the Team parent.
    const cwd = r.effectiveWorkingDirectory || r.workingDirectory;
    if (!r.name || !cwd || !cwd.startsWith('/') || cwd.includes('\0')) continue;
    const key = `${r.name}\0${cwd}`;
    if (!keep.has(key)) out.set(key, { agent: r.name, cwd });
  }
  return [...out.values()];
}

export interface ReleaseDeps {
  call: (items: ShareRelease[]) => Promise<unknown>;
  log: (line: string) => void;
}

const defaultDeps: ReleaseDeps = {
  call: async items => {
    const host = defaultHost();
    if (!host) return null;                                  // no desktop configured: nothing is shared by it
    return hostCall(host, 'unshare-agents', { agents: items }, 60_000);
  },
  log: line => console.log(`[agent-share-release] ${line}`),
};

/** Ask the desktop to stop sharing. Never throws and never waits for the caller's lock: a desktop that is off just means the shares stay until the next clean-up. */
export async function releaseAgentShares(items: ShareRelease[], deps: ReleaseDeps = defaultDeps): Promise<void> {
  if (items.length === 0) return;
  for (let i = 0; i < items.length; i += 100) {              // the desktop takes at most 100 at a time
    const batch = items.slice(i, i + 100);
    try {
      const answer = await deps.call(batch) as { removed?: unknown[] } | null;
      deps.log(`stopped sharing the folders of ${batch.map(b => b.agent).join(', ')} (${Array.isArray(answer?.removed) ? answer!.removed!.length : 0} shares removed)`);
    } catch (err) {
      deps.log(`could not ask the desktop to stop sharing ${batch.map(b => b.agent).join(', ')}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Fire and forget, for a handler that holds the channels lock. */
export function releaseAgentSharesLater(removed: RemovedAgent[], remainingChannels: Pick<CollabChannel, 'roster'>[], deps?: ReleaseDeps): void {
  void releaseAgentShares(sharesToRelease(removed, remainingChannels), deps).catch(() => undefined);
}
