// The living project hub (plan SG-1/plans/living-project-pages/Plan.md, task H3 the screen). One hub artifact per channel, built from topics, each topic
// holding entries. DevFlow writes the index from the topics; no agent writes it. This file is the page side: it reads the hub's JSON, builds the index,
// and works out which entries changed since the person last looked. No timers: the page reloads on the artifact:changed event.
import { compareArtifactRecency, type ArtifactRevision } from './artifact-freshness';
export type HubEntryKind = 'markdown' | 'html' | 'text' | 'image' | 'video' | 'pdf' | 'embed';
const KINDS: ReadonlySet<string> = new Set(['markdown', 'html', 'text', 'image', 'video', 'pdf', 'embed']);

export interface HubEntry {
  id: string;
  title: string;
  kind: HubEntryKind;
  /** Inline text for markdown, html and text. A path or url for the media kinds when the entry carries its own file. */
  content: string | null;
  /** For kind embed: the id of an existing artifact in this channel (no copy). */
  artifactId: string | null;
  createdAt: string;
  createdBy: string;
  createdById?: string;
  updatedAt: string;
  updatedBy: string;
  updatedById?: string;
  archivedAt: string | null;
  /** The version number of the entry's current content (1 when it was never replaced). */
  version: number;
  /** Earlier versions of this entry, newest first. Each has its own content or artifact id, so an old draft stays reachable. */
  versions: HubEntryVersion[];
}

export interface HubEntryVersion {
  n: number;
  title: string;
  kind: HubEntryKind;
  content: string | null;
  artifactId: string | null;
  createdAt: string;
  createdBy: string;
  createdById?: string;
}

export interface HubTopic {
  id: string;
  title: string;
  summary: string;
  updatedAt: string;
  updatedBy: string;
  entries: HubEntry[];
}

export interface Hub { topics: HubTopic[] }

const str = (v: unknown, max = 20_000): string => (typeof v === 'string' ? v.slice(0, max) : '');
const time = (iso: string) => Date.parse(iso) || 0;

/** The hub's JSON from the artifact's content. Anything that is not a hub gives null. A bad entry or topic is dropped, never the whole page. */
export function parseHub(text: unknown): Hub | null {
  let raw: unknown = text;
  if (typeof text === 'string') { try { raw = JSON.parse(text); } catch { return null; } }
  const topics = (raw as { topics?: unknown } | null)?.topics;
  if (!Array.isArray(topics)) return null;
  const out: HubTopic[] = [];
  for (const t of topics as Array<Record<string, unknown>>) {
    if (!t || typeof t.id !== 'string' || typeof t.title !== 'string') continue;
    const entries: HubEntry[] = [];
    for (const e of Array.isArray(t.entries) ? (t.entries as Array<Record<string, unknown>>) : []) {
      if (!e || typeof e.id !== 'string' || typeof e.title !== 'string' || !KINDS.has(String(e.kind))) continue;
      const entryVersion = typeof e.version === 'number' ? e.version : Number(e.version) || 1;
      const creator = str(e.createdBy, 80);
      const versions: HubEntryVersion[] = [];
      const creatorId = str(e.createdById, 160);
      const replacements = new Map<number, { at: string; by: string; id: string }>();
      for (const v of Array.isArray(e.versions) ? (e.versions as Array<Record<string, unknown>>) : []) {
        if (!v || !KINDS.has(String(v.kind ?? e.kind))) continue;
        const n = typeof v.n === 'number' ? v.n : versions.length + 1;
        replacements.set(n, { at: str(v.replacedAt, 40), by: str(v.replacedBy, 80), id: str(v.replacedById, 160) });
        versions.push({
          n, title: str(v.title, 300) || str(e.title, 300), kind: (v.kind ?? e.kind) as HubEntryKind,
          content: typeof v.content === 'string' ? v.content : null, artifactId: typeof v.artifactId === 'string' ? v.artifactId : null,
          createdAt: str(v.createdAt, 40) || str(v.updatedAt, 40), createdBy: str(v.createdBy, 80) || str(v.updatedBy, 80),
          createdById: str(v.createdById, 160) || undefined,
        });
      }
      // Legacy snapshots recorded the person who replaced them, who authored the following version.
      for (const version of versions) {
        const previous = replacements.get(version.n - 1);
        version.createdBy ||= version.n === 1 ? creator : previous?.by ?? '';
        version.createdById ||= (version.n === 1 ? creatorId : previous?.id) || undefined;
        version.createdAt ||= previous?.at ?? '';
      }
      versions.sort((a, b) => b.n - a.n);
      const createdAt = str(e.createdAt, 40);
      const lastReplacement = replacements.get(entryVersion - 1);
      entries.push({
        id: e.id, title: str(e.title, 300), kind: e.kind as HubEntryKind,
        content: typeof e.content === 'string' ? e.content : null,
        artifactId: typeof e.artifactId === 'string' ? e.artifactId : null,
        createdAt, createdBy: creator, createdById: creatorId || undefined,
        updatedAt: str(e.updatedAt, 40) || (entryVersion === 1 ? createdAt : lastReplacement?.at ?? ''),
        updatedBy: str(e.updatedBy, 80) || (entryVersion === 1 ? creator : lastReplacement?.by ?? ''),
        updatedById: str(e.updatedById, 160) || (entryVersion === 1 ? creatorId : lastReplacement?.id) || undefined,
        archivedAt: typeof e.archivedAt === 'string' && e.archivedAt ? e.archivedAt : null,
        version: entryVersion,
        versions,
      });
    }
    const updatedAt = str(t.updatedAt, 40) || entries.reduce((n, e) => (time(e.createdAt) > time(n) ? e.createdAt : n), '');
    out.push({ id: t.id, title: str(t.title, 200), summary: str(t.summary, 1000), updatedAt, updatedBy: str(t.updatedBy, 80), entries });
  }
  return { topics: out };
}

