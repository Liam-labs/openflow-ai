import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/api-auth', () => ({ requireAuthOrLocal: vi.fn() }));
vi.mock('@/lib/api-tracking', () => ({ tracked: (_route: string, handler: unknown) => handler }));

import { POST as evaluate } from '@/app/api/local-router/evaluate/route';
import { POST as savePolicyRoute } from '@/app/api/local-router/policy/route';
import { GET as status } from '@/app/api/local-router/status/route';
import { requireAuthOrLocal } from '@/lib/api-auth';

const auth = vi.mocked(requireAuthOrLocal);
const denied = () => NextResponse.json({ success: false, error: 'no' }, { status: 401 });

const JOB = {
  jobKind: 'bug_fixing',
  privacy: 'standard',
  executionMode: 'direct',
  mitigatedEgressIds: [],
  estimatedInputTokens: 2000,
  requiredInputModes: ['text'],
  requiresToolUse: false,
};
const snapshot = (state: Record<string, unknown>) => ({ models: { 'local-coder-example': state } });

function post(route: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost:3000/api/local-router/${route}`, {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const getStatus = () => status(new NextRequest('http://localhost:3000/api/local-router/status'));

describe('/api/local-router routes', () => {
  let root: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  const file = (name: string) => path.join(root, '.AppData', name);
  const receipts = () => fs.readFile(file('local-router-receipts.jsonl'), 'utf-8').catch(() => '');

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'openflow-local-router-routes-'));
    await fs.mkdir(path.join(root, '.AppData'));
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    for (const name of ['LOCAL_ROUTER_PROFILES_PATH', 'LOCAL_ROUTER_HEALTH_URL', 'OLLAMA_HOST', 'OLLAMA_BASE_URL']) vi.stubEnv(name, '');
    // Pretend server: no test here may reach a real model runtime.
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ models: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    auth.mockReset().mockResolvedValue(null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('turns callers away before doing any work', async () => {
    auth.mockImplementation(async () => denied());
    for (const res of [await getStatus(), await evaluate(post('evaluate', { job: JOB })), await savePolicyRoute(post('policy', { mode: 'auto' }))]) {
      expect(res.status).toBe(401);
    }
    expect(auth.mock.calls.map((c) => c[1])).toEqual(['read', 'read', 'write']);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await fs.readdir(path.join(root, '.AppData'))).toEqual([]);
  });

  it('status returns everything the page needs and only looks at Ollama', async () => {
    const res = await getStatus();
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data).toMatchObject({ success: true, policy: { mode: 'suggest' }, recentReceipts: [], warnings: [] });
    expect(data.catalog.models.length).toBeGreaterThan(0);
    expect(data.runtimeSnapshot.models['local-vision-example'].status).toBe('offline');
    expect(Array.isArray(data.configuredCloudProviders)).toBe(true);
    expect(data.profileSource.usingExamples).toBe(true);
    expect(fetchMock.mock.calls.map(([url, init]) => `${init.method} ${url}`).sort()).toEqual([
      'GET http://127.0.0.1:11434/api/ps',
      'GET http://127.0.0.1:11434/api/tags',
    ]);
  });

  it('status warns when the named profile file is missing', async () => {
    vi.stubEnv('LOCAL_ROUTER_PROFILES_PATH', path.join(root, 'gone.json'));
    const data = await (await getStatus()).json();
    expect(data.warnings).toHaveLength(1);
    expect(data.overrideMissing).toBe(true);
    expect(JSON.stringify(data)).not.toContain(root);
  });

  it('refuses to answer from a damaged profile or policy file, without showing its path', async () => {
    await fs.writeFile(file('local-router-profiles.json'), '{ broken');
    for (const res of [await getStatus(), await evaluate(post('evaluate', { job: JOB }))]) {
      const data = await res.json();
      expect(res.status).toBe(500);
      expect(data).toMatchObject({ success: false, code: 'corrupt_json' });
      expect(JSON.stringify(data)).not.toContain(root);
    }

    await fs.rm(file('local-router-profiles.json'));
    await fs.writeFile(file('local-router-policy.json'), '{"mode":"nonsense"}');
    for (const res of [await getStatus(), await savePolicyRoute(post('policy', { mode: 'auto' }))]) {
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ success: false, code: 'invalid_policy' });
    }
  });

  it('evaluates with pretend state, says so, and saves nothing unless asked', async () => {
    const res = await evaluate(post('evaluate', { job: JOB, runtimeSnapshot: snapshot({ status: 'busy' }) }));
    const { receipt } = await res.json();
    expect(receipt.decision).toBe('wait_local');
    expect(receipt.warnings.join(' ')).toContain('Simulated');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await receipts()).toBe('');
    expect(auth.mock.calls.map((c) => c[1])).toEqual(['read']);
  });

  it('uses the live probe when no pretend state is sent', async () => {
    const res = await evaluate(post('evaluate', { job: { ...JOB, privacy: 'local_only' } }));
    const { receipt } = await res.json();
    expect(receipt.decision).toBe('refuse');
    expect(receipt.warnings.join(' ')).not.toContain('Simulated');
    expect(fetchMock).toHaveBeenCalled();
  });

  it('saving a receipt needs write access and never stores the caller\'s free text', async () => {
    auth.mockImplementation(async (_req, scope) => (scope === 'write' ? denied() : null));
    const body = { job: JOB, record: true, runtimeSnapshot: snapshot({ status: 'offline', detail: 'SECRET PROMPT' }) };
    expect((await evaluate(post('evaluate', body))).status).toBe(401);
    expect(await receipts()).toBe('');

    auth.mockImplementation(async () => null);
    expect((await evaluate(post('evaluate', body))).status).toBe(200);
    const saved = await receipts();
    expect(saved.trim().split('\n')).toHaveLength(1);
    expect(saved).not.toContain('SECRET PROMPT');
    expect((await (await getStatus()).json()).recentReceipts).toHaveLength(1);
  });

  it.each([
    ['not JSON', '{ nope'],
    ['an array', [JOB]],
    ['no job', {}],
    ['a prompt field', { job: JOB, prompt: 'hello' }],
    ['a caller-chosen address', { job: JOB, healthUrl: 'http://169.254.169.254/' }],
    ['an unknown job kind', { job: { ...JOB, jobKind: 'cooking' } }],
    ['a bad snapshot', { job: JOB, runtimeSnapshot: { models: { a: { status: 'fine' } } } }],
    ['a non-boolean record', { job: JOB, record: 'yes' }],
  ])('evaluate answers 400 to %s', async (_name, body) => {
    const res = await evaluate(post('evaluate', body));
    expect(res.status).toBe(400);
    expect((await res.json()).success).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves a partial policy change and keeps the rest', async () => {
    const res = await savePolicyRoute(post('policy', { allowCheckRatingLocal: false }));
    expect(res.status).toBe(200);
    expect((await res.json()).policy).toMatchObject({ mode: 'suggest', allowCheckRatingLocal: false });
    expect((await (await getStatus()).json()).policy.allowCheckRatingLocal).toBe(false);
  });

  it.each([['an unknown mode', { mode: 'yolo' }], ['a null', { mode: null }], ['an unknown field', { sendToCloud: true }], ['an array', []]])(
    'policy answers 400 to %s and writes nothing',
    async (_name, body) => {
      expect((await savePolicyRoute(post('policy', body))).status).toBe(400);
      expect(await fs.readdir(path.join(root, '.AppData'))).toEqual([]);
    },
  );
});
