// Hibernation settings: 5 minutes idle by default (SG-1-PSS7M-0320, owner default, 6 Dec 2026), configurable per channel (0 = Never).
export const HIBERNATE_DEFAULT_MINUTES = 5;

export const HIBERNATE_CHOICES: Array<{ minutes: number; label: string }> = [
  { minutes: 5, label: '5 minutes' },
  { minutes: 15, label: '15 minutes' },
  { minutes: 30, label: '30 minutes' },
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
