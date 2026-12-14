import type { CollabTask } from '@/lib/types';

/**
 * One finished task as the feature-article writer sees it. The owner's how-it-works note is their own account of the
 * finished work, so it is used instead of the task description when it exists. What shipped (`resolution`) is added as a hint
 * for file names and commands. The writer turns these lines into one article about the feature, never into a task list.
 */
export function taskLine(t: CollabTask): string {
  const status = t.status === 'done' ? '[DONE]' : t.status === 'cancelled' ? '[CANCELLED]' : t.status === 'in_progress' ? '[IN PROGRESS]' : '[TODO]';
  const flat = (text: string, max: number) => text.replace(/\s*\n\s*/g, ' ').slice(0, max);
  const how = t.howItWorks ? `\n      How it works (written by the owner): ${flat(t.howItWorks, 1500)}` : (t.description ? `: ${flat(t.description, 600)}` : '');
  const shipped = t.resolution ? `\n      What shipped: ${flat(t.resolution, 400)}` : '';
  return `  - ${status} ${t.title}${how}${shipped}`;
}
