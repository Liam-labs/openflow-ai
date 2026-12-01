/**
 * The free web address is renewed weekly by a timer on the server (scripts/server-address.py --renew). The timer writes each
 * result into install-address.json in the app data folder. This module turns a failed renewal into a dashboard alert (the bell in
 * the header), so a failure is never silent. It reacts to the file changing (fs.watch), with one read at start. No polling.
 */
import { watch, type FSWatcher } from 'fs';
import { promises as fs } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { DataPaths } from '@/lib/data-paths';

export interface AddressRenewal { at: string; ok: boolean; reason?: string }

const ADDRESS_FILE = 'install-address.json';
const SOURCE = 'address-renewal';

/** The renewal record from the installer's file, or null when it has none or it is malformed. */
export function readRenewal(saved: unknown): AddressRenewal | null {
  const r = (saved as { renewal?: unknown } | null)?.renewal as Record<string, unknown> | undefined;
  if (!r || typeof r !== 'object' || typeof r.at !== 'string' || typeof r.ok !== 'boolean' || !/^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(r.at)) return null;
  return { at: r.at, ok: r.ok, ...(typeof r.reason === 'string' ? { reason: r.reason.slice(0, 300) } : {}) };
}

interface StoredAlert { id: string; title: string; severity: string; message?: string; source?: string; metadata?: Record<string, unknown>; createdAt: string }

/** The alert for one failed renewal, or null when this failure already has one. */
export function renewalAlert(renewal: AddressRenewal, existing: StoredAlert[], url: string | null, now = new Date()): StoredAlert | null {
  if (renewal.ok) return null;
  if (existing.some(a => a.source === SOURCE && a.metadata?.renewalAt === renewal.at)) return null;
  return {
    id: randomUUID(),
    title: 'Your free web address could not be renewed',
    severity: 'high',
    message: `${url ? `${url} ` : 'Your address '}must check in with the free-name service at least every 30 days, or it stops working. `
      + `The weekly renewal failed${renewal.reason ? `: ${renewal.reason}` : '.'} It tries again next week. `
      + 'To try now, run the same install command again on the server.',
    source: SOURCE,
    metadata: { renewalAt: renewal.at },
    createdAt: now.toISOString(),
  };
}

async function check(dir: string): Promise<void> {
  let saved: { url?: unknown } | null = null;
  try { saved = JSON.parse(await fs.readFile(path.join(dir, ADDRESS_FILE), 'utf8')); } catch { return; }
  const renewal = readRenewal(saved);
  if (!renewal || renewal.ok) return;
  const alertsFile = path.join(dir, 'alerts.json');
  let store: { alerts: StoredAlert[] } = { alerts: [] };
  try { store = JSON.parse(await fs.readFile(alertsFile, 'utf8')); } catch { /* no alerts yet */ }
  if (!Array.isArray(store.alerts)) store = { alerts: [] };
  const alert = renewalAlert(renewal, store.alerts, typeof saved?.url === 'string' && saved.url ? saved.url : null);
  if (!alert) return;
  store.alerts.unshift(alert);
  const tmp = `${alertsFile}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(store, null, 2), 'utf8');
  await fs.rename(tmp, alertsFile);
}

let watcher: FSWatcher | null = null;

/** Start once in server mode. Returns a stop function. */
export function startAddressRenewalWatch(dir: string = DataPaths.appData): () => void {
  if (watcher) return () => {};
  const run = () => { void check(dir).catch(err => console.error('[address-renewal]', err instanceof Error ? err.message : err)); };
  run();
  try {
    // The timer replaces the file (write then rename), so watch the folder for that name.
    watcher = watch(dir, (_event, name) => { if (name === ADDRESS_FILE) run(); });
  } catch (err) {
    console.error('[address-renewal] cannot watch', dir, err instanceof Error ? err.message : err);
  }
  return () => { watcher?.close(); watcher = null; };
}

export const __test = { check };
