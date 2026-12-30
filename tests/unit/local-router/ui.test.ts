// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalRouterInspector } from '@/components/local-router/LocalRouterInspector';
import { evaluateJob, fetchStatus } from '@/components/local-router/api';
import { PRESETS, buildPreset, egressFor } from '@/components/local-router/presets';
import { getDefaultCatalog, getDefaultPolicy } from '@/lib/local-router/defaults';
import { routeJob } from '@/lib/local-router/engine';
import type { LocalRuntimeSnapshot, RouterPolicy, RoutingReceipt } from '@/lib/local-router/types';

const catalog = getDefaultCatalog();
const live: LocalRuntimeSnapshot = { probedAt: '2026-12-30T09:00:00Z', models: { 'local-coder-example': { status: 'ready', activeSeats: 0 } } };
const route = (job: Parameters<typeof routeJob>[0], snapshot: LocalRuntimeSnapshot, policy = getDefaultPolicy(), key = true) =>
  routeJob(job, catalog, snapshot, policy, { hasCloudKey: () => key });

describe('examples against the real engine', () => {
  it.each([
    ['bug-fix-ready', 'local'], ['private-seat', 'refuse'], ['private-direct', 'local'], ['busy-slot', 'wait_local'],
    ['on-demand', 'hold_then_local'], ['plan-review', 'cloud'], ['untested', 'cloud'],
  ])('%s gives %s with the built-in profiles', (id, decision) => {
    const built = buildPreset(PRESETS.find((p) => p.id === id)!, catalog.models);
    expect(route(built.job, built.runtimeSnapshot).decision).toBe(decision);
  });
  it('covers every preset', () => expect(PRESETS).toHaveLength(7));
  it('never offers an unstoppable path as switched off', () => {
    const { job } = buildPreset(PRESETS.find((p) => p.id === 'private-seat')!, catalog.models);
    expect(job.mitigatedEgressIds).not.toContain('question_cards');
    expect(egressFor(catalog.models, 'direct')).toEqual([]);
  });
});

