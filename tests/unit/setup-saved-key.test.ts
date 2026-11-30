// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { SavedKey } from '@/components/setup/SavedKey';

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = ''; });

async function render(saved: boolean, onRemoved = vi.fn()) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(SavedKey, { provider: 'anthropic', saved, onRemoved })));
  return { host, onRemoved };
}
const click = async (host: HTMLElement) => { await act(async () => { host.querySelector('button')!.click(); }); };

it('shows nothing when no key is saved', async () => {
  const { host } = await render(false);
  expect(host.textContent).toBe('');
});

it('removes the saved key, tells the form, and says to restart running agents', async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ success: true, removed: true }) }));
  vi.stubGlobal('fetch', fetchMock);
  const { host, onRemoved } = await render(true);
  expect(host.textContent).toContain('Leaving the field empty keeps it.');
  await click(host);
  expect(fetchMock).toHaveBeenCalledWith('/api/setup/saved-key?provider=anthropic', { method: 'DELETE' });
  expect(onRemoved).toHaveBeenCalledOnce();
  expect(host.textContent).toContain('Restart any agent that is already running.');
});

it('keeps the key and says so when removal fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({ success: false }) })));
  const { host, onRemoved } = await render(true);
  await click(host);
  expect(onRemoved).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Could not remove the key.');
});
