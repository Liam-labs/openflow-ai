/**
 * Runtime schema validators for `local-router-profiles/v1`, `JobProfile`,
 * `LocalRuntimeSnapshot`, and `RouterPolicy`.
 *
 * Strictly enforces `additionalProperties: false` and all field constraints
 * of the v1 profile format so corrupt or
 * malformed files fail loudly rather than silently dropping privacy rules.
 */

import {
  ACTIVATION_MODES,
  COST_TIERS,
  EGRESS_SCOPES,
  EXECUTION_MODES,
  INPUT_MODES,
  JOB_EVIDENCE_KINDS,
  JOB_KINDS,
  JOB_RATINGS,
  PRIVACY_MODES,
  PROFILE_SCHEMA_VERSION,
  ROUTER_MODES,
  RUNTIME_STATUSES,
  type ActivationMode,
  type CostTier,
  type EgressItem,
  type EgressScope,
  type ExecutionMode,
  type InputMode,
  type JobAssessment,
  type JobEvidence,
  type JobKind,
  type JobProfile,
  type JobRating,
  type LocalRuntimeSnapshot,
  type ModelProfile,
  type ModelRuntimeState,
  type PrivacyMode,
  type ProfileCatalog,
  type RouterMode,
  type RouterPolicy,
  type RuntimeStatus,
} from './types';

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

export class LocalRouterValidationError extends Error {
  readonly errors: string[];
  constructor(message: string, errors: string[]) {
    super(message);
    this.name = 'LocalRouterValidationError';
    this.errors = errors;
  }
}

const EGRESS_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const ROOT_KEYS = new Set(['schemaVersion', 'updatedAt', 'source', 'jobKinds', 'models']);
const MODEL_KEYS = new Set([
  'modelId',
  'label',
  'provider',
  'local',
  'contextWindow',
  'inputModes',
  'toolUse',
  'maxConcurrentSeats',
  'minFreeRamGb',
  'usualLoadSeconds',
  'activationMode',
  'costTier',
  'jobs',
  'leavesPc',
]);
const JOB_ASSESSMENT_KEYS = new Set(['rating', 'evidence', 'note', 'updatedAt']);
const EGRESS_ITEM_KEYS = new Set(['id', 'what', 'scope', 'stoppedBy', 'canStop']);
const USUAL_LOAD_KEYS = new Set(['min', 'max']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isIsoDateTime(v: unknown): v is string {
  return typeof v === 'string' && ISO_DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v));
}

function isNonEmptyString(v: unknown, maxLen: number): v is string {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
}

function isEnumValue<T extends string>(v: unknown, allowed: readonly T[]): v is T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v);
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: Set<string>,
  prefix: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`${prefix}: unexpected property "${key}"`);
    }
  }
}

function validateJobAssessment(
  raw: unknown,
  prefix: string,
  errors: string[],
): JobAssessment | null {
  if (!isPlainObject(raw)) {
    errors.push(`${prefix}: must be an object`);
    return null;
  }
  checkUnknownKeys(raw, JOB_ASSESSMENT_KEYS, prefix, errors);

  if (!isEnumValue<JobRating>(raw.rating, JOB_RATINGS)) {
    errors.push(`${prefix}.rating: must be one of ${JOB_RATINGS.join(', ')}`);
  }
  if (!isEnumValue<JobEvidence>(raw.evidence, JOB_EVIDENCE_KINDS)) {
    errors.push(`${prefix}.evidence: must be one of ${JOB_EVIDENCE_KINDS.join(', ')}`);
  }
  if (raw.note !== undefined) {
    if (typeof raw.note !== 'string' || raw.note.length > 240) {
      errors.push(`${prefix}.note: must be a string up to 240 characters`);
    }
  }
  if (raw.updatedAt !== undefined && !isIsoDateTime(raw.updatedAt)) {
    errors.push(`${prefix}.updatedAt: must be an ISO-8601 date-time string`);
  }

  if (
    !isEnumValue<JobRating>(raw.rating, JOB_RATINGS) ||
    !isEnumValue<JobEvidence>(raw.evidence, JOB_EVIDENCE_KINDS)
  ) {
    return null;
  }

  return {
    rating: raw.rating,
    evidence: raw.evidence,
    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
    ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
  };
}

