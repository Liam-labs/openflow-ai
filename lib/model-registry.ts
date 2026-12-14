/**
 * Model Registry — Shared resolution logic
 *
 * Three-layer model resolution (highest priority first):
 *   1. configuredModels.json overrides  — per-agent explicit overrides (UI-managed)
 *   2. models.json roleDefaults         — role+agentType defaults
 *   3. models.json isDefault:true       — global provider default
 *
 * Used at spawn time (roster.ts) and drift detection (sync.py mirrors this logic).
 * All reads are synchronous — this runs on the hot path before roster_add.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { appPath } from '@/lib/app-paths';

export interface ModelCapabilities {
  inputModes?: Array<'text' | 'image' | 'audio' | 'video' | 'file'>;
  outputModes?: Array<'text' | 'image' | 'audio'>;
  reasoning?: boolean;
  reasoningOnly?: boolean;
  vision?: boolean;
  toolUse?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsStreaming?: boolean;
  supportsTemperature?: boolean;
  preview?: boolean;
  thinkingModes?: string[];
}

/**
 * Sprint M P1 — Reynolds, 2026-05-27.
 *
 * Ordinal severity tier used by `ModelIntegration.status` and by per-capability
 * entries in `ModelIntegration.capabilities`. Convention:
 *   - 'none'    — runtime capability is missing entirely. Provisioning may
 *                 succeed but the feature does nothing.
 *   - 'partial' — runtime works but with caveats (e.g. hook coverage at
 *                 log-only level, or scaffolding deploys but is not native).
 *   - 'full'    — capability has parity with the canonical Claude runtime.
 *
 * Per Sam's plan §1.5: aggregate `status` is computed from per-capability
 * counts: all 8 `full` → `full`; ≥4 `full` → `partial`; <4 → `none`.
 */
export type CapabilityLevel = 'none' | 'partial' | 'full';

/**
 * Auto-detected integration depth for a model.
 *
 * NEVER hand-maintained. The `model-integration-detect.ts` pass (NEW file,
 * Sprint M Phase 1.2) reads existing infrastructure (wrappers, scaffolding
 * adapters, hook events, provisioning registrations) and writes this back
 * into models.json on demand via `POST /api/models/detect`.
 *
 * Sprint M plan reference: docs/plan-model-integration-framework.md §1.5.
 */
export interface ModelIntegration {
  /** Aggregate severity — computed from `capabilities` per the §1.5 rule. */
  status: CapabilityLevel;
  /** Canonical interface label (e.g. 'claude-code', 'codex',
   *  'antigravity', 'grok-cli'). Maps from `agentType` per
   *  the §1.3 table. Use the constant declared elsewhere if you need a
   *  programmatic list — string here keeps the schema open for new
   *  interfaces without a type-system change every time. */
  interfaceType: string;
  /** ISO 8601 timestamp of the most recent detection pass that wrote this
   *  block. Lets the UI show 'detected 3h ago' and the API guard against
   *  staleness when a wrapper update should trigger a re-detect. */
  detectedAt: string;
  /** Per-capability map. Keys are capability slugs (e.g. 'sessionPersistence',
   *  'hookCoverage', 'scaffoldingNative', 'webgateAware', ...). Values are
   *  the same `CapabilityLevel` enum. Schema is open — capabilities can be
   *  added without breaking older records. Detection pass owns the slug list;
   *  consumers should treat unknown slugs as 'none'. */
  capabilities: Record<string, CapabilityLevel>;
}

