/**
 * Sleep and wake of one seat (hibernation H2, H3, H4; Hibernation.md).
 *
 * Every DevFlow-side effect of hibernation lives in this one small module: `sleep(seat)` and `wake(seat)`. After the session manager cutover (H14)
 * the same two functions call `seat.stop` and `seat.start` with resume, and nothing else changes. The rules (who may sleep) are in
 * lib/hibernation-rules.ts, the idle timer is in lib/hibernation-idle.ts, and the wake decision (who may wake it, the budget, the machine)
 * is the ordinary wake-on-mention path (lib/wake-on-mention*.ts), which calls `wake` for a hibernating seat.
 *
 * State: `status: 'hibernating'` plus `hibernatedAt` on the roster entry. A sleeping seat keeps its Claude session id and `autoResume: true`,
 * so every start path resumes the same conversation. A sleep never asks the seat for anything: no model turn and no handoff request.
 */
import path from 'path';
import { readJsonFile } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { mutateChannels, saveChannels } from '@/lib/collab-channel-store';
import { emitApiEvent } from '@/lib/log-emitter';
import { classifyParticipantActivity } from '@/lib/participant-activity';
import { chooseAgentStreamSource } from '@/lib/agent-stream-source';
import { agentWorkspaceDir } from '@/lib/agent-twins';
import { readSeatSessionId, readSeatSessionIdVia } from '@/lib/seat-session-id';
import { listQuestions } from '@/lib/ask-owner/store';
import { selfOrigin } from '@/lib/self-origin';
import { agentdCall } from '@/lib/agentd-client';
import { nativeRuntimeOf, proveAntigravity, recordedConversation, withRecordedConversation, type ConversationCheck } from '@/lib/native-conversation';
import { idleSleepEnabled } from '@/lib/hibernation-idle';
import { taskBlocker } from '@/lib/task-wait-text';
import { isLoginBroken } from '@/lib/wake-on-mention';
import {
  isTeamLeadSeat, SLEEP_BLOCK_TEXT, channelMinutesOf, sleepBlocker, scheduledWakeInTranscript, backgroundJobInTranscript,
  codexBackgroundJobInTranscript, idleMinutesFor, type SleepBlock, type SleepFacts,
} from '@/lib/hibernation-rules';
import type { AgentRosterEntry, CollabChannel, CollabChannelsData, CollabTasksData } from '@/lib/types';

/** How much of the end of the transcript the scheduled-wake and background-job checks read. */
const TAIL_BYTES = 400_000;
/** A wake's start call may take this long before its outcome is called unclear (same as lib/wake-on-mention-runtime.ts). */
const START_TIMEOUT_MS = 120_000;

export type SleepResult = { ok: true; sessionId: string } | { ok: false; code: SleepBlock | 'no-session' | 'stop-failed' | 'not-found'; reason: string };
export type WakeResult = { ok: true } | { ok: false; code: 'not-hibernating' | 'no-session' | 'start-failed' | 'not-found'; reason: string; unclear?: boolean };

async function readSeat(channelId: string, agentId: string): Promise<{ channel: CollabChannel; agent: AgentRosterEntry } | null> {
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const channel = data.channels.find(c => c.id === channelId);
  const agent = channel?.roster?.agents.find(a => a.id === agentId);
  return channel && agent ? { channel, agent } : null;
}

const seatFolder = (agent: AgentRosterEntry): string | undefined =>
  agent.effectiveWorkingDirectory ?? (agent.workingDirectory ? agentWorkspaceDir(agent.workingDirectory, agent.name) : undefined);

const UUID_AT_END = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The roster's own record of a seat's conversation. For a Codex seat DevFlow's capture stores the rollout file name,
 * `rollout-<time>-<id>`, so the bare id is the UUID at its end (H12). Anything that is not a UUID is not usable.
 */
export function recordedSessionId(agent: Pick<AgentRosterEntry, 'agentType' | 'lastClaudeSessionId'>): string | null {
  const raw = agent.lastClaudeSessionId?.trim();
  if (!raw) return null;
  if (agent.agentType === 'codex') return UUID_AT_END.exec(raw)?.[0].toLowerCase() ?? null;
  return raw.toLowerCase();
}