function validateEgressItem(raw: unknown, prefix: string, errors: string[]): EgressItem | null {
  if (!isPlainObject(raw)) {
    errors.push(`${prefix}: must be an object`);
    return null;
  }
  checkUnknownKeys(raw, EGRESS_ITEM_KEYS, prefix, errors);

  const okId = typeof raw.id === 'string' && EGRESS_ID_RE.test(raw.id);
  if (!okId) {
    errors.push(`${prefix}.id: must match ${EGRESS_ID_RE.source}`);
  }
  const okWhat = isNonEmptyString(raw.what, 240);
  if (!okWhat) {
    errors.push(`${prefix}.what: must be a non-empty string up to 240 characters`);
  }
  const okScope = isEnumValue<EgressScope>(raw.scope, EGRESS_SCOPES);
  if (!okScope) {
    errors.push(`${prefix}.scope: must be one of ${EGRESS_SCOPES.join(', ')}`);
  }
  const okStoppedBy = isNonEmptyString(raw.stoppedBy, 240);
  if (!okStoppedBy) {
    errors.push(`${prefix}.stoppedBy: must be a non-empty string up to 240 characters`);
  }
  const okCanStop = typeof raw.canStop === 'boolean';
  if (!okCanStop) {
    errors.push(`${prefix}.canStop: must be a boolean`);
  }

  if (!okId || !okWhat || !okScope || !okStoppedBy || !okCanStop) return null;
  return {
    id: raw.id as string,
    what: (raw.what as string).trim(),
    scope: raw.scope as EgressScope,
    stoppedBy: (raw.stoppedBy as string).trim(),
    canStop: raw.canStop as boolean,
  };
}

