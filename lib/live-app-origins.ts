import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from './data-paths';
import { DEFAULT_LIVE_APP_ORIGINS, parseLocalLiveAppUrl } from './live-app-url';

export {
  DEFAULT_LIVE_APP_ORIGINS,
  MIN_LIVE_APP_PORT,
  MAX_LIVE_APP_PORT,
  MAX_LIVE_APP_URL_LENGTH,
  type ParsedLiveAppUrl,
  parseLocalLiveAppUrl,
  isLiveAppOriginAllowed,
} from './live-app-url';

export function liveAppOriginsPath(): string {
  return path.join(path.dirname(DataPaths.collabChannels), 'live-app-origins.json');
}

function envLiveAppOrigins(): string[] {
  const raw = process.env.DEVFLOW_LIVE_APP_ORIGINS ?? '';
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const p = parseLocalLiveAppUrl(part);
    if (p.ok) out.push(p.origin);
  }
  return out;
}

/** Read the merged runtime allow-list (defaults + env + `.AppData/live-app-origins.json`). */
export async function readLiveAppOrigins(filePath: string = liveAppOriginsPath()): Promise<string[]> {
  const set = new Set<string>([...DEFAULT_LIVE_APP_ORIGINS, ...envLiveAppOrigins()]);
  try {
    const raw = JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ filePath, 'utf-8')) as { origins?: unknown };
    if (Array.isArray(raw?.origins)) {
      for (const item of raw.origins) {
        const p = parseLocalLiveAppUrl(item);
        if (p.ok) set.add(p.origin);
      }
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[LiveAppOrigins] Failed reading allow-list:', e);
    }
  }
  return [...set].sort();
}

/** Validate a local loopback URL, append its origin to `.AppData/live-app-origins.json`, and return the updated list. */
export async function addLiveAppOrigin(
  rawUrl: string,
  filePath: string = liveAppOriginsPath(),
): Promise<{ url: string; origin: string; origins: string[] }> {
  const parsed = parseLocalLiveAppUrl(rawUrl);
  if (!parsed.ok) throw new Error(parsed.error);

  const existing = await readLiveAppOrigins(filePath);
  const next = new Set(existing);
  next.add(parsed.origin);
  const sorted = [...next].sort();

  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(/*turbopackIgnore: true*/ tmp, JSON.stringify({ origins: sorted, updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600, flag: 'wx' });
  await fs.rename(/*turbopackIgnore: true*/ tmp, filePath);

  return { url: parsed.url, origin: parsed.origin, origins: sorted };
}
