/**
 * Which runtime a NEW seat gets when the caller does not say (task fb3eeff8: every supported runtime — Claude, Codex, Grok, Antigravity and DeepSeek — starts on the
 * session manager by default). An explicit `runtime` in the request always wins, either way. A seat the manager cannot hold gets the wrapper as before.
 *
 * The one-setting rollback: `.AppData/runtime-defaults.json` `{ "newClaudeSeats": "wrapper" }` (read on every add, no restart), or the environment variable
 * DEVFLOW_NEW_SEAT_RUNTIME=wrapper when the file says nothing. Existing seats are never changed by this.
 */
import { promises as fs } from 'fs';
import { appPath } from '@/lib/app-paths';
import { defaultHost } from '@/lib/host-executor';

export type SeatRuntime = 'manager' | 'wrapper';
const SUPPORTED_AGENT_TYPES = new Set(['claude', 'codex', 'grok', 'antigravity', 'deepseek']);
const MANAGER_MODEL = /^(?:claude|sonnet|opus|haiku|fable|mythos|deepseek|codex|gpt-|grok|gemini|antigravity|o[134]-)/i;

export async function newSeatDefault(read: () => Promise<string> = () => fs.readFile(appPath('.AppData', 'runtime-defaults.json'), 'utf-8'), env: Record<string, string | undefined> = process.env): Promise<SeatRuntime> {
  try {
    const value = (JSON.parse(await read()) as { newClaudeSeats?: unknown }).newClaudeSeats;
    if (value === 'wrapper' || value === 'manager') return value;
  } catch { /* no file, or one that cannot be read: the environment, then the default */ }
  return env.DEVFLOW_NEW_SEAT_RUNTIME === 'wrapper' ? 'wrapper' : 'manager';
}

/**
 * Whether the session manager can hold a seat with these settings (Claude, Codex, Grok, Antigravity or DeepSeek).
 * Exclusions (kept on the wrapper/terminal on purpose):
 *  - `spawnMode === 'powershell'`: PowerShell launches a native Windows console host that the Linux/WSL session manager cannot hold.
 *  - `useCollabWrapper === false`: bare terminal mode explicitly opts out of both the wrapper and session manager management.
 *  - No reachable manager (`runLocation !== 'server' && !host`): server seats use the server manager, while desktop seats need a connected desktop host.
 *  - Unsupported harnesses or local/custom models (e.g. `ollama`, `claude-terminal`, `llama3`): no session manager adapter exists for them.
 */
export function managerCanHold(body: { agentType?: string | null; model?: string | null; spawnMode?: string | null; useCollabWrapper?: boolean | null; runLocation?: string | null }, host: string | null = defaultHost()): boolean {
  const rawType = typeof body.agentType === 'string' ? body.agentType.trim().toLowerCase() : null;
  const supported = rawType ? SUPPORTED_AGENT_TYPES.has(rawType) : (!body.model || MANAGER_MODEL.test(body.model));
  const bareClaudeOptOut = (!rawType || rawType === 'claude') && body.useCollabWrapper === false;
  if (!supported || body.spawnMode === 'powershell' || bareClaudeOptOut) return false;
  return body.runLocation === 'server' || !!host;      // the server's own manager, or the desktop's through the host service
}

export async function runtimeForNewSeat(body: { runtime?: string | null; agentType?: string | null; model?: string | null; spawnMode?: string | null; useCollabWrapper?: boolean | null; runLocation?: string | null }, deps: { default?: () => Promise<SeatRuntime>; host?: string | null } = {}): Promise<'manager' | undefined> {
  if (body.runtime === 'manager') return 'manager';
  if (body.runtime === 'wrapper') return undefined;
  if (!managerCanHold(body, deps.host === undefined ? defaultHost() : deps.host)) return undefined;
  return (await (deps.default ?? newSeatDefault)()) === 'manager' ? 'manager' : undefined;
}

/**
 * Automatic upgrade on spawn for legacy roster entries (`runtime` unset/null):
 * when the seat is eligible for the session manager and the global default is `manager`,
 * promote it to `runtime: 'manager'` before launch so old wrapper entries migrate automatically.
 */
export async function shouldAutoPromoteToManager(
  agent: { runtime?: string | null; agentType?: string | null; model?: string | null; spawnMode?: string | null; useCollabWrapper?: boolean | null; runLocation?: string | null },
  deps: { default?: () => Promise<SeatRuntime>; host?: string | null } = {},
): Promise<boolean> {
  if (agent.runtime === 'manager' || agent.runtime === 'wrapper') return false;
  if (!managerCanHold(agent, deps.host === undefined ? defaultHost() : deps.host)) return false;
  return (await (deps.default ?? newSeatDefault)()) === 'manager';
}
