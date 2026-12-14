export interface RosterLifecycleResponse {
  ok: boolean;
  status?: number;
  json(): Promise<{ success?: boolean; error?: string; [key: string]: unknown }>;
}

export type RosterLifecycleFetcher = (input: string, init: RequestInit) => Promise<RosterLifecycleResponse>;

export interface RosterRespawnParams {
  channelId: string;
  agentId: string;
  fresh?: boolean;
  rehydrate?: boolean;
}

export interface RosterKillParams {
  channelId: string;
  agentId: string;
}

async function readErrorMessage(res: RosterLifecycleResponse, fallback: string): Promise<{ ok: boolean; error?: string }> {
  let payload: { success?: boolean; error?: string } = {};
  try {
    payload = await res.json();
  } catch {
    payload = {};
  }
  if (!res.ok || payload.success === false) {
    const message = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : fallback;
    return { ok: false, error: message };
  }
  return { ok: true };
}

export async function requestRosterRespawn(
  fetcher: RosterLifecycleFetcher,
  params: RosterRespawnParams,
  showError: (message: string) => void,
): Promise<{ ok: boolean; error?: string }> {
  const fallback = 'Failed to start or respawn agent';
  try {
    const res = await fetcher('/api/collab/pty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'roster_respawn',
        channelId: params.channelId,
        agentId: params.agentId,
        fresh: Boolean(params.fresh),
        ...(params.rehydrate ? { rehydrate: true } : {}),
      }),
    });
    const outcome = await readErrorMessage(res, fallback);
    if (!outcome.ok && outcome.error) showError(outcome.error);
    return outcome;
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : fallback;
    showError(message);
    return { ok: false, error: message };
  }
}

export async function requestRosterKill(
  fetcher: RosterLifecycleFetcher,
  params: RosterKillParams,
  showError: (message: string) => void,
): Promise<{ ok: boolean; error?: string }> {
  const fallback = 'Failed to stop agent';
  try {
    const res = await fetcher('/api/collab/pty', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'roster_kill',
        channelId: params.channelId,
        agentId: params.agentId,
      }),
    });
    const outcome = await readErrorMessage(res, fallback);
    if (!outcome.ok && outcome.error) showError(outcome.error);
    return outcome;
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : fallback;
    showError(message);
    return { ok: false, error: message };
  }
}
