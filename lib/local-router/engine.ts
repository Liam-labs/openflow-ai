/**
 * OpenFlow Local-First Job Router — Pure Deterministic Routing Engine
 *
 * `routeJob()` is side-effect-free and enforces strict safety invariants:
 * 1. Validate job, catalog, runtime state, and policy cleanly (never guess).
 * 2. Hard privacy gate (`local_only` excludes all cloud models; `canStop: false`
 *    egress items can never be bypassed by `mitigatedEgressIds`).
 * 3. Hard capability & 1.25x context-window headroom gates.
 * 4. Evidence-based per-job rating gate (`good`, `check`, `avoid`, `not_tried`).
 * 5. Multi-model local ordering: runnable `local` -> `hold_then_local` -> `wait_local`
 *    (`busy` NEVER falls back to cloud) -> `cloud` (only if not `local_only` and
 *    key configured) -> `refuse`.
 * 6. Host-accurate RAM check: only rejects on verified host RAM or explicit
 *    `insufficient_ram`; unknown host RAM records a `warn` and lets the bridge check.
 */

import { randomUUID } from 'crypto';
import { keyConfigured } from '@/lib/model-features/resolve';
import {
  LocalRouterValidationError,
  validateJobProfile,
  validateProfileCatalog,
  validateRouterPolicy,
  validateRuntimeSnapshot,
} from './schema';
import {
  JOB_KIND_LABELS,
  RUNTIME_DETAIL,
  type ActivationMode,
  type ChosenModel,
  type CostTier,
  type EvaluateOptions,
  type JobAssessment,
  type JobEvidence,
  type JobProfile,
  type JobRating,
  type LocalRuntimeSnapshot,
  type ModelProfile,
  type ModelRuntimeState,
  type ProfileCatalog,
  type ReceiptCheck,
  type RejectedCandidate,
  type RouterPolicy,
  type RoutingReceipt,
  type RuntimeStatus,
} from './types';

const ROUTER_DETAILS = new Set<string>(Object.values(RUNTIME_DETAIL));

const CONTEXT_HEADROOM_FACTOR = 1.25;

const RATING_RANK: Record<JobRating, number> = {
  good: 0,
  check: 1,
  not_tried: 2,
  avoid: 3,
};

const EVIDENCE_RANK: Record<JobEvidence, number> = {
  benchmark: 0,
  real_session: 1,
  none: 2,
};

function defaultCostTier(model: ModelProfile): CostTier {
  return model.costTier ?? (model.local ? 'free_local' : 'medium');
}

function formatCostLabel(model: ModelProfile, waitingSlot = false): string {
  if (model.local) {
    return waitingSlot ? '$0 (local — waiting for slot)' : '$0 (local)';
  }
  const tier = defaultCostTier(model);
  if (tier === 'low') return 'Low cost (cloud)';
  if (tier === 'high') return 'High cost (cloud)';
  return 'Medium cost (cloud)';
}

function formatLoadEstimate(model: ModelProfile): string {
  if (!model.usualLoadSeconds) return '';
  const { min, max } = model.usualLoadSeconds;
  return min === max ? `~${min}s` : `${min}–${max}s`;
}

function assessmentFor(model: ModelProfile, jobKind: JobProfile['jobKind']): JobAssessment {
  return model.jobs[jobKind] ?? { rating: 'not_tried', evidence: 'none' };
}

function toChosenModel(model: ModelProfile, job: JobProfile, waitingSlot = false): ChosenModel {
  const assessment = assessmentFor(model, job.jobKind);
  const activationMode: ActivationMode = model.activationMode ?? 'always_ready';
  return {
    modelId: model.modelId,
    label: model.label,
    provider: model.provider,
    local: model.local,
    costTier: defaultCostTier(model),
    costLabel: formatCostLabel(model, waitingSlot),
    rating: assessment.rating,
    evidence: assessment.evidence,
    activationMode,
    ...(model.usualLoadSeconds ? { usualLoadSeconds: { ...model.usualLoadSeconds } } : {}),
  };
}