/** Whether the transcript of one conversation is on disk and not empty, on the machine that holds the seat's files. */
async function transcriptPresent(source: NonNullable<Awaited<ReturnType<typeof chooseAgentStreamSource>>>, agent: AgentRosterEntry, id: string): Promise<boolean> {
  let file = path.posix.join(/*turbopackIgnore: true*/ path.posix.dirname(source.resolved.path), `${id}.jsonl`);
  if (agent.agentType === 'codex') {
    // A Codex conversation is one rollout file, rollout-<time>-<id>.jsonl, in a dated folder under ~/.codex/sessions. `codex resume <id>` reopens it.
    const marker = '/.codex/sessions';
    const at = source.resolved.path.indexOf(`${marker}/`);
    const found = at < 0 ? [] : await source.fsx.findFiles(source.resolved.path.slice(0, at + marker.length), { prefix: 'rollout-', suffix: `-${id}.jsonl`, maxDepth: 4 }).catch(() => []);
    file = found[0]?.path ?? '';
  }
  const stat = file ? await source.fsx.stat(file).catch(() => null) : null;
  return !!stat && stat.isFile && stat.size > 0;
}

/**
 * The recorded conversation, proven: a session id, and its transcript present and not empty, on the machine that holds the seat's files.
 * The ids to try are the seat's own file (here, then through the machine that holds its folder), then the roster's record. The first one whose
 * transcript is on disk wins. The seat file can name a conversation that never had a turn (a respawn without --resume writes its new id at
 * start, found 11 Nov 2026 on LedgerOS Jack), so a file id with no transcript falls back to the roster's id instead of ending the check.
 */
export async function checkSession(agent: AgentRosterEntry, opts: { authoritativeId?: string | null } = {}): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  // B12b: an Antigravity seat is proved by the manager's own store check, never by a Claude transcript, and never falls back to one.
  if (nativeRuntimeOf(agent) === 'antigravity') {
    // The stop that puts a seat to sleep clears managerHost, so a sleeping seat is asked on the machine its conversation was recorded on (the wake of 22 Nov asked the wrong store).
    const host = agent.managerHost ?? recordedConversation(agent, 'antigravity')?.host;
    return proveAntigravity(agent, async id => agentdCall<ConversationCheck>('conversation.check', { runtime: 'antigravity', id }, { host }), opts.authoritativeId);
  }
  if (agent.agentType === 'grok') {
    const id = (opts.authoritativeId || recordedSessionId(agent) || '').trim();
    if (!id) return { ok: false, reason: 'no Grok conversation id is recorded for it, so a later wake could not resume its summary' };
    return { ok: true, sessionId: id };
  }
  const source = await chooseAgentStreamSource(agent).catch(() => null);
  const ids: string[] = [];
  const add = (id: string | null) => { if (id && !ids.includes(id)) ids.push(id); };
  // A seat the session manager runs: the manager's own id is THE conversation. The seat folder's file and the roster can name an older one whose transcript
  // is also on disk, and falling back to it would wake the seat into the wrong conversation (the lost-conversation fault of 11 Nov).
  if (opts.authoritativeId) add(opts.authoritativeId.toLowerCase());
  else {
    // Fast path: check the roster's recorded session id first (always populated on sleep) so a sleeping wake
    // does not pay extra remote file reads for seat-folder session files when the recorded transcript is present.
    const recorded = recordedSessionId(agent);
    if (recorded && source && await transcriptPresent(source, agent, recorded)) {
      return { ok: true, sessionId: recorded };
    }
    add(await readSeatSessionId(seatFolder(agent)));
    if (source) add(await readSeatSessionIdVia(source.fsx, seatFolder(agent)));
    add(recorded);
  }
  if (ids.length === 0) return { ok: false, reason: 'no conversation id is recorded for it, so a later wake could not resume the same conversation' };
  if (!source) return { ok: false, reason: 'its conversation transcript could not be found' };
  for (const id of ids) {
    if (await transcriptPresent(source, agent, id)) return { ok: true, sessionId: id };
  }
  const shown = ids.map(id => id.slice(0, 8)).join(' and ');
  return { ok: false, reason: `the transcript of its conversation (${shown}) is missing or empty on disk` };
}