function validateModelProfile(
  raw: unknown,
  index: number,
  errors: string[],
): ModelProfile | null {
  const prefix = `models[${index}]`;
  if (!isPlainObject(raw)) {
    errors.push(`${prefix}: must be an object`);
    return null;
  }
  checkUnknownKeys(raw, MODEL_KEYS, prefix, errors);

  const startErrors = errors.length;

  if (!isNonEmptyString(raw.modelId, 160)) {
    errors.push(`${prefix}.modelId: must be a non-empty string up to 160 characters`);
  }
  if (!isNonEmptyString(raw.label, 160)) {
    errors.push(`${prefix}.label: must be a non-empty string up to 160 characters`);
  }
  if (!isNonEmptyString(raw.provider, 60)) {
    errors.push(`${prefix}.provider: must be a non-empty string up to 60 characters`);
  }
  if (typeof raw.local !== 'boolean') {
    errors.push(`${prefix}.local: must be a boolean`);
  }
  if (typeof raw.contextWindow !== 'number' || !Number.isInteger(raw.contextWindow) || raw.contextWindow < 1) {
    errors.push(`${prefix}.contextWindow: must be an integer >= 1`);
  }
  if (!Array.isArray(raw.inputModes) || raw.inputModes.length < 1) {
    errors.push(`${prefix}.inputModes: must be a non-empty array`);
  } else {
    raw.inputModes.forEach((m, i) => {
      if (!isEnumValue<InputMode>(m, INPUT_MODES)) {
        errors.push(`${prefix}.inputModes[${i}]: must be one of ${INPUT_MODES.join(', ')}`);
      }
    });
  }
  if (typeof raw.toolUse !== 'boolean') {
    errors.push(`${prefix}.toolUse: must be a boolean`);
  }
  if (raw.maxConcurrentSeats !== undefined) {
    if (
      typeof raw.maxConcurrentSeats !== 'number' ||
      !Number.isInteger(raw.maxConcurrentSeats) ||
      raw.maxConcurrentSeats < 1
    ) {
      errors.push(`${prefix}.maxConcurrentSeats: must be an integer >= 1`);
    }
  }
  if (raw.minFreeRamGb !== undefined) {
    if (typeof raw.minFreeRamGb !== 'number' || !Number.isFinite(raw.minFreeRamGb) || raw.minFreeRamGb < 0) {
      errors.push(`${prefix}.minFreeRamGb: must be a finite number >= 0`);
    }
  }
  let usualLoadSeconds: { min: number; max: number } | undefined;
  if (raw.usualLoadSeconds !== undefined) {
    if (!isPlainObject(raw.usualLoadSeconds)) {
      errors.push(`${prefix}.usualLoadSeconds: must be an object with min and max`);
    } else {
      checkUnknownKeys(raw.usualLoadSeconds, USUAL_LOAD_KEYS, `${prefix}.usualLoadSeconds`, errors);
      const { min, max } = raw.usualLoadSeconds;
      const okMin = typeof min === 'number' && Number.isFinite(min) && min >= 0;
      const okMax = typeof max === 'number' && Number.isFinite(max) && max >= 0;
      if (!okMin) errors.push(`${prefix}.usualLoadSeconds.min: must be a finite number >= 0`);
      if (!okMax) errors.push(`${prefix}.usualLoadSeconds.max: must be a finite number >= 0`);
      if (okMin && okMax) {
        if ((max as number) < (min as number)) {
          errors.push(`${prefix}.usualLoadSeconds.max: must be >= min`);
        } else {
          usualLoadSeconds = { min: min as number, max: max as number };
        }
      }
    }
  }
  let activationMode: ActivationMode = 'always_ready';
  if (raw.activationMode !== undefined) {
    if (!isEnumValue<ActivationMode>(raw.activationMode, ACTIVATION_MODES)) {
      errors.push(`${prefix}.activationMode: must be one of ${ACTIVATION_MODES.join(', ')}`);
    } else {
      activationMode = raw.activationMode;
    }
  }
  let costTier: CostTier | undefined;
  if (raw.costTier !== undefined) {
    if (!isEnumValue<CostTier>(raw.costTier, COST_TIERS)) {
      errors.push(`${prefix}.costTier: must be one of ${COST_TIERS.join(', ')}`);
    } else {
      costTier = raw.costTier;
    }
  }

  const jobs: Record<string, JobAssessment> = {};
  if (!isPlainObject(raw.jobs)) {
    errors.push(`${prefix}.jobs: must be an object`);
  } else {
    for (const [k, v] of Object.entries(raw.jobs)) {
      const parsed = validateJobAssessment(v, `${prefix}.jobs.${k}`, errors);
      if (parsed) jobs[k] = parsed;
    }
  }

  const leavesPc: EgressItem[] = [];
  if (!Array.isArray(raw.leavesPc)) {
    errors.push(`${prefix}.leavesPc: must be an array`);
  } else {
    raw.leavesPc.forEach((item, i) => {
      const parsed = validateEgressItem(item, `${prefix}.leavesPc[${i}]`, errors);
      if (parsed) leavesPc.push(parsed);
    });
  }

  if (errors.length > startErrors) return null;

  return {
    modelId: (raw.modelId as string).trim(),
    label: (raw.label as string).trim(),
    provider: (raw.provider as string).trim(),
    local: raw.local as boolean,
    contextWindow: raw.contextWindow as number,
    inputModes: Array.from(new Set(raw.inputModes as InputMode[])),
    toolUse: raw.toolUse as boolean,
    ...(raw.maxConcurrentSeats !== undefined ? { maxConcurrentSeats: raw.maxConcurrentSeats as number } : {}),
    ...(raw.minFreeRamGb !== undefined ? { minFreeRamGb: raw.minFreeRamGb as number } : {}),
    ...(usualLoadSeconds ? { usualLoadSeconds } : {}),
    activationMode,
    ...(costTier ? { costTier } : {}),
    jobs,
    leavesPc,
  };
}

