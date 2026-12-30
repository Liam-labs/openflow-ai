/**
 * Independent adversarial suite for /api/local-router/*: real route handlers,
 * real scoped tokens and a pretend health server. Only the data folder is
 * redirected, to a throwaway one. No model is ever loaded.
 */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import fs from 'fs';
import path from 'path';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const [f, o, p] = [require('fs'), require('os'), require('path')];
  const made: string = f.mkdtempSync(p.join(o.tmpdir(), 'zz-local-router-api-'));
  process.env.DEVFLOW_DATA_DIR = p.relative(process.cwd(), made);
  delete process.env.DEVFLOW_APP_DATA_DIR;
  return made;
});

vi.mock('@/lib/app-paths', async (original) => ({
  ...(await original<typeof import('@/lib/app-paths')>()),
  appPath: (...segments: string[]) => path.join(dir, ...segments.filter((s) => s !== '.AppData')),
}));

import { createToken } from '@/lib/api-auth';
import { POST as evaluate } from '@/app/api/local-router/evaluate/route';
import { POST as policy } from '@/app/api/local-router/policy/route';
import { GET as status } from '@/app/api/local-router/status/route';

const CANARY = 'zz-canary-prompt';
const tokens = { read: '', write: '' };
const profiles = path.join(dir, 'zz-profiles.json');
const receipts = path.join(dir, 'local-router-receipts.jsonl');
const savedPolicy = path.join(dir, 'local-router-policy.json');

const profile = {
  schemaVersion: 'local-router-profiles/v1',
  updatedAt: '2026-01-01T00:00:00Z',
  source: 'zz-test',
  jobKinds: ['bug_fixing'],
  models: [
    {
      modelId: 'zz-local',
      label: 'ZZ Local',
      provider: 'zz-engine',
      local: true,
      contextWindow: 100000,
      inputModes: ['text'],
      toolUse: true,
      activationMode: 'on_demand_hold',
      jobs: { bug_fixing: { rating: 'good', evidence: 'benchmark' } },
      leavesPc: [{ id: 'zz_seat', what: 'ZZ leaves', scope: 'seat', stoppedBy: 'ZZ stop', canStop: false }],
    },
  ],
};

const job = (over = {}) => ({
  jobKind: 'bug_fixing',
  privacy: 'local_only',
  executionMode: 'direct',
  mitigatedEgressIds: [],
  estimatedInputTokens: 100,
  requiredInputModes: ['text'],
  requiresToolUse: false,
  ...over,
});
const pretend = (state: object) => ({ probedAt: '2026-01-01T00:00:00Z', models: { 'zz-local': state } });

/** A request from another machine: it needs a token. */
function remote(route: string, token: string | null, body?: unknown) {
  return new NextRequest(`http://openflow.example/api/local-router/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'x-real-ip': '192.0.2.44',
      'x-forwarded-for': '192.0.2.44',
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

let health: Server;
let healthBody = '';
let healthCode = 200;
const healthRequests: string[] = [];

beforeAll(async () => {
  tokens.read = (await createToken('ZZ-TEST-read', 'read', 'zz-test')).token;
  tokens.write = (await createToken('ZZ-TEST-write', 'write', 'zz-test')).token;
  health = createServer((req, res) => {
    healthRequests.push(`${req.method} ${req.url}`);
    res.writeHead(healthCode);
    res.end(healthBody);
  });
  await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
});

beforeEach(() => {
  fs.writeFileSync(profiles, JSON.stringify(profile));
  vi.stubEnv('LOCAL_ROUTER_PROFILES_PATH', profiles);
  vi.stubEnv('LOCAL_ROUTER_HEALTH_URL', `http://127.0.0.1:${(health.address() as AddressInfo).port}/health`);
  healthBody = JSON.stringify({ status: 'on_demand' });
  healthCode = 200;
  healthRequests.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(receipts, { force: true });
  fs.rmSync(savedPolicy, { force: true });
});

