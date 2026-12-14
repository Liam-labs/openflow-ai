'use client';

import { useCallback, useEffect, useState } from 'react';
import { artifactReadKey, readArtifactReads, rememberArtifactRead, type ArtifactRevision } from '@/lib/artifact-freshness';

function browserStorage(): Storage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; } catch { return undefined; }
}

export function useArtifactReads(channelId: string) {
  const [reads, setReads] = useState(() => readArtifactReads(channelId, browserStorage()));
  useEffect(() => {
    const storage = browserStorage();
    const sync = (event: StorageEvent) => {
      if (event.storageArea === storage && (event.key === artifactReadKey(channelId) || event.key === null)) {
        setReads(readArtifactReads(channelId, storage));
      }
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [channelId]);

  const markRead = useCallback((item: ArtifactRevision) => {
    setReads(previous => previous[item.id] === item.revision
      ? previous : rememberArtifactRead(channelId, previous, item, browserStorage()));
  }, [channelId]);

  return { reads, markRead };
}

export function useVisibleArtifactRead(item: ArtifactRevision | null, enabled: boolean, markRead: (item: ArtifactRevision) => void) {
  useEffect(() => {
    if (!item || !enabled) return;
    const read = () => { if (document.visibilityState === 'visible') markRead(item); };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [item, enabled, markRead]);
}
