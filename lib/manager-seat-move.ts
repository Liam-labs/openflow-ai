/**
 * Move a RUNNING manager seat to the other machine (task aa7b7bde, R17+; Test-steps Part C).
 *
 * The manager's own `seat.move` cannot move a seat DevFlow started (its launch wrapper, prompt file and environment belong to one machine), so DevFlow
 * does it: check the seat is at rest, stop it keeping its session, change the machine, start it on the other machine on the SAME session, read back that
 * it is the same conversation, and if any step fails start it again where it was from the same conversation and say so. The steps are injected so
 * the order and every refusal are tested without a manager.
 */
export type MachineName = 'server' | 'desktop';

// While a seat is being moved it is stopped for a moment. A mention that arrives then would wake it on the machine it is leaving and race the move
// (Thorne's C6, 14 Nov: the move failed 2 of 2 and one message was lost). So the mover marks the agent; the wake skips it and the mover hands the message over.
const g = globalThis as { __movingSeats?: Map<string, number> };
const moving = () => (g.__movingSeats ??= new Map());
export function markMoving(agentId: string, ttlMs = 180_000, now = Date.now()): void { moving().set(agentId, now + ttlMs); }
export function clearMoving(agentId: string): void { moving().delete(agentId); }
export function isMoving(agentId: string, now = Date.now()): boolean {
  const until = moving().get(agentId);
  if (until === undefined) return false;
  if (until <= now) { moving().delete(agentId); return false; }
  return true;
}

/** What the mover writes before it stops the seat (lib/manager-seat-move-store.ts keeps it on disk until the move ends). */
export interface MoveRecord {
  agentId: string; channelId: string; name: string; from: MachineName; to: MachineName; sessionId: string; startedAt: number;
  parked?: { seatId: string; host?: string };
  destinationSettings?: { apiModel?: string; effort?: string };
}

export interface RecoverDeps {
  entry(r: MoveRecord): Promise<MoveEntry | null>;
  setSession(r: MoveRecord, sessionId: string): Promise<Step>;
  restoreBinding?(r: MoveRecord): Promise<Step>;
  verifyDestination?(r: MoveRecord, entry: MoveEntry): Promise<Step>;
  spawn(r: MoveRecord): Promise<Step>;
  drop(agentId: string): void;
  log(line: string): void;
}
export type Recovered = { agentId: string; outcome: 'still-running' | 'restarted' | 'failed' | 'too-old' | 'gone' };

/**
 * DevFlow was restarted while a move was in flight (the record is still on disk), so nothing is moving now. A record older than `maxAgeMs` is dropped untouched
 * (someone may have handled the seat since). For a younger one: a seat that is running needs nothing; a stopped one is put on its conversation (the same session the
 * move started with) and started where the roster says, which is the new machine when the switch had happened and the old one when it had not. Either way it ends
 * running on the same conversation, never on a fresh one, and the record is removed so a second restart does not repeat it.
 */
export async function recoverMoves(records: MoveRecord[], deps: RecoverDeps, now = Date.now(), maxAgeMs = 15 * 60_000): Promise<Recovered[]> {
  const out: Recovered[] = [];
  for (const r of records) {
    const done = (outcome: Recovered['outcome']) => { deps.drop(r.agentId); out.push({ agentId: r.agentId, outcome }); };
    if (now - r.startedAt > maxAgeMs) { deps.log(`move record for ${r.name} is ${Math.round((now - r.startedAt) / 60000)} minutes old, dropped without touching the seat`); done('too-old'); continue; }
    const entry = await deps.entry(r);
    if (!entry) { done('gone'); continue; }
    const verified = async (candidate: MoveEntry): Promise<boolean> => {
      if (!r.destinationSettings || machineOf(candidate) !== r.to || !deps.verifyDestination) return true;
      const result = await deps.verifyDestination(r, candidate);
      if (result.ok) return true;
      deps.log(`${r.name}: the destination settings from the interrupted move remain unverified (${result.error}).`);
      out.push({ agentId: r.agentId, outcome: 'failed' });
      return false;
    };
    if (entry.status === 'running') {
      if (await verified(entry)) {
        deps.log(`${r.name} is running; the interrupted move to ${r.to} needs nothing more`);
        done('still-running');
      }
      continue;
    }
    if (r.parked && machineOf(entry) === r.from && !entry.managerSeatId && deps.restoreBinding) {
      const binding = await deps.restoreBinding(r);
      if (!binding.ok) {
        deps.log(`${r.name}: the original parked seat could not be rebound (${binding.error}).`);
        out.push({ agentId: r.agentId, outcome: 'failed' });
        continue;
      }
    }
    if (SESSION.test(r.sessionId) && entry.lastClaudeSessionId !== r.sessionId) await deps.setSession(r, r.sessionId);
    const spawned = await deps.spawn(r);
    const after = await deps.entry(r);
    const ok = !!after && after.status === 'running' && (!SESSION.test(r.sessionId) || after.lastClaudeSessionId === r.sessionId);
    if (ok && !(await verified(after))) continue;
    deps.log(ok ? `${r.name}: the move to ${r.to} was interrupted by a restart; started it on ${machineOf(after!)}, same conversation` : `${r.name}: the move to ${r.to} was interrupted and starting it again failed (${spawned.ok ? 'it did not come up on the same conversation' : spawned.error}); start it from the roster`);
    done(ok ? 'restarted' : 'failed');
  }
  return out;
}

