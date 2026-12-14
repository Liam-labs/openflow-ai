/**
 * The status check for one registered Supabase instance. "Online" now means two things at once: the registered project is the one
 * that owns the registered port or project id (lib/supabase-identity.ts), AND it answers. An answer alone proves nothing, because
 * every local stack made by the CLI accepts the same demo keys.
 */
import { checkHostedIdentity, checkLocalIdentity, type IdentityResult, type StackContainer } from './supabase-identity';
import type { SupabaseInstance, SupabaseInstanceStatus, SupabaseStackHost } from './supabase-types';

export interface CheckDeps {
  readStacks: (where: SupabaseStackHost) => Promise<StackContainer[] | null>;
  testConnection: (url: string, key: string) => Promise<{ ok: boolean; error?: string }>;
  testHosted: (projectRef: string, token: string) => Promise<{ ok: boolean; status: string; projectId?: string; error?: string }>;
  env: Record<string, string | undefined>;
}

export interface CheckResult {
  status: SupabaseInstanceStatus;
  detail: string;
  identity: IdentityResult;
  /** Present when the stack answered at its registered address. */
  reachable?: boolean;
}

export async function checkInstance(instance: SupabaseInstance, deps: CheckDeps): Promise<CheckResult> {
  if (instance.type === 'hosted') {
    const token = deps.env.SUPABASE_ACCESS_TOKEN;
    const ref = instance.connection.projectId;
    if (!token || !ref) {
      const identity: IdentityResult = { state: 'unknown', detail: !ref ? 'The registry has no project id for this hosted project' : 'No Supabase access token on this server, so the project cannot be verified' };
      return { status: 'unknown', detail: identity.detail, identity };
    }
    const r = await deps.testHosted(ref, token);
    const identity = r.status === 'error' && !r.projectId ? { state: 'unknown' as const, detail: r.error ?? 'Supabase did not answer' } : checkHostedIdentity(instance, r.projectId);
    if (identity.state === 'mismatch') return { status: 'error', detail: identity.detail, identity };
    if (identity.state === 'unknown') return { status: 'error', detail: r.error ?? identity.detail, identity };
    if (r.ok) return { status: 'online', detail: identity.detail, identity, reachable: true };
    return { status: r.status === 'INACTIVE' ? 'offline' : 'error', detail: r.error ?? `Project status: ${r.status}`, identity, reachable: false };
  }

  const stacks = instance.host ? await deps.readStacks(instance.host) : null;
  const identity = checkLocalIdentity(instance, stacks);
  if (identity.state === 'mismatch') return { status: 'error', detail: identity.detail, identity };
  if (identity.state === 'not_running') return { status: 'offline', detail: identity.detail, identity };
  if (identity.state !== 'match') return { status: 'unknown', detail: identity.detail, identity };

  const key = deps.env[instance.connection.serviceRoleKeyEnvVar];
  if (!key) return { status: 'error', detail: `Env var ${instance.connection.serviceRoleKeyEnvVar} is not set on this server`, identity };
  const r = await deps.testConnection(instance.connection.url, key);
  if (r.ok) return { status: 'online', detail: identity.detail, identity, reachable: true };
  // Docker on the desktop has just shown this exact project running on the registered port. The server cannot reach most desktop ports
  // (only the forwarded ones), so a missing answer from here does not mean the stack is down.
  if (instance.host === 'desktop') return { status: 'online', detail: `${identity.detail}. The server cannot reach that port, which is normal for the desktop`, identity, reachable: false };
  return { status: 'error', detail: `${identity.detail}, but ${instance.connection.url} did not answer from the server`, identity, reachable: false };
}
