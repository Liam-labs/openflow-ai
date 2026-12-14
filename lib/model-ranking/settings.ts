import { readFileSync } from 'node:fs';
import { appPath } from '@/lib/app-paths';
import { DEFAULT_WEIGHTS, validateWeights, type Weights } from './scorer';

/**
 * Artificial Analysis retired its Coding and Agentic indexes (15 Nov 2026). A settings file written before that holds
 * `coding` and `agentic`. Their weights carry over unchanged to the measures that replaced them, so an existing file
 * keeps working. A file that already has the new names is never touched: the new names win.
 */
export function migrateLegacyWeights(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const source = raw as Record<string, unknown>;
  const out: Record<string, unknown> = { ...source };
  if ('coding' in out) {
    if (!('engineering' in out)) out.engineering = out.coding;
    delete out.coding;
  }
  if ('agentic' in out) {
    if (!('strategyOps' in out)) out.strategyOps = out.agentic;
    delete out.agentic;
  }
  return out;
}

/** Missing settings use the published defaults. Invalid settings fail explicitly. */
export function loadWeights(filePath = appPath('.AppData/model-ranking/settings.json')): Weights {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_WEIGHTS };
    throw error;
  }
  const weights = migrateLegacyWeights(JSON.parse(raw)) as Weights;
  validateWeights(weights);
  return weights;
}
