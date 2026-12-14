/**
 * Model ranking: scorer and ranker (task M3).
 * Plan: plans/model-ranking/Plan.md. Pure functions, no I/O, no network.
 *
 * Each measure becomes a 0-100 percentile among all fetched Artificial Analysis
 * (AA) models. A model's score is the weighted average of its percentiles over
 * the measures it has (missing weights are shared out proportionally).
 */

export type MeasureId = 'intelligence' | 'engineering' | 'strategyOps' | 'costPerTask' | 'speed' | 'price';

export const MEASURE_IDS: readonly MeasureId[] = ['intelligence', 'engineering', 'strategyOps', 'costPerTask', 'speed', 'price'];

/** True when a smaller value is better (percentile is reversed). */
export const LOWER_IS_BETTER: Record<MeasureId, boolean> = {
  intelligence: false, engineering: false, strategyOps: false, costPerTask: true, speed: false, price: true,
};

export type Weights = Record<MeasureId, number>;

/**
 * Artificial Analysis stopped publishing its Coding and Agentic indexes (always null, on every plan). Their weights moved to the
 * Engineering Index (includes agentic coding) and the Strategy & Ops Index (mostly agentic tool use and planning). Plan.md, "Change of 15 Nov".
 */
export const DEFAULT_WEIGHTS: Weights = { intelligence: 25, engineering: 20, strategyOps: 20, costPerTask: 20, speed: 10, price: 5 };

/** The AA free-tier fields this plan uses. Everything is optional: AA may omit any of it. */
export interface AaModel {
  id?: string;
  name: string;
  slug: string;
  release_date?: string | null;
  model_creator?: { name?: string | null } | null;
  evaluations?: {
    artificial_analysis_intelligence_index?: number | null;
    artificial_analysis_engineering_index?: number | null;
    artificial_analysis_strategy_and_ops_index?: number | null;
  } | null;
  artificial_analysis_intelligence_index_cost?: { cost_per_task?: { total_cost?: number | null } | null } | null;
  pricing?: { price_1m_input_tokens?: number | null; price_1m_output_tokens?: number | null } | null;
  performance_v3?: { mean_output_tokens_per_second?: number | null } | null;
  /** Older field, null from 10 Dec 2026. Used only as a fallback. */
  performance?: { median_output_tokens_per_second?: number | null } | null;
}

export type MeasureValues = Record<MeasureId, number | null>;

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Pull the six measure values out of one AA model. Missing or non-numeric becomes null. */
export function extractMeasures(m: AaModel, asOf = new Date()): MeasureValues {
  const input = finite(m.pricing?.price_1m_input_tokens);
  const output = finite(m.pricing?.price_1m_output_tokens);
  return {
    intelligence: finite(m.evaluations?.artificial_analysis_intelligence_index),
    engineering: finite(m.evaluations?.artificial_analysis_engineering_index),
    strategyOps: finite(m.evaluations?.artificial_analysis_strategy_and_ops_index),
    costPerTask: finite(m.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost),
    speed: finite(m.performance_v3?.mean_output_tokens_per_second)
      ?? (asOf.getTime() < Date.parse('2026-12-10T00:00:00Z') ? finite(m.performance?.median_output_tokens_per_second) : null),
    price: input !== null && output !== null ? (3 * input + output) / 4 : null,
  };
}

/** Throws when weights are unusable: a missing or negative weight, or a total that is not 100. */
export function validateWeights(w: Weights): void {
  let sum = 0;
  for (const id of MEASURE_IDS) {
    const v = w?.[id];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`Weight for "${id}" must be a number of 0 or more`);
    sum += v;
  }
  if (Math.abs(sum - 100) > 1e-6) throw new Error(`Weights must add up to 100, they add up to ${sum}`);
}

/** Sorted ascending values of each measure across every fetched AA model. */
export type MeasureUniverse = Record<MeasureId, number[]>;

export function buildUniverse(all: AaModel[]): MeasureUniverse {
  const u: MeasureUniverse = { intelligence: [], engineering: [], strategyOps: [], costPerTask: [], speed: [], price: [] };
  for (const m of all) {
    const vals = extractMeasures(m);
    for (const id of MEASURE_IDS) if (vals[id] !== null) u[id].push(vals[id] as number);
  }
  for (const id of MEASURE_IDS) u[id].sort((a, b) => a - b);
  return u;
}

/**
 * Percentile (0-100) of `value` in the sorted universe: mid-rank, so equal
 * values share a percentile and the best is 100, the worst 0. With one value
 * in the universe the answer is 50. Reversed for lower-is-better measures.
 */
