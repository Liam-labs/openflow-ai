/**
 * Structured wire classification for system-originated chat messages (`SG-1-PSS7M-0218`).
 *
 * The chat UI keys strictly off an explicit wire kind (`metadata.systemKind` or known
 * structured `metadata.client.kind` values) and never guesses from prose or sender names.
 * Messages with no wire kind keep rendering unchanged.
 */

export type SystemMessageKind = 'reminder' | 'error' | 'notification';

export const SYSTEM_MESSAGE_KINDS: readonly SystemMessageKind[] = [
  'reminder',
  'error',
  'notification',
] as const;

export const SYSTEM_KIND_META: Record<SystemMessageKind, { label: string }> = {
  reminder: { label: 'Reminder' },
  error: { label: 'Error' },
  notification: { label: 'Notification' },
};

const MAX_LABEL_LENGTH = 140;
const MAX_SUMMARY_LENGTH = 72;

export function isSystemMessageKind(value: unknown): value is SystemMessageKind {
  return value === 'reminder' || value === 'error' || value === 'notification';
}

export function sanitizeSystemLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_LABEL_LENGTH
    ? `${cleaned.slice(0, MAX_LABEL_LENGTH - 1)}…`
    : cleaned;
}

const CLIENT_KIND_MAP: Record<string, SystemMessageKind> = {
  'devflow.scheduled-agent-reminder': 'reminder',
  'devflow.delivery-failure-notice': 'error',
  'devflow.team-notice': 'notification',
  'outlook.notification': 'notification',
};

export interface OutlookNotificationView {
  schema: 'outlook-event/v1';
  source?: string;
  eventType?: string;
  watchId?: string;
  emailId?: string;
  receivedAt?: string;
  detectedAt?: string;
  subject: string;
  fromName?: string;
  fromAddress?: string;
  bodyPreview?: string;
  hasAttachments?: boolean;
  importance?: string;
  parentFolderName?: string;
  webLink?: string;
  rawJson: string;
}

const OUTLOOK_EVENT_FENCE_RE = /```outlook-event\s*\n([\s\S]*?)\n```/;

