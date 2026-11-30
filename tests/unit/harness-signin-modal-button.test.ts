// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { HarnessSignInModal } from '@/components/modals/HarnessSignInModal';

const credential = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/components/useHarnessAuth', () => ({
  useHarnessAuth: () => ({ credentials: [credential.current], available: true, loaded: true, refresh: async () => {} }),
}));
afterEach(() => { document.body.innerHTML = ''; });

async function buttons(signIn: unknown) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  credential.current = { id: 'claude@desktop', harness: 'claude', host: 'desktop', label: 'Claude', state: 'needs_login', detail: '', signIn, agents: [] };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(HarnessSignInModal, { credentialId: 'claude@desktop', onClose: () => {} })));
  const labels = Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
  await act(async () => root.unmount());
  return labels;
}

it('shows Sign in before a sign-in has started', async () => {
  expect(await buttons(null)).toContain('Sign in');
});

it.each(['starting', 'waiting', 'verifying'])('hides it while the sign-in is %s, so step 1 comes first', async (state) => {
  const labels = await buttons({ id: 's1', kind: 'paste-code', state, url: 'https://example.com/authorize' });
  expect(labels).not.toContain('Sign in');
  expect(labels).toContain('Cancel sign-in');
});

it('offers Try again after a sign-in failed', async () => {
  expect(await buttons({ id: 's1', kind: 'paste-code', state: 'failed' })).toContain('Try again');
});
