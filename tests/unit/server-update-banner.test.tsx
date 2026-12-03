// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServerUpdateBanner } from '@/components/ServerUpdateBanner';

describe('ServerUpdateBanner update trigger ordering', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps the Updating view when an immediate GET returns stale idle while POST is still in flight', async () => {
    const staleIdleBody = {
      enabled: true,
      currentVersion: 'v0.1.3',
      latestVersion: 'v0.1.4',
      updateAvailable: true,
      canUpdate: true,
      status: { updater: 1, state: 'idle', at: '2026-12-03T09:00:00Z' },
    };

    let resolvePost!: (value: Response) => void;
    let getCount = 0;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/system/update') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolvePost = resolve;
        });
      }
      getCount += 1;
      return Promise.resolve(
        new Response(JSON.stringify(staleIdleBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(React.createElement(ServerUpdateBanner));
    });

    expect(container.textContent).toContain('OpenFlow v0.1.4 is available.');
    const button = container.querySelector('button');
    expect(button?.textContent).toBe('Update');
    expect(getCount).toBe(1);

    // Click Update while POST stays in flight; the [isRunning] effect fires a second GET returning stale idle.
    await act(async () => {
      button!.click();
    });

    expect(getCount).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('Updating to v0.1.4.');
    expect(container.querySelector('button')).toBeNull();

    // Resolving POST keeps the banner in Updating state.
    await act(async () => {
      resolvePost(
        new Response(JSON.stringify({ ok: true, requestedAt: new Date().toISOString() }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    expect(container.textContent).toContain('Updating to v0.1.4.');
    expect(container.querySelector('button')).toBeNull();
  });
});
