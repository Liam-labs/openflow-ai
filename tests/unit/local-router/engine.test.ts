import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CATALOG,
  getBuiltInCloudFallbacks,
  getDefaultCatalog,
  getDefaultPolicy,
  LocalRouterValidationError,
  PROFILE_SCHEMA_VERSION,
  routeJob,
  type JobProfile,
  type LocalRuntimeSnapshot,
  type ModelProfile,
  type ProfileCatalog,
  type RouterPolicy,
} from '@/lib/local-router';

const FIXED_NOW = () => new Date('2026-12-30T05:00:00.000Z');

function baseJob(overrides: Partial<JobProfile> = {}): JobProfile {
  return {
    jobKind: 'bug_fixing',
    privacy: 'standard',
    executionMode: 'direct',
    mitigatedEgressIds: [],
    estimatedInputTokens: 8000,
    requiredInputModes: ['text'],
    requiresToolUse: true,
    ...overrides,
  };
}

function runtimeWith(
  models: LocalRuntimeSnapshot['models'],
  defaultLocalStatus: LocalRuntimeSnapshot['defaultLocalStatus'] = 'offline',
): LocalRuntimeSnapshot {
  return {
    probedAt: '2026-12-30T05:00:00.000Z',
    models,
    defaultLocalStatus,
  };
}

function makeCatalog(models: ModelProfile[], source = 'synthetic-test'): ProfileCatalog {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    updatedAt: '2026-12-30T00:00:00Z',
    source,
    jobKinds: [
      'code_changes',
      'bug_fixing',
      'data_extraction',
      'writing',
      'plan_review',
      'image_reading',
    ],
    models,
  };
}

const SYNTHETIC_LOCAL_HOLD: ModelProfile = {
  modelId: 'synth-local-coder',
  label: 'Synthetic Local Coder',
  provider: 'llamacpp',
  local: true,
  contextWindow: 65536,
  inputModes: ['text'],
  toolUse: true,
  maxConcurrentSeats: 1,
  minFreeRamGb: 16,
  usualLoadSeconds: { min: 10, max: 25 },
  activationMode: 'on_demand_hold',
  costTier: 'free_local',
  jobs: {
    code_changes: { rating: 'good', evidence: 'benchmark' },
    bug_fixing: { rating: 'good', evidence: 'benchmark' },
    data_extraction: { rating: 'good', evidence: 'real_session' },
    writing: { rating: 'check', evidence: 'real_session', note: 'Review tone first.' },
    plan_review: { rating: 'avoid', evidence: 'benchmark', note: 'Escalate to cloud.' },
    image_reading: { rating: 'not_tried', evidence: 'none' },
  },
  leavesPc: [
    {
      id: 'channel_leave_summary',
      what: 'Leave summaries sent to cloud when enabled',
      scope: 'seat',
      stoppedBy: 'Disable cloud channel summaries',
      canStop: true,
    },
    {
      id: 'question_cards',
      what: 'Question cards forwarded through coordinator',
      scope: 'seat',
      stoppedBy: 'Use direct mode when nothing may leave the PC',
      canStop: false,
    },
  ],
};

const SYNTHETIC_LOCAL_AUTO: ModelProfile = {
  modelId: 'synth-local-auto',
  label: 'Synthetic Local Auto',
  provider: 'ollama',
  local: true,
  contextWindow: 32768,
  inputModes: ['text', 'image'],
  toolUse: true,
  maxConcurrentSeats: 1,
  minFreeRamGb: 8,
  usualLoadSeconds: { min: 4, max: 12 },
  activationMode: 'on_demand_auto',
  costTier: 'free_local',
  jobs: {
    bug_fixing: { rating: 'check', evidence: 'real_session' },
    image_reading: { rating: 'good', evidence: 'benchmark' },
    writing: { rating: 'good', evidence: 'none' },
  },
  leavesPc: [],
};