export function percentile(id: MeasureId, value: number, universe: MeasureUniverse): number {
  const sorted = universe[id];
  const n = sorted.length;
  if (n <= 1) return 50;
  let less = 0;
  let equal = 0;
  for (const v of sorted) {
    if (v < value) less++;
    else if (v === value) equal++;
  }
  const rank = less + (Math.max(equal, 1) - 1) / 2; // 0 .. n-1
  const pct = (rank / (n - 1)) * 100;
  return LOWER_IS_BETTER[id] ? 100 - pct : pct;
}

export type Percentiles = Record<MeasureId, number | null>;

export function percentilesFor(values: MeasureValues, universe: MeasureUniverse): Percentiles {
  const out = {} as Percentiles;
  for (const id of MEASURE_IDS) out[id] = values[id] === null ? null : percentile(id, values[id] as number, universe);
  return out;
}

export const MIN_MEASURES = 4;

/** Ranked needs 4 of 6 measures, one of them intelligence or engineering. */
export function hasEnoughData(p: Percentiles): boolean {
  const have = MEASURE_IDS.filter(id => p[id] !== null).length;
  return have >= MIN_MEASURES && (p.intelligence !== null || p.engineering !== null);
}

/** Weighted average over the measures present, weights of missing ones shared out. One decimal. */
export function scoreFromPercentiles(p: Percentiles, weights: Weights): { score: number; measuresUsed: number } | null {
  let weighted = 0;
  let weightSum = 0;
  let used = 0;
  for (const id of MEASURE_IDS) {
    const pct = p[id];
    if (pct === null) continue;
    weighted += pct * weights[id];
    weightSum += weights[id];
    used++;
  }
  if (used === 0 || weightSum === 0) return null;
  return { score: Math.round((weighted / weightSum) * 10) / 10, measuresUsed: used };
}

export interface RankInput {
  /** The row id the caller uses (a DevFlow family or effort entry). */
  id: string;
  /** The AA model that scores it, or null when none does. */
  aa: AaModel | null;
  /** Reason to show when `aa` is null (from the mapping step). */
  unrankedReason?: string;
}

export interface RankResult {
  id: string;
  status: 'ranked' | 'unranked';
  rank: number | null;
  score: number | null;
  measuresUsed: number;
  values: MeasureValues | null;
  percentiles: Percentiles | null;
  aaName: string | null;
  reason: string | null;
  /** The AA entry this row was scored as, so a reader can look up anything else AA publishes for it. */
  aaSlug: string | null;
  /** AA's rate card for that entry, in its own units: US dollars per 1M input and per 1M output tokens. Null when AA publishes none. */
  priceInPer1m: number | null;
  priceOutPer1m: number | null;
}

export const REASON_NOT_ENOUGH_DATA = 'not enough data';

/**
 * Rank the given rows against the whole AA universe. Ranked rows come first, best to worst, then unranked rows in input order.
 * Ties share a rank (1, 2, 2, 4). Rows without enough data stay in the result as unranked.
 */
export function rankModels(universeModels: AaModel[], rows: RankInput[], weights: Weights = DEFAULT_WEIGHTS): RankResult[] {
  validateWeights(weights);
  const universe = buildUniverse(universeModels);
  const results: RankResult[] = rows.map(row => {
    const empty = { rank: null, score: null, measuresUsed: 0, values: null, percentiles: null } as const;
    if (!row.aa) {
      return {
        id: row.id, status: 'unranked', ...empty, aaName: null, reason: row.unrankedReason ?? 'not mapped yet',
        aaSlug: null, priceInPer1m: null, priceOutPer1m: null,
      };
    }
    const prices = { aaSlug: row.aa.slug, priceInPer1m: finite(row.aa.pricing?.price_1m_input_tokens), priceOutPer1m: finite(row.aa.pricing?.price_1m_output_tokens) };
    const values = extractMeasures(row.aa);
    const pcts = percentilesFor(values, universe);
    const scored = hasEnoughData(pcts) ? scoreFromPercentiles(pcts, weights) : null;
    if (!scored) {
      return {
        id: row.id, status: 'unranked', rank: null, score: null, measuresUsed: MEASURE_IDS.filter(id => values[id] !== null).length,
        values, percentiles: pcts, aaName: row.aa.name, reason: REASON_NOT_ENOUGH_DATA, ...prices,
      };
    }
    return {
      id: row.id, status: 'ranked', rank: null, score: scored.score, measuresUsed: scored.measuresUsed,
      values, percentiles: pcts, aaName: row.aa.name, reason: null, ...prices,
    };
  });

  const ranked = results.filter(r => r.status === 'ranked').sort((a, b) => (b.score as number) - (a.score as number));
  ranked.forEach((r, i) => {
    r.rank = i > 0 && r.score === ranked[i - 1].score ? ranked[i - 1].rank : i + 1;
  });
  return [...ranked, ...results.filter(r => r.status === 'unranked')];
}
