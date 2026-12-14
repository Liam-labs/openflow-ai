/**
 * Knowledge update: the screen applied before anything goes to DeepSeek (OpenRouter Nebius ZDR, data_collection=deny).
 * Pure: no files, no network.
 *
 * Keeps credential, secret, and account-security scrubbing intact so secrets never leave the host.
 * Topic, family, client, legal, and finance restrictions that existed for direct api.deepseek.com retention
 * were removed once DeepSeek moved to OpenRouter Nebius ZDR (21 Nov 2026).
 *
 * Order of checks (first one that trips decides):
 *   1. Channel must be on the ON list and not on the held-off list           -> skip
 *   2. Text that looks like a credential                                      -> skip
 *   3. Topic area missing or security/accounts                                -> claude
 *   4. Article path missing/traversal or credential/security-named            -> claude
 *   5. Any credential vocabulary term                                         -> claude
 *   6. Redaction: credential-shaped values, or two or more other changes      -> claude
 *   7. Final check on the exact outbound text (checks 2, 5 and 6 again)       -> claude
 */
import { looksSensitive } from '@/lib/skill-router';
import { redactForJev, REDACT_SKIP_AT, type RedactKind } from '@/lib/sprint-overwatch-redact';

/** Longest tagged message excerpt sent, in characters. */
export const MESSAGE_MAX_CHARS = 600;
/** Longest article section sent, in characters. */
export const ARTICLE_MAX_CHARS = 1500;

/** The fixed topic areas Jev picks from. All non-security topics may go to DeepSeek on OpenRouter Nebius ZDR. */
export const ALLOWED_TOPICS = [
  'platform', 'tools', 'agents-and-roles', 'backups', 'build-and-deploy',
  'scaffolding-and-skills', 'rag-and-memory', 'infrastructure',
  'clients', 'legal', 'personal', 'family', 'finance', 'user-and-preferences', 'projects',
] as const;

/** Security and accounts stay off the automated summariser so credentials and login flows are never exposed. */
export const EXCLUDED_TOPICS = [
  'accounts-and-security',
] as const;

/** Articles may come from the maintained knowledge-base folders. */
export const ARTICLE_ROOTS = ['platform/', 'tools/', 'user/', 'projects/', 'clients/', 'seo/'] as const;

/** An article whose path suggests credentials, secrets, or account security is never used as an excerpt. */
export const ARTICLE_PATH_DENY =
  /(secret|credential|security|lockdown|account|login|auth|password|token|onepassword)/i;

/** Credential vocabulary terms that keep an item on the Claude route. Whole words, any case. */
export const DEFAULT_SENSITIVE_TERMS: readonly string[] = [
  'password', 'passwords', 'passphrase', 'passwd', 'secret', 'secrets', 'token', 'tokens', 'api key', 'api_key', 'api-key',
  'apikey', 'private key', 'credential', 'credentials', 'login', 'sign-in', 'sign in', 'otp', '2fa', 'ssh key',
];

/**
 * Jev's topic areas (lib/sprint-overwatch-score.ts KNOWLEDGE_TOPICS) mapped to the screen's areas.
 * Only security stays on the Claude route.
 */
export const JEV_TOPIC_TO_SCREEN: Readonly<Record<string, (typeof ALLOWED_TOPICS)[number]>> = {
  platform: 'platform', tools: 'tools', agents: 'agents-and-roles', backups: 'backups', servers: 'infrastructure',
  knowledge_base: 'rag-and-memory', openflow: 'platform',
  clients: 'clients', preferences: 'user-and-preferences',
};

export function screenTopicFor(jevTopic: string | null | undefined): string | null {
  return JEV_TOPIC_TO_SCREEN[normaliseTopic(jevTopic)] ?? null;
}

export type RouteName = 'deepseek' | 'claude' | 'skip';

export type ReasonCode =
  | 'ok'
  | 'channel_not_eligible'
  | 'looks_like_credential'
  | 'topic_missing'
  | 'topic_not_allowed'
  | 'article_path_not_allowed'
  | 'article_missing'
  | 'sensitive_term'
  | 'credential_in_text'
  | 'redaction_unsure'
  | 'outbound_check_failed';

