// Opening an artifact's tab from somewhere else (task N6): a chat link `artifact:<id>`, `artifact:<id>#e-...`, or `artifact:<id>?el=<selector>`.
// The panel may not be open or mounted yet, so the request is also kept until the panel takes it.
export const OPEN_ARTIFACT_EVENT = 'devflow:open-artifact';
export const ARTIFACT_LINK = /^artifact:(([A-Za-z0-9-]{1,64})_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?el=([^#\s]{1,2048}))?(?:#(e-[0-9a-f]{8}))?$/;

export interface ArtifactTarget {
  id: string;
  entryId?: string;
  /** Optional CSS selector to highlight inside the artifact once opened (SG-1-YV7MY-0007). */
  elementSelector?: string;
}

export interface HubFocusRequest extends ArtifactTarget {
  /** Artifact ID to resolve inside the channel Hub when the artifact is archived or embedded-only. */
  embeddedArtifactId?: string;
  /** Distinguishes repeated focus requests targeting the same Hub tab. */
  nonce?: number;
}

export type ResolvedArtifactTarget =
  | { kind: 'ignore' }
  | { kind: 'defer' }
  | { kind: 'tab'; tabId: string; hubFocus: HubFocusRequest | null; elementSelector?: string }
  | { kind: 'manage' };

/**
 * Decide what opening `target` should show in a channel's ArtifactWorkspace.
 * If the requested artifact is not in the active standalone tab list (for example, it was archived once embedded in the Hub),
 * route to the channel's Hub with `embeddedArtifactId` so HubView jumps to the matching embed entry instead of silently falling back.
 */
export function resolveArtifactTabTarget(
  channelId: string,
  target: ArtifactTarget,
  artifacts: ReadonlyArray<{ id: string; type?: string }>,
): ResolvedArtifactTarget {
  if (!target.id.startsWith(`${channelId}_`)) return { kind: 'ignore' };
  if (target.entryId) return { kind: 'tab', tabId: target.id, hubFocus: target };
  const direct = artifacts.find(item => item.id === target.id);
  if (direct) {
    const hubFocus = direct.type === 'hub' ? { id: direct.id } : null;
    return {
      kind: 'tab',
      tabId: direct.id,
      hubFocus,
      ...(target.elementSelector ? { elementSelector: target.elementSelector } : {}),
    };
  }
  if (!artifacts.length) return { kind: 'defer' };
  const hub = artifacts.find(item => item.type === 'hub');
  if (hub) return { kind: 'tab', tabId: hub.id, hubFocus: { id: hub.id, embeddedArtifactId: target.id } };
  return { kind: 'manage' };
}

let pending: ArtifactTarget | null = null;

/** Both artifact links, element deep-links, and exact Hub entry links use the existing chat link syntax. */
export function artifactTargetFromLink(target: string): ArtifactTarget | null {
  const match = ARTIFACT_LINK.exec(target.trim());
  if (!match) return null;
  let elementSelector: string | undefined;
  if (match[3]) {
    try {
      const decoded = decodeURIComponent(match[3]);
      if (decoded && decoded.length <= 2048) elementSelector = decoded;
    } catch {
      return null;
    }
  }
  return {
    id: match[1],
    ...(match[4] ? { entryId: match[4] } : {}),
    ...(elementSelector ? { elementSelector } : {}),
  };
}

export function artifactIdFromLink(target: string): string | null {
  return artifactTargetFromLink(target)?.id ?? null;
}

/** Canonical share URLs also work when opened outside the chat. */
export function hubEntryHref(channelId: string, target: { id: string; entryId: string }): string {
  return `/?${new URLSearchParams({ channel: channelId, artifact: target.id, entry: target.entryId })}`;
}

export function hubEntryTargetFromSearch(search: Pick<URLSearchParams, 'get'>): ArtifactTarget | null {
  const match = ARTIFACT_LINK.exec(`artifact:${search.get('artifact')}#${search.get('entry')}`);
  return match && match[2] === search.get('channel') ? { id: match[1], entryId: match[4] } : null;
}

export function requestOpenArtifact(id: string, entryId?: string, elementSelector?: string): void {
  pending = {
    id,
    ...(entryId ? { entryId } : {}),
    ...(elementSelector ? { elementSelector } : {}),
  };
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(OPEN_ARTIFACT_EVENT, { detail: pending }));
}

/** The artifact the panel should show when it appears, once. */
export function takePendingArtifact(): ArtifactTarget | null {
  const target = pending;
  pending = null;
  return target;
}

/** The list beside a page (`.rail` in ArtifactPanel.module.css), and the least width at which a page still reads well: about a phone's. */
const LIST_WIDTH = 272;
const READABLE_PAGE_WIDTH = 400;

/** Whether a panel this wide has room for the list and a readable page side by side (SG-1-PSS7M-1094). */
export function pageFitsBesideList(panelWidth: number): boolean {
  return panelWidth >= LIST_WIDTH + READABLE_PAGE_WIDTH;
}

/** The versions of an artifact as the picker lists them, oldest first, ending with the current one. */
export function versionList(a: { version?: number; versions?: Array<{ n: number }> }): number[] {
  const current = a.version ?? 1;
  return [...new Set([...(a.versions ?? []).map(v => v.n), current])].sort((x, y) => x - y);
}

/**
 * What an artifact event does to the panel. Only a NEW artifact opens the panel. A new version of an artifact does nothing here: the tab, if it is open, refreshes
 * itself, and a tab the person closed stays closed (the X on a tab must stick, even for a file an agent keeps updating). A chat link `artifact:<id>` and Manage
 * still bring a tab back on purpose (requestOpenArtifact).
 */
export function artifactEventEffect(action: string, id: string | undefined, seen: Set<string>): 'open-panel' | 'none' {
  if (action === 'published' && id && !seen.has(id)) { seen.add(id); return 'open-panel'; }
  return 'none';
}