export interface ModelEntry {
  id: string;
  /** Provider-retired IDs that should still resolve for persisted roster and
   * override records, without remaining selectable registry entries. */
  aliases?: string[];
  agentTypes: string[];
  isDefault?: boolean;
  apiId?: string;
  /** Which API/auth this model routes to (e.g. 'anthropic', 'deepseek').
   *  See resolveProviderForModel. */
  provider?: string;
  capabilities?: ModelCapabilities;
  /** Auto-detected integration depth. Absent for legacy entries written
   *  before Sprint M; the detection pass populates them. Consumers reading
   *  this field must handle the undefined case as 'integration unknown,
   *  treat as none'. Sprint M P1 (Reynolds, 2026-05-27). */
  integration?: ModelIntegration;
  /** Set when the provider retired the model: it stays registered while a seat still uses it. */
  deprecated?: boolean;
  /** The model a retired model resolves to. */
  successor?: string;
}

interface ModelsData {
  models: ModelEntry[];
  roleDefaults?: Record<string, Record<string, string>>;
}

interface ConfiguredModelsData {
  overrides?: Record<string, { model: string; provider?: string }>;
}

const BARE_MODEL_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;
const BARE_EFFORT_FALLBACK_ORDER = ['high', 'medium', 'low', 'xhigh'] as const;

export interface BareModelOptions {
  agentType?: string;
  preferredAgentType?: string;
  effort?: string;
}

function findModelEntry(
  models: ModelEntry[] | undefined,
  modelId: string,
): ModelEntry | undefined {
  const entry = models?.find(model =>
    model.id === modelId
    || (Array.isArray(model.aliases) && model.aliases.includes(modelId)),
  );
  // A retired model that is still registered (a seat uses it) resolves to its successor's real id.
  if (entry?.deprecated && entry.successor && entry.successor !== entry.id) {
    const next = models?.find(model => model.id === entry.successor);
    if (next) return next;
  }
  return entry;
}

/**
 * The id a seat should store: a retired model's successor, else the id unchanged.
 * Used when a seat starts, so its stored model is rewritten at that moment (never while it runs).
 */
export function canonicalModelId(modelId: string): string {
  if (!modelId) return modelId;
  const models = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ appPath('.AppData'), 'models.json'))?.models;
  const exact = models?.find(model => model.id === modelId);
  if (exact && !(exact.deprecated && exact.successor)) return modelId;       // a live id is never rewritten
  return findModelEntry(models, modelId)?.id ?? modelId;
}

function findExactModelEntry(
  models: ModelEntry[] | undefined,
  modelId: string,
): ModelEntry | undefined {
  return models?.find(model =>
    model.id === modelId
    || model.apiId === modelId
    || (Array.isArray(model.aliases) && model.aliases.includes(modelId)),
  );
}

function findBareModelEntry(
  models: ModelEntry[] | undefined,
  modelId: string,
  opts: BareModelOptions = {},
): ModelEntry | undefined {
  if (!models?.length || !modelId) return undefined;
  const filterPool = (type?: string) =>
    type ? models.filter(m => !Array.isArray(m.agentTypes) || m.agentTypes.includes(type)) : models;

  const pickFrom = (pool: ModelEntry[]): ModelEntry | undefined => {
    if (findExactModelEntry(pool, modelId)) return undefined;
    const byLvl = new Map<string, ModelEntry>();
    let defaultEntry: ModelEntry | undefined;
    for (const entry of pool) {
      for (const lvl of BARE_MODEL_EFFORTS) {
        if (entry.id === `${modelId}-${lvl}`) {
          byLvl.set(lvl, entry);
          if (entry.isDefault) defaultEntry = entry;
        }
      }
    }
    if (byLvl.size === 0) return undefined;
    if (opts.effort && byLvl.has(opts.effort)) return byLvl.get(opts.effort);
    if (defaultEntry) return defaultEntry;
    for (const lvl of BARE_EFFORT_FALLBACK_ORDER) {
      if (byLvl.has(lvl)) return byLvl.get(lvl);
    }
    return byLvl.values().next().value;
  };

  if (opts.agentType) {
    return pickFrom(filterPool(opts.agentType));
  }
  if (opts.preferredAgentType) {
    const preferredPool = filterPool(opts.preferredAgentType);
    if (findExactModelEntry(preferredPool, modelId)) return undefined;
    const preferredHit = pickFrom(preferredPool);
    if (preferredHit) return preferredHit;
  }
  return pickFrom(models);
}

