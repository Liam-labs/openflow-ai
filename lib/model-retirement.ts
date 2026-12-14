/**
 * Retiring models from the registry without leaving anything behind.
 *
 * A retirement is a registry change plus a report. It never moves a seat:
 *  - The replacement takes the retired ids as aliases (so a seat that starts later resolves to the
 *    replacement's real id and has its stored model rewritten then), and takes the default flag.
 *  - The retired entry is flagged `deprecated` with its `successor`. APIs hide it from new selection.
 *  - Role defaults that named it move to the replacement (the report says so).
 *  - The entry is deleted only when no roster entry and no per-agent override still uses it. The sweep
 *    runs on every call, so a retirement that waits for its last seat finishes by itself later.
 * - Nothing runs on a stopped roster entry or on an override, so the sweep rewrites those to the successor. A running
 *   (or starting) seat keeps its model until its next start; it is listed in the report and holds the entry.
 * A model with no safe replacement (same provider, a compatible wrapper, the same tier) is held and
 * reported; nothing about it changes. All registry changes are ONE write; a failed write is rolled
 * back to the snapshot taken first. Every call appends to a journal.
 */
import { appendFile } from 'fs/promises';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { readJsonFile, writeJsonFile } from '@/lib/data-io';

export interface RegModel {
  id: string;
  apiId?: string;
  aliases?: string[];
  provider?: string;
  classification?: string;
  tier?: string;
  agentTypes: string[];
  isDefault?: boolean;
  deprecated?: boolean;
  deprecatedAt?: string;
  successor?: string;
  capabilities?: { contextWindow?: number; efforts?: string[]; [k: string]: unknown };
  [k: string]: unknown;
}
export interface RegistryData {
  models: RegModel[];
  roleDefaults?: Record<string, Record<string, string>>;
  updatedAt?: string;
  [k: string]: unknown;
}
export interface RetireRequest { id: string; successor?: string }
export interface Reference { model: string; where: 'roster' | 'override'; name: string; status?: string }
export interface RetirePlan {
  moves: Array<{ id: string; to: string; ids: string[]; notes: string[] }>;
  held: Array<{ id: string; reason: string }>;
}
export interface RetireResult extends RetirePlan {
  removed: string[];
  waiting: Array<{ id: string; successor: string; references: Reference[] }>;
  movedDefaults: string[];
  movedRoster: number;
  movedOverrides: number;
  failedStage?: string;
  rolledBack?: boolean;
}
export interface RetireDeps {
  /** Every model-id reference outside the registry: roster entries and overrides. */
  references: () => Promise<Array<{ modelId: string; where: 'roster' | 'override'; name: string; status?: string }>>;
  journal: (entry: Record<string, unknown>) => Promise<void>;
  /** Rewrite stopped roster entries and all overrides from a retired id to its successor. */
  rewrite: (toOf: Map<string, string>) => Promise<{ roster: number; overrides: number }>;
}

const idsOf = (m: RegModel): string[] =>
  [...new Set([m.id, m.apiId, ...(m.aliases ?? [])].filter((x): x is string => !!x))];

export function planRetirement(models: RegModel[], requests: RetireRequest[]): RetirePlan {
  const retiring = new Set(requests.map(r => r.id));
  const byId = new Map(models.map(m => [m.id, m]));
  const plan: RetirePlan = { moves: [], held: [] };
  for (const req of requests) {
    const old = byId.get(req.id);
    if (!old) { plan.held.push({ id: req.id, reason: 'not in the registry' }); continue; }
    if (old.deprecated) continue;                         // already retired, the sweep finishes it
    const usable = (m: RegModel) =>
      !retiring.has(m.id) && !m.deprecated && m.id !== old.id
      && !!old.provider && m.provider === old.provider
      && old.agentTypes.every(t => m.agentTypes.includes(t))
      && (m.tier ?? '') === (old.tier ?? '');
    let target = req.successor ? byId.get(req.successor) : undefined;
    if (target && !usable(target)) target = undefined;
    if (!target) {
      target = models.filter(usable).sort((a, b) =>
        Number(b.classification === old.classification) - Number(a.classification === old.classification)
        || Number(!!b.isDefault) - Number(!!a.isDefault)
        || a.id.localeCompare(b.id))[0];
    }
    if (!target) {
      plan.held.push({ id: old.id, reason: 'no replacement with the same provider, a compatible wrapper and the same tier is in the registry' });
      continue;
    }
    const notes: string[] = [];
    const oc = old.capabilities?.contextWindow, tc = target.capabilities?.contextWindow;
    if (oc && tc && tc < oc) notes.push(`context window shrinks from ${oc} to ${tc}`);
    const lost = (old.capabilities?.efforts ?? []).filter(e => !(target!.capabilities?.efforts ?? []).includes(e));
    if (lost.length) notes.push(`effort level(s) ${lost.join(', ')} are not offered by ${target.id}`);
    plan.moves.push({ id: old.id, to: target.id, ids: idsOf(old), notes });
  }
  return plan;
}

async function defaultReferences(): ReturnType<RetireDeps['references']> {
  const { mutateChannels } = await import('@/lib/collab-channel-store');
  const out: Awaited<ReturnType<RetireDeps['references']>> = [];
  await mutateChannels('models-retire-read', async data => {
    for (const ch of data.channels) {
      for (const e of ((ch as { roster?: { agents?: Array<{ name?: string; model?: string; status?: string }> } }).roster?.agents ?? [])) {
        if (e.model) out.push({ modelId: e.model, where: 'roster', name: `${e.name ?? '?'} (${(ch as { name?: string }).name ?? ''})`, status: e.status });
      }
    }
  });
  const cfg = await readJsonFile<{ overrides?: Record<string, { model: string }> }>(DataPaths.configuredModels, {});
  for (const [name, ov] of Object.entries(cfg.overrides ?? {})) out.push({ modelId: ov.model, where: 'override', name });
  return out;
}

