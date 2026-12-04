/**
 * Sprint overwatch: the redaction pass applied to every piece of text before it goes to Jev (a cloud call).
 * Pure: no files, no network.
 *
 * Order of defence (the caller applies the first one):
 *   1. `looksSensitive` (lib/skill-router) skips a message that looks like it holds a credential.
 *   2. This pass replaces secret-shaped values, email addresses, phone numbers and web-address queries.
 *   3. Fail closed: when two or more things were replaced, `skip` is true and the message is not sent at all.
 *
 * What is returned is always redacted text. The raw text never leaves this function except through `text` after replacement.
 */

export type RedactKind = 'key' | 'bearer' | 'jwt' | 'password' | 'op_ref' | 'long_token' | 'email' | 'phone' | 'url_query';

export interface RedactResult {
  /** The text with every match replaced by a placeholder such as [redacted:key]. */
  text: string;
  /** How many replacements were made. */
  hits: number;
  /** The kinds that matched, once each, in the order first met. */
  kinds: RedactKind[];
  /** True when the message must not be sent at all: two or more replacements. */
  skip: boolean;
}

/** Two or more replacements and the whole message is skipped. */
export const REDACT_SKIP_AT = 2;

const PLACEHOLDER = (k: RedactKind) => `[redacted:${k}]`;

interface Rule { kind: RedactKind; re: RegExp; replace?: (m: string, ...g: string[]) => string }

const RULES: Rule[] = [
  { kind: 'op_ref', re: /\bop:\/\/[^\s)"']+/gi },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { kind: 'bearer', re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi },
  // Vendor-shaped keys: sk-..., sk-ant-..., ghp_..., github_pat_..., xox?-..., AKIA..., AIza..., glpat-, npm_, hf_, pk_/rk_ live keys.
  {
    kind: 'key',
    re: /\b(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|(?:pk|rk|sk)_(?:live|test)_[A-Za-z0-9]{16,})/g,
  },
  // "password: hunter2", "api_key=abc", "token is abc" style assignments: keep the label, drop the value.
  {
    kind: 'password',
    re: /\b(pass(?:word|wd|phrase)?|pwd|secret|token|api[_ -]?key|private[_ -]?key|client[_ -]?secret)\b(\s*(?:[:=]|is)\s*)(?!\[redacted)(["']?)[^\s"',;)]{4,}\3/gi,
    replace: (_m, label, sep) => `${label}${sep}${PLACEHOLDER('password')}`,
  },
  { kind: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  // International (+44 7700 900123) and UK national (07700 900123, 01234 567890) numbers.
  { kind: 'phone', re: /(?<![\w.])(?:\+\d{1,3}[\s-]?\(?\d{1,4}\)?(?:[\s-]?\d{2,4}){2,4}|0\d{3,4}[\s-]?\d{3}[\s-]?\d{3,4})(?![\w])/g },
  // Web address with a query string or fragment of values: keep the address, drop what follows the "?".
  { kind: 'url_query', re: /(https?:\/\/[^\s?#]+)\?[^\s]*/g, replace: (_m, base) => `${base}?${PLACEHOLDER('url_query')}` },
  // A long unbroken run of letters and digits (hex, base64, ids) that holds both letters and digits.
  { kind: 'long_token', re: /\b(?=[A-Za-z0-9+_=-]{28,}\b)(?=[A-Za-z0-9+_=-]*[A-Za-z])(?=[A-Za-z0-9+_=-]*\d)[A-Za-z0-9+_=-]{28,}\b/g },
];

export function redactForJev(raw: string): RedactResult {
  let text = typeof raw === 'string' ? raw : '';
  let hits = 0;
  const kinds: RedactKind[] = [];
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args: unknown[]) => {
      hits++;
      if (!kinds.includes(rule.kind)) kinds.push(rule.kind);
      const m = args[0] as string;
      if (rule.replace) {
        const groups = args.slice(1, -2).filter((g): g is string => typeof g === 'string' || g === undefined) as string[];
        return rule.replace(m, ...groups);
      }
      return PLACEHOLDER(rule.kind);
    });
  }
  return { text, hits, kinds, skip: hits >= REDACT_SKIP_AT };
}

/** Redact a list (earlier messages, task titles). The list is dropped entirely when any entry says skip. */
export function redactAll(items: string[]): { texts: string[]; hits: number; skip: boolean } {
  let hits = 0;
  const texts: string[] = [];
  for (const t of items) {
    const r = redactForJev(t);
    hits += r.hits;
    if (r.skip) return { texts: [], hits, skip: true };
    texts.push(r.text);
  }
  return { texts, hits, skip: false };
}
