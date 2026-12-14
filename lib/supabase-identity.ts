/**
 * Which Supabase stack really answers on a registered port, and whether the registry contradicts itself.
 *
 * Every local stack made by the Supabase CLI uses the same demo keys, so a key check or an HTTP answer cannot say WHICH stack
 * replied. Docker can: it knows which container publishes a port and the CLI labels each container with its project id.
 * The registry says where a local stack runs (`host`) and which project it is (`containerRef`, the CLI project id), and this
 * module compares that with what Docker on that machine reports. Pure functions: the callers read Docker.
 */

import type { SupabaseInstance, SupabaseStackHost } from './supabase-types';

/** One published port of a running container. */
export interface PublishedPort { host: number; container: number }

/** One running Supabase container, as `docker ps` lists it. */
export interface StackContainer {
  name: string;
  /** The Supabase CLI project id (label `com.supabase.cli.project`), or '' when the label is missing. */
  project: string;
  ports: PublishedPort[];
}

/** The command both machines run: one line per container, tab-separated. */
export const DOCKER_PS_ARGS = ['ps', '--filter', 'name=supabase_', '--format', '{{.Names}}\t{{.Labels}}\t{{.Ports}}'];

const PROJECT_LABEL = 'com.supabase.cli.project=';
const PORT_RE = /(?:\d{1,3}(?:\.\d{1,3}){3}|\[[^\]]*\]|::):(\d+)->(\d+)\/tcp/g;

/** Parse the output of DOCKER_PS_ARGS. A line that does not parse is skipped, never guessed at. */
export function parseStackContainers(raw: string): StackContainer[] {
  const out: StackContainer[] = [];
  for (const line of (raw || '').split('\n')) {
    const cols = line.split('\t');
    if (cols.length < 3 || !cols[0].startsWith('supabase_')) continue;
    const label = cols[1].split(',').map(s => s.trim()).find(s => s.startsWith(PROJECT_LABEL));
    const ports: PublishedPort[] = [];
    for (const m of cols[2].matchAll(PORT_RE)) ports.push({ host: Number(m[1]), container: Number(m[2]) });
    out.push({ name: cols[0].trim(), project: label ? label.slice(PROJECT_LABEL.length) : '', ports });
  }
  return out;
}

/** The port the registry says is this stack's API (explicit port map first, else the port in the URL). */
export function registeredApiPort(instance: SupabaseInstance): number | null {
  if (instance.portMap?.api) return instance.portMap.api;
  try {
    const url = new URL(instance.connection.url);
    return url.port ? Number(url.port) : null;
  } catch {
    return null;
  }
}

/** The CLI project id the registry expects behind this entry. */
export function registeredProject(instance: SupabaseInstance): string | null {
  return instance.containerRef || instance.connection.projectId || null;
}

export type IdentityState = 'match' | 'mismatch' | 'not_running' | 'unknown' | 'not_applicable';
export interface IdentityResult { state: IdentityState; detail: string; holder?: string }

const KONG_API_PORT = 8000;
const DB_PORT = 5432;

/** Does the container that publishes the registered port belong to the registered project? */
export function checkLocalIdentity(instance: SupabaseInstance, containers: StackContainer[] | null): IdentityResult {
  if (instance.type !== 'local') return { state: 'not_applicable', detail: 'Hosted projects are checked by project id' };
  const where = instance.host ?? 'unassigned machine';
  const expected = registeredProject(instance);
  const apiPort = registeredApiPort(instance);
  if (!instance.host) return { state: 'unknown', detail: 'The registry does not say which machine this stack runs on' };
  if (!expected || !apiPort) return { state: 'unknown', detail: 'The registry has no project id or no API port for this stack' };
  if (!containers) return { state: 'unknown', detail: `Docker on the ${where} could not be read` };

  const holder = containers.find(c => c.name.startsWith('supabase_kong_') && c.ports.some(p => p.host === apiPort && p.container === KONG_API_PORT));
  if (holder) {
    if (holder.project !== expected) {
      return { state: 'mismatch', holder: holder.project || holder.name, detail: `Port ${apiPort} on the ${where} is the "${holder.project || holder.name}" stack, not "${expected}"` };
    }
  } else {
    const elsewhere = containers.find(c => c.name.startsWith('supabase_kong_') && c.project === expected);
    if (elsewhere) {
      const there = elsewhere.ports.find(p => p.container === KONG_API_PORT)?.host;
      return { state: 'mismatch', holder: expected, detail: `"${expected}" is running on the ${where} but on port ${there ?? 'unknown'}, not the registered ${apiPort}` };
    }
    return { state: 'not_running', detail: `No "${expected}" stack is running on the ${where}` };
  }

  const dbPort = instance.portMap?.db;
  if (dbPort) {
    const dbHolder = containers.find(c => c.name.startsWith('supabase_db_') && c.ports.some(p => p.host === dbPort && p.container === DB_PORT));
    if (dbHolder && dbHolder.project !== expected) {
      return { state: 'mismatch', holder: dbHolder.project || dbHolder.name, detail: `Database port ${dbPort} on the ${where} is the "${dbHolder.project || dbHolder.name}" stack, not "${expected}"` };
    }
  }
  return { state: 'match', holder: expected, detail: `Port ${apiPort} on the ${where} is the "${expected}" stack` };
}

