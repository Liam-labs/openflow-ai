// After a model switch on a session-manager seat, the seat's own report decides whether it worked (task X6b). The switch call only says it was
// handed over. This reads the seat's list entry a few times and says "confirmed" or "not confirmed yet", never a guess.
import { splitModel, type EffortModel } from '@/lib/model-effort';

export interface SeatReport { model: string | null; effort: string | null }
export interface ReadBack { confirmed: boolean; message: string }

const norm = (v: string | null | undefined) => (v || '').trim().toLowerCase();

/** Does the seat's report match the model asked for? Either the whole id, or the family with the same effort (the program takes family plus effort). */
export function matchesTarget(target: EffortModel, seat: SeatReport): boolean {
  const model = norm(seat.model);
  if (!model) return false;
  if (model === norm(target.id)) return true;
  const { family, effort } = splitModel(target);
  if (effort === null) return model === norm(family);
  return (model === norm(family) || model === norm(`${family}-${effort}`)) && (!seat.effort || norm(seat.effort) === effort);
}

export function readBackMessage(name: string, target: EffortModel, seat: SeatReport | null): ReadBack {
  if (!seat) return { confirmed: false, message: `${name}: not confirmed yet. The session manager did not list the seat.` };
  const running = seat.model ? `${seat.model}${seat.effort ? ` (${seat.effort})` : ''}` : 'no model';
  return matchesTarget(target, seat)
    ? { confirmed: true, message: `${name} confirmed: it now runs ${running}.` }
    : { confirmed: false, message: `${name}: not confirmed yet. The seat still reports ${running}.` };
}

/** Read the seat up to `waits.length` times, waiting between reads, and stop at the first match. Returns the last answer. */
export async function confirmSwitch(
  name: string,
  target: EffortModel,
  readSeat: () => Promise<SeatReport | null>,
  waits: number[] = [3000, 5000, 8000],
  sleep: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms)),
): Promise<ReadBack> {
  let last: ReadBack = readBackMessage(name, target, null);
  for (const ms of waits) {
    await sleep(ms);
    let seat: SeatReport | null = null;
    try { seat = await readSeat(); } catch { /* the next read tries again */ }
    last = readBackMessage(name, target, seat);
    if (last.confirmed) return last;
  }
  return last;
}