async function transcriptTail(agent: AgentRosterEntry): Promise<string | null> {
  const source = await chooseAgentStreamSource(agent).catch(() => null);
  if (!source) return null;
  const range = await source.fsx.readTail(source.resolved.path, TAIL_BYTES).catch(() => null);
  return range ? range.data.toString('utf8') : null;
}

export const isTeamLead = (channel: CollabChannel, agent: AgentRosterEntry): boolean => isTeamLeadSeat(channel, agent);

/**
 * The conversation a sleep must be able to wake into, proven. A seat the session manager runs (H14): ask the manager which conversation the seat is in now.
 * That id, not the roster's or the seat folder's, is what a wake resumes, and its transcript must be on disk.
 */
export async function proveConversation(agent: AgentRosterEntry): Promise<{ ok: true; sessionId: string } | { ok: false; code: 'check-failed' | 'not-running' | 'no-session'; reason: string }> {
  let managerSessionId: string | null = null;
  if (agent.managerSeatId) {
    const listed = await agentdCall<{ seats?: Array<{ seat_id: string; state: string; session_ref?: string | null }> }>('seat.list', {}, { host: agent.managerHost });
    if (!listed.ok) return { ok: false, code: 'check-failed', reason: listed.error || 'the session manager did not answer' };
    const row = listed.result?.seats?.find(x => x.seat_id === agent.managerSeatId && x.state !== 'ended');
    if (!row) return { ok: false, code: 'not-running', reason: 'the session manager has no running seat for it' };
    if (!row.session_ref) return { ok: false, code: 'no-session', reason: 'the session manager has no conversation id for it, so a later wake could not resume the same conversation' };
    managerSessionId = row.session_ref;
  }
  const session = await checkSession(agent, { authoritativeId: managerSessionId });
  return session.ok ? session : { ok: false, code: 'no-session', reason: session.reason };
}

/** True only while a harness login/limit badge is still active for this seat's current runtime.
 *  Expired limit_reached badges (resetsAt <= nowMs) or badges left over from a different runtime
 *  (e.g. a claude@desktop badge on a seat now running antigravity) must not block hibernation forever. */
export function hasActiveHarnessHealth(
  agent: Pick<AgentRosterEntry, 'agentType' | 'harnessHealth'>,
  nowMs: number,
): boolean {
  const h = agent.harnessHealth;
  if (!h || !isLoginBroken(h, false, nowMs)) return false;
  const runtime = agent.agentType ?? 'claude';
  const cred = (h.credentialId ?? '').toLowerCase();
  if (cred.startsWith('claude@') && runtime !== 'claude') return false;
  if (cred.startsWith('codex@') && runtime !== 'codex') return false;
  if (cred.startsWith('antigravity@') && runtime !== 'antigravity') return false;
  return true;
}

