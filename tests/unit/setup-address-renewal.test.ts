import { describe, it, expect } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { readRenewal, renewalAlert, __test } from '@/lib/setup/address-renewal';
import { parseInstallAddressResult } from '@/lib/setup/install-address';

// The weekly renewal of the server's free web address must never fail silently.
describe('address renewal', () => {
  it('reads only a well-formed renewal record', () => {
    expect(readRenewal({ renewal: { at: '2026-12-07T03:00:00Z', ok: false, reason: 'HTTP 429' } })).toEqual({ at: '2026-12-07T03:00:00Z', ok: false, reason: 'HTTP 429' });
    expect(readRenewal({ renewal: { at: 'yesterday', ok: false } })).toBeNull();
    expect(readRenewal({})).toBeNull();
  });

  it('raises one alert for each failed renewal, and none for a success', () => {
    const failed = { at: '2026-12-07T03:00:00Z', ok: false, reason: 'HTTP 429' };
    const alert = renewalAlert(failed, [], 'https://calm-otter-4821.my.openflow-ai.com')!;
    expect(alert.severity).toBe('high');
    expect(alert.title).toBe('Your free web address could not be renewed');
    expect(alert.message).toContain('every 30 days');
    expect(alert.message).toContain('HTTP 429');
    expect(renewalAlert(failed, [alert], null)).toBeNull();
    expect(renewalAlert({ at: failed.at, ok: true }, [], null)).toBeNull();
  });

  it('writes the alert into the dashboard alerts file when the timer records a failure', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'renewal-'));
    try {
      await fs.writeFile(path.join(dir, 'install-address.json'), JSON.stringify({ url: 'https://x.my.openflow-ai.com', state: 'ready', source: 'managed', renewal: { at: '2026-12-07T03:00:00Z', ok: false } }));
      await __test.check(dir);
      await __test.check(dir);
      const store = JSON.parse(await fs.readFile(path.join(dir, 'alerts.json'), 'utf8'));
      expect(store.alerts).toHaveLength(1);
      expect(store.alerts[0].source).toBe('address-renewal');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('carries the renewal to the setup page address panel', () => {
    const parsed = parseInstallAddressResult({ serverMode: true, address: { url: 'https://x.my.openflow-ai.com', state: 'ready', source: 'managed', renewal: { at: '2026-12-07T03:00:00Z', ok: false, reason: 'down' } } });
    expect(parsed.address?.renewal).toEqual({ at: '2026-12-07T03:00:00Z', ok: false, reason: 'down' });
  });
});
