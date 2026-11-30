import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-auth', () => ({ requireAuthOrLocal: vi.fn(async () => null) }));
vi.mock('@/lib/host-executor', () => ({ defaultHost: () => 'elsewhere' })); // never touches this machine's tmux server

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'savedkey-'));
  vi.stubEnv('OPENFLOW_KEY_STORE', '');
  for (const name of ['ANTHROPIC_API_KEY', 'DEEPSEEK_API_KEY', 'DEVFLOW_CLAUDE_AUTH']) vi.stubEnv(name, '');
});
afterEach(async () => { vi.unstubAllEnvs(); vi.doUnmock('@/lib/secret-store'); await fs.rm(dir, { recursive: true, force: true }); });

async function load() {
  vi.resetModules();
  const actual = await vi.importActual<typeof import('@/lib/secret-store')>('@/lib/secret-store');
  const store = new actual.FileSecretStore(path.join(dir, 'secrets.json'), {});
  vi.doMock('@/lib/secret-store', () => ({ ...actual, resolveSecretStore: () => store }));
  const route = await import('@/app/api/setup/saved-key/route');
  const call = async (method: 'GET' | 'DELETE', query = '') => {
    const res = await route[method](new NextRequest(`http://127.0.0.1:3000/api/setup/saved-key${query}`, { method }));
    return { status: res.status, body: await res.json() };
  };
  return { store, call };
}

it('lists which keys are saved and never returns a value', async () => {
  const { store, call } = await load();
  store.set('ANTHROPIC_API_KEY', 'sk-ant-made-up-value');
  const { body } = await call('GET');
  expect(body.saved).toEqual({ anthropic: true, deepseek: false });
  expect(JSON.stringify(body)).not.toContain('made-up-value');
});

it('removing the Anthropic key also stops Claude agents asking for a key, and leaves other keys alone', async () => {
  const { store, call } = await load();
  store.set('ANTHROPIC_API_KEY', 'sk-ant-made-up-value');
  store.set('DEVFLOW_CLAUDE_AUTH', 'api-key');
  store.set('DEEPSEEK_API_KEY', 'sk-made-up-other');
  process.env.ANTHROPIC_API_KEY = 'sk-ant-made-up-value';
  process.env.DEVFLOW_CLAUDE_AUTH = 'api-key';
  expect((await call('DELETE', '?provider=anthropic')).body).toEqual({ success: true, removed: true });
  expect(store.names()).toEqual(['DEEPSEEK_API_KEY']);
  expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(process.env.DEVFLOW_CLAUDE_AUTH).toBeUndefined();
});

it.each(['?provider=openai', '?provider=constructor', '?provider=ANTHROPIC_API_KEY', ''])('refuses an unknown provider: "%s"', async (query) => {
  const { call } = await load();
  expect((await call('DELETE', query)).status).toBe(400);
});
