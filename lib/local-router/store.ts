/**
 * Persistence & profile loading for OpenFlow's Local-First Job Router.
 *
 * Key invariants:
 * - Uses `appPath('.AppData', ...)` from `lib/app-paths.ts` (Turbopack-safe).
 * - Missing profile override file falls back cleanly to built-in generic defaults.
 * - Corrupt JSON or schema-invalid override file FAILS LOUDLY (never silently
 *   falls back to defaults and never writes into a read-only override directory).
 * - If a valid override file lists only `local: true` models, automatically
 *   supplements it with `BUILT_IN_CLOUD_FALLBACKS` (deduped by `modelId`,
 *   override wins) so non-private escalations work instead of always refusing.
 * - Policy uses `withFileLock` + `readJsonFileStrict` + `writeJsonFile`.
 * - Receipt log is strictly metadata-only (whitelisted fields, never prompt text,
 *   file contents, or secrets) and capped at 500 entries.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { appPath } from '@/lib/app-paths';
import { readJsonFileStrict, withFileLock, writeJsonFile } from '@/lib/data-io';
import { getBuiltInCloudFallbacks, getDefaultCatalog, getDefaultPolicy } from './defaults';
import { LocalRouterValidationError, validateProfileCatalog, validateRouterPolicy } from './schema';
import type { ProfileCatalog, RouterPolicy, RoutingReceipt } from './types';

export const MAX_RECEIPTS = 500;

export class LocalRouterProfileError extends Error {
  readonly code: 'corrupt_json' | 'invalid_schema' | 'read_error';
  readonly filePath: string;
  readonly errors: string[];
  constructor(
    code: 'corrupt_json' | 'invalid_schema' | 'read_error',
    filePath: string,
    message: string,
    errors: string[] = [],
  ) {
    super(message);
    this.name = 'LocalRouterProfileError';
    this.code = code;
    this.filePath = filePath;
    this.errors = errors;
  }
}

export interface LoadedCatalogResult {
  catalog: ProfileCatalog;
  source: string;
  filePath: string | null;
  supplementedCloudDefaults: boolean;
  overrideMissing: boolean;
}

export interface LoadCatalogOptions {
  profilesPath?: string;
  env?: Record<string, string | undefined>;
}

export function defaultProfilesFilePath(): string {
  return appPath('.AppData', 'local-router-profiles.json');
}

export function resolveProfilesFilePath(env: Record<string, string | undefined> = process.env): {
  filePath: string;
  fromEnv: boolean;
} {
  const fromEnvRaw = (env.LOCAL_ROUTER_PROFILES_PATH ?? '').trim();
  if (fromEnvRaw) {
    return { filePath: fromEnvRaw, fromEnv: true };
  }
  return { filePath: defaultProfilesFilePath(), fromEnv: false };
}

export function policyFilePath(): string {
  return appPath('.AppData', 'local-router-policy.json');
}

export function receiptsFilePath(): string {
  return appPath('.AppData', 'local-router-receipts.jsonl');
}

/**
 * Load the active profile catalog.
 *
 * Reads strictly read-only from `LOCAL_ROUTER_PROFILES_PATH` (if set) or
 * `.AppData/local-router-profiles.json`. Fails loudly on corrupt JSON or
 * schema validation errors.
 */
