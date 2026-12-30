/**
 * OpenFlow Local-First Job Router — Shared Types & Constants
 *
 * Portable, public-repo-safe contract matching `local-router-profiles/v1`.
 * Real machine benchmark profiles are loaded at runtime via
 * `LOCAL_ROUTER_PROFILES_PATH` or `.AppData/local-router-profiles.json`.
 */

export const PROFILE_SCHEMA_VERSION = 'local-router-profiles/v1' as const;

export const JOB_KINDS = [
  'code_changes',
  'bug_fixing',
  'data_extraction',
  'writing',
  'plan_review',
  'image_reading',
] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_KIND_LABELS: Record<JobKind, string> = {
  code_changes: 'Code changes',
  bug_fixing: 'Bug fixing',
  data_extraction: 'Data extraction',
  writing: 'Writing',
  plan_review: 'Plan review',
  image_reading: 'Image reading',
};

export const INPUT_MODES = ['text', 'image', 'audio', 'video'] as const;
export type InputMode = (typeof INPUT_MODES)[number];

export const JOB_RATINGS = ['good', 'check', 'avoid', 'not_tried'] as const;
export type JobRating = (typeof JOB_RATINGS)[number];

export const JOB_EVIDENCE_KINDS = ['benchmark', 'real_session', 'none'] as const;
export type JobEvidence = (typeof JOB_EVIDENCE_KINDS)[number];

export const EGRESS_SCOPES = ['seat', 'direct', 'both'] as const;
export type EgressScope = (typeof EGRESS_SCOPES)[number];

export const ACTIVATION_MODES = ['always_ready', 'on_demand_hold', 'on_demand_auto'] as const;
export type ActivationMode = (typeof ACTIVATION_MODES)[number];

export const COST_TIERS = ['free_local', 'low', 'medium', 'high'] as const;
export type CostTier = (typeof COST_TIERS)[number];

export const PRIVACY_MODES = ['standard', 'local_only'] as const;
export type PrivacyMode = (typeof PRIVACY_MODES)[number];

export const EXECUTION_MODES = ['direct', 'seat'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const RUNTIME_STATUSES = [
  'ready',
  'on_demand',
  'busy',
  'offline',
  'insufficient_ram',
] as const;
export type RuntimeStatus = (typeof RUNTIME_STATUSES)[number];

export const ROUTER_MODES = ['suggest', 'auto_local_only', 'auto'] as const;
export type RouterMode = (typeof ROUTER_MODES)[number];

export const ROUTING_DECISIONS = [
  'local',
  'hold_then_local',
  'wait_local',
  'cloud',
  'refuse',
] as const;
export type RoutingDecision = (typeof ROUTING_DECISIONS)[number];

export interface JobAssessment {
  rating: JobRating;
  evidence: JobEvidence;
  note?: string;
  updatedAt?: string;
}

export interface EgressItem {
  id: string;
  what: string;
  scope: EgressScope;
  stoppedBy: string;
  canStop: boolean;
}

export interface UsualLoadSeconds {
  min: number;
  max: number;
}

export interface ModelProfile {
  modelId: string;
  label: string;
  provider: string;
  local: boolean;
  contextWindow: number;
  inputModes: InputMode[];
  toolUse: boolean;
  maxConcurrentSeats?: number;
  minFreeRamGb?: number;
  usualLoadSeconds?: UsualLoadSeconds;
  activationMode?: ActivationMode;
  costTier?: CostTier;
  jobs: Record<string, JobAssessment>;
  leavesPc: EgressItem[];
}

export interface ProfileCatalog {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  updatedAt: string;
  source?: string;
  jobKinds: JobKind[];
  models: ModelProfile[];
}

export interface JobProfile {
  jobKind: JobKind;
  privacy: PrivacyMode;
  executionMode: ExecutionMode;
  mitigatedEgressIds: string[];
  estimatedInputTokens: number;
  requiredInputModes: InputMode[];
  requiresToolUse: boolean;
}

export interface ModelRuntimeState {
  status: RuntimeStatus;
  activeSeats?: number;
  /**
   * Verified free RAM in GB on the engine's actual host machine.
   * Must be null/undefined when the runtime does not report host RAM
   * (never substitute a container or WSL host's memory for another host).
   */
  freeRamGb?: number | null;
  /** True when the caller already holds a control-socket lease on an on_demand_hold engine. */
  heldForCaller?: boolean;
  detail?: string;
}

export interface LocalRuntimeSnapshot {
  probedAt: string;
  models: Record<string, ModelRuntimeState>;
  defaultLocalStatus?: RuntimeStatus;
  ollamaReachable?: boolean;
  healthEndpointReachable?: boolean | null;
  probeNotes?: string[];
}

export interface RouterPolicy {
  mode: RouterMode;
  allowCheckRatingLocal: boolean;
  allowNotTriedLocal: boolean;
  preferCostOrder: CostTier[];
  updatedAt?: string;
}

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface ReceiptCheck {
  gate: string;
  status: CheckStatus;
  message: string;
}

export interface RejectedCandidate {
  modelId: string;
  label: string;
  provider: string;
  local: boolean;
  reasons: string[];
  privacyFixes: string[];
}

export interface ChosenModel {
  modelId: string;
  label: string;
  provider: string;
  local: boolean;
  costTier: CostTier;
  costLabel: string;
  rating: JobRating;
  evidence: JobEvidence;
  activationMode: ActivationMode;
  usualLoadSeconds?: UsualLoadSeconds;
}

export interface RoutingReceipt {
  receiptId: string;
  timestamp: string;
  decision: RoutingDecision;
  mode: RouterMode;
  job: JobProfile;
  chosen: ChosenModel | null;
  headline: string;
  warnings: string[];
  checks: ReceiptCheck[];
  rejected: RejectedCandidate[];
  whatWouldFlip: string[];
  catalogSource: string;
}

export interface EvaluateOptions {
  hasCloudKey?: (provider: string) => boolean;
  now?: () => Date;
  receiptId?: string;
}

/**
 * The router's own explanations for a runtime state. A receipt repeats a
 * `detail` only when it is one of these, so text from a local server or a caller
 * is never saved.
 */
export const RUNTIME_DETAIL = {
  nonLoopbackOllama: 'Non-loopback endpoint rejected',
  ollamaCloud: 'Ollama runs this model in its cloud, not on this PC',
  ollamaLoaded: 'Loaded in Ollama (/api/ps)',
  ollamaInstalled: 'Installed in Ollama (/api/tags), not loaded',
  ollamaMissing: 'Not installed in Ollama',
  ollamaUnreachable: 'Ollama unreachable',
  nonLoopbackHealth: 'Non-loopback health URL rejected',
  healthUnreachable: 'Health endpoint unreachable',
  healthNotReported: 'Not reported by health endpoint',
  healthUnnamed: 'Health endpoint does not say which model it serves',
  healthOtherModel: 'Health endpoint serves a different model',
  noHealthEndpoint: 'No health endpoint configured',
} as const;