/** Everything the rules need to know about one seat right now. A check that cannot run is `null`, and null blocks the sleep. */
export async function gatherFacts(channel: CollabChannel, agent: AgentRosterEntry, nowMs = Date.now()): Promise<SleepFacts> {
  const participant = channel.participants.find(p => p.id === agent.participantId);
  const activity = classifyParticipantActivity(participant, nowMs);
  const base = {
    status: agent.status, agentType: agent.agentType ?? 'claude', spawnMode: agent.spawnMode, runtime: agent.runtime, managerSeatId: agent.managerSeatId, neverSleep: agent.neverSleep,
    isTeamLead: isTeamLead(channel, agent), channelMinutes: channelMinutesOf(channel.settings?.hibernateAfterMinutes),
    activity: activity.state, idleMs: activity.idleSeconds === null ? null : activity.idleSeconds * 1000,
    signInInProgress: hasActiveHarnessHealth(agent, nowMs),
  };
  let openQuestion = false;
  try {
    openQuestion = (await listQuestions(channel.id)).some(q => q.status === 'pending' && (q.askedBy?.name === agent.name || q.askedBy?.participantId === agent.participantId));
  } catch { openQuestion = true; }   // a store that cannot be read is not a "no"
  // P4 (3b157f11): an active unblocked in-progress task touched within the seat's idle window keeps it awake between turns;
  // a blocked/waiting task or one untouched longer than the idle window is stale and does not keep an idle seat awake forever.
  // A board that cannot be read is not a "no".
  let inProgressWork = false;
  try {
    const board = await readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], lastUpdated: '' });
    const freshWindowMs = idleMinutesFor(base.isTeamLead, base.channelMinutes) * 60_000;
    inProgressWork = (board.tasks ?? []).some(t => {
      if (t.channelId !== channel.id || t.assigneeId !== agent.participantId || t.status !== 'in_progress') return false;
      if (taskBlocker(t, { nowMs }) !== null) return false;
      const updatedMs = Date.parse(t.updatedAt ?? t.createdAt ?? '');
      return Number.isFinite(updatedMs) && (nowMs - updatedMs) < freshWindowMs;
    });
  } catch { inProgressWork = true; }
  // Antigravity and Grok ACP seats have no Claude/Codex transcript and no background-job or scheduled-wake tool to read. Whether they hold a live tool or an approval is decided by the
  // manager in the same step as the stop (it refuses unless the seat is idle), so these two facts are plain 'no' for them, never 'could not check'.
  if (base.agentType === 'antigravity' || base.agentType === 'grok') return { ...base, openQuestion, inProgressWork, backgroundJob: false, scheduledWake: false };
  const tail = await transcriptTail(agent);
  const codex = base.agentType === 'codex';   // a Codex rollout has its own job format and no scheduled-wake tool (H12)
  return {
    ...base, openQuestion, inProgressWork,
    backgroundJob: tail === null ? null : (codex ? codexBackgroundJobInTranscript(tail) : backgroundJobInTranscript(tail)),
    scheduledWake: tail === null ? null : (codex ? false : scheduledWakeInTranscript(tail, nowMs)),
  };
}

/** Why a seat may not sleep right now, as a plain sentence, or null when it may. Used by the idle timer and by make-room. */
export async function whyNotSleep(channelId: string, agentId: string, opts: { ignoreIdleTime?: boolean } = {}): Promise<{ code: SleepBlock; reason: string; /** For 'not-idle-long-enough': how much longer it must sit idle. */ remainingMs?: number } | null> {
  const seat = await readSeat(channelId, agentId);
  if (!seat) return { code: 'not-running', reason: 'the seat is not in the roster' };
  const facts = await gatherFacts(seat.channel, seat.agent);
  const block = sleepBlocker(facts, opts);
  if (!block) return null;
  return { code: block, reason: SLEEP_BLOCK_TEXT[block], ...(block === 'not-idle-long-enough' || block === 'team-lead' ? { remainingMs: Math.max(0, idleMinutesFor(facts.isTeamLead, facts.channelMinutes) * 60_000 - (facts.idleMs ?? 0)) } : {}) };
}

/**
 * Put one seat to sleep: stop its process, keep its conversation. It refuses, and says why, when any exclusion holds or the session cannot be
 * proven on disk. `ignoreIdleTime` is for a sleep by hand and for making room.
 */