type EmbeddedRevisions = ReadonlyMap<string, ArtifactRevision>;
const emptyEmbedded: EmbeddedRevisions = new Map();

export function hubEntryRevision(entry: HubEntry, embedded: EmbeddedRevisions = emptyEmbedded): ArtifactRevision {
  const backing = entry.kind === 'embed' && entry.artifactId ? embedded.get(entry.artifactId) : undefined;
  const publishedAt = entry.version > 1 ? entry.updatedAt : entry.createdAt;
  const at = backing && time(backing.at) > time(publishedAt) ? backing.at : publishedAt;
  return { id: `hub:${entry.id}`, at, revision: `${entry.version}:${publishedAt}:${backing?.revision ?? ''}` };
}

/** Most recently published or revised first, excluding archived entries. */
export function splitTopic(topic: HubTopic, embedded: EmbeddedRevisions = emptyEmbedded): { latest: HubEntry | null; history: HubEntry[] } {
  const [latest = null, ...history] = topic.entries.filter(entry => !entry.archivedAt)
    .sort((a, b) => compareArtifactRecency(hubEntryRevision(a, embedded), hubEntryRevision(b, embedded)));
  return { latest, history };
}

export interface IndexRow { topicId: string; title: string; latestTitle: string; by: string; at: string; count: number }

/** The index and reader use the same latest entry. Archiving a topic's newest entry can reveal the previous one. */
export function buildIndex(hub: Hub, embedded: EmbeddedRevisions = emptyEmbedded): IndexRow[] {
  return hub.topics.flatMap(topic => {
    const { latest, history } = splitTopic(topic, embedded);
    return latest ? [{
      topicId: topic.id, title: topic.title, latestTitle: latest.title,
      by: latest.version > 1 ? latest.updatedBy : latest.createdBy,
      at: hubEntryRevision(latest, embedded).at, count: history.length + 1,
    }] : [];
  }).sort((a, b) => time(b.at) - time(a.at) || a.title.localeCompare(b.title));
}

/** "just now", "5 min ago", "2 h ago", "yesterday", "3 days ago". */
export function whenText(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const min = Math.max(0, Math.round((now - t) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

/** The artifact entry type is "hub" once H1 adds it to the store. Compared as text so this builds before then. */
export const isHubArtifact = (a: { type?: string }): boolean => (a.type as string) === 'hub';

export interface HubArtifactMatch { topicId: string; entry: HubEntry }

/** Find the Hub entry that embeds `artifactId`, preferring active current embeds, then active version history, then archived embeds. */
export function findHubEntryForArtifact(hub: Hub, artifactId: string): HubArtifactMatch | null {
  if (!artifactId) return null;
  const pickLatest = (matches: HubArtifactMatch[]): HubArtifactMatch | null => {
    if (!matches.length) return null;
    return matches.sort((a, b) => time(b.entry.updatedAt || b.entry.createdAt) - time(a.entry.updatedAt || a.entry.createdAt))[0];
  };
  const activeCurrent: HubArtifactMatch[] = [];
  const activeHistory: HubArtifactMatch[] = [];
  const archivedMatches: HubArtifactMatch[] = [];
  for (const topic of hub.topics) {
    for (const entry of topic.entries) {
      const matchesCurrent = entry.kind === 'embed' && entry.artifactId === artifactId;
      const matchesVersion = !matchesCurrent && entry.versions.some(version => version.kind === 'embed' && version.artifactId === artifactId);
      if (!matchesCurrent && !matchesVersion) continue;
      if (entry.archivedAt) archivedMatches.push({ topicId: topic.id, entry });
      else if (matchesCurrent) activeCurrent.push({ topicId: topic.id, entry });
      else activeHistory.push({ topicId: topic.id, entry });
    }
  }
  return pickLatest(activeCurrent) ?? pickLatest(activeHistory) ?? pickLatest(archivedMatches);
}
