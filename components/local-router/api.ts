import type {
  EvaluateRequestPayload, JobAssessment, JobKind, JobRating, LocalRouterStatusData, ModelProfile, RouterMode, RouterPolicy,
  RoutingDecision, RoutingReceipt, RuntimeStatus,
} from './types';
import type { ActivationMode, CostTier, JobEvidence } from '@/lib/local-router/types';

export type Tone = 'local' | 'hold' | 'wait' | 'cloud' | 'refuse' | 'neutral';

export const SHORT_JOB_LABELS: Record<JobKind, string> = {
  code_changes: 'Code', bug_fixing: 'Bugs', data_extraction: 'Extract', writing: 'Writing', plan_review: 'Review', image_reading: 'Images',
};
export const DECISION_META: Record<RoutingDecision, { badge: string; tone: Tone }> = {
  local: { badge: 'LOCAL · $0', tone: 'local' },
  hold_then_local: { badge: 'HOLD LOCAL · $0', tone: 'hold' },
  wait_local: { badge: 'WAIT LOCAL', tone: 'wait' },
  cloud: { badge: 'CLOUD', tone: 'cloud' },
  refuse: { badge: 'REFUSED', tone: 'refuse' },
};
export const RATING_META: Record<JobRating, { label: string; tone: Tone }> = {
  good: { label: 'Good', tone: 'local' },
  check: { label: 'Check', tone: 'wait' },
  avoid: { label: 'Avoid', tone: 'refuse' },
  not_tried: { label: 'Not tried', tone: 'neutral' },
};
export const RUNTIME_META: Record<RuntimeStatus, { label: string; tone: Tone }> = {
  ready: { label: 'Ready', tone: 'local' },
  on_demand: { label: 'On demand', tone: 'hold' },
  busy: { label: 'Busy', tone: 'wait' },
  offline: { label: 'Offline', tone: 'neutral' },
  insufficient_ram: { label: 'Not enough RAM', tone: 'refuse' },
};
export const EVIDENCE_LABELS: Record<JobEvidence, string> = { benchmark: 'Benchmark', real_session: 'Real session', none: 'No evidence' };
export const ACTIVATION_LABELS: Record<ActivationMode, string> = {
  always_ready: 'Always ready', on_demand_hold: 'Needs a hold to load', on_demand_auto: 'Loads itself',
};
export const COST_LABELS: Record<CostTier, string> = { free_local: 'Free', low: 'Low cost', medium: 'Medium cost', high: 'High cost' };
export const GATE_LABELS: Record<string, string> = {
  privacy: 'Privacy', capabilities: 'Input types', tool_use: 'Tool use', context: 'Context size', rating: 'Job rating', ram: 'Free RAM',
  availability: 'Local slot', local_candidates: 'Local models', cloud_candidates: 'Cloud models', provider_key: 'Provider key',
};
export const POLICY_MODES: ReadonlyArray<{ value: RouterMode; label: string; summary: string }> = [
  { value: 'suggest', label: 'Suggest only', summary: 'Show the choice and the reason. Never switch a model.' },
  { value: 'auto_local_only', label: 'Automatic for local', summary: 'Meant to switch to local models by itself. Not active yet: it suggests only.' },
  { value: 'auto', label: 'Automatic', summary: 'Meant to switch to local or cloud models by itself. Cloud models can cost money. Not active yet: it suggests only.' },
];

/** Every route answers { success, ... } or { success: false, error }. Anything else is shown as an error, never guessed at. */
async function call(path: string, fallback: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`/api/local-router/${path}`, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (!res.ok || !data || data.success !== true) {
    throw new Error(typeof data?.error === 'string' && data.error ? data.error : `${fallback} (HTTP ${res.status})`);
  }
  return data;
}

export async function fetchStatus(): Promise<LocalRouterStatusData> {
  const data = await call('status', 'The router status did not load.') as unknown as LocalRouterStatusData;
  if (!data.policy || !Array.isArray(data.catalog?.models) || !data.runtimeSnapshot?.models) throw new Error('The router status is incomplete.');
  return { ...data, configuredCloudProviders: data.configuredCloudProviders ?? [], recentReceipts: data.recentReceipts ?? [] };
}

export async function evaluateJob(payload: EvaluateRequestPayload): Promise<RoutingReceipt> {
  const receipt = (await call('evaluate', 'The router did not check this job.', payload)).receipt as RoutingReceipt | undefined;
  if (!receipt || !(receipt.decision in DECISION_META)) throw new Error('The router sent an answer this page does not recognise.');
  return receipt;
}

export async function savePolicy(patch: Partial<RouterPolicy>): Promise<RouterPolicy> {
  const policy = (await call('policy', 'The policy was not saved.', patch)).policy as RouterPolicy | undefined;
  if (!policy) throw new Error('The policy was not saved.');
  return policy;
}

export function assessmentFor(model: ModelProfile, kind: JobKind): JobAssessment {
  return model.jobs[kind] ?? { rating: 'not_tried', evidence: 'none' };
}
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${+(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}k`;
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}
export function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