/** Validate a parsed JSON value against `local-router-profiles/v1`. */
export function validateProfileCatalog(raw: unknown): ValidationResult<ProfileCatalog> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['Catalog root must be a JSON object'] };
  }
  checkUnknownKeys(raw, ROOT_KEYS, 'root', errors);

  if (raw.schemaVersion !== PROFILE_SCHEMA_VERSION) {
    errors.push(`schemaVersion: must be "${PROFILE_SCHEMA_VERSION}"`);
  }
  if (!isIsoDateTime(raw.updatedAt)) {
    errors.push('updatedAt: must be an ISO-8601 date-time string');
  }
  if (raw.source !== undefined && typeof raw.source !== 'string') {
    errors.push('source: must be a string');
  }

  const jobKinds: JobKind[] = [];
  if (!Array.isArray(raw.jobKinds) || raw.jobKinds.length < 1) {
    errors.push('jobKinds: must be a non-empty array');
  } else {
    raw.jobKinds.forEach((k, i) => {
      if (!isEnumValue<JobKind>(k, JOB_KINDS)) {
        errors.push(`jobKinds[${i}]: must be one of ${JOB_KINDS.join(', ')}`);
      } else if (!jobKinds.includes(k)) {
        jobKinds.push(k);
      }
    });
  }

  const models: ModelProfile[] = [];
  const seenIds = new Set<string>();
  if (!Array.isArray(raw.models)) {
    errors.push('models: must be an array');
  } else {
    raw.models.forEach((m, i) => {
      const parsed = validateModelProfile(m, i, errors);
      if (parsed) {
        if (seenIds.has(parsed.modelId)) {
          errors.push(`models[${i}].modelId: duplicate modelId "${parsed.modelId}"`);
        } else {
          seenIds.add(parsed.modelId);
          models.push(parsed);
        }
      }
    });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      schemaVersion: PROFILE_SCHEMA_VERSION,
      updatedAt: raw.updatedAt as string,
      ...(typeof raw.source === 'string' ? { source: raw.source } : {}),
      jobKinds,
      models,
    },
  };
}

const JOB_PROFILE_KEYS = new Set([
  'jobKind',
  'privacy',
  'executionMode',
  'mitigatedEgressIds',
  'estimatedInputTokens',
  'requiredInputModes',
  'requiresToolUse',
]);

export function validateJobProfile(raw: unknown): ValidationResult<JobProfile> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['job must be an object'] };
  }
  checkUnknownKeys(raw, JOB_PROFILE_KEYS, 'job', errors);

  if (!isEnumValue<JobKind>(raw.jobKind, JOB_KINDS)) {
    errors.push(`job.jobKind: must be one of ${JOB_KINDS.join(', ')}`);
  }
  if (!isEnumValue<PrivacyMode>(raw.privacy, PRIVACY_MODES)) {
    errors.push(`job.privacy: must be one of ${PRIVACY_MODES.join(', ')}`);
  }
  if (!isEnumValue<ExecutionMode>(raw.executionMode, EXECUTION_MODES)) {
    errors.push(`job.executionMode: must be one of ${EXECUTION_MODES.join(', ')}`);
  }

  const mitigatedEgressIds: string[] = [];
  if (raw.mitigatedEgressIds !== undefined) {
    if (!Array.isArray(raw.mitigatedEgressIds)) {
      errors.push('job.mitigatedEgressIds: must be an array of egress ids');
    } else {
      raw.mitigatedEgressIds.forEach((id, i) => {
        if (typeof id !== 'string' || !EGRESS_ID_RE.test(id)) {
          errors.push(`job.mitigatedEgressIds[${i}]: invalid egress id`);
        } else if (!mitigatedEgressIds.includes(id)) {
          mitigatedEgressIds.push(id);
        }
      });
    }
  }

  if (
    typeof raw.estimatedInputTokens !== 'number' ||
    !Number.isFinite(raw.estimatedInputTokens) ||
    raw.estimatedInputTokens < 0
  ) {
    errors.push('job.estimatedInputTokens: must be a finite number >= 0');
  }

  const requiredInputModes: InputMode[] = [];
  if (!Array.isArray(raw.requiredInputModes) || raw.requiredInputModes.length < 1) {
    errors.push('job.requiredInputModes: must be a non-empty array');
  } else {
    raw.requiredInputModes.forEach((m, i) => {
      if (!isEnumValue<InputMode>(m, INPUT_MODES)) {
        errors.push(`job.requiredInputModes[${i}]: must be one of ${INPUT_MODES.join(', ')}`);
      } else if (!requiredInputModes.includes(m)) {
        requiredInputModes.push(m);
      }
    });
  }

  if (typeof raw.requiresToolUse !== 'boolean') {
    errors.push('job.requiresToolUse: must be a boolean');
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      jobKind: raw.jobKind as JobKind,
      privacy: raw.privacy as PrivacyMode,
      executionMode: raw.executionMode as ExecutionMode,
      mitigatedEgressIds,
      estimatedInputTokens: raw.estimatedInputTokens as number,
      requiredInputModes,
      requiresToolUse: raw.requiresToolUse as boolean,
    },
  };
}

