type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<{
  ok: boolean;
  json: () => Promise<unknown>;
}>;

export interface RosterCompactHooks {
  showSuccess: (message: string) => void;
  showError: (message: string) => void;
  /** Called only once the compaction is really started. */
  onStarted: () => void;
}

/**
 * The roster "Compact Context" click. The UI marks the compaction as started only when the server says it succeeded; for a native compaction (a manager-owned Codex seat)
 * the server must also say Codex accepted it (`nativeAccepted`), so an answer that merely looks successful is shown as a failure and nothing is marked as started.
 */
export async function requestRosterCompact(fetcher: Fetcher, channelId: string, agentId: string, agentName: string, hooks: RosterCompactHooks): Promise<boolean> {
  try {
    const response = await fetcher('/api/collab/pty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'roster_compact', channelId, agentId }),
    });
    const data = (await response.json().catch(() => ({}))) as { success?: unknown; error?: unknown; command?: unknown; native?: unknown; nativeAccepted?: unknown } | null;
    const ok = response.ok && data?.success === true;
    if (ok && data?.native === true) {
      if (data.nativeAccepted !== true) {
        hooks.showError(`Codex did not confirm that it accepted the compaction for ${agentName}`);
        return false;
      }
      hooks.showSuccess(`Native compaction started for ${agentName}`);
      hooks.onStarted();
      return true;
    }
    if (ok) {
      hooks.showSuccess(`${typeof data?.command === 'string' && data.command ? data.command : 'Compact'} sent to ${agentName}`);
      hooks.onStarted();
      return true;
    }
    hooks.showError(typeof data?.error === 'string' && data.error ? data.error : `Could not compact ${agentName}`);
    return false;
  } catch {
    hooks.showError('Network error: compact request failed');
    return false;
  }
}