interface LocalCandidateEvaluation {
  model: ModelProfile;
  index: number;
  assessment: JobAssessment;
  runtime: ModelRuntimeState;
  effectiveStatus: RuntimeStatus;
  bucket: 'runnable_local' | 'hold_required' | 'busy';
  warnings: string[];
  checks: ReceiptCheck[];
}

interface CloudCandidateEvaluation {
  model: ModelProfile;
  index: number;
  assessment: JobAssessment;
  warnings: string[];
  checks: ReceiptCheck[];
}

function compareLocalCandidates(a: LocalCandidateEvaluation, b: LocalCandidateEvaluation): number {
  const ratingDiff = RATING_RANK[a.assessment.rating] - RATING_RANK[b.assessment.rating];
  if (ratingDiff !== 0) return ratingDiff;

  // Prefer already loaded (`ready`) over cold start (`on_demand`)
  const aReady = a.effectiveStatus === 'ready' ? 0 : 1;
  const bReady = b.effectiveStatus === 'ready' ? 0 : 1;
  if (aReady !== bReady) return aReady - bReady;

  const evidenceDiff = EVIDENCE_RANK[a.assessment.evidence] - EVIDENCE_RANK[b.assessment.evidence];
  if (evidenceDiff !== 0) return evidenceDiff;

  return a.index - b.index;
}

function compareCloudCandidates(
  a: CloudCandidateEvaluation,
  b: CloudCandidateEvaluation,
  preferCostOrder: CostTier[],
): number {
  const ratingDiff = RATING_RANK[a.assessment.rating] - RATING_RANK[b.assessment.rating];
  if (ratingDiff !== 0) return ratingDiff;

  const costIndex = (m: ModelProfile) => {
    const idx = preferCostOrder.indexOf(defaultCostTier(m));
    return idx === -1 ? preferCostOrder.length : idx;
  };
  const costDiff = costIndex(a.model) - costIndex(b.model);
  if (costDiff !== 0) return costDiff;

  const evidenceDiff = EVIDENCE_RANK[a.assessment.evidence] - EVIDENCE_RANK[b.assessment.evidence];
  if (evidenceDiff !== 0) return evidenceDiff;

  return a.index - b.index;
}

function checkCapabilitiesAndContext(
  model: ModelProfile,
  job: JobProfile,
): { ok: true; checks: ReceiptCheck[] } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  const checks: ReceiptCheck[] = [];

  const missingModes = job.requiredInputModes.filter((m) => !model.inputModes.includes(m));
  if (missingModes.length > 0) {
    reasons.push(`Missing required input mode(s): ${missingModes.join(', ')}`);
  } else {
    checks.push({
      gate: 'capabilities',
      status: 'pass',
      message: `Supports required input mode(s): ${job.requiredInputModes.join(', ')}.`,
    });
  }

  if (job.requiresToolUse && !model.toolUse) {
    reasons.push('Model does not support tool use required by this job');
  } else if (job.requiresToolUse) {
    checks.push({
      gate: 'tool_use',
      status: 'pass',
      message: 'Supports tool use.',
    });
  }

  const requiredTokens = Math.ceil(job.estimatedInputTokens * CONTEXT_HEADROOM_FACTOR);
  if (model.contextWindow < requiredTokens) {
    reasons.push(
      `Context window (${model.contextWindow.toLocaleString()} tokens) is below the 1.25x headroom needed (${requiredTokens.toLocaleString()} tokens)`,
    );
  } else {
    checks.push({
      gate: 'context',
      status: 'pass',
      message: `Context window (${model.contextWindow.toLocaleString()} tokens) meets the 1.25x headroom (${requiredTokens.toLocaleString()} tokens).`,
    });
  }

  return reasons.length > 0 ? { ok: false, reasons } : { ok: true, checks };
}

function uniqueStrings(items: string[]): string[] {
  return Array.from(new Set(items.filter((s) => s.trim().length > 0)));
}