const POLICY_KEYS = new Set([
  'mode',
  'allowCheckRatingLocal',
  'allowNotTriedLocal',
  'preferCostOrder',
  'updatedAt',
]);

export function validateRouterPolicy(raw: unknown): ValidationResult<RouterPolicy> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['policy must be an object'] };
  }
  checkUnknownKeys(raw, POLICY_KEYS, 'policy', errors);

  if (!isEnumValue<RouterMode>(raw.mode, ROUTER_MODES)) {
    errors.push(`policy.mode: must be one of ${ROUTER_MODES.join(', ')}`);
  }
  if (typeof raw.allowCheckRatingLocal !== 'boolean') {
    errors.push('policy.allowCheckRatingLocal: must be a boolean');
  }
  if (typeof raw.allowNotTriedLocal !== 'boolean') {
    errors.push('policy.allowNotTriedLocal: must be a boolean');
  }
  const preferCostOrder: CostTier[] = [];
  if (!Array.isArray(raw.preferCostOrder) || raw.preferCostOrder.length < 1) {
    errors.push('policy.preferCostOrder: must be a non-empty array of cost tiers');
  } else {
    raw.preferCostOrder.forEach((c, i) => {
      if (!isEnumValue<CostTier>(c, COST_TIERS)) {
        errors.push(`policy.preferCostOrder[${i}]: must be one of ${COST_TIERS.join(', ')}`);
      } else if (!preferCostOrder.includes(c)) {
        preferCostOrder.push(c);
      }
    });
  }
  if (raw.updatedAt !== undefined && !isIsoDateTime(raw.updatedAt)) {
    errors.push('policy.updatedAt: must be an ISO-8601 date-time string');
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      mode: raw.mode as RouterMode,
      allowCheckRatingLocal: raw.allowCheckRatingLocal as boolean,
      allowNotTriedLocal: raw.allowNotTriedLocal as boolean,
      preferCostOrder,
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    },
  };
}

const RUNTIME_SNAPSHOT_KEYS = new Set([
  'probedAt',
  'models',
  'defaultLocalStatus',
  'ollamaReachable',
  'healthEndpointReachable',
  'probeNotes',
]);

const MODEL_RUNTIME_STATE_KEYS = new Set([
  'status',
  'activeSeats',
  'freeRamGb',
  'heldForCaller',
  'detail',
]);

