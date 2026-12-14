// The 'DevFlow operatives (DevOps)' group in the projects pane (task D10).
// The list comes from D9's read-only route: GET /api/operatives -> { success, group, operatives: [...] }.
// Each one: { name, channelId, channel, program, host, state, runtime } (no roster id: the pane finds it in the channel roster by name).
// State words seen: working, idle, stopped, plus the roster words (running, hibernating, starting...). The older shape { agents: [{ id, ... }] } is still read.
export type OperativeState = 'ready' | 'working' | 'asleep' | 'starting' | 'offline';
export interface Operative { id: string; name: string; role: string; program: string; channelId: string; channelName: string; state: OperativeState; onServer: boolean }

export const OPERATIVE_STATE_TEXT: Record<OperativeState, string> = { ready: 'Ready', working: 'Working', asleep: 'Asleep', starting: 'Starting', offline: 'Offline' };

export function operativeState(raw: { state?: unknown; status?: unknown }): OperativeState {
  const s = String(raw.state ?? raw.status ?? '').toLowerCase();
  if (s === 'ready' || s === 'idle' || s === 'running' || s === 'online') return 'ready';
  if (s === 'working' || s === 'busy' || s === 'thinking') return 'working';
  if (s === 'asleep' || s === 'hibernating') return 'asleep';
  if (s === 'starting' || s === 'restarting' || s === 'shutting-down') return 'starting';
  return 'offline';
}

export function readOperatives(body: unknown): Operative[] | null {
  const b = body as { operatives?: unknown; agents?: unknown } | null;
  const list = Array.isArray(b?.operatives) ? b!.operatives : b?.agents;
  if (!Array.isArray(list)) return null;
  const seen = new Set<string>();
  const out: Operative[] = [];
  for (const a of list as Array<Record<string, unknown>>) {
    if (!a || typeof a.name !== 'string' || typeof a.channelId !== 'string') continue;
    const key = `${a.channelId}:${a.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const channelName = typeof a.channel === 'string' ? a.channel : typeof a.channelName === 'string' ? a.channelName : '';
    out.push({ id: typeof a.id === 'string' ? a.id : '', name: a.name, role: typeof a.role === 'string' ? a.role : '', program: typeof a.program === 'string' ? a.program : '', channelId: a.channelId, channelName, state: operativeState(a), onServer: a.host === 'server' || a.runLocation === 'server' });
  }
  return out;
}

/** null = this DevFlow has no such route yet (the group stays hidden). */
export async function fetchOperatives(): Promise<Operative[] | null> {
  try {
    const res = await fetch('/api/operatives', { credentials: 'same-origin', cache: 'no-store' });
    if (!(res.headers.get('content-type') || '').includes('json') || !res.ok) return null;
    return readOperatives(await res.json());
  } catch {
    return null;
  }
}
