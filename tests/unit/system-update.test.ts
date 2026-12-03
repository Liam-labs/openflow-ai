import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchLatestRelease,
  getUpdateCheckState,
  isNewerRelease,
  isUpdateCheckEnabled,
  parseReleaseLocation,
  parseUpdateStatus,
  resetReleaseCache,
  UPDATE_CACHE_TTL_MS,
  writeUpdateRequest,
} from '@/lib/system/update-check';
import { deriveBannerView, shouldClearTriggering } from '@/components/ServerUpdateBanner';

describe('server in-app update check (F22)', () => {
  afterEach(() => {
    resetReleaseCache();
  });

  it('compares three-part release numbers accurately', () => {
    expect(isNewerRelease('v0.1.3', 'v0.1.4')).toBe(true);
    expect(isNewerRelease('0.1.3', 'v0.2.0')).toBe(true);
    expect(isNewerRelease('0.1.9', 'v0.1.10')).toBe(true);
    expect(isNewerRelease('v0.1.3', 'v0.1.3')).toBe(false);
    expect(isNewerRelease('v0.1.4', 'v0.1.3')).toBe(false);
    expect(isNewerRelease('v0.1.3', 'v0.1.4-rc1')).toBe(false);
    expect(isNewerRelease(null, 'v0.1.4')).toBe(false);
  });

  it('accepts only release tag redirects for Liam-labs/openflow-ai', () => {
    expect(parseReleaseLocation('https://github.com/Liam-labs/openflow-ai/releases/tag/v0.1.4')).toBe('v0.1.4');
    expect(parseReleaseLocation('/Liam-labs/openflow-ai/releases/tag/v1.2.3')).toBe('v1.2.3');
    expect(parseReleaseLocation('https://github.com/other/openflow-ai/releases/tag/v0.1.4')).toBeNull();
    expect(parseReleaseLocation('https://github.com/Liam-labs/openflow-ai/releases/tag/v0.1.4-beta.1')).toBeNull();
    expect(parseReleaseLocation(null)).toBeNull();
  });

  it('caches GitHub redirect answer for 6 hours', async () => {
    let clock = 1_000_000;
    const fetcher = vi.fn(async () => ({
      headers: new Headers({ location: 'https://github.com/Liam-labs/openflow-ai/releases/tag/v0.1.4' }),
    })) as unknown as typeof fetch;

    expect(await fetchLatestRelease(fetcher, () => clock)).toBe('v0.1.4');
    expect(await fetchLatestRelease(fetcher, () => clock + UPDATE_CACHE_TTL_MS - 1000)).toBe('v0.1.4');
    expect(fetcher).toHaveBeenCalledTimes(1);

    clock += UPDATE_CACHE_TTL_MS + 1;
    expect(await fetchLatestRelease(fetcher, () => clock)).toBe('v0.1.4');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('respects OPENFLOW_UPDATE_CHECK=0 and DEVFLOW_SERVER_MODE without contacting GitHub', async () => {
    const fetcher = vi.fn();
    expect(isUpdateCheckEnabled({ DEVFLOW_SERVER_MODE: '1' })).toBe(true);
    expect(isUpdateCheckEnabled({ DEVFLOW_SERVER_MODE: '1', OPENFLOW_UPDATE_CHECK: '0' })).toBe(false);
    expect(isUpdateCheckEnabled({ DEVFLOW_SERVER_MODE: '0' })).toBe(false);

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'of-update-off-'));
    try {
      const state = await getUpdateCheckState({
        env: { DEVFLOW_SERVER_MODE: '1', OPENFLOW_UPDATE_CHECK: '0' },
        appDataDir: tmp,
        fetcher: fetcher as unknown as typeof fetch,
      });
      expect(state.enabled).toBe(false);
      expect(state.updateAvailable).toBe(false);
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('handles missing or malformed update-status.json safely and writes update-request.json atomically', async () => {
    expect(parseUpdateStatus(null)).toBeNull();
    expect(parseUpdateStatus({ updater: 2, state: 'idle', at: '2026-12-01T00:00:00Z' })).toBeNull();
    expect(parseUpdateStatus({ updater: 1, state: 'bogus', at: '2026-12-01T00:00:00Z' })).toBeNull();
    expect(parseUpdateStatus({ updater: 1, state: 'idle', at: '2026-12-01T00:00:00Z' })).toEqual({
      updater: 1,
      state: 'idle',
      at: '2026-12-01T00:00:00Z',
    });

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'of-update-status-'));
    try {
      await fs.writeFile(path.join(tmp, 'update-status.json'), '{not-json');
      const fetcher = vi.fn(async () => ({
        headers: new Headers({ location: 'https://github.com/Liam-labs/openflow-ai/releases/tag/v9.9.9' }),
      })) as unknown as typeof fetch;
      const state = await getUpdateCheckState({
        env: { DEVFLOW_SERVER_MODE: '1' },
        appDataDir: tmp,
        fetcher,
      });
      expect(state.updateAvailable).toBe(true);
      expect(state.canUpdate).toBe(false);
      expect(state.status).toBeNull();

      const req = await writeUpdateRequest(tmp);
      const written = JSON.parse(await fs.readFile(path.join(tmp, 'update-request.json'), 'utf8'));
      expect(written.requestedAt).toBe(req.requestedAt);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('derives all dashboard banner views accurately', () => {
    const base = {
      enabled: true,
      currentVersion: 'v0.1.3',
      latestVersion: 'v0.1.4',
      updateAvailable: true,
      canUpdate: true,
      status: { updater: 1 as const, state: 'idle' as const, at: '2026-12-01T00:00:00Z' },
    };
    expect(deriveBannerView({ ...base, enabled: false }, false, null)).toEqual({ kind: 'hidden' });
    expect(deriveBannerView(base, false, null)).toEqual({ kind: 'available', version: 'v0.1.4', canUpdate: true });
    expect(deriveBannerView({ ...base, canUpdate: false, status: null }, false, null)).toEqual({
      kind: 'available',
      version: 'v0.1.4',
      canUpdate: false,
    });
    expect(deriveBannerView(base, true, null)).toEqual({ kind: 'running', version: 'v0.1.4' });
    expect(deriveBannerView({ ...base, status: { updater: 1, state: 'running', at: 't1', to: 'v0.1.4' } }, false, null)).toEqual({
      kind: 'running',
      version: 'v0.1.4',
    });
    const rb = { ...base, status: { updater: 1 as const, state: 'rolled-back' as const, at: 't2', to: 'v0.1.4' } };
    expect(deriveBannerView(rb, false, null)).toEqual({ kind: 'rolled-back', version: 'v0.1.4', at: 't2' });
    expect(deriveBannerView(rb, false, 't2')).toEqual({ kind: 'available', version: 'v0.1.4', canUpdate: true });
    const failed = {
      ...base,
      status: { updater: 1 as const, state: 'failed' as const, at: 't3', to: 'v0.1.4', reason: 'Download failed' },
    };
    expect(deriveBannerView(failed, false, null)).toEqual({
      kind: 'failed',
      version: 'v0.1.4',
      at: 't3',
      reason: 'Download failed',
      canUpdate: true,
    });
    expect(deriveBannerView(failed, false, 't3')).toEqual({ kind: 'available', version: 'v0.1.4', canUpdate: true });
    expect(deriveBannerView({ ...base, updateAvailable: false, latestVersion: 'v0.1.3' }, false, null)).toEqual({ kind: 'hidden' });

    // An in-flight POST before requestedAt is recorded must not clear triggering on a stale status.
    expect(shouldClearTriggering({ updater: 1, state: 'idle', at: '2026-12-01T09:00:00Z' }, null)).toBe(false);
    // Stale idle status older than requestedAt must not clear the running view.
    expect(shouldClearTriggering({ updater: 1, state: 'idle', at: '2026-12-01T09:00:00Z' }, '2026-12-01T09:00:05Z')).toBe(false);
    expect(shouldClearTriggering({ updater: 1, state: 'running', at: '2026-12-01T09:00:06Z' }, '2026-12-01T09:00:05Z')).toBe(false);
    expect(shouldClearTriggering({ updater: 1, state: 'failed', at: '2026-12-01T09:00:07Z' }, '2026-12-01T09:00:05Z')).toBe(true);
    // The updater writes whole seconds. A result in the same second as the press must clear the view.
    expect(shouldClearTriggering({ updater: 1, state: 'rolled-back', at: '2026-12-01T09:00:05Z' }, '2026-12-01T09:00:05.400Z')).toBe(true);
    expect(shouldClearTriggering({ updater: 1, state: 'idle', at: '2026-12-01T09:00:04Z' }, '2026-12-01T09:00:05.400Z')).toBe(false);
  });
});