export function validateRuntimeSnapshot(raw: unknown): ValidationResult<LocalRuntimeSnapshot> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['runtimeState must be an object'] };
  }
  checkUnknownKeys(raw, RUNTIME_SNAPSHOT_KEYS, 'runtimeState', errors);

  if (raw.probedAt !== undefined && !isIsoDateTime(raw.probedAt)) {
    errors.push('runtimeState.probedAt: must be an ISO-8601 date-time string');
  }
  if (
    raw.defaultLocalStatus !== undefined &&
    !isEnumValue<RuntimeStatus>(raw.defaultLocalStatus, RUNTIME_STATUSES)
  ) {
    errors.push(`runtimeState.defaultLocalStatus: must be one of ${RUNTIME_STATUSES.join(', ')}`);
  }
  if (raw.ollamaReachable !== undefined && typeof raw.ollamaReachable !== 'boolean') {
    errors.push('runtimeState.ollamaReachable: must be a boolean');
  }
  if (
    raw.healthEndpointReachable !== undefined &&
    raw.healthEndpointReachable !== null &&
    typeof raw.healthEndpointReachable !== 'boolean'
  ) {
    errors.push('runtimeState.healthEndpointReachable: must be a boolean or null');
  }
  if (raw.probeNotes !== undefined) {
    if (!Array.isArray(raw.probeNotes) || raw.probeNotes.some((n) => typeof n !== 'string')) {
      errors.push('runtimeState.probeNotes: must be an array of strings');
    }
  }

  const models: Record<string, ModelRuntimeState> = {};
  if (!isPlainObject(raw.models)) {
    errors.push('runtimeState.models: must be an object keyed by modelId');
  } else {
    for (const [modelId, stateRaw] of Object.entries(raw.models)) {
      const prefix = `runtimeState.models["${modelId}"]`;
      if (!isPlainObject(stateRaw)) {
        errors.push(`${prefix}: must be an object`);
        continue;
      }
      checkUnknownKeys(stateRaw, MODEL_RUNTIME_STATE_KEYS, prefix, errors);
      if (!isEnumValue<RuntimeStatus>(stateRaw.status, RUNTIME_STATUSES)) {
        errors.push(`${prefix}.status: must be one of ${RUNTIME_STATUSES.join(', ')}`);
        continue;
      }
      if (
        stateRaw.activeSeats !== undefined &&
        (typeof stateRaw.activeSeats !== 'number' ||
          !Number.isInteger(stateRaw.activeSeats) ||
          stateRaw.activeSeats < 0)
      ) {
        errors.push(`${prefix}.activeSeats: must be an integer >= 0`);
      }
      if (
        stateRaw.freeRamGb !== undefined &&
        stateRaw.freeRamGb !== null &&
        (typeof stateRaw.freeRamGb !== 'number' ||
          !Number.isFinite(stateRaw.freeRamGb) ||
          stateRaw.freeRamGb < 0)
      ) {
        errors.push(`${prefix}.freeRamGb: must be a finite number >= 0 or null`);
      }
      if (stateRaw.heldForCaller !== undefined && typeof stateRaw.heldForCaller !== 'boolean') {
        errors.push(`${prefix}.heldForCaller: must be a boolean`);
      }
      if (stateRaw.detail !== undefined && typeof stateRaw.detail !== 'string') {
        errors.push(`${prefix}.detail: must be a string`);
      }
      models[modelId] = {
        status: stateRaw.status,
        ...(typeof stateRaw.activeSeats === 'number' ? { activeSeats: stateRaw.activeSeats } : {}),
        ...(stateRaw.freeRamGb === null || typeof stateRaw.freeRamGb === 'number'
          ? { freeRamGb: stateRaw.freeRamGb }
          : {}),
        ...(typeof stateRaw.heldForCaller === 'boolean'
          ? { heldForCaller: stateRaw.heldForCaller }
          : {}),
        ...(typeof stateRaw.detail === 'string' ? { detail: stateRaw.detail } : {}),
      };
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      probedAt: (raw.probedAt as string | undefined) ?? new Date().toISOString(),
      models,
      ...(raw.defaultLocalStatus !== undefined
        ? { defaultLocalStatus: raw.defaultLocalStatus as RuntimeStatus }
        : {}),
      ...(raw.ollamaReachable !== undefined ? { ollamaReachable: raw.ollamaReachable as boolean } : {}),
      ...(raw.healthEndpointReachable !== undefined
        ? { healthEndpointReachable: raw.healthEndpointReachable as boolean | null }
        : {}),
      ...(Array.isArray(raw.probeNotes) ? { probeNotes: [...(raw.probeNotes as string[])] } : {}),
    },
  };
}