export interface ScreenPolicy {
  /** Channel ids that may feed the step (the internal working channels). */
  onChannels: readonly string[];
  /** Channel ids that never feed it, even if also on the ON list. */
  heldOffChannels: readonly string[];
  /** Client names and family names, from config. Added to the default terms. */
  extraTerms?: readonly string[];
}

export interface ScreenInput {
  channelId: string;
  /** Topic area Jev picked for the candidate. */
  topic: string | null | undefined;
  /** The tagged message text. Only the first MESSAGE_MAX_CHARS of the redacted text is ever used. */
  messageText: string;
  /** Knowledge-base path of the matched article, relative to the knowledge base root. Empty with no section = no match. */
  articlePath: string | null | undefined;
  /** The matched section of the article. Only the first ARTICLE_MAX_CHARS of the redacted text is ever used. */
  articleExcerpt: string | null | undefined;
}

export interface ScreenResult {
  route: RouteName;
  reason: ReasonCode;
  /** Detail for the log. Never holds text from the message or article. */
  detail: string;
  /** The exact text that may be sent. Present only when route is 'deepseek'. */
  payload?: { message: string; article: string };
  /** Replacements made, by kind. */
  changes: Record<string, number>;
}

/** Credential-shaped kinds: one of these means the text held a secret, which routes it away from DeepSeek. */
const CREDENTIAL_KINDS: ReadonlySet<RedactKind> = new Set<RedactKind>(['key', 'bearer', 'jwt', 'password', 'op_ref']);