export async function sleep(channelId: string, agentId: string, opts: { ignoreIdleTime?: boolean; why?: 'idle' | 'hand' | 'make-room' } = {}): Promise<SleepResult> {
  const seat = await readSeat(channelId, agentId);
  if (!seat) return { ok: false, code: 'not-found', reason: 'the seat is not in the roster' };
  const block = sleepBlocker(await gatherFacts(seat.channel, seat.agent), { ignoreIdleTime: opts.ignoreIdleTime });
  // "A safety check could not run" is usually the transcript itself (its tail could not be read). Say that plainly when the conversation is the cause.
  if (block === 'check-failed') {
    const why = await proveConversation(seat.agent);
    if (!why.ok) return { ok: false, code: why.code, reason: why.reason };
  }
  if (block) return { ok: false, code: block, reason: SLEEP_BLOCK_TEXT[block] };
  const proof = await proveConversation(seat.agent);
  if (!proof.ok) return { ok: false, code: proof.code, reason: proof.reason };
  const session = { ok: true as const, sessionId: proof.sessionId };
  const heldOnHost = seat.agent.managerHost;   // the stop below clears it; the sleeping record keeps it so the wake asks the right machine

  // Stop it the ordinary way, but quietly: no channel message, no memory flush (that would be a model turn), and not "on purpose".
  // A manager seat is stopped only if the manager finds it at rest in the same step (it answers "busy: ..." otherwise and the seat runs on).
  const { handleRosterKill } = await import('@/app/api/collab/pty/_handlers/message-inject');
  const now = new Date().toISOString();
  let stopped: Response;
  try {
    stopped = await handleRosterKill(channelId, agentId, now, true, true, false, { onlyIfIdle: true });
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    const busy = /^busy: (.*)$/.exec(text);
    if (busy) return { ok: false, code: 'working', reason: `${busy[1]}, so it was left running` };
    return { ok: false, code: 'stop-failed', reason: text };
  }
  if (!stopped.ok) {
    const body = await stopped.json().catch(() => null) as { error?: string } | null;
    return { ok: false, code: 'stop-failed', reason: body?.error ?? `the stop call answered HTTP ${stopped.status}` };
  }
  await mutateChannels('hibernation:sleep', async data => {
    const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
    if (!entry) return;
    entry.status = 'hibernating';
    entry.hibernatedAt = now;
    if (nativeRuntimeOf(entry) === 'antigravity') {
      // The conversation the manager held goes in the Antigravity record, which a wake binds to. It never goes in the Claude field (B12b).
      entry.nativeConversations = withRecordedConversation(entry.nativeConversations, 'antigravity', session.sessionId, heldOnHost, 'recorded when the seat went to sleep', now);
    } else {
      entry.lastClaudeSessionId = session.sessionId;
    }
    entry.autoResume = true;            // every start path now resumes this conversation
    delete entry.stoppedOnPurpose;      // a mention from any sender may wake it
    delete entry.hibernateFailure;
    await saveChannels(data);
  });
  // A sleep ends any start that was still "settling" after the wake before it. Left in place, a message sent within the next two minutes
  // finds the seat asleep and is ignored as a second start for the same mention (found 11 Nov 2026, H12 test).
  await import('@/lib/wake-on-mention-runtime')
    .then(m => m.withWakeLedger(ledger => { const rec = ledger.agents[agentId]; if (rec) delete rec.startingUntil; }))
    .catch(() => {});
  void import('@/lib/hibernation-notes').then(m => m.armSleepingOwnerNote(channelId, agentId, now)).catch(() => {});   // H6: the note, if still asleep and holding a task after a day
  emitApiEvent({ action: 'hibernation.sleep', status: 200, durationMs: 0, severity: 'info', channelId, summary: `${seat.agent.name} went to sleep (${opts.why ?? 'idle'}), conversation ${session.sessionId.slice(0, 8)} kept` });
  return { ok: true, sessionId: session.sessionId };
}

/** Records why a wake did not happen. The seat stays asleep. */
async function failWake(channelId: string, agentId: string, reason: string): Promise<void> {
  await mutateChannels('hibernation:wake-failed', async data => {
    const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
    if (!entry) return;
    // A start that failed part-way may have left the entry stopped or crashed: it goes back to sleep, with its conversation.
    if (entry.status !== 'running' && entry.status !== 'starting') {
      entry.status = 'hibernating';
      entry.hibernatedAt ??= new Date().toISOString();
      entry.autoResume = true;
    }
    entry.hibernateFailure = { at: new Date().toISOString(), reason };
    await saveChannels(data);
  });
  emitApiEvent({ action: 'hibernation.wake-failed', status: 409, durationMs: 0, severity: 'medium', channelId, summary: `A sleeping seat did not wake: ${reason}` });
}

/**
 * Wake one sleeping seat into the same conversation. It never starts a fresh one: when the recorded session cannot be proven on disk the seat
 * stays asleep and the reason is returned (the wake path turns it into one plain note for the sender). The start call is the ordinary
 * roster_spawn, which resumes because autoResume and the session id are set. The caller has already chosen the machine (lib/wake-on-mention.ts).
 */
