import type { CollabChannel } from './types';
import type { InlineFeedbackImage } from './artifact-inline-feedback';

export interface ArtifactSelection {
  selector: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; w: number; h: number };
  page: { w: number; h: number; scrollX: number; scrollY: number };
  /** Optional route pathname + query reported by a live app iframe (bounded to 200 chars). */
  route?: string;
}

/** Untrusted iframe data: validate source and origin separately, then copy only bounded expected fields. */
export function readArtifactSelection(value: unknown): ArtifactSelection | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.devflow !== 'artifact' || v.v !== 1 || v.type !== 'select') return null;
  if (
    typeof v.selector !== 'string' || !v.selector || v.selector.length > 2048 ||
    typeof v.tag !== 'string' || v.tag.length > 80 ||
    typeof v.text !== 'string' || v.text.length > 200
  ) return null;
  const rect = v.rect as Record<string, unknown>;
  const page = v.page as Record<string, unknown>;
  if (!rect || !page) return null;
  for (const [o, keys] of [[rect, ['x', 'y', 'w', 'h']], [page, ['w', 'h', 'scrollX', 'scrollY']]] as const) {
    for (const k of keys) {
      if (typeof o[k] !== 'number' || !Number.isFinite(o[k]) || Math.abs(o[k] as number) > 1e7) return null;
    }
  }
  if ((rect.w as number) < 0 || (rect.h as number) < 0) return null;
  let route: string | undefined;
  if (typeof v.route === 'string') {
    const trimmed = v.route.trim();
    if (trimmed.length > 200) return null;
    if (trimmed && trimmed.startsWith('/')) route = trimmed;
  } else if (v.route !== undefined) {
    return null;
  }
  return {
    selector: v.selector,
    tag: v.tag,
    text: v.text,
    rect: { x: rect.x as number, y: rect.y as number, w: rect.w as number, h: rect.h as number },
    page: { w: page.w as number, h: page.h as number, scrollX: page.scrollX as number, scrollY: page.scrollY as number },
    ...(route ? { route } : {}),
  };
}

/**
 * Validate whether an incoming `postMessage` event comes from the active iframe with the expected origin:
 * - Sandboxed HTML artifacts: `e.origin === 'null'`
 * - Live local dev apps: `e.origin === expectedOrigin` (never `'null'`, never wildcard)
 */
export function isAllowedArtifactMessageOrigin(
  artifactType: string,
  eventOrigin: string,
  expectedLiveOrigin: string | null,
): boolean {
  if (artifactType === 'live') {
    return !!expectedLiveOrigin && eventOrigin === expectedLiveOrigin;
  }
  return eventOrigin === 'null';
}

/**
 * Live apps must NEVER enable `useInlineFeedback`, so an embedded page can never trigger a chat post by itself.
 */
export function isInlineFeedbackEnabled(artifactType: string): boolean {
  return artifactType !== 'live';
}

interface FeedbackArtifact {
  id: string;
  title: string;
  updatedAt: string;
  createdBy: { name: string };
  entryId?: string;
  version?: number;
}

function elementDeepLink(artifactId: string, selector: string, label: string): string {
  return `[${label}](artifact:${artifactId}?el=${encodeURIComponent(selector)})`;
}

export function artifactFeedbackContent(
  artifact: FeedbackArtifact,
  selection: ArtifactSelection | ArtifactSelection[] | null,
  comment: string,
): string {
  const name = artifact.createdBy.name.replace(/["\r\n]/g, '').trim();
  if (!name) throw new Error('The publishing agent has no delivery name.');
  const list = Array.isArray(selection) ? selection : selection ? [selection] : [];
  let details = '';
  if (list.length === 1) {
    const s = list[0];
    details =
      `\nElement: ${s.tag}` +
      `\nSelector: ${s.selector}` +
      (s.route ? `\nRoute: ${s.route}` : '') +
      `\nText: ${s.text}` +
      `\nBounds: ${JSON.stringify(s.rect)}` +
      `\nLink: ${elementDeepLink(artifact.id, s.selector, `Highlight ${s.tag}`)}`;
  } else if (list.length > 1) {
    details = '\nElements:\n' + list.map((s, idx) => {
      const label = `Highlight #${idx + 1} (${s.tag})`;
      const routePart = s.route ? ` | Route: ${s.route}` : '';
      const textPart = s.text ? ` | Text: ${s.text}` : '';
      return `${idx + 1}. ${s.tag} \`${s.selector}\`${routePart}${textPart} — ${elementDeepLink(artifact.id, s.selector, label)}`;
    }).join('\n');
  }
  // The normal chat route resolves @mentions even inside code blocks. Neutralise
  // mentions in quoted artifact data/comment so only the explicit publisher is addressed.
  const preview = `[Open preview](artifact:${artifact.id}${artifact.entryId ? `#${artifact.entryId}` : ''})`;
  const version = artifact.version ? `\nVersion: ${artifact.version}` : '';
  const body = `Artifact feedback: ${artifact.title}\nArtifact: ${artifact.id} (${artifact.updatedAt})${version}${details}\n${preview}\n\n${comment.trim()}`.replace(/@/g, '@\u200b');
  return `@${name} ${body}`;
}

export type ArtifactDiscussionChannel = Pick<CollabChannel, 'participants' | 'roster'>;
export interface ArtifactDiscussionPerson { id: string; name: string }

/** Older Hub records have only a name. Resolve it only when it identifies one channel member. */
export function artifactDiscussionPerson(channel: ArtifactDiscussionChannel, author: { id?: string; name?: string }): ArtifactDiscussionPerson | undefined {
  const people = new Map<string, ArtifactDiscussionPerson>();
  for (const agent of channel.roster?.agents ?? []) {
    if (agent.participantId) people.set(agent.participantId, { id: agent.participantId, name: agent.name });
  }
  for (const person of channel.participants) people.set(person.id, { id: person.id, name: person.name });
  if (author.id) return people.get(author.id);
  const name = author.name?.trim().toLowerCase();
  if (!name) return undefined;
  const matches = [...people.values()].filter(person => person.name.trim().toLowerCase() === name);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function sendArtifactFeedback(
  channelId: string,
  participantId: string,
  recipient: ArtifactDiscussionPerson,
  artifact: Omit<FeedbackArtifact, 'createdBy'>,
  comment: string,
  selection: ArtifactSelection | ArtifactSelection[] | null = null,
  marked?: string | null,
  images?: InlineFeedbackImage[] | null,
) {
  const combinedImages: Array<{ name: string; type: string; data: string }> = [
    ...(marked ? [{ name: 'artifact-feedback.png', type: 'image/png', data: marked }] : []),
    ...(images ?? []).map(img => ({ name: img.name, type: img.type, data: img.data })),
  ];
  const response = await fetch('/api/collab', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'message',
      channelId,
      participantId,
      artifactFeedbackRecipientId: recipient.id,
      content: artifactFeedbackContent({ ...artifact, createdBy: recipient }, selection, comment),
      ...(combinedImages.length ? { images: combinedImages } : {}),
    }),
  });
  const data = await response.json();
  if (!response.ok || data.success === false) throw new Error(data.error || 'Comment could not be sent.');
}
