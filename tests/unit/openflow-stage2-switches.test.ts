import { describe, it, expect, afterEach } from 'vitest';
import { createSprintDriver, type DriverDeps } from '@/lib/sprint-driver-runtime';
import { defaultDeps, overwatchScorerEnabled, registerOverwatchScorer } from '@/lib/sprint-overwatch-runtime';
import type { CollabTask } from '@/lib/types';

describe('OpenFlow Stage 2 switches', () => {
  afterEach(() => {
    registerOverwatchScorer(null);
  });

  it('sprint-driver falls back to posting to the channel when no lead, manager, or Riley escalation is configured', async () => {
    const said: Array<{ channelId: string; text: string; key: string; toParticipantId?: string; audience?: string }> = [];
    const t: CollabTask = {
      id: 't1', channelId: 'ch1', sprintId: 's1', title: 'Task 1', status: 'done',
      assigneeId: 'p1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    } as CollabTask;
    const deps: DriverDeps = {
      config: async () => ({ channels: ['ch1'], modes: { ch1: 'on' } }),
      board: async () => ({
        tasks: [t],
        phases: [],
        sprints: [{ id: 's1', channelId: 'ch1', name: 'Sprint 1', status: 'completed' } as never],
      }),
      members: async () => ({ members: [{ id: 'p1', name: 'Dev' }], ownerStates: new Map() }),
      say: async (input) => { said.push(input); },
      log: async () => {},
      now: () => Date.parse('2026-12-02T12:00:00Z'),
      resolveAskLead: async () => ({ kind: 'riley', channelName: 'OpenFlow' }),
      escalateNotice: async () => false,
    };
    const driver = createSprintDriver(deps);
    await driver.checkCloseout('ch1', 's1');
    expect(said).toHaveLength(1);
    expect(said[0].channelId).toBe('ch1');
    expect(said[0].audience).toBe('channel');
    expect(said[0].toParticipantId).toBeUndefined();
  });

  it('sprint-driver keeps escalating to Riley without channel fallback when escalation succeeds', async () => {
    const said: Array<unknown> = [];
    const escalated: Array<unknown> = [];
    const t: CollabTask = {
      id: 't1', channelId: 'ch1', sprintId: 's1', title: 'Task 1', status: 'done',
      assigneeId: 'p1', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
    } as CollabTask;
    const deps: DriverDeps = {
      config: async () => ({ channels: ['ch1'], modes: { ch1: 'on' } }),
      board: async () => ({
        tasks: [t],
        phases: [],
        sprints: [{ id: 's1', channelId: 'ch1', name: 'Sprint 1', status: 'completed' } as never],
      }),
      members: async () => ({ members: [{ id: 'p1', name: 'Dev' }], ownerStates: new Map() }),
      say: async (input) => { said.push(input); },
      log: async () => {},
      now: () => Date.parse('2026-12-02T12:00:00Z'),
      resolveAskLead: async () => ({ kind: 'riley', channelName: 'SG-1' }),
      escalateNotice: async (input) => { escalated.push(input); return true; },
    };
    const driver = createSprintDriver(deps);
    await driver.checkCloseout('ch1', 's1');
    expect(escalated).toHaveLength(1);
    expect(said).toHaveLength(0);
  });

  it('overwatch scorer is off by default when unconfigured and supports a pluggable scorer', async () => {
    expect(overwatchScorerEnabled({})).toBe(false);
    expect(overwatchScorerEnabled({ DEVFLOW_OVERWATCH_SCORER: 'off', DEVFLOW_JEV_URL: 'http://127.0.0.1:7007' })).toBe(false);
    expect(overwatchScorerEnabled({ DEVFLOW_OVERWATCH_SCORER: 'on' })).toBe(true);
    expect(overwatchScorerEnabled({ DEVFLOW_JEV_URL: 'http://127.0.0.1:7007' })).toBe(true);

    const prevScorer = process.env.DEVFLOW_OVERWATCH_SCORER;
    const prevUrl = process.env.DEVFLOW_JEV_URL;
    const prevKey = process.env.TYPESAFE_API_KEY;
    delete process.env.DEVFLOW_OVERWATCH_SCORER;
    delete process.env.DEVFLOW_JEV_URL;
    delete process.env.TYPESAFE_API_KEY;
    try {
      expect(await defaultDeps.jev()).toBeNull();
      const fakeCall = async () => ({ feature: { noul: 0.1 } });
      registerOverwatchScorer(async () => fakeCall);
      expect(overwatchScorerEnabled({})).toBe(true);
      expect(await defaultDeps.jev()).toBe(fakeCall);
    } finally {
      if (prevScorer !== undefined) process.env.DEVFLOW_OVERWATCH_SCORER = prevScorer;
      if (prevUrl !== undefined) process.env.DEVFLOW_JEV_URL = prevUrl;
      if (prevKey !== undefined) process.env.TYPESAFE_API_KEY = prevKey;
    }
  });
});