/** Shapes that mean a credential even when no vendor prefix shows: NAME=value assignments and user:password@host. */
const CREDENTIAL_SHAPES = [
  /\b[A-Z][A-Z0-9_]{2,}=\S{6,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
];
function hasCredentialShape(text: string): boolean {
  return CREDENTIAL_SHAPES.some((re) => re.test(text));
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const HOME_PATH = /\/(?:home|Users)\/[A-Za-z0-9._-]+/g;
const WIN_PATH = /\b[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g;

/** Make internal detail generic. These replacements are normalising and do not count towards the skip limit. */
function normalise(text: string): string {
  return text
    .replace(IPV4, '[ip]')
    .replace(HOME_PATH, (m) => `${m.startsWith('/Users') ? '/Users' : '/home'}/[user]`)
    .replace(WIN_PATH, 'C:\\Users\\[user]');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word, case-insensitive matcher for a term list. Returns null for an empty list. */
export function termMatcher(terms: readonly string[]): RegExp | null {
  const clean = Array.from(new Set(terms.map((t) => t.trim()).filter((t) => t.length >= 2)));
  if (clean.length === 0) return null;
  // Longest first so "child maintenance" wins over "child".
  clean.sort((a, b) => b.length - a.length);
  return new RegExp(`(?<![A-Za-z0-9])(?:${clean.map(escapeRe).join('|')})(?![A-Za-z0-9])`, 'i');
}

/** The first sensitive term found, or null. */
export function findSensitiveTerm(text: string, extraTerms: readonly string[] = []): string | null {
  const re = termMatcher([...DEFAULT_SENSITIVE_TERMS, ...extraTerms]);
  const m = re ? re.exec(text) : null;
  return m ? m[0].toLowerCase() : null;
}

function normaliseTopic(topic: string | null | undefined): string {
  return (topic ?? '').trim().toLowerCase();
}

export function isAllowedTopic(topic: string | null | undefined): boolean {
  const t = normaliseTopic(topic);
  return (ALLOWED_TOPICS as readonly string[]).includes(t);
}

export function isAllowedArticlePath(articlePath: string | null | undefined): boolean {
  const p = (articlePath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!p || p.includes('..')) return false;
  if (!ARTICLE_ROOTS.some((r) => p.startsWith(r))) return false;
  return !ARTICLE_PATH_DENY.test(p);
}

/** Cut at the last whitespace before max so a token is never halved. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sp = head.lastIndexOf(' ');
  return (sp > max * 0.6 ? head.slice(0, sp) : head).trimEnd();
}

const route = (r: RouteName, reason: ReasonCode, detail: string, changes: Record<string, number> = {}): ScreenResult =>
  ({ route: r, reason, detail, changes });

export function screenForDeepseek(input: ScreenInput, policy: ScreenPolicy): ScreenResult {
  const extra = policy.extraTerms ?? [];
  const message = typeof input.messageText === 'string' ? input.messageText : '';
  const articleRaw = typeof input.articleExcerpt === 'string' ? input.articleExcerpt : '';

  // 1. Channel
  if (policy.heldOffChannels.includes(input.channelId) || !policy.onChannels.includes(input.channelId)) {
    return route('skip', 'channel_not_eligible', 'channel is not on the ON list or is held off');
  }
  // 2. Credential-shaped text, before anything else is read
  if (looksSensitive(message) || looksSensitive(articleRaw) || hasCredentialShape(message) || hasCredentialShape(articleRaw)) {
    return route('skip', 'looks_like_credential', 'text looks like it holds a credential');
  }
  // 3. Topic
  if (!normaliseTopic(input.topic)) return route('claude', 'topic_missing', 'no topic area');
  if (!isAllowedTopic(input.topic)) return route('claude', 'topic_not_allowed', `topic "${normaliseTopic(input.topic)}" is not allow-listed`);
  // 4. Article
  // No match at all (no path and no section) is allowed: the model then only proposes a new article.
  // A path without a section, or a section without a path, is an error and goes to the Claude route.
  const noMatch = !input.articlePath && !articleRaw.trim();
  if (!noMatch) {
    if (!input.articlePath || !articleRaw.trim()) return route('claude', 'article_missing', 'article path and section must both be present');
    if (!isAllowedArticlePath(input.articlePath)) return route('claude', 'article_path_not_allowed', 'article folder or name is not allowed');
  }
  // 5. Sensitive terms in the full text, before any cut
  const termHit = findSensitiveTerm(message, extra) ?? findSensitiveTerm(articleRaw, extra);
  if (termHit) return route('claude', 'sensitive_term', 'a sensitive term matched');
  // 6. Redaction on the full text, then cut
  const rm = redactForJev(message);
  const ra = redactForJev(articleRaw);
  const changes: Record<string, number> = {};
  for (const r of [rm, ra]) for (const k of r.kinds) changes[k] = (changes[k] ?? 0) + 1;
  if ([...rm.kinds, ...ra.kinds].some((k) => CREDENTIAL_KINDS.has(k))) {
    return route('claude', 'credential_in_text', 'a credential-shaped value was found', changes);
  }
  if (rm.hits + ra.hits >= REDACT_SKIP_AT) {
    return route('claude', 'redaction_unsure', `${rm.hits + ra.hits} replacements`, changes);
  }
  const payload = {
    message: cut(normalise(rm.text), MESSAGE_MAX_CHARS),
    article: cut(normalise(ra.text), ARTICLE_MAX_CHARS),
  };
  // 7. The exact outbound text, checked again
  if (!outboundIsClean(payload, extra)) {
    return route('claude', 'outbound_check_failed', 'the outbound text failed the final check', changes);
  }
  return { route: 'deepseek', reason: 'ok', detail: 'passed all checks', payload, changes };
}

/** Final gate on the exact text. The runner calls this again right before the network call. */
export function outboundIsClean(payload: { message: string; article: string }, extraTerms: readonly string[] = []): boolean {
  for (const t of [payload.message, payload.article]) {
    if (looksSensitive(t) || hasCredentialShape(t)) return false;
    if (findSensitiveTerm(t, extraTerms)) return false;
    const r = redactForJev(t);
    if (r.kinds.some((k) => CREDENTIAL_KINDS.has(k))) return false;
    // Our own placeholders may stay, so only fresh matches count: a clean pass finds nothing new.
    if (r.hits > 0 && r.text !== t) return false;
  }
  return true;
}

/**
 * The exact sentences shown to the person who turns the feature on (registry `dataSent`).
 * Written from what the code above really sends.
 */
export const KNOWLEDGE_UPDATE_DATA_SENT =
  'For each message marked as worth keeping, this sends the model (via OpenRouter Nebius ZDR with data collection denied) ' +
  'up to 600 characters of that one message and up to 1,500 characters of the one matching article section. ' +
  'It never sends other messages, whole channels, logs or whole articles. Before sending, it removes keys, passwords, ' +
  'tokens, email addresses, phone numbers, web-address queries, IP addresses and user folder names. ' +
  'Anything touching credentials, passwords, or accounts-and-security stays on the Claude route. ' +
  'Only your internal working channels are read.';