/**
 * Resolve a bare runtime family name (e.g. "gemini-4-hydrogen") to a selectable
 * `<id>-<effort>` registry id, honoring explicit/preferred agentType and effort.
 */
export function resolveBareModelId(
  modelId: string,
  opts: BareModelOptions = {},
): string | undefined {
  if (!modelId) return undefined;
  const dataDir = appPath('.AppData');
  const models = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'))?.models;
  return findBareModelEntry(models, modelId, opts)?.id;
}

function readJsonSync<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/**
 * Resolve the effective model for an agent at spawn time.
 *
 * @param agentName  - Roster agent name (matches configuredModels.json key)
 * @param roleSlug   - Role slug (e.g. 'backend-dev', 'researcher')
 * @param agentType  - Agent type (e.g. 'claude', 'codex', 'grok')
 * @returns Model ID string, or undefined if nothing resolves
 */
export function resolveModelFromRegistry(
  agentName: string,
  roleSlug: string,
  agentType: string
): string | undefined {
  const dataDir = appPath('.AppData');

  // Layer 1: per-agent override in configuredModels.json
  const configured = readJsonSync<ConfiguredModelsData>(
    path.join(/*turbopackIgnore: true*/ dataDir, 'configuredModels.json')
  );
  const override = configured?.overrides?.[agentName];
  if (override?.model) return override.model;

  // Layer 2: roleDefaults in models.json
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  if (modelsData?.roleDefaults) {
    const roleEntry =
      modelsData.roleDefaults[roleSlug] ?? modelsData.roleDefaults['_default'];
    if (roleEntry?.[agentType]) return roleEntry[agentType];
  }

  // Layer 3: isDefault model for this agentType
  if (modelsData?.models) {
    const defaultModel = modelsData.models.find(
      m => m.agentTypes.includes(agentType) && m.isDefault
    );
    if (defaultModel?.id) return defaultModel.id;
  }

  return undefined;
}

/** A model the given agent type can run: `preferred` (a registry id or the name the program reports) when the registry lists it for that type, else the type's default. */
export function modelForAgentType(agentType: string, preferred?: string): string | undefined {
  const models = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ appPath('.AppData'), 'models.json'))?.models;
  const fits = models?.filter(m => m.agentTypes.includes(agentType)) ?? [];
  return ((preferred ? findExactModelEntry(fits, preferred) : undefined) ?? fits.find(m => m.isDefault) ?? fits[0])?.id;
}

/**
 * Given a user-facing short model ID (e.g. "sonnet", "opus"), return the
 * canonical downstream `apiId` if the registry has one, else the input
 * unchanged. Used by spawn paths (Claude CLI `--model`, direct API calls)
 * to ensure they route to the intended variant — e.g. the 1M-context
 * sonnet/opus variants instead of the 200K defaults.
 */
export function resolveApiIdForModel(modelId: string): string {
  if (!modelId) return modelId;
  const dataDir = appPath('.AppData');
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  const entry = findModelEntry(modelsData?.models, modelId);
  return entry?.apiId || modelId;
}

