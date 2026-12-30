import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFileCorruptError } from '@/lib/data-io';
import {
  appendReceipt,
  DEFAULT_CATALOG,
  getDefaultPolicy,
  loadProfileCatalog,
  LocalRouterProfileError,
  LocalRouterValidationError,
  parseLoopbackHttpUrl,
  probeLocalRuntimes,
  PROFILE_SCHEMA_VERSION,
  readPolicy,
  readRecentReceipts,
  routeJob,
  savePolicy,
  validateProfileCatalog,
  type ModelProfile,
  type ProfileCatalog,
  type RoutingReceipt,
} from '@/lib/local-router';

function makeLocalOnlyCatalog(): ProfileCatalog {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    updatedAt: '2026-12-30T01:00:00Z',
    source: 'local-machine-test',
    jobKinds: [
      'code_changes',
      'bug_fixing',
      'data_extraction',
      'writing',
      'plan_review',
      'image_reading',
    ],
    models: [
      {
        modelId: 'local-unit-32b',
        label: 'Local Unit 32B',
        provider: 'llamacpp',
        local: true,
        contextWindow: 65536,
        inputModes: ['text'],
        toolUse: true,
        maxConcurrentSeats: 1,
        minFreeRamGb: 18,
        usualLoadSeconds: { min: 8, max: 20 },
        activationMode: 'on_demand_hold',
        costTier: 'free_local',
        jobs: {
          bug_fixing: { rating: 'good', evidence: 'benchmark' },
          plan_review: { rating: 'avoid', evidence: 'benchmark' },
        },
        leavesPc: [
          {
            id: 'web_use',
            what: 'Web browsing sends requests outside the PC',
            scope: 'seat',
            stoppedBy: 'Use direct mode without web access',
            canStop: false,
          },
        ],
      },
    ],
  };
}