/** A hosted project is who it says it is when the Management API returns the registered project id. */
export function checkHostedIdentity(instance: SupabaseInstance, apiProjectId: string | null | undefined): IdentityResult {
  if (instance.type !== 'hosted') return { state: 'not_applicable', detail: 'Local stacks are checked through Docker' };
  const expected = instance.connection.projectId;
  if (!expected) return { state: 'unknown', detail: 'The registry has no project id for this hosted project' };
  if (!apiProjectId) return { state: 'unknown', detail: 'Supabase did not return a project id' };
  if (apiProjectId !== expected) return { state: 'mismatch', holder: apiProjectId, detail: `Supabase returned project "${apiProjectId}", not the registered "${expected}"` };
  return { state: 'match', holder: expected, detail: `Project ${expected} answered` };
}

export type ConflictKind = 'duplicate-port' | 'duplicate-project' | 'no-host' | 'env-name-as-project-id' | 'duplicate-hosted-project' | 'url-port-differs-from-port-map';
export interface RegistryConflict { kind: ConflictKind; instanceIds: string[]; names: string[]; detail: string }

const ENV_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

function effectivePorts(i: SupabaseInstance): Array<{ role: 'api' | 'db' | 'studio'; port: number }> {
  const out: Array<{ role: 'api' | 'db' | 'studio'; port: number }> = [];
  const api = registeredApiPort(i);
  if (api) out.push({ role: 'api', port: api });
  if (i.portMap?.db) out.push({ role: 'db', port: i.portMap.db });
  if (i.portMap?.studio) out.push({ role: 'studio', port: i.portMap.studio });
  return out;
}

/** Everything in the registry that contradicts itself. Machine-less entries all count as one group, because nothing says they differ. */
export function findRegistryConflicts(instances: SupabaseInstance[]): RegistryConflict[] {
  const found: RegistryConflict[] = [];
  const locals = instances.filter(i => i.type === 'local');
  const groupOf = (i: SupabaseInstance): SupabaseStackHost | 'unassigned' => i.host ?? 'unassigned';

  for (const i of locals) {
    if (!i.host) found.push({ kind: 'no-host', instanceIds: [i.id], names: [i.name], detail: `"${i.name}" does not say which machine its stack runs on` });
    const project = i.connection.projectId;
    if (project && ENV_NAME_RE.test(project)) found.push({ kind: 'env-name-as-project-id', instanceIds: [i.id], names: [i.name], detail: `"${i.name}" has the environment variable name ${project} as its project id` });
    const api = i.portMap?.api;
    try {
      const urlPort = i.connection.url ? Number(new URL(i.connection.url).port) : 0;
      if (api && urlPort && urlPort !== api) found.push({ kind: 'url-port-differs-from-port-map', instanceIds: [i.id], names: [i.name], detail: `"${i.name}" has URL port ${urlPort} but port map API ${api}` });
    } catch { /* an unparseable URL is rejected elsewhere */ }
  }

  const byPort = new Map<string, SupabaseInstance[]>();
  const byProject = new Map<string, SupabaseInstance[]>();
  for (const i of locals) {
    for (const { role, port } of effectivePorts(i)) {
      const key = `${groupOf(i)}|${role}|${port}`;
      byPort.set(key, [...(byPort.get(key) ?? []), i]);
    }
    const ref = i.containerRef;
    if (ref) {
      const key = `${groupOf(i)}|${ref}`;
      byProject.set(key, [...(byProject.get(key) ?? []), i]);
    }
  }
  for (const [key, list] of byPort) {
    if (list.length < 2) continue;
    const [group, role, port] = key.split('|');
    found.push({ kind: 'duplicate-port', instanceIds: list.map(i => i.id), names: list.map(i => i.name), detail: `${list.map(i => `"${i.name}"`).join(', ')} all use ${role} port ${port} (${group === 'unassigned' ? 'no machine named' : `on the ${group}`})` });
  }
  for (const [key, list] of byProject) {
    if (list.length < 2) continue;
    const [group, ref] = key.split('|');
    found.push({ kind: 'duplicate-project', instanceIds: list.map(i => i.id), names: list.map(i => i.name), detail: `${list.map(i => `"${i.name}"`).join(', ')} are all project "${ref}" (${group === 'unassigned' ? 'no machine named' : `on the ${group}`})` });
  }

  const hosted = new Map<string, SupabaseInstance[]>();
  for (const i of instances.filter(x => x.type === 'hosted' && x.connection.projectId)) {
    const id = i.connection.projectId as string;
    hosted.set(id, [...(hosted.get(id) ?? []), i]);
  }
  for (const [id, list] of hosted) {
    if (list.length > 1) found.push({ kind: 'duplicate-hosted-project', instanceIds: list.map(i => i.id), names: list.map(i => i.name), detail: `${list.map(i => `"${i.name}"`).join(', ')} are all hosted project ${id}` });
  }
  return found;
}

/** The conflicts that stop a save. The others are advice shown in the list. */
export const BLOCKING_CONFLICTS: ReadonlySet<ConflictKind> = new Set<ConflictKind>(['duplicate-port', 'duplicate-project', 'duplicate-hosted-project']);

/** Conflicts a change would CREATE: the ones that mention the changed entry and did not exist before. */
export function newConflictsFor(before: SupabaseInstance[], after: SupabaseInstance[], changedId: string): RegistryConflict[] {
  const had = new Set(findRegistryConflicts(before).filter(c => c.instanceIds.includes(changedId)).map(c => `${c.kind}|${c.detail}`));
  return findRegistryConflicts(after).filter(c => c.instanceIds.includes(changedId) && !had.has(`${c.kind}|${c.detail}`));
}