/** Return the registry-declared context window for a model, if known. */
export function resolveContextWindowForModel(modelId: string): number | null {
  if (!modelId) return null;
  const dataDir = appPath('.AppData');
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  const value = findModelEntry(modelsData?.models, modelId)?.capabilities?.contextWindow;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Given a user-facing short model ID, return its registry `provider`
 * (e.g. "anthropic", "deepseek"), or null when the model is unknown.

 */
export function resolveProviderForModel(modelId: string): string | null {
  if (!modelId) return null;
  const dataDir = appPath('.AppData');
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  const entry = findModelEntry(modelsData?.models, modelId);
  return entry?.provider || null;
}

/**
 * Sprint c62ebbd2 Phase A1 — canonical "what wrapper do I spawn for this model?"
 * lookup.
 *
 * Returns the first compatible agentType from the model's `agentTypes` registry
 * list, or null when the model is unknown or has no listed runtimes. The
 * registry's array ordering encodes preference (preferred runtime first).
 *
 * Used by:
 *   - roster.add default selection (B1) — pick the runtime that matches the
 *     requested model instead of falling back to a hard-coded 'claude' default
 *   - setOverride auto-routing (B2) — when an override model is incompatible
 *     with the current agentType, infer the right one
 *   - roster.update model-change path (B3) — same shape
 */
export function inferAgentTypeForModel(modelId: string): string | null {
  if (!modelId) return null;
  const dataDir = appPath('.AppData');
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  const entry = findModelEntry(modelsData?.models, modelId) ?? findBareModelEntry(modelsData?.models, modelId);
  const first = entry?.agentTypes?.[0];
  return typeof first === 'string' && first ? first : null;
}

/**
 * Sprint c62ebbd2 Phase A2 — validator companion for callers that want to
 * check whether a (modelId, agentType) pair is allowed before mutating.
 *
 * Returns true iff the model exists in the registry AND the agentType is in
 * its `agentTypes` list. Returns false for unknown models, missing agentTypes,
 * empty inputs, or unreadable registry — fail-closed, never throws.
 */
export function isAgentTypeCompatibleWith(modelId: string, agentType: string): boolean {
  if (!modelId || !agentType) return false;
  const dataDir = appPath('.AppData');
  const modelsData = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'));
  const entry = findModelEntry(modelsData?.models, modelId) ?? findBareModelEntry(modelsData?.models, modelId, { agentType });
  if (!entry || !Array.isArray(entry.agentTypes)) return false;
  return entry.agentTypes.includes(agentType);
}

/**
 * Model-id write-boundary check (task 120fe914). A model id is valid when it matches a registry
 * `id`, an `alias`, or an `apiId`. Anything else (for example `opus[1m]`) used to be stored
 * silently and ignored by the resolver. Returns a ready-to-throw message with the closest
 * registry id when one is obvious. Fail-open when the registry is unreadable: a missing
 * models.json must not block roster writes.
 */
export function validateModelId(modelId: string): { ok: true } | { ok: false; error: string; suggestion?: string } {
  if (!modelId) return { ok: true };
  const dataDir = appPath('.AppData');
  const models = readJsonSync<ModelsData>(path.join(/*turbopackIgnore: true*/ dataDir, 'models.json'))?.models;
  if (!Array.isArray(models) || models.length === 0) return { ok: true };
  if (findExactModelEntry(models, modelId) || findBareModelEntry(models, modelId)) {
    return { ok: true };
  }
  const bare = modelId.replace(/\[[^\]]*\]$/, '').toLowerCase();
  const hit = models.find(m => m.id.toLowerCase() === bare || m.apiId?.toLowerCase() === bare)
    ?? models.find(m => m.id.toLowerCase().startsWith(bare) || bare.startsWith(m.id.toLowerCase()));
  const suggestion = hit?.id;
  const hint = suggestion
    ? ` Did you mean "${suggestion}"${hit?.apiId ? ` (resolves to ${hit.apiId})` : ''}?`
    : ` Valid ids: ${models.map(m => m.id).join(', ')}.`;
  return { ok: false, error: `unknown model "${modelId}".${hint}`, suggestion };
}

/** Resolve only a registered model supported by this harness. Manager controls must fail closed before sending a name. */
export function registeredModelApiId(modelId: string, agentType: string): string | undefined {
  const models = readJsonSync<ModelsData>(appPath('.AppData', 'models.json'))?.models;
  const entry = models?.find(m => m.id === modelId || m.apiId === modelId || m.aliases?.includes(modelId))
    ?? findBareModelEntry(models, modelId, { agentType });
  return entry?.agentTypes?.includes(agentType) ? (entry.apiId || entry.id) : undefined;
}