async function defaultRewrite(toOf: Map<string, string>): Promise<{ roster: number; overrides: number }> {
  const { mutateChannels, saveChannels } = await import('@/lib/collab-channel-store');
  let roster = 0, overrides = 0;
  await mutateChannels('models-retire', async data => {
    for (const ch of data.channels) {
      for (const e of ((ch as { roster?: { agents?: Array<{ model?: string; status?: string }> } }).roster?.agents ?? [])) {
        const to = e.model ? toOf.get(e.model) : undefined;
        if (!to || e.status === 'running' || e.status === 'starting') continue;
        e.model = to; roster++;
      }
    }
    if (roster > 0) await saveChannels(data);
  });
  const cfg = await readJsonFile<{ overrides?: Record<string, { model: string }> }>(DataPaths.configuredModels, {});
  for (const ov of Object.values(cfg.overrides ?? {})) {
    const to = toOf.get(ov.model);
    if (to) { ov.model = to; overrides++; }
  }
  if (overrides > 0) await writeJsonFile(DataPaths.configuredModels, cfg);
  return { roster, overrides };
}

const defaultJournal: RetireDeps['journal'] = async entry => {
  try {
    await appendFile(path.join(/*turbopackIgnore: true*/ path.dirname(DataPaths.models), 'model-retire-journal.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* the journal never blocks a retirement */ }
};

export async function retireModels(requests: RetireRequest[], deps: Partial<RetireDeps> = {}): Promise<RetireResult> {
  const references = deps.references ?? defaultReferences;
  const journal = deps.journal ?? defaultJournal;
  const rewrite = deps.rewrite ?? defaultRewrite;
  const reg = await readJsonFile<RegistryData>(DataPaths.models, { models: [] });
  const snapshot = structuredClone(reg);
  const plan = planRetirement(reg.models, requests);
  const result: RetireResult = { ...plan, removed: [], waiting: [], movedDefaults: [], movedRoster: 0, movedOverrides: 0 };
  const stamp = new Date().toISOString();
  try {
    result.failedStage = 'registry-alias';
    for (const mv of plan.moves) {
      const old = reg.models.find(m => m.id === mv.id)!;
      const to = reg.models.find(m => m.id === mv.to)!;
      to.aliases = [...new Set([...(to.aliases ?? []), ...mv.ids.filter(i => i !== to.id)])].sort();
      if (old.isDefault) { to.isDefault = true; old.isDefault = false; result.movedDefaults.push(`registry default ${old.id} -> ${to.id}`); }
      Object.assign(old, { deprecated: true, deprecatedAt: stamp, successor: mv.to });
    }
    const toOf = new Map<string, string>();
    for (const m of reg.models) if (m.deprecated && m.successor) for (const i of idsOf(m)) toOf.set(i, m.successor);
    for (const [role, wrappers] of Object.entries(reg.roleDefaults ?? {})) {
      for (const [wrapper, mid] of Object.entries(wrappers)) {
        const to = toOf.get(mid);
        if (to) { wrappers[wrapper] = to; result.movedDefaults.push(`role default ${role}/${wrapper}: ${mid} -> ${to}`); }
      }
    }

    if (plan.moves.length > 0 || result.movedDefaults.length > 0) {
      result.failedStage = 'registry-write';
      reg.updatedAt = stamp;
      await writeJsonFile(DataPaths.models, reg);           // aliases and flags land first, so every old id resolves from here on
    }
    result.failedStage = 'rewrite';
    const moved = await rewrite(toOf);
    result.movedRoster = moved.roster; result.movedOverrides = moved.overrides;

    // the sweep: a retired model goes only when nothing uses it
    result.failedStage = 'references';
    const refs = await references();
    const gone = new Set<string>();
    for (const m of reg.models.filter(x => x.deprecated && x.successor)) {
      const ids = new Set(idsOf(m));
      const users = refs.filter(r => ids.has(r.modelId)).map(r => ({ model: m.id, where: r.where, name: r.name, status: r.status }));
      if (users.length === 0) gone.add(m.id);
      else result.waiting.push({ id: m.id, successor: m.successor!, references: users });
    }
    result.failedStage = 'registry-write';
    if (gone.size > 0) {
      reg.models = reg.models.filter(m => !gone.has(m.id));
      reg.updatedAt = stamp;
      await writeJsonFile(DataPaths.models, reg);
    }
    result.removed = [...gone];
    delete result.failedStage;
  } catch (e) {
    const stage = result.failedStage;
    result.failedStage = `${stage}: ${(e as Error).message}`;
    result.moves = []; result.removed = []; result.movedDefaults = [];
    try { await writeJsonFile(DataPaths.models, snapshot); result.rolledBack = true; }
    catch { result.rolledBack = false; }
  }
  await journal({ requests, movedRoster: result.movedRoster, movedOverrides: result.movedOverrides, moves: plan.moves.map(m => `${m.id}->${m.to}`), held: plan.held, removed: result.removed,
    waiting: result.waiting.map(w => `${w.id}:${w.references.length}`), failedStage: result.failedStage, rolledBack: result.rolledBack });
  return result;
}
