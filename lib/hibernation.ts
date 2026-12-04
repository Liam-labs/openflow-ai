// Hibernation settings: 1 hour idle by default, configurable per channel (0 = Never).
export const HIBERNATE_DEFAULT_MINUTES = 60;

export const HIBERNATE_CHOICES: Array<{ minutes: number; label: string }> = [
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 180, label: '3 hours' },
  { minutes: 360, label: '6 hours' },
  { minutes: 720, label: '12 hours' },
  { minutes: 1440, label: '24 hours' },
  { minutes: 0, label: 'Never' },
];

/** What the select shows for a stored value: missing means the default, and a value that is not a choice is shown as the nearest one up. */
export function hibernateChoiceValue(stored: number | undefined | null): number {
  if (stored === undefined || stored === null || !Number.isFinite(stored)) return HIBERNATE_DEFAULT_MINUTES;
  if (stored === 0) return 0;
  return HIBERNATE_CHOICES.filter(c => c.minutes > 0).find(c => c.minutes >= stored)?.minutes ?? 1440;
}

export function validHibernateMinutes(v: unknown): v is number {
  return typeof v === 'number' && HIBERNATE_CHOICES.some(c => c.minutes === v);
}
