/**
 * The real side of the operatives list (task D9): read the source and the roster, answer the route, and keep this host's copy of the list current.
 * The host copy (~/.local/share/devflow/operatives.json) is what the tray and `devflow-agentctl` read on this machine when DevFlow is down. It is rewritten
 * when a roster that the list names changes (the `collab:roster` event, lib/collab-channel-store.ts), and once at start-up. Nothing polls. The PC's copy is
 * written by scripts/operatives-sync.py on the PC from the same route.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { appPath } from '@/lib/app-paths';
import { eventBus } from '@/lib/event-bus';
import { copyDoc, parseSource, resolveOperatives, touchesOperatives, type OperativesDoc } from '@/lib/operatives';
import type { CollabChannelsData } from '@/lib/types';

export const HOST_COPY = () => path.join(/*turbopackIgnore: true*/ os.homedir(), '.local', 'share', 'devflow', 'operatives.json');
const SOURCE = () => appPath('data', 'scaffolding', 'operatives.json');

export async function readSource() {
  return parseSource(await readJsonFile<unknown>(SOURCE(), {}));
}

export async function currentOperatives(): Promise<OperativesDoc> {
  const [source, data] = await Promise.all([readSource(), readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' })]);
  return resolveOperatives(source, data.channels ?? [], new Date().toISOString());
}

/** Write this host's copy when its content changed. Atomic (temp file then rename), mode 0600 in a 0700 folder. Returns whether it wrote. */
export async function writeHostCopy(doc?: OperativesDoc, target = HOST_COPY()): Promise<boolean> {
  const body = JSON.stringify(copyDoc(doc ?? await currentOperatives()), null, 1) + '\n';
  try { if (fs.readFileSync(/*turbopackIgnore: true*/ target, 'utf-8') === body) return false; } catch { /* no copy yet */ }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, target);
  return true;
}

let registered = false;
/** Idempotent. Writes the host copy now and again whenever a roster that the list names changes. */
export function registerOperativesSync(): void {
  if (registered) return;
  registered = true;
  void writeHostCopy().catch(err => console.warn('[operatives] host copy failed:', err instanceof Error ? err.message : err));
  eventBus.on('sse-event', (event: { type: string; data: unknown }) => {
    if (event.type !== 'collab:roster') return;
    const ids = (event.data as { channelIds?: string[] } | undefined)?.channelIds ?? [];
    void (async () => {
      if (!touchesOperatives(await readSource(), ids)) return;
      await writeHostCopy();
    })().catch(err => console.warn('[operatives] host copy failed:', err instanceof Error ? err.message : err));
  });
}
