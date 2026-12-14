/**
 * Reads which Supabase containers run on each machine. The server asks its own Docker; the desktop is read through its helper
 * (agent-hostd, op "supabase-facts"), the same way the firewall and memory facts are read. Read-only: Docker is only listed.
 */
import { execFile } from 'child_process';
import { defaultHost, hostCall, hostState } from './host-executor';
import { DOCKER_PS_ARGS, parseStackContainers, type StackContainer } from './supabase-identity';
import type { SupabaseStackHost } from './supabase-types';

type Call = <T>(host: string, op: string, args: Record<string, unknown>, waitMs?: number) => Promise<T>;

/** The server's own containers, or null when Docker cannot be read. */
export function readServerStacks(run: (args: string[]) => Promise<string> = dockerPs): Promise<StackContainer[] | null> {
  return run(DOCKER_PS_ARGS).then(parseStackContainers, () => null);
}

function dockerPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('docker', args, { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/** The desktop's containers through its helper, or null when the helper is offline, old or silent. */
export async function readDesktopStacks(
  host: string | null = defaultHost(),
  call: Call = hostCall,
  state: (host: string | null) => 'online' | 'offline' | 'local' = hostState,
): Promise<StackContainer[] | null> {
  if (!host || state(host) === 'offline') return null;
  try {
    const raw = await call<{ ps?: unknown }>(host, 'supabase-facts', {}, 20_000);
    return typeof raw?.ps === 'string' ? parseStackContainers(raw.ps) : null;
  } catch {
    return null;
  }
}

/** Facts for one machine; `server` is this machine, `desktop` is the owner's PC. */
export function readStacks(where: SupabaseStackHost): Promise<StackContainer[] | null> {
  return where === 'server' ? readServerStacks() : readDesktopStacks();
}