describe('page', () => {
  let container: HTMLDivElement;
  let root: Root;
  let policy: RouterPolicy;
  let posts: Array<{ path: string; body: Record<string, unknown> }>;
  let reply: (path: string, body: Record<string, unknown>) => Promise<{ status: number; data: unknown }>;
  const $ = (sel: string) => container.querySelector<HTMLElement>(sel)!;
  const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text)!;
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });
  const click = async (el: HTMLElement) => { await act(async () => el.click()); await settle(); };
  const badge = () => $('[data-testid="verdict-badge"]')?.textContent;

  beforeEach(async () => {
    vi.useFakeTimers();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    policy = getDefaultPolicy(); posts = [];
    reply = async (path, body) => {
      if (path === 'status') return { status: 200, data: { success: true, policy, catalog, runtimeSnapshot: live, configuredCloudProviders: ['openai'], recentReceipts: [], profileSource: { usingExamples: true }, warnings: [] } };
      if (path === 'policy') { policy = { ...policy, ...body, updatedAt: '2026-12-30T10:00:00Z' }; return { status: 200, data: { success: true, policy } }; }
      return { status: 200, data: { success: true, receipt: route(body.job as never, (body.runtimeSnapshot as LocalRuntimeSnapshot) ?? live, policy) } };
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
      const path = url.split('/').pop()!;
      const body = JSON.parse(init?.body ?? '{}');
      if (init?.body) posts.push({ path, body });
      const { status, data } = await reply(path, body);
      return { ok: status < 400, status, json: async () => data };
    }));
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });
  const open = async () => { await act(async () => root.render(createElement(LocalRouterInspector))); await settle(); };

  it('checks a job on the live state as soon as it opens', async () => {
    await open();
    expect(badge()).toBe('LOCAL · $0');
    expect(posts).toHaveLength(1);
    expect(posts[0].body).not.toHaveProperty('runtimeSnapshot');
    expect(posts[0].body).not.toHaveProperty('record');
  });

  it('shows the verdict, checks, fixes and what would flip it for a refused private seat', async () => {
    await open();
    await click($('[data-testid="preset-private-seat"]'));
    expect(badge()).toBe('REFUSED');
    expect($('[data-testid="verdict-checks"]').querySelectorAll('li')).toHaveLength(2);
    expect($('[data-testid="verdict-rejected"]').textContent).toContain('Use direct execution mode when zero data may leave the PC');
    expect($('[data-testid="verdict-flip"]').textContent).toContain('Switch to direct execution mode');
    const locked = [...container.querySelectorAll<HTMLInputElement>('[data-testid="egress"] input')].filter((i) => i.disabled);
    expect(locked).toHaveLength(1);
    expect(locked[0].checked).toBe(false);
    await click(button('Direct call'));
    expect(badge()).toBe('LOCAL · $0');
    expect((posts.at(-1)!.body.job as { mitigatedEgressIds: string[] }).mitigatedEgressIds).toEqual([]);
  });

  it('saves receipts for the live state only, and lists the new one', async () => {
    await open();
    await click($('[data-testid="preset-busy-slot"]'));
    expect(badge()).toBe('WAIT LOCAL');
    expect((button('Save receipt') as HTMLButtonElement).disabled).toBe(true);
    await click(button('Live'));
    const before = posts.length;
    await click(button('Save receipt'));
    expect(posts.slice(before).map((p) => p.body.record)).toEqual([true]);
    expect($('[data-testid="receipts-panel"]').querySelectorAll('li')).toHaveLength(1);
  });

  it('lets only the newest question write its answer', async () => {
    await open();
    const normal = reply;
    let release!: () => void;
    reply = async (path, body) => {
      if ((body.job as { jobKind: string }).jobKind === 'plan_review') await new Promise<void>((r) => { release = r; });
      return normal(path, body);
    };
    await click(button('Plan review'));
    await click(button('Bug fixing'));
    expect(badge()).toBe('LOCAL · $0');
    await act(async () => release()); await settle();
    expect(badge()).toBe('LOCAL · $0');
  });

  it('shows ratings, live state and what leaves the PC for each model', async () => {
    await open();
    const coder = $('[data-testid="model-local-coder-example"]').textContent!;
    for (const text of ['Ready', 'Plan reviewAvoid', 'Image readingNot tried', 'You cannot switch this off']) expect(coder).toContain(text);
    expect($('[data-testid="model-cloud-medium-openai"]').textContent).toContain('Key saved');
    expect($('[data-testid="model-cloud-high-anthropic"]').textContent).toContain('No key');
  });

  it('saves the policy and checks the job again under it', async () => {
    await open();
    const save = () => button('Save policy') as HTMLButtonElement;
    expect(save().disabled).toBe(true);
    await click($('input[value="auto"]'));
    const before = posts.length;
    await click(save());
    expect(posts.slice(before).map((p) => p.path)).toEqual(['policy', 'evaluate']);
    expect(posts[before].body).toEqual({ mode: 'auto', allowCheckRatingLocal: true, allowNotTriedLocal: false });
    expect(save().disabled).toBe(true);
  });

  it('says that no mode switches a model yet', async () => {
    await open();
    const form = $('[data-testid="policy-form"]').textContent!;
    expect(form).toContain('This version never switches a model');
    expect(form.match(/Not active yet: it suggests only/g)).toHaveLength(2);
  });

  it('shows the warning when the named profile file is missing', async () => {
    const normal = reply;
    reply = async (path, body) => {
      const answer = await normal(path, body);
      if (path === 'status') Object.assign(answer.data as object, { warnings: ['LOCAL_ROUTER_PROFILES_PATH names a file that does not exist, so example profiles are in use.'], overrideMissing: true });
      return answer;
    };
    await open();
    expect(container.textContent).toContain('names a file that does not exist');
  });

  it('shows a damaged profile file as an error, with no verdict', async () => {
    reply = async () => ({ status: 500, data: { success: false, error: 'The profile file is not valid JSON.' } });
    await open();
    expect($('[role="alert"]').textContent).toContain('The profile file is not valid JSON.');
    expect($('[data-testid="verdict-panel"]')).toBeNull();
  });

  it('takes the old verdict away when the profile file breaks later', async () => {
    await open();
    expect(badge()).toBe('LOCAL · $0');
    const working = reply;
    reply = async () => ({ status: 500, data: { success: false, error: 'The profile file is not valid JSON.' } });
    await click(button('Check again'));
    expect($('[role="alert"]').textContent).toContain('The profile file is not valid JSON.');
    expect(badge()).toBeUndefined();
    reply = working;
    await click(button('Check again'));
    expect(badge()).toBe('LOCAL · $0');
  });

  it('replaces the old verdict when a check fails', async () => {
    await open();
    reply = async () => ({ status: 400, data: { success: false, error: 'Invalid job: no' } });
    await click(button('Writing'));
    expect($('[data-testid="verdict-panel"]').textContent).toContain('Invalid job: no');
    expect(badge()).toBeUndefined();
  });

  it('refuses answers it does not recognise', async () => {
    reply = async (path) => ({ status: 200, data: path === 'status' ? { success: true } : { success: true, receipt: { decision: 'maybe' } as unknown as RoutingReceipt } });
    await expect(fetchStatus()).rejects.toThrow('incomplete');
    await expect(evaluateJob({ job: PRESETS[0].job })).rejects.toThrow('does not recognise');
  });
});