function toOutlookNotificationView(raw: unknown): OutlookNotificationView | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schema !== 'outlook-event/v1') return null;
  const summary = (obj.summary && typeof obj.summary === 'object'
    ? obj.summary
    : {}) as Record<string, unknown>;
  const from = (summary.from && typeof summary.from === 'object'
    ? summary.from
    : {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim() : undefined;
  const webLinkRaw = str(summary.webLink);
  const webLink = webLinkRaw && /^https:\/\//i.test(webLinkRaw) ? webLinkRaw : undefined;
  const subject = str(summary.subject) ?? (str(obj.eventType) === 'service.degraded' ? 'Outlook watcher degraded' : '(no subject)');

  let rawJson = '';
  try {
    rawJson = JSON.stringify(obj, null, 2);
  } catch {
    rawJson = '';
  }

  return {
    schema: 'outlook-event/v1',
    source: str(obj.source),
    eventType: str(obj.eventType),
    watchId: str(obj.watchId),
    emailId: str(obj.emailId),
    receivedAt: str(obj.receivedAt),
    detectedAt: str(obj.detectedAt),
    subject,
    fromName: str(from.name),
    fromAddress: str(from.address),
    bodyPreview: str(summary.bodyPreview),
    hasAttachments: typeof summary.hasAttachments === 'boolean' ? summary.hasAttachments : undefined,
    importance: str(summary.importance),
    parentFolderName: str(summary.parentFolderName),
    webLink,
    rawJson,
  };
}

/**
 * Extracts a structured Outlook notification payload (`outlook-event/v1`) from
 * `metadata.client.payload` or falls back to the fenced ```` ```outlook-event ```` JSON block
 * emitted by `outlook-watcher` / `outlook-graph-webhook`. Browser-safe (no Node imports).
 */
export function parseOutlookNotification(
  metadata?: { client?: Record<string, unknown> } | null,
  content?: string | null,
): OutlookNotificationView | null {
  const client = metadata?.client;
  if (client && client.kind === 'outlook.notification' && client.payload) {
    const fromMeta = toOutlookNotificationView(client.payload);
    if (fromMeta) return fromMeta;
  }
  if (typeof content === 'string' && content.includes('```outlook-event')) {
    const match = OUTLOOK_EVENT_FENCE_RE.exec(content);
    if (match?.[1]) {
      try {
        const parsed: unknown = JSON.parse(match[1]);
        const fromFence = toOutlookNotificationView(parsed);
        if (fromFence) return fromFence;
      } catch {
        // Malformed fence — leave as ordinary message
      }
    }
  }
  return null;
}

export function summarizeOutlookNotification(event: OutlookNotificationView): string {
  const sender = event.fromName || event.fromAddress;
  const base = sender ? `${event.subject} — ${sender}` : event.subject;
  const cleaned = base.replace(/\s+/g, ' ').trim();
  return cleaned.length > MAX_SUMMARY_LENGTH
    ? `${cleaned.slice(0, MAX_SUMMARY_LENGTH - 1)}…`
    : cleaned;
}

export function resolveSystemMessageKind(
  metadata?: { systemKind?: unknown; client?: Record<string, unknown> } | null,
  content?: string | null,
): SystemMessageKind | null {
  if (metadata) {
    if (isSystemMessageKind(metadata.systemKind)) return metadata.systemKind;
    const clientKind = metadata.client && typeof metadata.client.kind === 'string'
      ? metadata.client.kind
      : null;
    if (clientKind && Object.prototype.hasOwnProperty.call(CLIENT_KIND_MAP, clientKind)) {
      return CLIENT_KIND_MAP[clientKind];
    }
  }
  if (content && parseOutlookNotification(null, content)) {
    return 'notification';
  }
  return null;
}

export function summarizeSystemMessage(content: string, explicitLabel?: string): string {
  const label = sanitizeSystemLabel(explicitLabel);
  if (label) return label;
  const firstLine = content
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .find(Boolean) ?? '';
  const stripped = firstLine
    .replace(/^(?:@[A-Za-z0-9._-]+\s+)+/, '')
    .replace(/^\[[^\]]{1,60}\]\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = stripped || firstLine || 'System message';
  return base.length > MAX_SUMMARY_LENGTH
    ? `${base.slice(0, MAX_SUMMARY_LENGTH - 1)}…`
    : base;
}

export type SystemStackBucket = 'routine' | 'error';

export function systemStackBucket(kind: SystemMessageKind): SystemStackBucket {
  return kind === 'error' ? 'error' : 'routine';
}

export interface StackableSystemEntry<T> {
  item: T;
  kind: SystemMessageKind;
}

export type ChatMessageGroup<T> =
  | { type: 'single'; item: T }
  | {
      type: 'stack';
      id: string;
      bucket: SystemStackBucket;
      items: StackableSystemEntry<T>[];
    };

export interface GroupSystemMessagesOptions<T> {
  getId: (item: T) => string;
  getKind: (item: T) => SystemMessageKind | null;
  canStack?: (item: T) => boolean;
  startsFreshGroup?: (item: T) => boolean;
}

/**
 * Collapses consecutive stackable system pills (no non-system message between them)
 * into a single stack entry. Routine pills (`reminder` and `notification`) stack together;
 * `error` pills stack only with other errors so failures are never hidden under routine
 * reminders. Runs of length 1 stay `'single'` so single pills render unchanged.
 */
export function groupConsecutiveSystemMessages<T>(
  items: readonly T[],
  options: GroupSystemMessagesOptions<T>,
): ChatMessageGroup<T>[] {
  const groups: ChatMessageGroup<T>[] = [];
  let runBucket: SystemStackBucket | null = null;
  let run: StackableSystemEntry<T>[] = [];

  const flush = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      groups.push({ type: 'single', item: run[0].item });
    } else {
      groups.push({
        type: 'stack',
        id: `stack-${options.getId(run[0].item)}`,
        bucket: runBucket!,
        items: run,
      });
    }
    run = [];
    runBucket = null;
  };

  for (const item of items) {
    const kind = options.getKind(item);
    const stackable = kind !== null && (options.canStack ? options.canStack(item) : true);
    if (!stackable) {
      flush();
      groups.push({ type: 'single', item });
      continue;
    }

    const bucket = systemStackBucket(kind);
    const forceBreak = options.startsFreshGroup ? options.startsFreshGroup(item) : false;
    if (run.length > 0 && (forceBreak || runBucket !== bucket)) {
      flush();
    }

    runBucket = bucket;
    run.push({ item, kind });
  }

  flush();
  return groups;
}
