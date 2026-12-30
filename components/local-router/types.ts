/** The router's own types, so the page can never drift from the engine. Only the simulator preset is defined here. */
import type { JobProfile, LocalRuntimeSnapshot, ModelProfile, ProfileCatalog, RouterPolicy, RoutingReceipt } from '@/lib/local-router/types';

export type {
  CheckStatus, EgressItem, ExecutionMode, JobAssessment, JobKind, JobProfile, JobRating, LocalRuntimeSnapshot,
  ModelProfile, ModelRuntimeState, RouterMode, RouterPolicy, RoutingDecision, RoutingReceipt, RuntimeStatus,
} from '@/lib/local-router/types';

export interface LocalRouterStatusData {
  policy: RouterPolicy;
  catalog: ProfileCatalog;
  runtimeSnapshot: LocalRuntimeSnapshot;
  configuredCloudProviders: string[];
  recentReceipts: RoutingReceipt[];
  profileSource?: { usingExamples: boolean };
  warnings?: string[];
}

export interface EvaluateRequestPayload {
  job: JobProfile;
  /** Pretend local state for the simulator. Leave it out to use the live probe. */
  runtimeSnapshot?: LocalRuntimeSnapshot;
  record?: boolean;
}

export interface SimulatorPreset {
  id: string;
  label: string;
  description: string;
  job: JobProfile;
  /** Pretend state for one local model in this scenario. */
  runtimeFor: (model: ModelProfile) => LocalRuntimeSnapshot['models'][string];
  /** Tick every item the owner can switch off. */
  mitigateStoppable?: boolean;
}
