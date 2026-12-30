/** The page's own request code against the real route handlers, with pretend sign-in, data folder and model server. */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-auth', () => ({ requireAuthOrLocal: vi.fn(async () => null) }));
vi.mock('@/lib/api-tracking', () => ({ tracked: (_route: string, handler: unknown) => handler }));

import { POST as evaluate } from '@/app/api/local-router/evaluate/route';
import { POST as policy } from '@/app/api/local-router/policy/route';
import { GET as status } from '@/app/api/local-router/status/route';
import { evaluateJob, fetchStatus, savePolicy } from '@/components/local-router/api';
import { PRESETS, buildPreset } from '@/components/local-router/presets';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'openflow-local-router-ui-'));
  await fs.mkdir(path.join(root, '.AppData'));
  vi.spyOn(process, 'cwd').mockReturnValue(root);
  for (const name of ['LOCAL_ROUTER_PROFILES_PATH', 'LOCAL_ROUTER_HEALTH_URL', 'OLLAMA_HOST', 'OLLAMA_BASE_URL']) vi.stubEnv(name, '');
  vi.stubEnv('OPENAI_API_KEY', 'pretend');
  const routes: Record<string, (r: NextRequest) => Promise<Response>> = { status, evaluate, policy };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const route = routes[String(url).replace('/api/local-router/', '')];
    // Anything else is the router looking for a local model server: answer with an empty one.
    if (!route) return new Response(JSON.stringify({ models: [] }), { status: 200 });
    return route(new NextRequest(`http://localhost:3000${url}`, { method: init?.method, body: init?.body }));
  }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await fs.rm(root, { recursive: true, force: true });
});

it('the routes accept every request the page makes', async () => {
  const first = await fetchStatus();
  expect(first.catalog.models.length).toBeGreaterThan(0);

  const decisions = [];
  for (const preset of PRESETS) decisions.push((await evaluateJob(buildPreset(preset, first.catalog.models))).decision);
  expect(decisions).toEqual(['local', 'refuse', 'local', 'wait_local', 'hold_then_local', 'cloud', 'cloud']);

  // Save a receipt from the live state, then "Test again" from the stored copy.
  await evaluateJob({ job: PRESETS[0].job, record: true });
  const [stored] = (await fetchStatus()).recentReceipts;
  await expect(evaluateJob({ job: stored.job })).resolves.toHaveProperty('decision', stored.decision);

  const saved = await savePolicy({ mode: 'auto', allowCheckRatingLocal: false, allowNotTriedLocal: true });
  expect(saved).toMatchObject({ mode: 'auto', allowCheckRatingLocal: false, allowNotTriedLocal: true });
  expect((await fetchStatus()).policy).toEqual(saved);
});

it('a mistyped profile path reaches the page as a warning', async () => {
  vi.stubEnv('LOCAL_ROUTER_PROFILES_PATH', path.join(root, 'no-such-file.json'));
  const data = await fetchStatus();
  expect(data.warnings?.join(' ')).toContain('does not exist');
  expect(data.profileSource?.usingExamples).toBe(true);
});