describe('Local-First Job Router — schema, store & non-loading probe', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openflow-local-router-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('validates DEFAULT_CATALOG cleanly and rejects schema violations loudly', () => {
    const valid = validateProfileCatalog(DEFAULT_CATALOG);
    expect(valid.ok).toBe(true);

    const badVersion = validateProfileCatalog({ ...DEFAULT_CATALOG, schemaVersion: 'wrong/v0' });
    expect(badVersion.ok).toBe(false);

    const extraProp = validateProfileCatalog({ ...DEFAULT_CATALOG, unexpectedKey: true });
    expect(extraProp.ok).toBe(false);

    const badEgressId = makeLocalOnlyCatalog();
    badEgressId.models[0].leavesPc[0].id = 'Invalid Spaces!';
    const resBadEgress = validateProfileCatalog(badEgressId);
    expect(resBadEgress.ok).toBe(false);

    const dupIds = makeLocalOnlyCatalog();
    dupIds.models.push(structuredClone(dupIds.models[0]));
    const resDup = validateProfileCatalog(dupIds);
    expect(resDup.ok).toBe(false);
  });

  it('falls back to built-in defaults when profile file is missing', async () => {
    const missing = path.join(tmpDir, 'does-not-exist.json');
    const loaded = await loadProfileCatalog({ profilesPath: missing });
    expect(loaded.filePath).toBeNull();
    expect(loaded.source).toBe('generic-default');
    expect(loaded.overrideMissing).toBe(true);
    expect(loaded.catalog.models.some((m) => m.local)).toBe(true);
    expect(loaded.catalog.models.some((m) => !m.local)).toBe(true);
  });

  it('FAILS LOUDLY on corrupt JSON or invalid schema and never writes into the profile directory', async () => {
    const corruptPath = path.join(tmpDir, 'corrupt-profiles.json');
    await fs.writeFile(corruptPath, '{ "schemaVersion": broken', 'utf-8');

    await expect(loadProfileCatalog({ profilesPath: corruptPath })).rejects.toMatchObject({
      name: 'LocalRouterProfileError',
      code: 'corrupt_json',
    });

    // Ensure no `.corrupt-*` sidecar was written into the read-only profile directory
    const filesAfterCorrupt = await fs.readdir(tmpDir);
    expect(filesAfterCorrupt).toEqual(['corrupt-profiles.json']);

    const invalidPath = path.join(tmpDir, 'invalid-schema.json');
    await fs.writeFile(invalidPath, JSON.stringify({ schemaVersion: 'local-router-profiles/v1', models: [] }), 'utf-8');

    try {
      await loadProfileCatalog({ profilesPath: invalidPath });
      expect.fail('Expected LocalRouterProfileError');
    } catch (err) {
      expect(err).toBeInstanceOf(LocalRouterProfileError);
      expect((err as LocalRouterProfileError).code).toBe('invalid_schema');
      expect((err as LocalRouterProfileError).errors.length).toBeGreaterThan(0);
    }
  });

  it('supplements local-only profile files with built-in cloud fallbacks so non-private escalation works', async () => {
    const profilePath = path.join(tmpDir, 'local-only.json');
    await fs.writeFile(profilePath, JSON.stringify(makeLocalOnlyCatalog(), null, 2), 'utf-8');

    const loaded = await loadProfileCatalog({ profilesPath: profilePath });
    expect(loaded.supplementedCloudDefaults).toBe(true);
    expect(loaded.filePath).toBe(profilePath);
    expect(loaded.catalog.models.some((m) => m.modelId === 'local-unit-32b' && m.local)).toBe(true);
    expect(loaded.catalog.models.some((m) => !m.local && m.provider === 'anthropic')).toBe(true);

    // Verify a non-private 'avoid' job escalates to cloud instead of refusing
    const receipt = routeJob(
      {
        jobKind: 'plan_review',
        privacy: 'standard',
        executionMode: 'direct',
        mitigatedEgressIds: [],
        estimatedInputTokens: 4000,
        requiredInputModes: ['text'],
        requiresToolUse: true,
      },
      loaded.catalog,
      { probedAt: '2026-12-30T05:00:00Z', models: { 'local-unit-32b': { status: 'ready' } } },
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'openai' },
    );
    expect(receipt.decision).toBe('cloud');
    expect(receipt.chosen?.provider).toBe('openai');
  });

  it('reads, updates, and strictly rejects corrupt router policy files', async () => {
    const pFile = path.join(tmpDir, 'local-router-policy.json');
    const initial = await readPolicy(pFile);
    expect(initial.mode).toBe('suggest');

    const saved = await savePolicy({ mode: 'auto_local_only', allowCheckRatingLocal: false }, pFile);
    expect(saved.mode).toBe('auto_local_only');
    expect(saved.allowCheckRatingLocal).toBe(false);
    expect(saved.updatedAt).toBeTruthy();

    const reloaded = await readPolicy(pFile);
    expect(reloaded.mode).toBe('auto_local_only');
    expect(reloaded.allowCheckRatingLocal).toBe(false);

    await expect(
      savePolicy({ mode: 'invalid_mode' as never }, pFile),
    ).rejects.toBeInstanceOf(LocalRouterValidationError);

    await fs.writeFile(pFile, '{ not json', 'utf-8');
    await expect(readPolicy(pFile)).rejects.toBeInstanceOf(JsonFileCorruptError);
  });

  it('strips unexpected prompt/secret fields from receipts and enforces the max entry cap', async () => {
    const rFile = path.join(tmpDir, 'local-router-receipts.jsonl');
    const baseReceipt = routeJob(
      {
        jobKind: 'bug_fixing',
        privacy: 'standard',
        executionMode: 'direct',
        mitigatedEgressIds: [],
        estimatedInputTokens: 2000,
        requiredInputModes: ['text'],
        requiresToolUse: false,
      },
      DEFAULT_CATALOG,
      { probedAt: '2026-12-30T05:00:00Z', models: { 'local-coder-example': { status: 'ready' } } },
      getDefaultPolicy(),
      { hasCloudKey: () => false },
    );

    // Attach sensitive extra fields as an adversarial caller might
    const tainted = {
      ...baseReceipt,
      prompt: 'TOP_SECRET_PROMPT_TEXT',
      apiKey: 'sk-live-secret-do-not-log',
      job: {
        ...baseReceipt.job,
        fileContents: 'PRIVATE_FILE_BODY',
      },
    } as unknown as RoutingReceipt;

    for (let i = 1; i <= 7; i++) {
      await appendReceipt({ ...tainted, receiptId: `lr_cap_${i}` }, rFile, 5);
    }

    const rawDisk = await fs.readFile(rFile, 'utf-8');
    expect(rawDisk).not.toContain('TOP_SECRET_PROMPT_TEXT');
    expect(rawDisk).not.toContain('sk-live-secret-do-not-log');
    expect(rawDisk).not.toContain('PRIVATE_FILE_BODY');

    const recent = await readRecentReceipts(10, rFile);
    expect(recent.map((r) => r.receiptId)).toEqual([
      'lr_cap_7',
      'lr_cap_6',
      'lr_cap_5',
      'lr_cap_4',
      'lr_cap_3',
    ]);
  });

  it('probeLocalRuntimes is strictly non-loading (GET /api/tags, /api/ps, and health only) and blocks non-loopback URLs', async () => {
    const called: Array<{ url: string; method: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      called.push({ url, method });

      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'local-vision-example:latest' }, { name: 'local-untested-example:latest' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/api/ps')) {
        return new Response(
          JSON.stringify({ models: [{ name: 'local-vision-example:latest' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:18080/health') {
        return new Response(
          JSON.stringify({ status: 'on_demand', modelId: 'local-coder-example' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const models: ModelProfile[] = DEFAULT_CATALOG.models.filter((m) => m.local);
    const snap = await probeLocalRuntimes(models, {
      fetchImpl: mockFetch,
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      healthUrl: 'http://127.0.0.1:18080/health',
    });

    // Strict non-loading guarantee: ONLY GET requests to /api/tags, /api/ps, and /health
    expect(called.every((c) => c.method === 'GET')).toBe(true);
    expect(called.some((c) => /generate|chat|completions|pull/i.test(c.url))).toBe(false);

    expect(snap.ollamaReachable).toBe(true);
    expect(snap.healthEndpointReachable).toBe(true);
    expect(snap.models['local-vision-example']?.status).toBe('ready');
    expect(snap.models['local-untested-example']?.status).toBe('on_demand');
    expect(snap.models['local-coder-example']?.status).toBe('on_demand');
    // Health did not report host RAM -> MUST stay null (never os.freemem())
    expect(snap.models['local-coder-example']?.freeRamGb).toBeNull();

    // SSRF guard: non-loopback endpoints are rejected without calling fetch at all
    const ssrfCalled: string[] = [];
    const ssrfSnap = await probeLocalRuntimes(models, {
      fetchImpl: async (input) => {
        ssrfCalled.push(String(input));
        return new Response('{}', { status: 200 });
      },
      ollamaBaseUrl: 'http://169.254.169.254/latest/meta-data',
      healthUrl: 'https://evil.example/health',
    });
    expect(ssrfCalled).toEqual([]);
    expect(ssrfSnap.models['local-coder-example']?.status).toBe('offline');
    expect(ssrfSnap.models['local-vision-example']?.status).toBe('offline');
    expect(parseLoopbackHttpUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434');
    expect(parseLoopbackHttpUrl('http://10.0.0.1:11434')).toBeNull();
  });

  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  const localModel = (modelId: string, provider: string): ModelProfile => ({
    ...makeLocalOnlyCatalog().models[0],
    modelId,
    provider,
  });

  it('claims no evidence for built-in profiles', () => {
    const evidence = DEFAULT_CATALOG.models.flatMap((m) => Object.values(m.jobs).map((j) => j.evidence));
    expect(new Set(evidence)).toEqual(new Set(['none']));
  });

  it('never follows a redirect off this machine', async () => {
    const redirects: Array<string | undefined> = [];
    await probeLocalRuntimes([localModel('a', 'ollama'), localModel('b', 'llamacpp')], {
      env: {},
      healthUrl: 'http://127.0.0.1:18080/health',
      fetchImpl: async (_url, init) => {
        redirects.push(init?.redirect);
        return json({});
      },
    });
    expect(redirects).toEqual(['error', 'error', 'error']);
  });

  it('never counts an Ollama cloud-hosted model as local', async () => {
    const models = ['big:cloud', 'big:120b-cloud', 'alias:latest', 'real:latest'];
    const snap = await probeLocalRuntimes(models.map((id) => localModel(id, 'ollama')), {
      env: {},
      fetchImpl: async () =>
        json({ models: models.map((name) => (name === 'alias:latest' ? { name, remote_host: 'https://ollama.com:443' } : { name })) }),
    });
    expect(models.map((id) => snap.models[id].status)).toEqual(['offline', 'offline', 'offline', 'ready']);
  });

  it('does not guess from an unclear health answer', async () => {
    const probe = async (body: unknown, ids: string[]) =>
      (
        await probeLocalRuntimes(ids.map((id) => localModel(id, 'llamacpp')), {
          env: {},
          healthUrl: 'http://127.0.0.1:18080/health',
          fetchImpl: async () => json(body),
        })
      ).models;

    expect((await probe({ status: 'degraded' }, ['a'])).a.status).toBe('offline');
    expect((await probe({ status: 'ok' }, ['a'])).a.status).toBe('ready');
    const two = await probe({ status: 'ok' }, ['a', 'b']);
    expect([two.a.status, two.b.status]).toEqual(['offline', 'offline']);
    expect((await probe({ status: 'on_demand', held: true }, ['a'])).a.heldForCaller).toBeUndefined();
  });

  it.each([
    ['0.0.0.0', 'http://127.0.0.1:11434/api/tags'],
    ['127.0.0.1:9999', 'http://127.0.0.1:9999/api/tags'],
    ['http://localhost:11434', 'http://localhost:11434/api/tags'],
    ['0.0.0.0.evil.example', null],
    ['192.168.1.5:11434', null],
  ])('reads OLLAMA_HOST=%s the way Ollama does', async (host, expected) => {
    const urls: string[] = [];
    await probeLocalRuntimes([localModel('a', 'ollama')], {
      env: { OLLAMA_HOST: host },
      fetchImpl: async (url) => {
        urls.push(String(url));
        return json({ models: [] });
      },
    });
    expect(urls[0] ?? null).toBe(expected);
  });

  const privateSeatJob = {
    jobKind: 'data_extraction' as const,
    privacy: 'local_only' as const,
    executionMode: 'seat' as const,
    mitigatedEgressIds: ['channel_leave_summary', 'shared_channel', 'question_cards'],
    estimatedInputTokens: 2000,
    requiredInputModes: ['text' as const],
    requiresToolUse: false,
  };

  it('never passes an example local model for a private job in a seat', () => {
    const locals = DEFAULT_CATALOG.models.filter((m) => m.local);
    const receipt = routeJob(
      privateSeatJob,
      DEFAULT_CATALOG,
      { probedAt: '2026-12-30T05:00:00Z', models: Object.fromEntries(locals.map((m) => [m.modelId, { status: 'ready' as const }])) },
      { ...getDefaultPolicy(), allowNotTriedLocal: true },
      { hasCloudKey: () => true },
    );
    expect(receipt.decision).toBe('refuse');
    for (const model of locals) {
      const reasons = receipt.rejected.find((r) => r.modelId === model.modelId)?.reasons.join(' ');
      expect(reasons).toContain('question_cards');
    }
  });

  it("does not treat someone else's hold as the caller's", async () => {
    const catalog = makeLocalOnlyCatalog();
    const live = await probeLocalRuntimes(catalog.models, {
      env: {},
      healthUrl: 'http://127.0.0.1:18080/health',
      fetchImpl: async () => json({ status: 'on_demand', held: true }),
    });
    const receipt = routeJob(
      { ...privateSeatJob, jobKind: 'bug_fixing', privacy: 'standard', executionMode: 'direct' },
      catalog,
      live,
      getDefaultPolicy(),
      { hasCloudKey: () => false },
    );
    expect(receipt.decision).toBe('hold_then_local');
  });
});