/**
 * Pure deterministic local-first job router.
 */
export function routeJob(
  rawJob: JobProfile,
  rawCatalog: ProfileCatalog,
  rawRuntimeState: LocalRuntimeSnapshot,
  rawPolicy: RouterPolicy,
  options: EvaluateOptions = {},
): RoutingReceipt {
  const vJob = validateJobProfile(rawJob);
  if (!vJob.ok) {
    throw new LocalRouterValidationError(`Invalid job profile: ${vJob.errors.join('; ')}`, vJob.errors);
  }
  const vCatalog = validateProfileCatalog(rawCatalog);
  if (!vCatalog.ok) {
    throw new LocalRouterValidationError(
      `Invalid profile catalog: ${vCatalog.errors.join('; ')}`,
      vCatalog.errors,
    );
  }
  const vRuntime = validateRuntimeSnapshot(rawRuntimeState);
  if (!vRuntime.ok) {
    throw new LocalRouterValidationError(
      `Invalid runtime snapshot: ${vRuntime.errors.join('; ')}`,
      vRuntime.errors,
    );
  }
  const vPolicy = validateRouterPolicy(rawPolicy);
  if (!vPolicy.ok) {
    throw new LocalRouterValidationError(
      `Invalid router policy: ${vPolicy.errors.join('; ')}`,
      vPolicy.errors,
    );
  }

  const job = vJob.value;
  const catalog = vCatalog.value;
  const runtimeState = vRuntime.value;
  const policy = vPolicy.value;
  const hasCloudKey = options.hasCloudKey ?? ((provider: string) => keyConfigured(provider));
  const now = options.now ? options.now() : new Date();
  const receiptId = options.receiptId ?? `lr_${randomUUID()}`;
  const timestamp = now.toISOString();
  const catalogSource = catalog.source ?? 'unknown';
  const jobLabel = JOB_KIND_LABELS[job.jobKind];
  const mitigatedSet = new Set(job.mitigatedEgressIds);

  const localModels: Array<{ model: ModelProfile; index: number }> = [];
  const cloudModels: Array<{ model: ModelProfile; index: number }> = [];
  catalog.models.forEach((model, index) => {
    if (model.local) localModels.push({ model, index });
    else cloudModels.push({ model, index });
  });

  const runnableLocal: LocalCandidateEvaluation[] = [];
  const holdRequired: LocalCandidateEvaluation[] = [];
  const busyLocal: LocalCandidateEvaluation[] = [];
  const rejected: RejectedCandidate[] = [];

  // Track global flip hints from rejected local models
  const localFlipHints: string[] = [];

  for (const { model, index } of localModels) {
    const reasons: string[] = [];
    const privacyFixes: string[] = [];
    const checks: ReceiptCheck[] = [];
    const warnings: string[] = [];

    // 1. Hard Privacy Gate (for local_only jobs)
    const applicableEgress = model.leavesPc.filter(
      (item) => item.scope === 'both' || item.scope === job.executionMode,
    );
    if (job.privacy === 'local_only') {
      const blockedEgress = applicableEgress.filter(
        (item) => !item.canStop || !mitigatedSet.has(item.id),
      );
      if (blockedEgress.length > 0) {
        for (const item of blockedEgress) {
          if (!item.canStop) {
            reasons.push(
              `Privacy block (${item.id}): ${item.what} — cannot be turned off in ${job.executionMode} mode (${item.stoppedBy})`,
            );
            privacyFixes.push(item.stoppedBy);
            localFlipHints.push(
              `${model.label}: ${item.stoppedBy} (${item.id} cannot be disabled in ${job.executionMode} mode).`,
            );
          } else {
            reasons.push(
              `Privacy block (${item.id}): ${item.what} — stop by: ${item.stoppedBy}`,
            );
            privacyFixes.push(`${item.stoppedBy} (mitigate "${item.id}")`);
            localFlipHints.push(
              `${model.label}: ${item.stoppedBy} (mark "${item.id}" mitigated).`,
            );
          }
        }
      } else {
        checks.push({
          gate: 'privacy',
          status: 'pass',
          message:
            applicableEgress.length === 0
              ? `Local-only privacy satisfied in ${job.executionMode} mode (no applicable egress paths).`
              : `Local-only privacy satisfied in ${job.executionMode} mode (all ${applicableEgress.length} stoppable egress item(s) mitigated).`,
        });
      }
    } else {
      checks.push({
        gate: 'privacy',
        status: 'pass',
        message: 'Standard privacy mode (cloud fallback permitted if local cannot handle the job).',
      });
    }

    // 2. Hard Capabilities & Context Gate
    const capRes = checkCapabilitiesAndContext(model, job);
    if (!capRes.ok) {
      reasons.push(...capRes.reasons);
    } else {
      checks.push(...capRes.checks);
    }

    // 3. Evidence-Based Rating Gate
    const assessment = assessmentFor(model, job.jobKind);
    if (assessment.rating === 'avoid') {
      reasons.push(
        `Rated "avoid" for ${jobLabel}${assessment.note ? ` (${assessment.note})` : ''}`,
      );
      localFlipHints.push(
        `${model.label} is rated "avoid" for ${jobLabel}; benchmark a stronger local model or allow cloud.`,
      );
    } else if (assessment.rating === 'not_tried') {
      if (!policy.allowNotTriedLocal) {
        reasons.push(
          `Not yet tested for ${jobLabel} (rating: not_tried); test and rate it before relying on local routing`,
        );
        localFlipHints.push(
          `Test and rate ${model.label} for ${jobLabel} (currently not_tried) in your local profile file.`,
        );
      } else {
        const msg = `${model.label} is rated "not_tried" for ${jobLabel} — allowed only because policy permits untested local models.`;
        warnings.push(msg);
        checks.push({ gate: 'rating', status: 'warn', message: msg });
      }
    } else if (assessment.rating === 'check') {
      if (!policy.allowCheckRatingLocal) {
        reasons.push(
          `Rated "check" for ${jobLabel}, and current policy escalates "check" jobs instead of running locally`,
        );
        localFlipHints.push(
          `Enable "allowCheckRatingLocal" in router policy to run ${model.label} locally with a review notice.`,
        );
      } else {
        const msg = `Rated "check" for ${jobLabel} (${assessment.evidence}) — review the output carefully before acting.${assessment.note ? ` Note: ${assessment.note}` : ''}`;
        warnings.push(msg);
        checks.push({ gate: 'rating', status: 'warn', message: msg });
      }
    } else {
      // rating === 'good'
      if (assessment.evidence === 'none') {
        const msg = `Rated "good" for ${jobLabel}, but no benchmark or real-session evidence is recorded yet.`;
        warnings.push(msg);
        checks.push({ gate: 'rating', status: 'warn', message: msg });
      } else {
        checks.push({
          gate: 'rating',
          status: 'pass',
          message: `Rated "good" for ${jobLabel} (evidence: ${assessment.evidence}).`,
        });
      }
    }

    // Reject if any of Privacy, Capabilities/Context, or Rating failed
    if (reasons.length > 0) {
      rejected.push({
        modelId: model.modelId,
        label: model.label,
        provider: model.provider,
        local: true,
        reasons,
        privacyFixes,
      });
      continue;
    }

    // 4. Local Availability, Concurrency Slot, Activation Mode & Host-Accurate RAM Gate
    const runtime: ModelRuntimeState = runtimeState.models[model.modelId] ?? {
      status: runtimeState.defaultLocalStatus ?? 'offline',
    };
    // Receipts are saved, so only the router's own wording may go into one.
    const detail = ROUTER_DETAILS.has(runtime.detail ?? '') ? runtime.detail : undefined;
    const activationMode: ActivationMode = model.activationMode ?? 'always_ready';
    const activeSeats = runtime.activeSeats ?? 0;
    const slotFull =
      model.maxConcurrentSeats !== undefined && activeSeats >= model.maxConcurrentSeats;

    // Explicit offline / insufficient_ram checks first unless slotFull marks it busy
    let effectiveStatus: RuntimeStatus = runtime.status;
    if (effectiveStatus !== 'offline' && effectiveStatus !== 'insufficient_ram' && slotFull) {
      effectiveStatus = 'busy';
    }

    if (effectiveStatus === 'offline') {
      rejected.push({
        modelId: model.modelId,
        label: model.label,
        provider: model.provider,
        local: true,
        reasons: [
          `Local runtime is offline${detail ? ` (${detail})` : ''}`,
        ],
        privacyFixes: [],
      });
      localFlipHints.push(`Start or bring ${model.label} online to run ${jobLabel} locally at $0.`);
      continue;
    }

    if (effectiveStatus === 'insufficient_ram') {
      rejected.push({
        modelId: model.modelId,
        label: model.label,
        provider: model.provider,
        local: true,
        reasons: [
          `Host reported insufficient free RAM to load ${model.label}${model.minFreeRamGb !== undefined ? ` (needs ${model.minFreeRamGb} GB)` : ''}${detail ? ` — ${detail}` : ''}`,
        ],
        privacyFixes: [],
      });
      localFlipHints.push(
        `Free host RAM${model.minFreeRamGb !== undefined ? ` (at least ${model.minFreeRamGb} GB)` : ''} so ${model.label} can load locally.`,
      );
      continue;
    }

    if (effectiveStatus === 'busy') {
      const slotMsg =
        model.maxConcurrentSeats !== undefined
          ? `${Math.max(activeSeats, model.maxConcurrentSeats)}/${model.maxConcurrentSeats} slot(s) active`
          : 'runtime reported busy';
      checks.push({
        gate: 'availability',
        status: 'warn',
        message: `${model.label} is busy (${slotMsg}) — wait for the local slot rather than escalating to cloud.`,
      });
      busyLocal.push({
        model,
        index,
        assessment,
        runtime,
        effectiveStatus: 'busy',
        bucket: 'busy',
        warnings,
        checks,
      });
      continue;
    }

    if (effectiveStatus === 'on_demand') {
      // Host-accurate RAM check for on_demand loads ONLY when host RAM is verified
      if (model.minFreeRamGb !== undefined && model.minFreeRamGb > 0) {
        if (typeof runtime.freeRamGb === 'number' && Number.isFinite(runtime.freeRamGb)) {
          if (runtime.freeRamGb < model.minFreeRamGb) {
            rejected.push({
              modelId: model.modelId,
              label: model.label,
              provider: model.provider,
              local: true,
              reasons: [
                `Insufficient host RAM: ${runtime.freeRamGb} GB free reported, requires at least ${model.minFreeRamGb} GB to load`,
              ],
              privacyFixes: [],
            });
            localFlipHints.push(
              `Free at least ${model.minFreeRamGb} GB of host RAM (currently ${runtime.freeRamGb} GB) to load ${model.label}.`,
            );
            continue;
          }
          checks.push({
            gate: 'ram',
            status: 'pass',
            message: `Host RAM check passed (${runtime.freeRamGb} GB free >= ${model.minFreeRamGb} GB required).`,
          });
        } else {
          const ramWarn = `Host free RAM is unknown — the local runtime bridge will verify the ${model.minFreeRamGb} GB headroom before loading ${model.label}.`;
          warnings.push(ramWarn);
          checks.push({ gate: 'ram', status: 'warn', message: ramWarn });
        }
      }

      const loadEst = formatLoadEstimate(model);
      const loadSuffix = loadEst ? ` (usual cold load: ${loadEst})` : '';

      if (activationMode === 'on_demand_auto') {
        const msg = `${model.label} is on_demand and loads automatically on request${loadSuffix}.`;
        checks.push({ gate: 'availability', status: 'pass', message: msg });
        if (loadEst) warnings.push(`Cold start expected: ${model.label} usually takes ${loadEst} to load.`);
        runnableLocal.push({
          model,
          index,
          assessment,
          runtime,
          effectiveStatus: 'on_demand',
          bucket: 'runnable_local',
          warnings,
          checks,
        });
      } else if (runtime.heldForCaller === true || job.executionMode === 'seat') {
        const holdNote =
          runtime.heldForCaller === true
            ? 'caller already holds the runtime lease'
            : 'session manager acquires the control-socket hold automatically for seats';
        const msg = `${model.label} is on_demand (${holdNote})${loadSuffix}.`;
        checks.push({ gate: 'availability', status: 'pass', message: msg });
        if (loadEst) warnings.push(`Cold start expected: ${model.label} usually takes ${loadEst} to load.`);
        runnableLocal.push({
          model,
          index,
          assessment,
          runtime,
          effectiveStatus: 'on_demand',
          bucket: 'runnable_local',
          warnings,
          checks,
        });
      } else {
        // Unheld direct call to an on_demand_hold (or unexpected on_demand) model
        const msg = `${model.label} reports on_demand (loadable, not ready): a direct call will not load it until a control-socket hold is acquired${loadSuffix}.`;
        checks.push({ gate: 'availability', status: 'warn', message: msg });
        holdRequired.push({
          model,
          index,
          assessment,
          runtime,
          effectiveStatus: 'on_demand',
          bucket: 'hold_required',
          warnings,
          checks,
        });
      }
      continue;
    }

    // effectiveStatus === 'ready'
    checks.push({
      gate: 'availability',
      status: 'pass',
      message: `${model.label} is ready now ($0 local).`,
    });
    runnableLocal.push({
      model,
      index,
      assessment,
      runtime,
      effectiveStatus: 'ready',
      bucket: 'runnable_local',
      warnings,
      checks,
    });
  }

  runnableLocal.sort(compareLocalCandidates);
  holdRequired.sort(compareLocalCandidates);
  busyLocal.sort(compareLocalCandidates);

  // Order 1: Runnable local model -> 'local'
  if (runnableLocal.length > 0) {
    const winner = runnableLocal[0];
    const loadEst =
      winner.effectiveStatus === 'on_demand' ? formatLoadEstimate(winner.model) : '';
    const checkSuffix =
      winner.assessment.rating === 'check' ? ' — review the output before acting' : '';
    const loadSuffix = loadEst ? ` (cold load ${loadEst})` : '';
    const headline =
      winner.effectiveStatus === 'ready'
        ? `Use ${winner.model.label} locally at $0 for ${jobLabel}${checkSuffix}.`
        : `Use ${winner.model.label} locally at $0 for ${jobLabel} (loads on demand${loadSuffix})${checkSuffix}.`;

    const whatWouldFlip: string[] = [];
    if (winner.assessment.rating === 'check') {
      whatWouldFlip.push(
        'Set "allowCheckRatingLocal" to false in router policy to escalate "check"-rated jobs to cloud.',
      );
    }
    if (job.privacy === 'standard') {
      whatWouldFlip.push(
        `If ${winner.model.label} goes offline or fails a higher context/capability requirement, standard jobs escalate to a configured cloud model.`,
      );
    } else {
      whatWouldFlip.push(
        'If an unmitigated egress path is enabled in local_only mode, the router will refuse instead of escalating to cloud.',
      );
    }

    return {
      receiptId,
      timestamp,
      decision: 'local',
      mode: policy.mode,
      job,
      chosen: toChosenModel(winner.model, job),
      headline,
      warnings: uniqueStrings(winner.warnings),
      checks: winner.checks,
      rejected,
      whatWouldFlip: uniqueStrings(whatWouldFlip),
      catalogSource,
    };
  }

  // Order 2: On-demand hold required on direct call -> 'hold_then_local'
  if (holdRequired.length > 0) {
    const winner = holdRequired[0];
    const loadEst = formatLoadEstimate(winner.model);
    const loadSuffix = loadEst ? ` (usual load time ${loadEst})` : '';
    const headline = `Acquire a runtime hold for ${winner.model.label} first, then run ${jobLabel} locally at $0${loadSuffix}.`;
    return {
      receiptId,
      timestamp,
      decision: 'hold_then_local',
      mode: policy.mode,
      job,
      chosen: toChosenModel(winner.model, job),
      headline,
      warnings: uniqueStrings([
        ...winner.warnings,
        'Health status "on_demand" means the engine can be loaded via a hold, not that a direct call will load it automatically.',
      ]),
      checks: winner.checks,
      rejected,
      whatWouldFlip: uniqueStrings([
        `Acquire a control-socket hold for ${winner.model.label} (heldForCaller=true) to route directly as "local".`,
        'Run through a managed agent seat so the session manager acquires the hold automatically.',
      ]),
      catalogSource,
    };
  }

  // Order 3: Busy local slot -> 'wait_local' (NEVER falls back to cloud!)
  if (busyLocal.length > 0) {
    const winner = busyLocal[0];
    const capText =
      winner.model.maxConcurrentSeats !== undefined
        ? ` (${Math.max(winner.runtime.activeSeats ?? 0, winner.model.maxConcurrentSeats)}/${winner.model.maxConcurrentSeats} slot in use)`
        : '';
    const headline = `${winner.model.label} is busy${capText} — wait for the local slot instead of spending cloud credits.`;
    return {
      receiptId,
      timestamp,
      decision: 'wait_local',
      mode: policy.mode,
      job,
      chosen: toChosenModel(winner.model, job, true),
      headline,
      warnings: uniqueStrings([
        ...winner.warnings,
        'Local slot contention never triggers automatic cloud fallback.',
      ]),
      checks: winner.checks,
      rejected,
      whatWouldFlip: uniqueStrings([
        `Wait for the active job on ${winner.model.label} to finish so the local slot becomes ready.`,
        'Bring a second qualifying local model online if you need parallel local execution.',
      ]),
      catalogSource,
    };
  }

  // Order 4: Privacy hard stop — local_only NEVER escalates to cloud
  if (job.privacy === 'local_only') {
    const allPrivacyFixes = uniqueStrings(rejected.flatMap((r) => r.privacyFixes));
    const headline =
      localModels.length === 0
        ? `Refused: local_only job for ${jobLabel} has no local models configured (cloud is blocked).`
        : `Refused: no local model can safely handle this local_only ${jobLabel} job right now (cloud models are unconditionally excluded).`;

    const checks: ReceiptCheck[] = [
      {
        gate: 'privacy',
        status: 'pass',
        message: 'local_only privacy enforced: all cloud models excluded.',
      },
      {
        gate: 'local_candidates',
        status: 'fail',
        message: `All ${localModels.length} local model(s) were rejected by privacy, capability, rating, or runtime checks.`,
      },
    ];

    const flipHints = [
      ...allPrivacyFixes,
      ...localFlipHints,
      ...(job.executionMode === 'seat'
        ? ['Switch to direct execution mode if seat-only egress items cannot be disabled.']
        : []),
    ];

    return {
      receiptId,
      timestamp,
      decision: 'refuse',
      mode: policy.mode,
      job,
      chosen: null,
      headline,
      warnings: ['Cloud escalation is permanently disabled for local_only jobs.'],
      checks,
      rejected,
      whatWouldFlip: uniqueStrings(flipHints),
      catalogSource,
    };
  }

  // Order 5: Standard privacy -> evaluate configured cloud models
  const qualifiedCloud: CloudCandidateEvaluation[] = [];
  const cloudFlipHints: string[] = [];

  for (const { model, index } of cloudModels) {
    const reasons: string[] = [];
    const checks: ReceiptCheck[] = [];
    const warnings: string[] = [];

    const capRes = checkCapabilitiesAndContext(model, job);
    if (!capRes.ok) {
      reasons.push(...capRes.reasons);
    } else {
      checks.push(...capRes.checks);
    }

    const assessment = assessmentFor(model, job.jobKind);
    if (assessment.rating === 'avoid') {
      reasons.push(
        `Rated "avoid" for ${jobLabel}${assessment.note ? ` (${assessment.note})` : ''}`,
      );
    } else if (assessment.rating === 'check') {
      const msg = `Cloud model ${model.label} is rated "check" for ${jobLabel} — review output before acting.`;
      warnings.push(msg);
      checks.push({ gate: 'rating', status: 'warn', message: msg });
    } else if (assessment.rating === 'not_tried') {
      const msg = `Cloud model ${model.label} has no recorded rating for ${jobLabel} yet.`;
      warnings.push(msg);
      checks.push({ gate: 'rating', status: 'warn', message: msg });
    } else if (assessment.evidence === 'none') {
      const msg = `Cloud model ${model.label} is rated "good" for ${jobLabel}, but no benchmark or real-session evidence is recorded yet.`;
      warnings.push(msg);
      checks.push({ gate: 'rating', status: 'warn', message: msg });
    } else {
      checks.push({
        gate: 'rating',
        status: 'pass',
        message: `Rated "good" for ${jobLabel} (evidence: ${assessment.evidence}).`,
      });
    }

    const configured = hasCloudKey(model.provider);
    if (!configured) {
      reasons.push(`No API key configured for provider "${model.provider}"`);
      cloudFlipHints.push(`Add an API key for "${model.provider}" in Connections to unlock ${model.label}.`);
    } else {
      checks.push({
        gate: 'provider_key',
        status: 'pass',
        message: `API key is configured for provider "${model.provider}".`,
      });
    }

    if (reasons.length > 0) {
      rejected.push({
        modelId: model.modelId,
        label: model.label,
        provider: model.provider,
        local: false,
        reasons,
        privacyFixes: [],
      });
      continue;
    }

    qualifiedCloud.push({ model, index, assessment, warnings, checks });
  }

  qualifiedCloud.sort((a, b) => compareCloudCandidates(a, b, policy.preferCostOrder));

  if (qualifiedCloud.length > 0) {
    const winner = qualifiedCloud[0];
    const localSummary =
      localModels.length === 0
        ? 'no local models configured'
        : `no local model qualified or was available (${localModels.length} checked)`;
    const headline = `Escalate ${jobLabel} to ${winner.model.label} (${formatCostLabel(winner.model)}) because ${localSummary}.`;
    const checks: ReceiptCheck[] = [
      {
        gate: 'privacy',
        status: 'pass',
        message: 'Standard privacy mode allows cloud escalation.',
      },
      {
        gate: 'local_candidates',
        status: 'fail',
        message: `Local routing unavailable: ${localSummary}.`,
      },
      ...winner.checks,
    ];
    return {
      receiptId,
      timestamp,
      decision: 'cloud',
      mode: policy.mode,
      job,
      chosen: toChosenModel(winner.model, job),
      headline,
      warnings: uniqueStrings(winner.warnings),
      checks,
      rejected,
      whatWouldFlip: uniqueStrings([
        ...localFlipHints,
        'Mark the job as local_only to block cloud escalation altogether.',
      ]),
      catalogSource,
    };
  }

  // Order 6: No local model AND no configured cloud fallback -> 'refuse'
  const headline = `Refused: no local model can handle ${jobLabel} right now and no qualifying cloud provider has a configured API key.`;
  return {
    receiptId,
    timestamp,
    decision: 'refuse',
    mode: policy.mode,
    job,
    chosen: null,
    headline,
    warnings: [],
    checks: [
      {
        gate: 'local_candidates',
        status: 'fail',
        message: `All ${localModels.length} local model(s) were rejected or offline.`,
      },
      {
        gate: 'cloud_candidates',
        status: 'fail',
        message: `None of the ${cloudModels.length} cloud model(s) passed capability checks with a configured API key.`,
      },
    ],
    rejected,
    whatWouldFlip: uniqueStrings([...localFlipHints, ...cloudFlipHints]),
    catalogSource,
  };
}
