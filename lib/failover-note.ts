/**
 * The plain sentence beside a seat that is temporarily on a fallback model (failover, task 958c432b / F7).
 * Deliberately a small file with NO server imports: the Sessions window (a browser component) imports it, and lib/agentd-fleet.ts pulls in the manager client (fs, net),
 * which the browser bundle cannot contain. tsc does not see that boundary: only the build does.
 */
export interface FleetFailover {
  homeModel: string;
  homeRuntime: string;
  /** Why it is not on its home model: the provider's own reason (usage_limit or credit). */
  reason: string | null;
  /** When the provider says the limit resets (ISO), or null when it states no time (credit). */
  resetsAt: string | null;
  /** When the seat moved, epoch ms. */
  since: number | null;
}

/**
 * The session manager's two numbers for the way home (scripts/agentd/manager.py FAILOVER_MIN_ON_FALLBACK_S and RESET_SLACK_S): a seat stays at least this long on a
 * fallback, and the return timer waits this long past the stated reset. A test reads the manager's file and fails if the two ever differ.
 */
export const FAILOVER_MIN_ON_FALLBACK_MS = 30 * 60_000;
export const FAILOVER_RESET_SLACK_MS = 5_000;

/** "15:30 UTC", with the day in front ("28 Nov 09:01 UTC") when it is not the day of `beside`. */
function clock(at: number, beside: number | null): string {
  const d = new Date(at);
  const other = beside === null ? null : new Date(beside);
  const day = other && !Number.isNaN(other.getTime()) && other.toISOString().slice(0, 10) !== d.toISOString().slice(0, 10)
    ? `${d.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]} ` : '';
  return `${day}${d.toISOString().slice(11, 16)} UTC`;
}

/** The one plain sentence a person reads beside a seat that is temporarily on a fallback model, or null when it is on its own model. */
export function failoverNote(seat: { model: string | null; requested: { model: string | null }; failover?: FleetFailover }): string | null {
  const f = seat.failover;
  if (!f) return null;
  // `seat.model` is what the program itself reports. Before it has reported, the requested model is named as requested, never as running.
  const on = seat.model ? `Temporarily on ${seat.model}`
    : seat.requested.model ? `Temporarily moved to ${seat.requested.model} (not yet confirmed as running)` : 'Temporarily on another model';
  const movedAt = f.since !== null && !Number.isNaN(new Date(f.since).getTime()) ? f.since : null;
  const since = movedAt !== null ? ` since ${new Date(movedAt).toISOString().slice(11, 16)} UTC` : '';
  const kind = f.reason === 'credit' ? 'credit' : 'usage';
  const reset = f.resetsAt ? new Date(f.resetsAt).getTime() : Number.NaN;
  const when = Number.isNaN(reset) ? '' : ` until about ${clock(reset, movedAt)}`;
  let back: string;
  if (f.reason === 'credit') back = 'It stays here until the credit is topped up and it is moved back.';
  else if (Number.isNaN(reset)) back = 'No reset time was given, so it stays here until it is moved back.'; // the manager sets no return timer without one
  else if (movedAt === null) back = 'It goes back by itself.';
  else {
    // The first whole minute at or after the moment the manager's timer can fire: never a time that is over before the return can happen (SG-2-AB9VN-0046).
    const earliest = Math.ceil(Math.max(reset + FAILOVER_RESET_SLACK_MS, movedAt + FAILOVER_MIN_ON_FALLBACK_MS) / 60_000) * 60_000;
    back = `It goes back by itself, at ${clock(earliest, movedAt)} at the earliest.`;
  }
  return `${on}${since}: ${f.homeModel} is out of ${kind}${when}. ${back}`;
}
