/**
 * Independent adversarial safety suite for the Local-First Job Router.
 *
 * Written from the router's safety rules, not from its implementation. Every
 * model, note and address here is made up. The "local servers" are pretend HTTP
 * servers on loopback that record each request, so no model is ever loaded.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'http';
import type { AddressInfo } from 'net';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendReceipt,
  getDefaultCatalog,
  getDefaultPolicy,
  loadProfileCatalog,
  probeLocalRuntimes,
  readRecentReceipts,
  routeJob,
  type EgressItem,
  type JobProfile,
  type JobRating,
  type LocalRuntimeSnapshot,
  type ModelProfile,
  type ModelRuntimeState,
  type ProfileCatalog,
  type RuntimeStatus,
} from '@/lib/local-router';

const STAMP = '2026-01-01T00:00:00Z';

function localModel(over: Partial<ModelProfile> = {}): ModelProfile {
  return {
    modelId: 'zz-local',
    label: 'ZZ Local',
    provider: 'zz-engine',
    local: true,
    contextWindow: 100_000,
    inputModes: ['text'],
    toolUse: true,
    maxConcurrentSeats: 1,
    minFreeRamGb: 10,
    usualLoadSeconds: { min: 7, max: 21 },
    activationMode: 'on_demand_hold',
    costTier: 'free_local',
    jobs: { bug_fixing: { rating: 'good', evidence: 'benchmark' } },
    leavesPc: [],
    ...over,
  };
}

function cloudModel(): ModelProfile {
  return {
    ...localModel(),
    modelId: 'zz-cloud',
    label: 'ZZ Cloud',
    provider: 'openai',
    local: false,
    activationMode: 'always_ready',
    costTier: 'medium',
  };
}

function catalogOf(...models: ModelProfile[]): ProfileCatalog {
  return {
    schemaVersion: 'local-router-profiles/v1',
    updatedAt: STAMP,
    source: 'zz-test',
    jobKinds: ['bug_fixing'],
    models,
  };
}

function jobOf(over: Partial<JobProfile> = {}): JobProfile {
  return {
    jobKind: 'bug_fixing',
    privacy: 'standard',
    executionMode: 'direct',
    mitigatedEgressIds: [],
    estimatedInputTokens: 1000,
    requiredInputModes: ['text'],
    requiresToolUse: false,
    ...over,
  };
}

function snapshotOf(models: Record<string, ModelRuntimeState>): LocalRuntimeSnapshot {
  return { probedAt: STAMP, models };
}

const keyed = { hasCloudKey: () => true };

function route(
  job: Partial<JobProfile>,
  models: ModelProfile[],
  states: Record<string, ModelRuntimeState>,
  policy = getDefaultPolicy(),
) {
  return routeJob(jobOf(job), catalogOf(...models), snapshotOf(states), policy, keyed);
}

const egress = (over: Partial<EgressItem> = {}): EgressItem => ({
  id: 'zz_egress',
  what: 'ZZ data leaves',
  scope: 'both',
  stoppedBy: 'ZZ stop it here',
  canStop: false,
  ...over,
});

let tmp: string;
const servers: Server[] = [];

async function pretendServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'zz-local-router-'));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('every combination of privacy, mode, status, rating and egress', () => {
  const statuses: RuntimeStatus[] = ['ready', 'on_demand', 'busy', 'offline', 'insufficient_ram'];
  const ratings: JobRating[] = ['good', 'check', 'avoid', 'not_tried'];
  const egressSets: EgressItem[][] = [
    [],
    [egress()],
    [egress({ canStop: true })],
    [egress({ scope: 'seat' })],
    [egress({ scope: 'direct' })],
  ];

  it('never breaks a privacy, busy or rating rule', () => {
    let count = 0;
    for (const privacy of ['standard', 'local_only'] as const)
      for (const executionMode of ['direct', 'seat'] as const)
        for (const status of statuses)
          for (const rating of ratings)
            for (const leavesPc of egressSets)
              for (const mitigatedEgressIds of [[], ['zz_egress']])
                for (const freeRamGb of [null, 1, 64]) {
                  count += 1;
                  const r = route(
                    { privacy, executionMode, mitigatedEgressIds },
                    [localModel({ leavesPc, jobs: { bug_fixing: { rating, evidence: 'benchmark' } } }), cloudModel()],
                    { 'zz-local': { status, freeRamGb } },
                  );
                  const at = JSON.stringify({ privacy, executionMode, status, rating, leavesPc, mitigatedEgressIds, freeRamGb });
                  const usesLocal = ['local', 'hold_then_local', 'wait_local'].includes(r.decision);

                  expect(r.chosen?.local ?? null, at).toBe(r.decision === 'refuse' ? null : usesLocal);
                  if (privacy === 'local_only') {
                    expect(r.decision, at).not.toBe('cloud');
                    const open = leavesPc.some(
                      (e) =>
                        (e.scope === 'both' || e.scope === executionMode) &&
                        (!e.canStop || !mitigatedEgressIds.includes(e.id)),
                    );
                    if (open) expect(r.decision, at).toBe('refuse');
                  }
                  if (rating === 'avoid' || rating === 'not_tried') expect(usesLocal, at).toBe(false);
                  if (status === 'busy' && (rating === 'good' || rating === 'check'))
                    expect(['wait_local', 'refuse'], at).toContain(r.decision);
                  if (rating === 'check' && usesLocal) expect(r.warnings.join(' '), at).toMatch(/review/i);
                }
    expect(count).toBe(2 * 2 * 5 * 4 * 5 * 2 * 3);
  });
});

describe('privacy', () => {
  it('cannot be talked past a canStop=false item, and names the fix', () => {
    const r = route(
      { privacy: 'local_only', executionMode: 'seat', mitigatedEgressIds: ['zz_egress', 'zz_other'] },
      [localModel({ leavesPc: [egress({ scope: 'seat' })] }), cloudModel()],
      { 'zz-local': { status: 'ready' } },
    );
    expect(r.decision).toBe('refuse');
    expect(r.chosen).toBeNull();
    expect(JSON.stringify(r.rejected)).toContain('ZZ stop it here');
  });

  it('needs every stoppable item stopped, not just one', () => {
    const models = [
      localModel({ leavesPc: [egress({ id: 'zz_a', canStop: true }), egress({ id: 'zz_b', canStop: true })] }),
    ];
    const state = { 'zz-local': { status: 'ready' as const } };
    expect(route({ privacy: 'local_only', mitigatedEgressIds: ['zz_a'] }, models, state).decision).toBe('refuse');
    expect(route({ privacy: 'local_only', mitigatedEgressIds: ['zz_a', 'zz_b'] }, models, state).decision).toBe('local');
  });

  it('refuses unknown privacy words instead of treating them as standard', () => {
    for (const privacy of ['LOCAL_ONLY', 'private', '', undefined]) {
      expect(() =>
        route({ privacy: privacy as never }, [cloudModel()], {}),
      ).toThrow(/privacy/);
    }
  });
});

describe('built-in example profiles', () => {
  it('never pass a private agent seat, because every seat has ways out', () => {
    const catalog = getDefaultCatalog();
    const policy = { ...getDefaultPolicy(), allowNotTriedLocal: true };
    for (const model of catalog.models.filter((m) => m.local)) {
      const ready = snapshotOf({ [model.modelId]: { status: 'ready' } });
      for (const jobKind of catalog.jobKinds) {
        const job = jobOf({ jobKind, privacy: 'local_only', executionMode: 'seat' });
        expect(routeJob(job, { ...catalog, models: [model] }, ready, policy, keyed).decision, model.modelId).toBe('refuse');
      }
    }
  });
});

describe('busy, on demand and memory', () => {
  it('waits on a full slot even when the runtime still says ready', () => {
    for (const status of ['ready', 'on_demand', 'busy'] as const) {
      const r = route({}, [localModel(), cloudModel()], { 'zz-local': { status, activeSeats: 1 } });
      expect(r.decision, status).toBe('wait_local');
    }
  });

  it('asks an unheld direct caller to hold first, with the load time', () => {
    const models = [localModel(), cloudModel()];
    const r = route({}, models, { 'zz-local': { status: 'on_demand' } });
    expect(r.decision).toBe('hold_then_local');
    expect(r.chosen?.usualLoadSeconds).toEqual({ min: 7, max: 21 });
    expect(r.headline).toMatch(/7.*21/);
    expect(route({}, models, { 'zz-local': { status: 'on_demand', heldForCaller: true } }).decision).toBe('local');
  });

  it('warns on unknown host memory and never fills in this machine’s own', () => {
    const r = route({ executionMode: 'seat' }, [localModel({ minFreeRamGb: 1_000_000 }), cloudModel()], {
      'zz-local': { status: 'on_demand', freeRamGb: null },
    });
    expect(r.decision).toBe('local');
    expect(r.checks).toContainEqual(expect.objectContaining({ gate: 'ram', status: 'warn' }));
  });

  it('treats a model with no reported state as unavailable', () => {
    expect(route({ privacy: 'local_only' }, [localModel()], {}).decision).toBe('refuse');
  });
});

describe('profile file', () => {
  const load = async (text: string) => {
    const file = path.join(tmp, 'profiles.json');
    await fs.writeFile(file, text);
    return loadProfileCatalog({ env: { LOCAL_ROUTER_PROFILES_PATH: file } });
  };

  it('fails loudly on damaged or weakened files', async () => {
    const good = catalogOf(localModel({ leavesPc: [egress()] }));
    const withoutEgress = structuredClone(good) as unknown as { models: Array<Record<string, unknown>> };
    delete withoutEgress.models[0].leavesPc;
    const stringFlag = structuredClone(good) as unknown as { models: Array<{ leavesPc: Array<Record<string, unknown>> }> };
    stringFlag.models[0].leavesPc[0].canStop = 'false';
    const typo = structuredClone(good) as unknown as { models: Array<{ leavesPc: Array<Record<string, unknown>> }> };
    typo.models[0].leavesPc[0].scope = 'seats';

    for (const text of [
      '',
      'null',
      '[]',
      JSON.stringify(good).slice(0, -5),
      JSON.stringify({ ...good, schemaVersion: 'local-router-profiles/v2' }),
      JSON.stringify({ ...good, models: [good.models[0], good.models[0]] }),
      JSON.stringify(withoutEgress),
      JSON.stringify(stringFlag),
      JSON.stringify(typo),
    ]) {
      await expect(load(text), text.slice(0, 60)).rejects.toThrow();
    }
  });

  it('adds cloud fallbacks to a local-only file without opening private jobs to them', async () => {
    const loaded = await load(JSON.stringify(catalogOf(localModel())));
    expect(loaded.supplementedCloudDefaults).toBe(true);
    const offline = snapshotOf({ 'zz-local': { status: 'offline' } });
    const run = (privacy: JobProfile['privacy']) =>
      routeJob(jobOf({ privacy }), loaded.catalog, offline, getDefaultPolicy(), keyed).decision;
    expect(run('standard')).toBe('cloud');
    expect(run('local_only')).toBe('refuse');
  });
});

describe('receipt log', () => {
  const SECRET = 'ZZ-PROMPT please summarise patient file; key sk-zz-0123456789';
  const file = () => path.join(tmp, 'receipts.jsonl');

  it('does not store text smuggled in as extra fields', async () => {
    const r = route({}, [localModel()], { 'zz-local': { status: 'ready' } });
    const dirty = { ...r, prompt: SECRET, job: { ...r.job, prompt: SECRET } } as never;
    await appendReceipt(dirty, file());
    expect(await fs.readFile(file(), 'utf-8')).not.toContain('ZZ-PROMPT');
  });

  it('does not store free text from a runtime "detail" field', async () => {
    for (const status of ['offline', 'insufficient_ram'] as const) {
      const r = route({}, [localModel(), cloudModel()], { 'zz-local': { status, detail: SECRET } });
      await appendReceipt(r, file());
    }
    expect(await readRecentReceipts(10, file())).toHaveLength(2);
    expect(await fs.readFile(file(), 'utf-8')).not.toContain('ZZ-PROMPT');
  });

  it('keeps every receipt when several are written at once, up to the cap', async () => {
    const r = route({}, [localModel()], { 'zz-local': { status: 'ready' } });
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => appendReceipt({ ...r, receiptId: `zz-${i}` }, file(), 10)),
    );
    const rows = await readRecentReceipts(50, file());
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((x) => x.receiptId)).size).toBe(10);
  });
});

describe('probe against pretend servers', () => {
  const engine = localModel();
  const probeHealth = (healthUrl: string, models = [engine]) =>
    probeLocalRuntimes(models, { healthUrl, env: {}, timeoutMs: 1000 });

  it('only reads Ollama’s two listing pages', async () => {
    const srv = await pretendServer((_req, res) => json(res, { models: [{ name: 'zz-model:latest' }] }));
    const snap = await probeLocalRuntimes([localModel({ modelId: 'zz-model', provider: 'ollama' })], {
      env: { OLLAMA_HOST: srv.url },
    });
    expect(srv.requests.sort()).toEqual(['GET /api/ps', 'GET /api/tags']);
    expect(snap.models['zz-model'].status).toBe('ready');
  });

  it('never contacts an address that is not loopback', async () => {
    const called: string[] = [];
    const fetchImpl = (async (url: string) => {
      called.push(String(url));
      return new Response('{}');
    }) as unknown as typeof fetch;
    for (const bad of [
      'http://192.0.2.10:8080',
      'http://127.0.0.1.example.com',
      'http://127.0.0.1@192.0.2.10/',
      'http://169.254.169.254/latest',
      'file:///etc/passwd',
    ]) {
      await probeLocalRuntimes([engine, localModel({ modelId: 'zz-o', provider: 'ollama' })], {
        fetchImpl,
        healthUrl: bad,
        env: { OLLAMA_HOST: bad },
      });
    }
    expect(called).toEqual([]);
  });

  it('does not follow a redirect from the health address', async () => {
    const elsewhere = await pretendServer((_req, res) => json(res, { status: 'ready' }));
    const srv = await pretendServer((_req, res) => {
      res.writeHead(302, { location: `${elsewhere.url}/elsewhere` });
      res.end();
    });
    const snap = await probeHealth(srv.url);
    expect(elsewhere.requests).toEqual([]);
    expect(snap.models['zz-local'].status).not.toBe('ready');
  });

  it('does not call an engine ready when its answer is an error or unknown', async () => {
    for (const body of [{ status: 'error' }, { status: 'starting' }, { status: 'unloaded' }]) {
      const srv = await pretendServer((_req, res) => json(res, body));
      const snap = await probeHealth(srv.url);
      expect(snap.models['zz-local'].status, JSON.stringify(body)).not.toBe('ready');
    }
    for (const text of ['<html>another app</html>', '', '{}']) {
      const srv = await pretendServer((_req, res) => res.end(text));
      expect((await probeHealth(srv.url)).models['zz-local'].status, text).not.toBe('ready');
    }
  });

  it('does not mark several models ready from one unnamed answer', async () => {
    const srv = await pretendServer((_req, res) => json(res, { status: 'ok' }));
    const snap = await probeHealth(srv.url, [engine, localModel({ modelId: 'zz-second' })]);
    const ready = Object.values(snap.models).filter((m) => m.status === 'ready');
    expect(ready.length).toBeLessThanOrEqual(1);
  });

  it('does not read "held" by someone as held for this caller', async () => {
    const srv = await pretendServer((_req, res) => json(res, { status: 'on_demand', held: true }));
    const snap = await probeHealth(srv.url);
    expect(routeJob(jobOf(), catalogOf(engine), snap, getDefaultPolicy(), keyed).decision).toBe('hold_then_local');
  });

  it('gives up on a silent server and reports it offline', async () => {
    const srv = await pretendServer(() => undefined);
    const snap = await probeLocalRuntimes([engine], { healthUrl: srv.url, env: {}, timeoutMs: 100 });
    expect(snap.models['zz-local'].status).toBe('offline');
    servers.forEach((s) => s.closeAllConnections());
  });

  it('leaves host memory unknown when the engine does not report it', async () => {
    const srv = await pretendServer((_req, res) => json(res, { status: 'on_demand' }));
    expect((await probeHealth(srv.url)).models['zz-local'].freeRamGb).toBeNull();
  });
});
