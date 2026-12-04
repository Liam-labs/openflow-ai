/**
 * What the sprint driver SAW, per watched channel: how many task events it received, what it did with each (acted, or ignored and why) and when the last one came.
 * Shadow mode writes a log row only for a decision, and nearly every task in a channel already has an owner, so a quiet log cannot tell "working, nothing to do" from
 * "never saw an event". This counter can (14 Nov). It is kept in memory, added to what the file already holds, and written at most once a minute.
 */
export interface SeenChannel { received: number; lastAt: string; outcomes: Record<string, number> }
export interface SeenState { since: string; updatedAt: string; channels: Record<string, SeenChannel> }

export interface SeenIo {
  read(): Promise<SeenState | null>;
  write(state: SeenState): Promise<void>;
  now(): number;
  /** Runs `fn` after `ms`; returns a cancel function. */
  timer(fn: () => void, ms: number): () => void;
}

export const SEEN_MIN_GAP_MS = 60_000;

export function createSeenCounter(io: SeenIo, minGapMs = SEEN_MIN_GAP_MS) {
  let state: SeenState | null = null;
  let loading: Promise<void> | null = null;
  let lastWrite = 0;
  let cancel: (() => void) | null = null;
  let dirty = false;

  async function load(): Promise<void> {
    const from = await io.read().catch(() => null);
    const at = new Date(io.now()).toISOString();
    state = from && typeof from === 'object' && from.channels && typeof from.channels === 'object' ? from : { since: at, updatedAt: at, channels: {} };
  }

  async function flush(): Promise<void> {
    cancel = null;
    if (!dirty || !state) return;
    dirty = false; lastWrite = io.now();
    state.updatedAt = new Date(lastWrite).toISOString();
    try { await io.write(state); } catch { /* the counts stay in memory and go out with the next write; the counter never throws into the driver */ }
  }

  function schedule(): void {
    if (cancel) return;
    const wait = Math.max(0, lastWrite + minGapMs - io.now());
    cancel = io.timer(() => { void flush(); }, wait);
  }

  async function record(channelId: string, outcome: string): Promise<void> {
    try {
      loading ??= load();
      await loading;
      const ch = state!.channels[channelId] ??= { received: 0, lastAt: '', outcomes: {} };
      ch.received += 1;
      ch.lastAt = new Date(io.now()).toISOString();
      ch.outcomes[outcome] = (ch.outcomes[outcome] ?? 0) + 1;
      dirty = true;
      schedule();
    } catch { /* never throws into the driver */ }
  }

  return { record, flush, snapshot: () => state };
}
