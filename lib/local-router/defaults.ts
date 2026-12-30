/**
 * Built-in generic defaults for OpenFlow's Local-First Job Router.
 *
 * Public-repo-safe placeholders only: contains no machine-specific paths,
 * private benchmark scores, or external leaderboard figures. Built-in cloud
 * fallbacks use provider IDs recognised by `lib/model-features/registry.ts`
 * (`anthropic`, `openai`, `deepseek`, `xai`, `openrouter`) so `keyConfigured()`
 * works out of the box when real local-only profile files are loaded.
 *
 * Every rating here is a starting point nobody has measured, so its evidence is
 * always `none` and the receipt says so. Never write `benchmark` or
 * `real_session` in this file.
 */

import {
  JOB_KINDS,
  PROFILE_SCHEMA_VERSION,
  type EgressItem,
  type ModelProfile,
  type ProfileCatalog,
  type RouterPolicy,
} from './types';

export const DEFAULT_POLICY: RouterPolicy = {
  mode: 'suggest',
  allowCheckRatingLocal: true,
  allowNotTriedLocal: false,
  preferCostOrder: ['free_local', 'low', 'medium', 'high'],
};

export const BUILT_IN_CLOUD_FALLBACKS: ModelProfile[] = [
  {
    modelId: 'cloud-low-deepseek',
    label: 'DeepSeek (Low-cost cloud fallback)',
    provider: 'deepseek',
    local: false,
    contextWindow: 128000,
    inputModes: ['text'],
    toolUse: true,
    activationMode: 'always_ready',
    costTier: 'low',
    jobs: {
      code_changes: { rating: 'check', evidence: 'none', note: 'Review multi-file edits before merging.' },
      bug_fixing: { rating: 'good', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'good', evidence: 'none' },
      plan_review: { rating: 'check', evidence: 'none' },
      image_reading: { rating: 'avoid', evidence: 'none', note: 'Text-only cloud fallback.' },
    },
    leavesPc: [],
  },
  {
    modelId: 'cloud-medium-openai',
    label: 'OpenAI (Balanced cloud fallback)',
    provider: 'openai',
    local: false,
    contextWindow: 200000,
    inputModes: ['text', 'image'],
    toolUse: true,
    activationMode: 'always_ready',
    costTier: 'medium',
    jobs: {
      code_changes: { rating: 'good', evidence: 'none' },
      bug_fixing: { rating: 'good', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'good', evidence: 'none' },
      plan_review: { rating: 'good', evidence: 'none' },
      image_reading: { rating: 'good', evidence: 'none' },
    },
    leavesPc: [],
  },
  {
    modelId: 'cloud-medium-openrouter',
    label: 'OpenRouter (Balanced cloud fallback)',
    provider: 'openrouter',
    local: false,
    contextWindow: 128000,
    inputModes: ['text', 'image'],
    toolUse: true,
    activationMode: 'always_ready',
    costTier: 'medium',
    jobs: {
      code_changes: { rating: 'good', evidence: 'none' },
      bug_fixing: { rating: 'good', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'good', evidence: 'none' },
      plan_review: { rating: 'good', evidence: 'none' },
      image_reading: { rating: 'good', evidence: 'none' },
    },
    leavesPc: [],
  },
  {
    modelId: 'cloud-medium-xai',
    label: 'xAI (Balanced cloud fallback)',
    provider: 'xai',
    local: false,
    contextWindow: 128000,
    inputModes: ['text', 'image'],
    toolUse: true,
    activationMode: 'always_ready',
    costTier: 'medium',
    jobs: {
      code_changes: { rating: 'good', evidence: 'none' },
      bug_fixing: { rating: 'good', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'good', evidence: 'none' },
      plan_review: { rating: 'good', evidence: 'none' },
      image_reading: { rating: 'good', evidence: 'none' },
    },
    leavesPc: [],
  },
  {
    modelId: 'cloud-high-anthropic',
    label: 'Anthropic (High-capability cloud fallback)',
    provider: 'anthropic',
    local: false,
    contextWindow: 200000,
    inputModes: ['text', 'image'],
    toolUse: true,
    activationMode: 'always_ready',
    costTier: 'high',
    jobs: {
      code_changes: { rating: 'good', evidence: 'none' },
      bug_fixing: { rating: 'good', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'good', evidence: 'none' },
      plan_review: { rating: 'good', evidence: 'none' },
      image_reading: { rating: 'good', evidence: 'none' },
    },
    leavesPc: [],
  },
];

