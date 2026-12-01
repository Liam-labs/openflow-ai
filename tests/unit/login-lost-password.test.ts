// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LoginPage from '@/app/login/page';

vi.mock('next/navigation', () => { const params = new URLSearchParams(); return { useSearchParams: () => params }; });
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, json: async () => url === '/api/auth/setup'
    ? { commands: { setPassword: 'docker exec -it openflow scripts/devflow-password set', inFolder: false } }
    : { passwordSet: true, signedIn: false, onThisMachine: false } })));
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it('says how to set a new password where OpenFlow runs', async () => {
  await act(async () => root.render(createElement(LoginPage)));
  expect(host.querySelector('details summary')?.textContent).toBe('Lost your password?');
  expect(host.querySelector('details code')?.textContent).toBe('docker exec -it openflow scripts/devflow-password set');
});