export async function wake(channelId: string, agentId: string): Promise<WakeResult> {
  const seat = await readSeat(channelId, agentId);
  if (!seat) return { ok: false, code: 'not-found', reason: 'the seat is not in the roster' };
  if (seat.agent.status !== 'hibernating') return { ok: false, code: 'not-hibernating', reason: `it is ${seat.agent.status}, not asleep` };
  const session = await checkSession(seat.agent);
  if (!session.ok) {
    const reason = `${session.reason}. ${seat.agent.name} stays asleep instead of starting a fresh conversation`;
    await failWake(channelId, agentId, reason);
    return { ok: false, code: 'no-session', reason };
  }
  const needsPrepareWrite =
    seat.agent.autoResume !== true ||
    (nativeRuntimeOf(seat.agent) !== 'antigravity' && seat.agent.lastClaudeSessionId !== session.sessionId);
  if (needsPrepareWrite) {
    await mutateChannels('hibernation:wake-prepare', async data => {
      const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
      if (!entry) return;
      entry.autoResume = true;
      if (nativeRuntimeOf(entry) !== 'antigravity') entry.lastClaudeSessionId = session.sessionId;   // an Antigravity id is never written into the Claude field (B12b)
      await saveChannels(data);
    });
  }
  let res: Response;
  try {
    res = await fetch(`${selfOrigin()}/api/collab/pty`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'roster_spawn', channelId, agentId }),
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    });
  } catch (err) {
    // The request may have reached the server: the seat may be starting, so it is not put back to sleep.
    return { ok: false, code: 'start-failed', reason: (err as Error).message, unclear: true };
  }
  const body = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
  if (res.ok && !body) return { ok: false, code: 'start-failed', reason: 'the start call answered, but its reply could not be read', unclear: true };
  if (!res.ok || !body?.success) {
    const reason = body?.error ?? `the start call answered HTTP ${res.status}`;
    await failWake(channelId, agentId, reason);
    return { ok: false, code: 'start-failed', reason };
  }
  await mutateChannels('hibernation:wake-done', async data => {
    const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
    if (!entry) return;
    delete entry.hibernatedAt;
    delete entry.hibernateFailure;
    await saveChannels(data);
  });
  emitApiEvent({ action: 'hibernation.wake', status: 200, durationMs: 0, severity: 'info', channelId, summary: `${seat.agent.name} woke into conversation ${session.sessionId.slice(0, 8)}` });
  return { ok: true };
}

/** How long to wait after a make-room sleep for the stopped process to give its memory back, before the wake reads memory again. */
export const makeRoomTiming = { settleMs: 6_000 };
const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * H9, make room: put the longest-idle seats on `location` to sleep so that a wake has memory. Only seats the rules allow (not working, no job,
 * not a lead, not excluded, not a manager seat) in channels where idle sleep is switched on (the roll-out switch in lib/hibernation-idle.ts).
 * At most `maxSleeps` per call. Resolves true when at least one went to sleep, so the caller reads memory again.
 */
export async function makeRoomOn(location: 'desktop' | 'server', opts: { maxSleeps?: number } = {}): Promise<boolean> {
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const now = Date.now();
  const ranked: Array<{ channelId: string; agentId: string; idleMs: number }> = [];
  for (const channel of data.channels) {
    if (!idleSleepEnabled(channel)) continue;
    for (const agent of channel.roster?.agents ?? []) {
      if (agent.status !== 'running' || (agent.runLocation === 'server' ? 'server' : 'desktop') !== location) continue;
      const activity = classifyParticipantActivity(channel.participants.find(p => p.id === agent.participantId), now);
      if (activity.state !== 'idle' || activity.idleSeconds === null) continue;       // cheap first cut: only seats proven idle
      ranked.push({ channelId: channel.id, agentId: agent.id, idleMs: activity.idleSeconds * 1000 });
    }
  }
  ranked.sort((a, b) => b.idleMs - a.idleMs);
  let slept = 0;
  const limit = opts.maxSleeps ?? 3;
  for (const c of ranked.slice(0, limit * 3)) {                                       // some will refuse (a job, a question): try the next one
    if (slept >= limit) break;
    const result = await sleep(c.channelId, c.agentId, { ignoreIdleTime: true, why: 'make-room' }).catch(() => null);
    if (result?.ok) slept++;
  }
  if (slept > 0) await sleepFor(makeRoomTiming.settleMs);
  return slept > 0;
}
