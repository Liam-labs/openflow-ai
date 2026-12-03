export interface ArtifactRevision {
  id: string;
  at: string;
  revision: string;
}

export type ArtifactReads = Record<string, string>;
export type ArtifactAttention = 'Unseen' | 'Updated';

export function artifactAttention(item: ArtifactRevision, reads: ArtifactReads): ArtifactAttention | undefined {
  const seen = reads[item.id];
  return seen === undefined ? 'Unseen' : seen !== item.revision ? 'Updated' : undefined;
}

export function artifactRevision(item: { id: string; updatedAt: string; version?: number }): ArtifactRevision {
  return { id: item.id, at: item.updatedAt, revision: `${item.version ?? 1}:${item.updatedAt}` };
}

export const artifactReadKey = (channelId: string) => `devflow.artifactReads.${channelId}`;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

export function readArtifactReads(channelId: string, storage: Pick<Store, 'getItem'> | undefined): ArtifactReads {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(artifactReadKey(channelId)) ?? '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([, revision]) => typeof revision === 'string'))
      : {};
  } catch {
    return {};
  }
}

export function rememberArtifactRead(channelId: string, reads: ArtifactReads, item: ArtifactRevision, storage: Store | undefined): ArtifactReads {
  const next = { ...reads, ...readArtifactReads(channelId, storage), [item.id]: item.revision };
  try { storage?.setItem(artifactReadKey(channelId), JSON.stringify(next)); } catch { /* Still seen for this visit. */ }
  return next;
}

export function compareArtifactRecency(a: ArtifactRevision, b: ArtifactRevision): number {
  return (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0);
}
