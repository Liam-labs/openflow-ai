/**
 * A scheduled job that keeps failing tells Riley (task 0df6bcd5 follow-up, 15 Nov 2026).
 *
 * The TypeSafe watch job failed 25 days in a row (20 Oct to 14 Nov, exit 22) and nobody was told: the scheduler wrote an event-log line per run and
 * nothing more, so 18 notices piled up and arrived all at once weeks late. Now the third failure in a row raises one alert, and then one a week while it
 * keeps failing. A success resets the count. It is an event of the run itself, never a timer.
 */
import type { Escalation } from '@/lib/escalation';

/** Alert on the third failure in a row, then every seventh after that. */
export const FAILURES_BEFORE_ALERT = 3;
export const REPEAT_EVERY = 7;

export interface FailureStep { count: number; alert: boolean }

/** The new consecutive-failure count after a run, and whether this run should raise the alert. */
export function nextFailureStep(previous: number | undefined, failed: boolean): FailureStep {
  if (!failed) return { count: 0, alert: false };
  const count = (Number.isFinite(previous) && (previous as number) > 0 ? (previous as number) : 0) + 1;
  return { count, alert: count === FAILURES_BEFORE_ALERT || (count > FAILURES_BEFORE_ALERT && (count - FAILURES_BEFORE_ALERT) % REPEAT_EVERY === 0) };
}

export function failureEscalation(job: { id: string; name: string; schedule?: string }, count: number, lastError: string | undefined, channel: { id: string; name: string }, at: Date = new Date()): Escalation {
  const detail = lastError ? `Last output: ${lastError.replace(/\s+/g, ' ').slice(0, 300)}` : undefined;
  return {
    kind: 'scheduled-job-failing',
    channelId: channel.id,
    channelName: channel.name,
    subject: `scheduled job "${job.name}" (${job.id.slice(0, 8)})`,
    event: `The scheduled job "${job.name}" has failed ${count} runs in a row${job.schedule ? ` (it runs ${job.schedule})` : ''}. Nothing else has said so.`,
    detail,
    key: `cron-failing:${job.id}:${count}`,
    at,
  };
}
