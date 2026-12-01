/**
 * Server release check and container-to-host update request/status helpers (F22 / S3O-RNSFT-0026).
 *
 * The app only ever reads GitHub's /releases/latest redirect (cached 6 hours) to decide
 * whether to show the dashboard banner, reads update-status.json written by the host updater,
 * and writes update-request.json as a doorbell for the host's systemd path unit.
 */

import { promises as fs } from 'fs';
import crypto from 'crypto';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';

export const RELEASES_LATEST_URL = 'https://github.com/Liam-labs/openflow-ai/releases/latest';
export const UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export type UpdaterState = 'idle' | 'running' | 'updated' | 'rolled-back' | 'failed';

export interface UpdateStatus {
  updater: 1;
  state: UpdaterState;
  at: string;
  to?: string;
  reason?: string;
}

export interface UpdateCheckResponse {
  enabled: boolean;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  canUpdate: boolean;
  status: UpdateStatus | null;
}

const VALID_STATES = new Set<UpdaterState>(['idle', 'running', 'updated', 'rolled-back', 'failed']);
const LOCATION_RE = /^(?:https:\/\/github\.com)?\/Liam-labs\/openflow-ai\/releases\/tag\/(v\d+\.\d+\.\d+)$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function normalizeTag(version: string | null | undefined): string | null {
  const parts = parseSemver(version);
  return parts ? `v${parts[0]}.${parts[1]}.${parts[2]}` : null;
}

export function isNewerRelease(current: string | null | undefined, latest: string | null | undefined): boolean {
  const cur = parseSemver(current);
  const lat = parseSemver(latest);
  if (!cur || !lat) return false;
  for (let i = 0; i < 3; i += 1) {
    if (lat[i] !== cur[i]) return lat[i] > cur[i];
  }
  return false;
}

export function parseReleaseLocation(location: string | null | undefined): string | null {
  if (!location) return null;
  const match = LOCATION_RE.exec(location.trim());
  return match ? match[1] : null;
}

export function isUpdateCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OPENFLOW_UPDATE_CHECK === '0') return false;
  return env.DEVFLOW_SERVER_MODE === '1';
}

export function parseUpdateStatus(raw: unknown): UpdateStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.updater !== 1) return null;
  if (typeof obj.state !== 'string' || !VALID_STATES.has(obj.state as UpdaterState)) return null;
  if (typeof obj.at !== 'string' || !obj.at) return null;
  const result: UpdateStatus = {
    updater: 1,
    state: obj.state as UpdaterState,
    at: obj.at,
  };
  if (typeof obj.to === 'string' && obj.to) result.to = obj.to.slice(0, 64);
  if (typeof obj.reason === 'string' && obj.reason) result.reason = obj.reason.slice(0, 400);
  return result;
}

let cachedRunningVersion: string | null | undefined;

export async function getRunningVersion(cwd: string = process.cwd()): Promise<string | null> {
  if (cwd === process.cwd() && cachedRunningVersion !== undefined) return cachedRunningVersion;
  try {
    const pkgPath = path.join(/*turbopackIgnore: true*/ cwd, 'package.json');
    const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as { version?: unknown };
    const tag = typeof pkg.version === 'string' ? normalizeTag(pkg.version) : null;
    if (cwd === process.cwd()) cachedRunningVersion = tag;
    return tag;
  } catch {
    return null;
  }
}

interface ReleaseCacheEntry {
  latest: string | null;
  fetchedAt: number;
}

let releaseCache: ReleaseCacheEntry | null = null;

export function resetReleaseCache(): void {
  releaseCache = null;
}

export async function fetchLatestRelease(
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<string | null> {
  const ts = now();
  if (releaseCache && ts - releaseCache.fetchedAt < UPDATE_CACHE_TTL_MS) {
    return releaseCache.latest;
  }
  try {
    const res = await fetcher(RELEASES_LATEST_URL, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'openflow-update-check/1' },
    });
    const tag = parseReleaseLocation(res.headers.get('location'));
    releaseCache = { latest: tag, fetchedAt: ts };
    return tag;
  } catch {
    return releaseCache?.latest ?? null;
  }
}

export async function readUpdateStatus(appDataDir: string = DataPaths.appData): Promise<UpdateStatus | null> {
  try {
    const filePath = path.join(/*turbopackIgnore: true*/ appDataDir, 'update-status.json');
    const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return parseUpdateStatus(raw);
  } catch {
    return null;
  }
}

export async function writeUpdateRequest(
  appDataDir: string = DataPaths.appData,
  now: () => Date = () => new Date(),
): Promise<{ requestedAt: string }> {
  const requestedAt = now().toISOString();
  await fs.mkdir(appDataDir, { recursive: true });
  const target = path.join(/*turbopackIgnore: true*/ appDataDir, 'update-request.json');
  const tmp = path.join(/*turbopackIgnore: true*/ appDataDir, `update-request.json.${crypto.randomBytes(6).toString('hex')}.tmp`);
  await fs.writeFile(tmp, `${JSON.stringify({ requestedAt }, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
  await fs.rename(tmp, target);
  return { requestedAt };
}

export async function getUpdateCheckState(options?: {
  env?: NodeJS.ProcessEnv;
  appDataDir?: string;
  cwd?: string;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<UpdateCheckResponse> {
  const env = options?.env ?? process.env;
  const appDataDir = options?.appDataDir ?? DataPaths.appData;
  const currentVersion = await getRunningVersion(options?.cwd);
  if (!isUpdateCheckEnabled(env)) {
    return {
      enabled: false,
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      canUpdate: false,
      status: null,
    };
  }
  const [latestVersion, status] = await Promise.all([
    fetchLatestRelease(options?.fetcher, options?.now),
    readUpdateStatus(appDataDir),
  ]);
  const updateAvailable = isNewerRelease(currentVersion, latestVersion);
  return {
    enabled: true,
    currentVersion,
    latestVersion,
    updateAvailable,
    canUpdate: status !== null,
    status,
  };
}
