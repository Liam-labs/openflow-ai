// A model family and its effort levels, read from the registry (task X6b). Antigravity's Gemini models carry their effort in the registry id
// ("gemini-4-hydrogen-low"). When the registry gets explicit `family` and `effort` fields (task X6), those win and nothing here changes.
export type EffortWord = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export const EFFORT_RANK: Record<EffortWord, number> = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 };
export const EFFORT_WORDS: Record<EffortWord, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra' };
const SUFFIX = /^(.*?)-(low|medium|high|xhigh|max|ultra)$/;

export interface EffortModel { id: string; label?: string; agentTypes?: string[]; family?: string; effort?: string }

export function isEffortWord(v: unknown): v is EffortWord {
  return typeof v === 'string' && v in EFFORT_RANK;
}

/** The level a model that takes only `levels` runs at when `effort` is asked for: the same one, else the next one up, else its highest. */
export function nearestEffort<T extends string>(levels: readonly string[] | null | undefined, effort: T): T {
  if (!isEffortWord(effort) || !levels?.length || levels.includes(effort)) return effort;
  const ranked = levels.filter(isEffortWord).sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
  return (ranked.find(level => EFFORT_RANK[level] > EFFORT_RANK[effort as EffortWord]) ?? ranked[ranked.length - 1] ?? effort) as T;
}

/** The family and the effort of one registry entry. A model with no effort in it has effort null and is its own family. */
export function splitModel(entry: EffortModel): { family: string; effort: EffortWord | null } {
  if (typeof entry.family === 'string' && entry.family) return { family: entry.family, effort: isEffortWord(entry.effort) ? entry.effort : null };
  const m = SUFFIX.exec(entry.id);
  return m ? { family: m[1], effort: m[2] as EffortWord } : { family: entry.id, effort: null };
}

/** The effort levels this model's family offers, lowest first. Empty when the model has no effort in its id (the caller keeps its own list). */
export function familyEfforts(registry: readonly EffortModel[] | undefined, entry: EffortModel | undefined): EffortWord[] {
  if (!registry || !entry) return [];
  const mine = splitModel(entry);
  if (mine.effort === null) return [];
  const type = entry.agentTypes?.[0];
  const found = new Set<EffortWord>();
  for (const m of registry) {
    if (type && m.agentTypes?.[0] !== type) continue;
    const s = splitModel(m);
    if (s.family === mine.family && s.effort) found.add(s.effort);
  }
  return [...found].sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]);
}

/** Order for menus: by family name, then effort low to high, then label. */
export function compareModels(a: EffortModel, b: EffortModel): number {
  const x = splitModel(a), y = splitModel(b);
  return x.family.localeCompare(y.family) || (x.effort === null ? -1 : EFFORT_RANK[x.effort]) - (y.effort === null ? -1 : EFFORT_RANK[y.effort]) || (a.label ?? a.id).localeCompare(b.label ?? b.id);
}

type AntigravityEntry = EffortModel & { aliases?: string[]; apiId?: string; isDefault?: boolean };

export interface AntigravityModelFamily<T extends AntigravityEntry> {
  id: string;
  label: string;
  variants: T[];
  efforts: EffortWord[];
}

const ANTIGRAVITY_DEFAULT_ORDER: EffortWord[] = ['high', 'medium', 'low', 'xhigh'];
const EFFORT_LABEL_SUFFIX = / \((?:low|medium|high|xhigh|extra high|max|ultra)\)$/i;

/** Make one picker row per Antigravity family, preserving the registry's display order. */
export function antigravityModelFamilies<T extends AntigravityEntry>(registry: readonly T[]): AntigravityModelFamily<T>[] {
  const grouped = new Map<string, { label: string; variants: T[] }>();
  for (const entry of registry) {
    if (!entry.agentTypes?.includes('antigravity')) continue;
    const { family, effort } = splitModel(entry);
    const label = (entry.label ?? family);
    const group = grouped.get(family) ?? { label: effort ? label.replace(EFFORT_LABEL_SUFFIX, '') : label, variants: [] };
    group.variants.push(entry);
    grouped.set(family, group);
  }
  return Array.from(grouped, ([id, group]) => {
    const levels = new Set(group.variants.map(entry => splitModel(entry).effort));
    return { id, ...group, efforts: ANTIGRAVITY_DEFAULT_ORDER.filter(level => levels.has(level)).sort((a, b) => EFFORT_RANK[a] - EFFORT_RANK[b]) };
  });
}

function matchesAntigravityId(entry: AntigravityEntry, id: string): boolean {
  return entry.id === id || entry.apiId === id || entry.aliases?.includes(id) === true;
}

export function antigravityFamilyFor<T extends AntigravityEntry>(
  families: readonly AntigravityModelFamily<T>[],
  modelId: string,
): AntigravityModelFamily<T> | undefined {
  return families.find(family => family.variants.some(entry => matchesAntigravityId(entry, modelId)))
    ?? families.find(family => family.id === modelId);
}

/**
 * Resolve one registry entry for Save. An omitted effort restores an exact saved variant.
 * An empty effort chooses the family's default. An unsupported explicit level is left unresolved.
 */
export function antigravityRegistryModel<T extends AntigravityEntry>(
  family: AntigravityModelFamily<T>,
  modelId: string,
  effort?: EffortWord | '',
): T | undefined {
  const exact = family.variants.find(entry => matchesAntigravityId(entry, modelId));
  if (effort === undefined && exact) return exact;
  if (effort) {
    if (!family.efforts.includes(effort)) return undefined;
    if (exact && splitModel(exact).effort === effort) return exact;
    return family.variants.find(entry => splitModel(entry).effort === effort);
  }
  const declared = family.variants.find(entry => entry.isDefault)
    ?? family.variants.find(entry => entry.id === family.id);
  if (declared) return declared;
  for (const level of ANTIGRAVITY_DEFAULT_ORDER) {
    const entry = family.variants.find(candidate => splitModel(candidate).effort === level);
    if (entry) return entry;
  }
  return family.variants[0];
}