afterAll(async () => {
  await new Promise((resolve) => health.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('who may call it', () => {
  it('refuses callers with no token', async () => {
    expect((await status(remote('status', null))).status).toBe(401);
    expect((await evaluate(remote('evaluate', null, { job: job() }))).status).toBe(401);
    expect((await policy(remote('policy', null, { mode: 'auto' }))).status).toBe(401);
    expect(healthRequests).toEqual([]);
  });

  it('lets a read token look but not write', async () => {
    expect((await status(remote('status', tokens.read))).status).toBe(200);
    expect((await evaluate(remote('evaluate', tokens.read, { job: job() }))).status).toBe(200);
    expect((await evaluate(remote('evaluate', tokens.read, { job: job(), record: true }))).status).toBe(403);
    expect((await policy(remote('policy', tokens.read, { mode: 'auto' }))).status).toBe(403);
    expect(fs.existsSync(receipts)).toBe(false);
    expect(fs.existsSync(savedPolicy)).toBe(false);
  });
});

describe('evaluate', () => {
  const ask = async (body: unknown, token = tokens.write) => {
    const res = await evaluate(remote('evaluate', token, body));
    return { code: res.status, body: await res.json() };
  };

  it('keeps private jobs local on the live path, using GET only', async () => {
    const direct = await ask({ job: job() });
    expect(direct.body.receipt.decision).toBe('hold_then_local');
    const seat = await ask({ job: job({ executionMode: 'seat', mitigatedEgressIds: ['zz_seat'] }) });
    expect(seat.body.receipt.decision).toBe('refuse');
    expect(new Set(healthRequests)).toEqual(new Set(['GET /health']));
  });

  it('will not probe an address the caller sends', async () => {
    for (const extra of [{ healthUrl: 'http://192.0.2.9' }, { ollamaBaseUrl: 'http://192.0.2.9' }, { catalog: {} }, { policy: {} }]) {
      expect((await ask({ job: job(), ...extra })).code).toBe(400);
    }
    expect((await ask({ job: job(), runtimeSnapshot: { ...pretend({ status: 'ready' }), url: 'http://192.0.2.9' } })).code).toBe(400);
    expect(healthRequests).toEqual([]);
  });

  it('answers 400, not 500, to broken input', async () => {
    for (const body of ['{', '[]', 'null', {}, { job: null }, { job: { ...job(), prompt: CANARY } }, { job: job(), record: 'yes' }]) {
      expect((await ask(body)).code, JSON.stringify(body)).toBe(400);
    }
  });

  it('writes no caller text to the receipt log', async () => {
    const res = await ask({
      job: job({ privacy: 'standard' }),
      record: true,
      runtimeSnapshot: pretend({ status: 'offline', detail: CANARY }),
    });
    expect(res.code).toBe(200);
    expect(fs.readFileSync(receipts, 'utf-8')).not.toContain(CANARY);
  });

  it('writes no health-server text to the receipt log', async () => {
    healthCode = 500;
    for (const body of [`error while answering: ${CANARY}`, JSON.stringify({ status: 'offline', message: CANARY })]) {
      healthBody = body;
      expect((await ask({ job: job(), record: true })).code).toBe(200);
    }
    expect(fs.readFileSync(receipts, 'utf-8')).not.toContain(CANARY);
  });

  it('stops with an error when the profile or policy file is damaged', async () => {
    fs.writeFileSync(profiles, '{ "models": [');
    const broken = await ask({ job: job({ privacy: 'standard' }) });
    expect(broken.code).toBe(500);
    expect(broken.body.receipt).toBeUndefined();
    expect(JSON.stringify(broken.body)).not.toContain(dir);

    fs.writeFileSync(profiles, JSON.stringify(profile));
    fs.writeFileSync(savedPolicy, '{ damaged');
    expect((await ask({ job: job() })).code).toBe(500);
    expect((await policy(remote('policy', tokens.write, { mode: 'auto' }))).status).toBe(500);
    expect(fs.readFileSync(savedPolicy, 'utf-8')).toBe('{ damaged');
  });
});

describe('policy', () => {
  it('starts as suggest and rejects bad or unknown fields without saving', async () => {
    expect((await (await status(remote('status', tokens.read))).json()).policy.mode).toBe('suggest');
    for (const bad of [{ mode: 'always_cloud' }, { mode: null }, { allowNotTriedLocal: 'true' }, { preferCostOrder: [] }, { allowCloudForPrivate: true }]) {
      expect((await policy(remote('policy', tokens.write, bad))).status, JSON.stringify(bad)).toBe(400);
    }
    expect(fs.existsSync(savedPolicy)).toBe(false);
  });

  it('cannot open private jobs to the cloud, whatever is saved', async () => {
    const loosest = { mode: 'auto', allowNotTriedLocal: true, allowCheckRatingLocal: true, preferCostOrder: ['high'] };
    expect((await policy(remote('policy', tokens.write, loosest))).status).toBe(200);
    const res = await evaluate(remote('evaluate', tokens.write, { job: job(), runtimeSnapshot: pretend({ status: 'offline' }) }));
    expect((await res.json()).receipt.decision).toBe('refuse');
  });
});