export interface MoveEntry {
  id: string; name: string; runtime?: string; status?: string; runLocation?: string; managerSeatId?: string; managerHost?: string; lastClaudeSessionId?: string; agentType?: string; model?: string; effort?: string; autoResume?: boolean;
}
export interface SeatView { state: string; held?: number; pinned?: boolean }
export type Step = { ok: true } | { ok: false; error: string; status?: number; code?: string };

export interface MoveDeps {
  entry(): Promise<MoveEntry | null>;
  /** null = the manager did not answer, undefined = it does not hold the seat. */
  seat(entry: MoveEntry): Promise<SeatView | null | undefined>;
  /** Refusals that do not need the seat stopped first: powershell, the server not ready. */
  preflight(wanted: MachineName): Promise<{ status: number; code?: string; message: string } | null>;
  stop(): Promise<Step>;
  setLocation(wanted: MachineName): Promise<Step>;
  verifySettings?(entry: MoveEntry): Promise<Step>;
  setSession(sessionId: string): Promise<Step>;
  spawn(): Promise<Step>;
  log(line: string): void;
}

export type MoveResult =
  | { ok: true; from: MachineName; to: MachineName; sessionId: string }
  | { ok: false; status: number; error: string; code?: string; restartedAt?: MachineName };

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const machineOf = (e: Pick<MoveEntry, 'runLocation'>): MachineName => (e.runLocation === 'server' ? 'server' : 'desktop');
const refuse = (status: number, error: string, code?: string): MoveResult => ({ ok: false, status, error, code });
const label = (m: MachineName) => (m === 'server' ? 'the server' : 'the desktop');

/** Is this a seat this module moves? null = not ours (the caller keeps its own refusal). */
export function isMovableManagerSeat(e: MoveEntry | null | undefined): e is MoveEntry {
  return !!e && e.runtime === 'manager' && e.status === 'running' && !!e.managerSeatId;
}

