/**
 * Read a stored timestamp as an instant. `Date.parse` reads a date-time with no zone ("2026-10-20T08:00:00") in the server's
 * local time, so the same record meant different moments on machines in different zones. Here a date-time with no zone is UTC.
 * Anything unreadable is NaN.
 */
export function parseUtc(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const text = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d{2}:)/, '$1T');
  const hasTime = /T\d{2}:\d{2}/.test(text);
  const hasZone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text.slice(text.indexOf('T') + 1));
  return Date.parse(hasTime && !hasZone ? `${text}Z` : text);
}