/**
 * What can leave the PC when any local model works from an agent seat. It comes
 * from the seat, not the model, so every example local model carries it.
 */
const SEAT_EGRESS: EgressItem[] = [
  {
    id: 'channel_leave_summary',
    what: 'Channel leave summaries may be sent to a cloud model if enabled',
    scope: 'seat',
    stoppedBy: 'Disable cloud channel summaries for private channels',
    canStop: true,
  },
  {
    id: 'shared_channel',
    what: 'Messages posted to a shared channel can be read by cloud-backed seats in that channel',
    scope: 'seat',
    stoppedBy: 'Use a local-only channel or a direct call instead of a shared channel',
    canStop: true,
  },
  {
    id: 'question_cards',
    what: 'Question cards and approval prompts are forwarded outside the local seat',
    scope: 'seat',
    stoppedBy: 'Use direct execution mode when zero data may leave the PC',
    canStop: false,
  },
];

const BUILT_IN_LOCAL_EXAMPLES: ModelProfile[] = [
  {
    modelId: 'local-coder-example',
    label: 'Local Coding Model (Example)',
    provider: 'llamacpp',
    local: true,
    contextWindow: 65536,
    inputModes: ['text'],
    toolUse: true,
    maxConcurrentSeats: 1,
    minFreeRamGb: 16,
    usualLoadSeconds: { min: 10, max: 30 },
    activationMode: 'on_demand_hold',
    costTier: 'free_local',
    jobs: {
      code_changes: {
        rating: 'good',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
      bug_fixing: {
        rating: 'good',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
      data_extraction: {
        rating: 'good',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
      writing: {
        rating: 'check',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
      plan_review: {
        rating: 'avoid',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
      image_reading: {
        rating: 'not_tried',
        evidence: 'none',
      },
    },
    leavesPc: structuredClone(SEAT_EGRESS),
  },
  {
    modelId: 'local-vision-example',
    label: 'Local Vision Model (Example)',
    provider: 'ollama',
    local: true,
    contextWindow: 32768,
    inputModes: ['text', 'image'],
    toolUse: false,
    maxConcurrentSeats: 1,
    minFreeRamGb: 8,
    usualLoadSeconds: { min: 5, max: 15 },
    activationMode: 'on_demand_auto',
    costTier: 'free_local',
    jobs: {
      code_changes: { rating: 'not_tried', evidence: 'none' },
      bug_fixing: { rating: 'not_tried', evidence: 'none' },
      data_extraction: { rating: 'good', evidence: 'none' },
      writing: { rating: 'not_tried', evidence: 'none' },
      plan_review: { rating: 'not_tried', evidence: 'none' },
      image_reading: {
        rating: 'check',
        evidence: 'none',
        note: 'Example rating. Replace it with your own test result.',
      },
    },
    leavesPc: structuredClone(SEAT_EGRESS),
  },
  {
    modelId: 'local-untested-example',
    label: 'Untested Local Model (Example)',
    provider: 'ollama',
    local: true,
    contextWindow: 32768,
    inputModes: ['text'],
    toolUse: true,
    maxConcurrentSeats: 1,
    minFreeRamGb: 6,
    activationMode: 'on_demand_auto',
    costTier: 'free_local',
    jobs: {
      code_changes: { rating: 'not_tried', evidence: 'none' },
      bug_fixing: { rating: 'not_tried', evidence: 'none' },
      data_extraction: { rating: 'not_tried', evidence: 'none' },
      writing: { rating: 'not_tried', evidence: 'none' },
      plan_review: { rating: 'not_tried', evidence: 'none' },
      image_reading: { rating: 'not_tried', evidence: 'none' },
    },
    leavesPc: structuredClone(SEAT_EGRESS),
  },
];

export const DEFAULT_CATALOG: ProfileCatalog = {
  schemaVersion: PROFILE_SCHEMA_VERSION,
  updatedAt: '2026-12-30T00:00:00Z',
  source: 'generic-default',
  jobKinds: [...JOB_KINDS],
  models: [...BUILT_IN_LOCAL_EXAMPLES, ...BUILT_IN_CLOUD_FALLBACKS],
};

export function getDefaultPolicy(): RouterPolicy {
  return {
    ...DEFAULT_POLICY,
    preferCostOrder: [...DEFAULT_POLICY.preferCostOrder],
  };
}

export function getBuiltInCloudFallbacks(): ModelProfile[] {
  return structuredClone(BUILT_IN_CLOUD_FALLBACKS);
}

export function getDefaultCatalog(): ProfileCatalog {
  return structuredClone(DEFAULT_CATALOG);
}