export async function moveManagerSeat(wanted: MachineName, opts: { force?: boolean }, deps: MoveDeps): Promise<MoveResult> {
  const before = await deps.entry();
  if (!isMovableManagerSeat(before)) return refuse(409, 'Only a running agent on the session manager can be moved while it runs. Stop the agent to move it.', 'RUN_LOCATION_REQUIRES_STOP');
  const from = machineOf(before);
  if (from === wanted) return { ok: true, from, to: wanted, sessionId: before.lastClaudeSessionId ?? '' };
  if ((before.agentType ?? 'claude') !== 'claude') return refuse(409, 'Only a Claude agent keeps its conversation across machines, so move this one by stopping it first.', 'RUN_LOCATION_REQUIRES_STOP');
  const sessionId = before.lastClaudeSessionId ?? '';
  if (!SESSION.test(sessionId)) return refuse(409, 'This agent has no saved conversation to carry across, so it cannot be moved while it runs. Stop it, change where it runs, and start it.', 'RUN_LOCATION_REQUIRES_STOP');

  const pre = await deps.preflight(wanted);
  if (pre) return refuse(pre.status, pre.message, pre.code);

  const seat = await deps.seat(before);
  if (seat === null) return refuse(502, 'The session manager did not answer, so nothing was moved and the agent is still where it was.');
  if (seat === undefined) return refuse(409, 'The session manager does not hold this agent right now, so there is nothing to move. Nothing changed.');
  if (seat.pinned && !opts.force) return refuse(409, `This agent is pinned to ${label(from)} (someone chose that). Unpin it, or move it with force. Nothing changed.`, 'RUN_LOCATION_PINNED');
  if (seat.state !== 'idle') return refuse(409, `The agent is ${seat.state === 'working' || seat.state === 'tool' ? 'busy' : seat.state}, so it was not moved. Try again at the next idle moment.`, 'RUN_LOCATION_BUSY');
  if ((seat.held ?? 0) > 0) return refuse(409, 'A message is still waiting for this agent to confirm it, so it was not moved. Try again in a moment.', 'RUN_LOCATION_BUSY');

  // From here the seat is stopped, so every failure puts it back.
  const back = async (why: string, restoreSession: boolean): Promise<MoveResult> => {
    deps.log(`move of ${before.name} to ${wanted} failed (${why}); starting it again on ${from}`);
    const steps: Step[] = [await deps.setLocation(from)];
    if (restoreSession) steps.push(await deps.setSession(sessionId));
    steps.push(await deps.spawn());
    const failed = steps.find(s => !s.ok);
    // Judged by where the agent is now, not by the answers: a step that says "already running" can still leave it running where it was.
    const now = await deps.entry();
    const backHome = !!now && now.status === 'running' && now.runtime === 'manager' && machineOf(now) === from
      && (!restoreSession || now.lastClaudeSessionId === sessionId)
      && (!deps.verifySettings || (now.managerSeatId === before.managerSeatId && now.model === before.model && now.effort === before.effort));
    if (!backHome && (deps.verifySettings || (failed && !failed.ok))) {
      const fault = failed && !failed.ok ? failed.error : 'the original session and settings could not be verified';
      const advice = deps.verifySettings ? 'Check the seat from the roster.'
        : `The agent is stopped, its conversation is saved, and its roster entry says ${label(from)}. Start it from the roster.`;
      return { ok: false, status: 500, error: `The move to ${label(wanted)} failed (${why}), and starting the agent again on ${label(from)} failed too (${fault}). ${advice}` };
    }
    return { ok: false, status: 409, code: 'RUN_LOCATION_FAILED', restartedAt: from, error: `The move to ${label(wanted)} failed (${why}). The agent was started again on ${label(from)} from the same conversation.` };
  };

  const stopped = await deps.stop();
  if (!stopped.ok) return refuse(stopped.status ?? 409, `The agent was not moved: ${stopped.error}`, stopped.code);
  const moved = await deps.setLocation(wanted);
  if (!moved.ok) return back(moved.error, false);
  const started = await deps.spawn();
  if (!started.ok) return back(started.error, true);

  const after = await deps.entry();
  if (!after || after.status !== 'running' || after.runtime !== 'manager' || machineOf(after) !== wanted) return back('the agent did not come up on the new machine', true);
  if (after.lastClaudeSessionId !== sessionId) {
    // a start on a fresh conversation is not a move: stop it, put the old conversation back and start it where it was
    const stop2 = await deps.stop();
    return back(stop2.ok ? 'it came up on a different conversation, not the same one' : `it came up on a different conversation and could not be stopped (${stop2.error})`, true);
  }
  if (deps.verifySettings) {
    const verified = await deps.verifySettings(after);
    if (!verified.ok) {
      const stopped = await deps.stop();
      if (!stopped.ok) return { ok: false, status: 500, code: 'RUN_LOCATION_SETTINGS_UNVERIFIED',
        error: `The agent reached ${label(wanted)}, but its settings could not be confirmed (${verified.error}). It could not be stopped to restore the previous settings (${stopped.error}).` };
      return back(verified.error, true);
    }
  }
  deps.log(`${before.name} moved from ${from} to ${wanted}, same session ${sessionId}`);
  return { ok: true, from, to: wanted, sessionId };
}
