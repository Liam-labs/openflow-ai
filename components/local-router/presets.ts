import { assessmentFor } from './api';
import type { EgressItem, ExecutionMode, JobProfile, LocalRuntimeSnapshot, ModelProfile, SimulatorPreset } from './types';

export const DEFAULT_JOB: JobProfile = {
  jobKind: 'bug_fixing', privacy: 'standard', executionMode: 'direct', mitigatedEgressIds: [],
  estimatedInputTokens: 8000, requiredInputModes: ['text'], requiresToolUse: true,
};
const READY = { status: 'ready', activeSeats: 0 } as const;
const OFFLINE = { status: 'offline', activeSeats: 0 } as const;

/** Each preset sets the scene only. The engine decides, so on another catalogue the answer can differ from the one described. */
export const PRESETS: readonly SimulatorPreset[] = [
  {
    id: 'bug-fix-ready', label: 'Bug fix, local model ready', description: 'Every local model is loaded and free.',
    job: DEFAULT_JOB, runtimeFor: () => READY,
  },
  {
    id: 'private-seat', label: 'Private job in an agent seat', description: 'Nothing may leave the PC, but a seat has paths that cannot be switched off.',
    job: { ...DEFAULT_JOB, privacy: 'local_only', executionMode: 'seat' }, runtimeFor: () => READY, mitigateStoppable: true,
  },
  {
    id: 'private-direct', label: 'Private direct call', description: 'The same private job, sent straight to the model.',
    job: { ...DEFAULT_JOB, privacy: 'local_only' }, runtimeFor: () => READY, mitigateStoppable: true,
  },
  {
    id: 'busy-slot', label: 'Local model is busy', description: 'Another seat has every local slot.',
    job: { ...DEFAULT_JOB, jobKind: 'code_changes', executionMode: 'seat' },
    runtimeFor: (model) => ({ status: 'busy', activeSeats: model.maxConcurrentSeats ?? 1 }),
  },
  {
    id: 'on-demand', label: 'Local model not loaded', description: 'The model can load, but a direct call does not load it.',
    job: DEFAULT_JOB, runtimeFor: (model) => (model.activationMode === 'on_demand_hold' ? { status: 'on_demand', activeSeats: 0, freeRamGb: null, heldForCaller: false } : OFFLINE),
  },
  {
    id: 'plan-review', label: 'Plan review, local rated Avoid', description: 'A local model is ready but does this job badly.',
    job: { ...DEFAULT_JOB, jobKind: 'plan_review', estimatedInputTokens: 18000, requiresToolUse: false },
    runtimeFor: (model) => (assessmentFor(model, 'plan_review').rating === 'avoid' ? READY : OFFLINE),
  },
  {
    id: 'untested', label: 'Untested local model', description: 'Only models nobody has tried on this job are running.',
    job: { ...DEFAULT_JOB, requiresToolUse: false },
    runtimeFor: (model) => (assessmentFor(model, 'bug_fixing').rating === 'not_tried' ? READY : OFFLINE),
  },
];

/** Ways data can leave the PC in this mode, across the local models. If two models disagree, the one that cannot be stopped wins. */
export function egressFor(models: readonly ModelProfile[], mode: ExecutionMode): EgressItem[] {
  const byId = new Map<string, EgressItem>();
  for (const item of models.filter((m) => m.local).flatMap((m) => m.leavesPc)) {
    if (item.scope !== 'both' && item.scope !== mode) continue;
    if (!byId.has(item.id) || !item.canStop) byId.set(item.id, item);
  }
  return [...byId.values()].sort((a, b) => Number(b.canStop) - Number(a.canStop));
}

export function buildPreset(preset: SimulatorPreset, models: readonly ModelProfile[]): { job: JobProfile; runtimeSnapshot: LocalRuntimeSnapshot } {
  const job = { ...preset.job };
  if (preset.mitigateStoppable) job.mitigatedEgressIds = egressFor(models, job.executionMode).filter((i) => i.canStop).map((i) => i.id);
  return {
    job,
    runtimeSnapshot: {
      probedAt: new Date().toISOString(),
      models: Object.fromEntries(models.filter((m) => m.local).map((m) => [m.modelId, { ...preset.runtimeFor(m) }])),
    },
  };
}