export async function loadProfileCatalog(
  options: LoadCatalogOptions = {},
): Promise<LoadedCatalogResult> {
  const env = options.env ?? process.env;
  const resolved = options.profilesPath
    ? { filePath: options.profilesPath, fromEnv: true }
    : resolveProfilesFilePath(env);

  let rawText: string;
  try {
    rawText = await fs.readFile(resolved.filePath, 'utf-8');
  } catch (err: unknown) {
    if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      const fallback = getDefaultCatalog();
      return {
        catalog: fallback,
        source: fallback.source ?? 'generic-default',
        filePath: null,
        supplementedCloudDefaults: false,
        overrideMissing: resolved.fromEnv,
      };
    }
    throw new LocalRouterProfileError(
      'read_error',
      resolved.filePath,
      `Could not read local router profile file (${(err as NodeJS.ErrnoException)?.code ?? 'unknown error'}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err: unknown) {
    throw new LocalRouterProfileError(
      'corrupt_json',
      resolved.filePath,
      `Local router profile file contains invalid JSON (${err instanceof Error ? err.message : 'parse error'}). Refusing to fall back silently so privacy rules are never dropped.`,
    );
  }

  const validated = validateProfileCatalog(parsed);
  if (!validated.ok) {
    throw new LocalRouterProfileError(
      'invalid_schema',
      resolved.filePath,
      `Local router profile file failed v1 schema validation (${validated.errors.length} error(s)). Refusing to fall back silently so privacy rules are never dropped.`,
      validated.errors,
    );
  }

  const catalog = validated.value;
  const hasCloudModels = catalog.models.some((m) => !m.local);
  let supplementedCloudDefaults = false;

  if (!hasCloudModels) {
    const existingIds = new Set(catalog.models.map((m) => m.modelId));
    const extras = getBuiltInCloudFallbacks().filter((m) => !existingIds.has(m.modelId));
    catalog.models = [...catalog.models, ...extras];
    supplementedCloudDefaults = true;
  }

  return {
    catalog,
    source: catalog.source ?? 'local-profile',
    filePath: resolved.filePath,
    supplementedCloudDefaults,
    overrideMissing: false,
  };
}

/** Read router policy; missing file returns defaults, corrupt JSON throws strictly. */
export async function readPolicy(file: string = policyFilePath()): Promise<RouterPolicy> {
  const raw = await readJsonFileStrict<unknown>(file, null);
  if (raw === null) return getDefaultPolicy();
  const validated = validateRouterPolicy(raw);
  if (!validated.ok) {
    throw new LocalRouterValidationError(
      `Stored router policy is invalid: ${validated.errors.join('; ')}`,
      validated.errors,
    );
  }
  return validated.value;
}

/** Validate and atomically save router policy updates under a file lock. */
export async function savePolicy(
  patch: Omit<Partial<RouterPolicy>, 'updatedAt'>,
  file: string = policyFilePath(),
  now: () => Date = () => new Date(),
): Promise<RouterPolicy> {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    throw new LocalRouterValidationError('Invalid router policy update: must be an object', ['policy must be an object']);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  return withFileLock(file, async () => {
    const current = await readPolicy(file);
    // Spread, not pick: the validator then rejects unknown keys and nulls instead of dropping them.
    const merged: unknown = { ...current, ...patch, updatedAt: now().toISOString() };
    const validated = validateRouterPolicy(merged);
    if (!validated.ok) {
      throw new LocalRouterValidationError(
        `Invalid router policy update: ${validated.errors.join('; ')}`,
        validated.errors,
      );
    }
    await writeJsonFile(file, validated.value);
    return validated.value;
  });
}

/**
 * Explicitly whitelist metadata fields before writing any receipt to disk.
 * Ensures raw prompt text, file contents, and secrets can never be logged.
 */
export function sanitizeReceiptForLog(receipt: RoutingReceipt): RoutingReceipt {
  return {
    receiptId: String(receipt.receiptId),
    timestamp: String(receipt.timestamp),
    decision: receipt.decision,
    mode: receipt.mode,
    job: {
      jobKind: receipt.job.jobKind,
      privacy: receipt.job.privacy,
      executionMode: receipt.job.executionMode,
      mitigatedEgressIds: [...receipt.job.mitigatedEgressIds],
      estimatedInputTokens: receipt.job.estimatedInputTokens,
      requiredInputModes: [...receipt.job.requiredInputModes],
      requiresToolUse: receipt.job.requiresToolUse,
    },
    chosen: receipt.chosen
      ? {
          modelId: receipt.chosen.modelId,
          label: receipt.chosen.label,
          provider: receipt.chosen.provider,
          local: receipt.chosen.local,
          costTier: receipt.chosen.costTier,
          costLabel: receipt.chosen.costLabel,
          rating: receipt.chosen.rating,
          evidence: receipt.chosen.evidence,
          activationMode: receipt.chosen.activationMode,
          ...(receipt.chosen.usualLoadSeconds
            ? {
                usualLoadSeconds: {
                  min: receipt.chosen.usualLoadSeconds.min,
                  max: receipt.chosen.usualLoadSeconds.max,
                },
              }
            : {}),
        }
      : null,
    headline: String(receipt.headline),
    warnings: receipt.warnings.map(String),
    checks: receipt.checks.map((c) => ({
      gate: String(c.gate),
      status: c.status,
      message: String(c.message),
    })),
    rejected: receipt.rejected.map((r) => ({
      modelId: String(r.modelId),
      label: String(r.label),
      provider: String(r.provider),
      local: Boolean(r.local),
      reasons: r.reasons.map(String),
      privacyFixes: r.privacyFixes.map(String),
    })),
    whatWouldFlip: receipt.whatWouldFlip.map(String),
    catalogSource: String(receipt.catalogSource),
  };
}

/** Append one metadata-only routing receipt, capping the JSONL file at MAX_RECEIPTS entries. */
export async function appendReceipt(
  receipt: RoutingReceipt,
  file: string = receiptsFilePath(),
  maxEntries: number = MAX_RECEIPTS,
): Promise<RoutingReceipt> {
  const clean = sanitizeReceiptForLog(receipt);
  await fs.mkdir(path.dirname(file), { recursive: true });

  await withFileLock(file, async () => {
    let existingLines: string[] = [];
    try {
      const content = await fs.readFile(file, 'utf-8');
      existingLines = content
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    } catch (err: unknown) {
      if (!(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT')) {
        throw err;
      }
    }

    existingLines.push(JSON.stringify(clean));
    const kept = existingLines.slice(-Math.max(1, maxEntries));
    const tempPath = `${file}.tmp.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await fs.writeFile(tempPath, kept.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(tempPath, file);
  });

  return clean;
}

/** Read recent metadata-only receipts, newest first. */
export async function readRecentReceipts(
  limit: number = 50,
  file: string = receiptsFilePath(),
): Promise<RoutingReceipt[]> {
  let content: string;
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch (err: unknown) {
    if (err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const parsed: RoutingReceipt[] = [];
  for (let i = lines.length - 1; i >= 0 && parsed.length < Math.max(0, limit); i--) {
    try {
      const row = JSON.parse(lines[i]) as RoutingReceipt;
      if (row && typeof row === 'object' && typeof row.receiptId === 'string') {
        parsed.push(row);
      }
    } catch {
      // Skip any truncated/corrupt line rather than breaking history display
    }
  }
  return parsed;
}