describe('Local-First Job Router — engine invariants', () => {
  it('routes a qualifying ready local model at $0 with plain-English receipt', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);
    const receipt = routeJob(
      baseJob({ jobKind: 'bug_fixing' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'ready', activeSeats: 0 } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW, receiptId: 'lr_test_1' },
    );

    expect(receipt.receiptId).toBe('lr_test_1');
    expect(receipt.decision).toBe('local');
    expect(receipt.mode).toBe('suggest');
    expect(receipt.chosen?.modelId).toBe('synth-local-coder');
    expect(receipt.chosen?.costLabel).toBe('$0 (local)');
    expect(receipt.warnings).toEqual([]);
    expect(receipt.headline).toContain('$0');
  });

  it('surfaces a review warning for "check" rating by default and escalates when policy disallows check', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);
    const rt = runtimeWith({ 'synth-local-coder': { status: 'ready', activeSeats: 0 } });

    const allowed = routeJob(baseJob({ jobKind: 'writing' }), catalog, rt, getDefaultPolicy(), {
      hasCloudKey: (p) => p === 'deepseek',
      now: FIXED_NOW,
    });
    expect(allowed.decision).toBe('local');
    expect(allowed.chosen?.rating).toBe('check');
    expect(allowed.warnings.some((w) => w.includes('Rated "check"'))).toBe(true);

    const strictPolicy: RouterPolicy = { ...getDefaultPolicy(), allowCheckRatingLocal: false };
    const escalated = routeJob(baseJob({ jobKind: 'writing' }), catalog, rt, strictPolicy, {
      hasCloudKey: (p) => p === 'deepseek',
      now: FIXED_NOW,
    });
    expect(escalated.decision).toBe('cloud');
    expect(escalated.chosen?.provider).toBe('deepseek');
  });

  it('warns when a local model is rated "good" with evidence="none"', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_AUTO]);
    const receipt = routeJob(
      baseJob({ jobKind: 'writing' }),
      catalog,
      runtimeWith({ 'synth-local-auto': { status: 'ready' } }),
      getDefaultPolicy(),
      { hasCloudKey: () => false, now: FIXED_NOW },
    );

    expect(receipt.decision).toBe('local');
    expect(receipt.warnings.some((w) => w.includes('no benchmark or real-session evidence'))).toBe(true);
  });

  it('never routes "avoid" or "not_tried" local models locally by default', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);
    const rt = runtimeWith({ 'synth-local-coder': { status: 'ready' } });

    // plan_review is 'avoid' -> escalates to cloud
    const avoidReceipt = routeJob(
      baseJob({ jobKind: 'plan_review' }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'openai', now: FIXED_NOW },
    );
    expect(avoidReceipt.decision).toBe('cloud');
    expect(avoidReceipt.chosen?.provider).toBe('openai');
    expect(avoidReceipt.rejected.some((r) => r.modelId === 'synth-local-coder' && r.reasons.some((x) => x.includes('avoid')))).toBe(true);

    // omitted/not_tried job on default catalog's untested model -> refuses when no cloud keys
    const untestedOnly = makeCatalog([
      DEFAULT_CATALOG.models.find((m) => m.modelId === 'local-untested-example')!,
    ]);
    const notTriedReceipt = routeJob(
      baseJob({ jobKind: 'code_changes' }),
      untestedOnly,
      runtimeWith({ 'local-untested-example': { status: 'ready' } }),
      getDefaultPolicy(),
      { hasCloudKey: () => false, now: FIXED_NOW },
    );
    expect(notTriedReceipt.decision).toBe('refuse');
    expect(notTriedReceipt.rejected[0]?.reasons.some((r) => r.includes('not_tried'))).toBe(true);
  });

  it('enforces strict 1.25x context window headroom and capability gates', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);
    const rt = runtimeWith({ 'synth-local-coder': { status: 'ready' } });

    // 65536 / 1.25 = 52428.8 -> 52428 passes (ceil(52428*1.25)=65535), 52429 fails (ceil=65537)
    const okCtx = routeJob(
      baseJob({ estimatedInputTokens: 52428 }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(okCtx.decision).toBe('local');

    const tooBigCtx = routeJob(
      baseJob({ estimatedInputTokens: 52429 }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'openai', now: FIXED_NOW },
    );
    expect(tooBigCtx.decision).toBe('cloud');
    expect(tooBigCtx.rejected.find((r) => r.modelId === 'synth-local-coder')?.reasons.some((r) => r.includes('1.25x'))).toBe(true);

    // Image input rejected on text-only local model
    const visionJob = routeJob(
      baseJob({ jobKind: 'bug_fixing', requiredInputModes: ['text', 'image'] }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'openai', now: FIXED_NOW },
    );
    expect(visionJob.decision).toBe('cloud');
    expect(visionJob.rejected.find((r) => r.modelId === 'synth-local-coder')?.reasons.some((r) => r.includes('image'))).toBe(true);
  });

  it('HARD PRIVACY: local_only unconditionally blocks cloud and never lets mitigatedEgressIds bypass canStop=false', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);
    const rt = runtimeWith({ 'synth-local-coder': { status: 'ready' } });

    // Seat mode with NO mitigations -> refused (both channel_leave_summary and question_cards block)
    const seatBlocked = routeJob(
      baseJob({ privacy: 'local_only', executionMode: 'seat', mitigatedEgressIds: [] }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(seatBlocked.decision).toBe('refuse');
    expect(seatBlocked.chosen).toBeNull();
    expect(seatBlocked.rejected[0]?.privacyFixes.length).toBeGreaterThanOrEqual(2);

    // Adversarial attempt: caller tries to pass canStop=false id ('question_cards') in mitigatedEgressIds!
    const bypassAttempt = routeJob(
      baseJob({
        privacy: 'local_only',
        executionMode: 'seat',
        mitigatedEgressIds: ['channel_leave_summary', 'question_cards'],
      }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(bypassAttempt.decision).toBe('refuse');
    expect(bypassAttempt.chosen).toBeNull();
    expect(bypassAttempt.rejected[0]?.reasons.some((r) => r.includes('question_cards'))).toBe(true);

    // Same model in direct mode -> seat-only egress items do NOT apply, so local_only succeeds!
    const directAllowed = routeJob(
      baseJob({ privacy: 'local_only', executionMode: 'direct', mitigatedEgressIds: [] }),
      catalog,
      rt,
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(directAllowed.decision).toBe('local');
    expect(directAllowed.chosen?.modelId).toBe('synth-local-coder');

    // If local is offline under local_only, MUST refuse (NEVER escalate to cloud even when cloud keys exist)
    const offlineLocalOnly = routeJob(
      baseJob({ privacy: 'local_only', executionMode: 'direct' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'offline' } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(offlineLocalOnly.decision).toBe('refuse');
    expect(offlineLocalOnly.chosen).toBeNull();
  });

  it('HARD PRIVACY: canStop=true egress item allows seat once mitigated', () => {
    const stoppableOnly: ModelProfile = {
      ...SYNTHETIC_LOCAL_HOLD,
      leavesPc: [
        {
          id: 'channel_leave_summary',
          what: 'Leave summaries sent to cloud when enabled',
          scope: 'seat',
          stoppedBy: 'Disable cloud channel summaries',
          canStop: true,
        },
      ],
    };
    const catalog = makeCatalog([stoppableOnly]);
    const rt = runtimeWith({ 'synth-local-coder': { status: 'ready' } });

    const unmitigated = routeJob(
      baseJob({ privacy: 'local_only', executionMode: 'seat', mitigatedEgressIds: [] }),
      catalog,
      rt,
      getDefaultPolicy(),
      { now: FIXED_NOW },
    );
    expect(unmitigated.decision).toBe('refuse');

    const mitigated = routeJob(
      baseJob({
        privacy: 'local_only',
        executionMode: 'seat',
        mitigatedEgressIds: ['channel_leave_summary'],
      }),
      catalog,
      rt,
      getDefaultPolicy(),
      { now: FIXED_NOW },
    );
    expect(mitigated.decision).toBe('local');
  });

  it('CRITICAL: busy local slot returns wait_local and NEVER falls back to cloud', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);

    const explicitBusy = routeJob(
      baseJob({ privacy: 'standard', jobKind: 'bug_fixing' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'busy', activeSeats: 1 } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(explicitBusy.decision).toBe('wait_local');
    expect(explicitBusy.chosen?.modelId).toBe('synth-local-coder');
    expect(explicitBusy.chosen?.local).toBe(true);

    // Even if status says 'ready', activeSeats >= maxConcurrentSeats MUST produce wait_local
    const fullSlot = routeJob(
      baseJob({ privacy: 'standard', jobKind: 'bug_fixing' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'ready', activeSeats: 1 } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(fullSlot.decision).toBe('wait_local');
    expect(fullSlot.chosen?.local).toBe(true);
  });

  it('handles on_demand_hold semantics across direct unheld, direct held, seat, and on_demand_auto', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);

    // Unheld direct call -> hold_then_local with load estimate
    const unheldDirect = routeJob(
      baseJob({ executionMode: 'direct' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'on_demand', freeRamGb: 24, heldForCaller: false } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(unheldDirect.decision).toBe('hold_then_local');
    expect(unheldDirect.chosen?.modelId).toBe('synth-local-coder');
    expect(unheldDirect.headline).toContain('10–25s');

    // Held direct call -> local
    const heldDirect = routeJob(
      baseJob({ executionMode: 'direct' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'on_demand', freeRamGb: 24, heldForCaller: true } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(heldDirect.decision).toBe('local');

    // Managed seat call on standard privacy -> local (session manager acquires hold automatically)
    const seatCall = routeJob(
      baseJob({ executionMode: 'seat', privacy: 'standard' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'on_demand', freeRamGb: 24, heldForCaller: false } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(seatCall.decision).toBe('local');

    // on_demand_auto on direct call -> local
    const autoCatalog = makeCatalog([SYNTHETIC_LOCAL_AUTO]);
    const autoDirect = routeJob(
      baseJob({ jobKind: 'image_reading', requiredInputModes: ['text', 'image'], executionMode: 'direct' }),
      autoCatalog,
      runtimeWith({ 'synth-local-auto': { status: 'on_demand', freeRamGb: 12 } }),
      getDefaultPolicy(),
      { now: FIXED_NOW },
    );
    expect(autoDirect.decision).toBe('local');
  });

  it('enforces host-accurate RAM rule: unknown freeRamGb warns (does not reject), verified low RAM rejects', () => {
    const catalog = makeCatalog([SYNTHETIC_LOCAL_HOLD, ...getBuiltInCloudFallbacks()]);

    // freeRamGb: null -> warn, NOT rejected
    const unknownRam = routeJob(
      baseJob({ executionMode: 'direct' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'on_demand', freeRamGb: null, heldForCaller: true } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(unknownRam.decision).toBe('local');
    expect(unknownRam.checks.some((c) => c.gate === 'ram' && c.status === 'warn')).toBe(true);

    // Verified low host RAM (10 GB < 16 GB) -> rejected, escalates to cloud on standard
    const lowRam = routeJob(
      baseJob({ executionMode: 'direct', privacy: 'standard' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'on_demand', freeRamGb: 10, heldForCaller: true } }),
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'deepseek', now: FIXED_NOW },
    );
    expect(lowRam.decision).toBe('cloud');
    expect(lowRam.rejected.find((r) => r.modelId === 'synth-local-coder')?.reasons.some((r) => r.includes('Insufficient host RAM'))).toBe(true);

    // Explicit insufficient_ram status -> rejected (refuse under local_only)
    const explicitOom = routeJob(
      baseJob({ executionMode: 'direct', privacy: 'local_only' }),
      catalog,
      runtimeWith({ 'synth-local-coder': { status: 'insufficient_ram' } }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(explicitOom.decision).toBe('refuse');
  });

  it('applies exact multi-model ordering: runnable local (good > check) -> hold_then_local -> wait_local -> cloud -> refuse', () => {
    const catalog = makeCatalog([
      SYNTHETIC_LOCAL_HOLD, // bug_fixing = good, on_demand_hold
      SYNTHETIC_LOCAL_AUTO, // bug_fixing = check, on_demand_auto
      ...getBuiltInCloudFallbacks(),
    ]);

    // When good model is busy AND check model is ready -> runnable local ('check') wins over wait_local
    const runnableBeatsBusy = routeJob(
      baseJob({ jobKind: 'bug_fixing', executionMode: 'direct' }),
      catalog,
      runtimeWith({
        'synth-local-coder': { status: 'busy', activeSeats: 1 },
        'synth-local-auto': { status: 'ready', activeSeats: 0 },
      }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(runnableBeatsBusy.decision).toBe('local');
    expect(runnableBeatsBusy.chosen?.modelId).toBe('synth-local-auto');

    // When BOTH are ready -> 'good' beats 'check'
    const goodBeatsCheck = routeJob(
      baseJob({ jobKind: 'bug_fixing', executionMode: 'direct' }),
      catalog,
      runtimeWith({
        'synth-local-coder': { status: 'ready', activeSeats: 0 },
        'synth-local-auto': { status: 'ready', activeSeats: 0 },
      }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(goodBeatsCheck.decision).toBe('local');
    expect(goodBeatsCheck.chosen?.modelId).toBe('synth-local-coder');

    // When good model is on_demand_hold (unheld direct) and check model is busy -> hold_then_local beats wait_local
    const holdBeatsBusy = routeJob(
      baseJob({ jobKind: 'bug_fixing', executionMode: 'direct' }),
      catalog,
      runtimeWith({
        'synth-local-coder': { status: 'on_demand', freeRamGb: 24, heldForCaller: false },
        'synth-local-auto': { status: 'busy', activeSeats: 1 },
      }),
      getDefaultPolicy(),
      { hasCloudKey: () => true, now: FIXED_NOW },
    );
    expect(holdBeatsBusy.decision).toBe('hold_then_local');
    expect(holdBeatsBusy.chosen?.modelId).toBe('synth-local-coder');
  });

  it('prefers lowest-cost configured cloud fallback matching rating and refuses when unrecognised/unconfigured', () => {
    const catalog = getDefaultCatalog();
    const offline = runtimeWith({}, 'offline');

    // DeepSeek (low) and Anthropic (high) both configured for bug_fixing (both rated good) -> picks low-cost DeepSeek
    const cheapWins = routeJob(
      baseJob({ jobKind: 'bug_fixing' }),
      catalog,
      offline,
      getDefaultPolicy(),
      { hasCloudKey: (p) => p === 'deepseek' || p === 'anthropic', now: FIXED_NOW },
    );
    expect(cheapWins.decision).toBe('cloud');
    expect(cheapWins.chosen?.provider).toBe('deepseek');

    // No configured cloud key -> refuses cleanly with actionable whatWouldFlip
    const noKeys = routeJob(
      baseJob({ jobKind: 'bug_fixing' }),
      catalog,
      offline,
      getDefaultPolicy(),
      { hasCloudKey: () => false, now: FIXED_NOW },
    );
    expect(noKeys.decision).toBe('refuse');
    expect(noKeys.whatWouldFlip.some((w) => w.includes('API key'))).toBe(true);
  });

  it('rejects malformed job inputs cleanly with LocalRouterValidationError', () => {
    expect(() =>
      routeJob(
        { ...baseJob(), estimatedInputTokens: -5 },
        getDefaultCatalog(),
        runtimeWith({}),
        getDefaultPolicy(),
      ),
    ).toThrow(LocalRouterValidationError);

    expect(() =>
      routeJob(
        { ...baseJob(), jobKind: 'unknown_kind' as JobProfile['jobKind'] },
        getDefaultCatalog(),
        runtimeWith({}),
        getDefaultPolicy(),
      ),
    ).toThrow(LocalRouterValidationError);
  });
});
