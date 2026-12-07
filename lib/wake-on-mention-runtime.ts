/**
 * The real effects behind lib/wake-on-mention.ts: the ledger file, the roster, the machines' memory, the start call and the notes.
 * `wakeForDeliveredMessage` is called from deliverMessage() with the channel's own recipient list.
 */
import { isMoving } from '@/lib/manager-seat-move';
import { randomUUID } from 'crypto';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { readJsonFile, readJsonFileStrict, writeJsonFile, withFileLock, JsonFileCorruptError } from '@/lib/data-io';
import { mutateChannels, saveChannels, whenChannelsTransactionEnds } from '@/lib/collab-channel-store';
import { appendMessage as appendChannelMessage } from '@/lib/collab-message-io';
import { eventBus } from '@/lib/event-bus';
import { deliverMessage } from '@/lib/collab-delivery';
import { enqueueDurableDeliveries, prepareDurableDelivery } from '@/lib/collab-delivery-ledger';
import { emitApiEvent } from '@/lib/log-emitter';
import { PRODUCT_NAME } from '@/lib/brand';
import { getMachineMemory } from '@/lib/system-memory';
import { readStore as readHarnessStore } from '@/lib/harness-auth/store';
import { isFresh as isReportFresh } from '@/lib/harness-auth/model';
import { laptopReadiness } from '@/lib/laptop-readiness';
import { chooseViewRoots, defaultDeps as laptopViewDeps, parseRegistry } from '@/lib/laptop-view';
import { selfOrigin } from '@/lib/self-origin';
import type { AgentRosterEntry, CollabChannel, CollabChannelsData, CollabMessage } from '@/lib/types';
import { findLiveTwin } from '@/lib/agent-twins';
import { createSeatLivenessChecker, isManagerSeatAlive } from '@/lib/manager-spawn';
import { wake as wakeSleepingSeat, makeRoomOn } from '@/lib/hibernation-runtime';
import { tmuxSessionExists } from '@/lib/collab-pty';
import { recordedConversation } from '@/lib/native-conversation';
import {
  budgetRefusal, clampLedgerToClock, decideWake, describeNoRoom, describeTwinLive, homeOf, hostToLocation, isLoginBroken, machineHealth, wakeMentioned,
  type Location, type MachineHealth, type WakeAgent, type WakeDeps, type WakeDecision, type WakeLedger, type WakeOutcome, type WakeParticipant,
} from '@/lib/wake-on-mention';

/** How long one start call may take before its outcome is called unclear. */
const START_TIMEOUT_MS = 120_000;

/** Network errors that mean the request never left this machine, so the start certainly did not happen. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

function ledgerPath(): string {
  return path.join(/*turbopackIgnore: true*/ path.dirname(DataPaths.collabChannels), 'wake-on-mention.json');
}

const emptyLedger = (): WakeLedger => ({ starts: [], agents: {} });

/**
 * A ledger that cannot be parsed is set aside (data-io keeps a copy) and replaced by an empty one that is marked as already migrated:
 * the migration ran long ago, and running it again would park every agent that is stopped now. The hourly budgets and crash blocks
 * in the broken file cannot be recovered, so they start again.
 */
async function readLedger(file: string): Promise<WakeLedger> {
  try {
    return await readJsonFileStrict<WakeLedger>(file, emptyLedger());
  } catch (err) {
    if (!(err instanceof JsonFileCorruptError)) throw err;
    emitApiEvent({ action: 'wake.ledger-corrupt', status: 500, durationMs: 0, severity: 'medium', summary: 'Wake on mention: the ledger file could not be read, a copy was kept and the hourly budgets start again' });
    return { ...emptyLedger(), migratedAt: new Date().toISOString() };
  }
}

export async function withWakeLedger<T>(fn: (ledger: WakeLedger) => T | Promise<T>): Promise<T> {
  const file = ledgerPath();
  return withFileLock(file, async () => {
    const stored = await readLedger(file);
    const ledger: WakeLedger = { migratedAt: stored.migratedAt, starts: [...(stored.starts ?? [])], agents: { ...(stored.agents ?? {}) } };
    const result = await fn(ledger);
    await writeJsonFile(file, ledger);
    return result;
  });
}

/** Logins the sign-in watcher has recently seen working. A roster badge for one of these is left over from before. */
export async function recoveredLogins(now = Date.now()): Promise<Set<string>> {
  try {
    const store = await readHarnessStore();
    return new Set(Object.values(store.credentials).filter(c => c.state === 'ok' && isReportFresh(c.reportedAt, now)).map(c => c.id));
  } catch {
    return new Set();
  }
}

export function toWakeAgent(a: AgentRosterEntry, now = Date.now(), recovered: ReadonlySet<string> = new Set()): WakeAgent {
  const h = a.harnessHealth;
  const agyConv = a.agentType === 'antigravity' ? recordedConversation(a, 'antigravity') : null;
  const conversationLocation = agyConv ? (hostToLocation(agyConv.host) ?? homeOf(a)) : undefined;
  return {
    id: a.id, name: a.name, participantId: a.participantId, status: a.status,
    stoppedOnPurpose: a.stoppedOnPurpose, moving: isMoving(a.id) || undefined, agentType: a.agentType, runtime: a.runtime, deliveryProtocol: a.deliveryProtocol,
    spawnMode: a.spawnMode, workingDirectory: a.workingDirectory, runLocation: a.runLocation, wakeHome: a.wakeHome, placement: a.placement,
    ...(conversationLocation ? { conversationLocation } : {}),
    harnessBroken: isLoginBroken(h, !!h && recovered.has(h.credentialId), now),
  };
}

/** Every agent that is stopped now (not crashed) was parked by someone: mark it, once, so only later crashes are woken. */
export async function ensureWakeMigrated(): Promise<number> {
  return migrateOnce();
}

async function readWakeLedger(): Promise<WakeLedger> {
  const stored = await readLedger(ledgerPath());
  return { migratedAt: stored.migratedAt, starts: [...(stored.starts ?? [])], agents: { ...(stored.agents ?? {}) } };
}

async function migrateOnce(): Promise<number> {
  // Fast read-only check avoids acquiring the ledger file lock and rewriting the file on every wake.
  const current = await readWakeLedger();
  if (current.migratedAt) return 0;
  const already = await withWakeLedger(l => !!l.migratedAt);
  if (already) return 0;
  let marked = 0;
  await mutateChannels('wake-on-mention:migrate', async data => {
    for (const ch of data.channels) {
      for (const a of ch.roster?.agents ?? []) {
        if (a.status === 'stopped' && a.stoppedOnPurpose === undefined) { a.stoppedOnPurpose = true; marked++; }
      }
    }
    if (marked > 0) await saveChannels(data);
  });
  await withWakeLedger(l => { l.migratedAt = new Date().toISOString(); });
  emitApiEvent({ action: 'wake.migrate', status: 200, durationMs: 0, severity: 'info', summary: `Wake on mention: ${marked} stopped agents marked as stopped on purpose` });
  return marked;
}

async function health(): Promise<Record<Location, MachineHealth | null>> {
  const report = await getMachineMemory();
  const pick = (id: Location) => {
    const m = report.machines.find(x => x.id === id);
    return m?.reachable ? machineHealth(m.memory) : null;
  };
  return { desktop: pick('desktop'), server: pick('server') };
}

/**
 * Whether a server-run agent would see its project: some folder the desktop shares (registered on this machine) holds its working folder.
 * A link in the path or a missing registry says no, which keeps the agent on the desktop rather than on the server's stale copy.
 */
async function serverHasProject(agent: WakeAgent): Promise<boolean> {
  if (!agent.workingDirectory) return false;
  try {
    return chooseViewRoots(parseRegistry(await laptopViewDeps.readRegistry()), { workingDirectory: agent.workingDirectory }).work.length > 0;
  } catch {
    return false;
  }
}

/** Point the roster entry at `location`; returns what to restore if the start fails. */
async function applyLocation(channelId: string, agentId: string, location: Location): Promise<{ runLocation?: 'server'; wakeHome?: Location } | null> {
  return mutateChannels('wake-on-mention:location', async data => {
    const agent = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
    if (!agent) return null;
    const before = { runLocation: agent.runLocation, wakeHome: agent.wakeHome };
    const home = homeOf(agent);
    agent.runLocation = location === 'server' ? 'server' : undefined;
    if (location === home) delete agent.wakeHome; else agent.wakeHome = home;
    await saveChannels(data);
    return before;
  });
}

/**
 * Starts the agent. `unclear` means the request may have reached the server (no answer, or one that cannot be read): the agent may be
 * starting, so the caller keeps its record and the roster keeps the new location. A refusal, or a failure before the request went out, is
 * not unclear: the roster goes back to where it was.
 */
async function start(channelId: string, agent: WakeAgent, location: Location): Promise<{ ok: boolean; error?: string; unclear?: boolean }> {
  let before: Awaited<ReturnType<typeof applyLocation>> = null;
  const restore = async () => {
    if (!before) return;
    const was = before;
    await mutateChannels('wake-on-mention:restore', async data => {
      const a = data.channels.find(c => c.id === channelId)?.roster?.agents.find(x => x.id === agent.id);
      if (!a) return;
      a.runLocation = was.runLocation;
      if (was.wakeHome) a.wakeHome = was.wakeHome; else delete a.wakeHome;
      await saveChannels(data);
    });
  };
  try {
    const wantRun: 'server' | undefined = location === 'server' ? 'server' : undefined;
    const home = homeOf(agent);
    const wantHome: Location | undefined = location === home ? undefined : home;
    const needsLocationWrite = agent.runLocation !== wantRun || agent.wakeHome !== wantHome;
    if (needsLocationWrite) {
      before = await applyLocation(channelId, agent.id, location);
      if (!before) return { ok: false, error: 'agent not found in the roster' };
    }
    // A sleeping agent is woken into its recorded conversation, or stays asleep with a reason (lib/hibernation-runtime.ts).
    if (agent.status === 'hibernating') {
      const woke = await wakeSleepingSeat(channelId, agent.id);
      if (woke.ok) return { ok: true };
      if (woke.unclear) return { ok: false, unclear: true, error: woke.reason };
      await restore().catch(() => {});
      return { ok: false, error: woke.reason };
    }
    let res: Response;
    try {
      res = await fetch(`${selfOrigin()}/api/collab/pty`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'roster_spawn', channelId, agentId: agent.id }),
        signal: AbortSignal.timeout(START_TIMEOUT_MS),
      });
    } catch (err) {
      const code = (err as { cause?: { code?: string } }).cause?.code;
      if (code && NEVER_SENT.has(code)) { await restore().catch(() => {}); return { ok: false, error: (err as Error).message }; }
      return { ok: false, unclear: true, error: (err as Error).message };
    }
    const body = await res.json().catch(() => null) as { success?: boolean; error?: string } | null;
    if (res.ok && !body) return { ok: false, unclear: true, error: 'the start call answered, but its reply could not be read' };
    if (!res.ok || !body?.success) { await restore().catch(() => {}); return { ok: false, error: body?.error ?? `HTTP ${res.status}` }; }
    return { ok: true };
  } catch (err) {
    await restore().catch(() => {});
    return { ok: false, error: (err as Error).message };
  }
}

/** metadata.client.kind of every note DevFlow writes about what it did with a message (woke, started, queued, refused). */
export const DELIVERY_NOTICE_KIND = 'devflow.delivery-notice';

export async function notify(channel: CollabChannel, to: WakeParticipant, content: string, visible: boolean): Promise<void> {
  const nowIso = new Date().toISOString();
  const msg: CollabMessage = {
    id: randomUUID(),
    channelId: channel.id,
    from: { id: 'system', type: 'user', name: PRODUCT_NAME, source: 'DevFlow', joinedAt: nowIso, lastSeen: nowIso },
    content: `@${to.name} — ${content}`,
    timestamp: nowIso,
    mentions: [to.id],
    recipients: [to.id],
    // Marked as a delivery notice (like devflow.delivery-failure-notice), so a reader that must not treat it as news (the voice) can tell it
    // from a message that needs a person, without reading the words.
    metadata: { isHidden: !visible, deliveryMode: 'targeted', client: { kind: DELIVERY_NOTICE_KIND } },
  };
  prepareDurableDelivery('system', msg, channel);
  await appendChannelMessage(channel.id, msg);
  await enqueueDurableDeliveries('system', msg, channel);
  eventBus.emitEvent('collab:message', { channelId: channel.id, message: msg });
  deliverMessage('system', msg, channel);
}

/** How long the hand-over waits for the agent to join, and the pauses around it. Tests shorten them. */
export const redeliveryTiming = { timeoutMs: 120_000, settleMs: 500, repeatMs: 20_000 };
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Waits until the woken agent's collab SSE stream is attached on eventBus, or falls back after `maxWaitMs`
 * for legacy/non-SSE clients. Resolves immediately (0 ms) when the subscriber is already connected.
 */
async function waitForCollabSubscriber(channelId: string, participantId: string, maxWaitMs: number): Promise<void> {
  if (!participantId || maxWaitMs <= 0) return;
  if (typeof eventBus.hasCollabSubscriber !== 'function') {
    await sleep(maxWaitMs);
    return;
  }
  if (eventBus.hasCollabSubscriber(channelId, participantId)) return;
  await new Promise<void>(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      eventBus.off('collab:subscribed', onSub);
      resolve();
    };
    const onSub = (payload: { channelId?: string; participantId?: string }) => {
      if (payload?.channelId === channelId && payload?.participantId === participantId) done();
    };
    const timer = setTimeout(done, maxWaitMs);
    eventBus.on('collab:subscribed', onSub);
    // Re-check after attaching listener to close any race between hasCollabSubscriber and eventBus.on.
    if (eventBus.hasCollabSubscriber(channelId, participantId)) done();
  });
}

/**
 * Waits for the woken agent to join the channel, then puts the message on the live event stream for it (and once more later).
 *
 * The join is the `collab:participant` "joined" event (lib/event-bus.ts), so nothing polls. An agent that was in the channel before keeps
 * its participant entry while stopped, so the entry alone proves nothing (30 Oct 2026: the old check found it at once and handed the
 * message over before the agent was listening). A join that landed before the listener was attached is recognised by a `lastSeen` at or
 * after `since`, the moment the wake began.
 */
export async function redeliverAfterJoin(
  channelId: string, agent: WakeAgent, message: CollabMessage,
  opts: { timeoutMs?: number; settleMs?: number; repeatMs?: number; since?: number } = {},
): Promise<boolean> {
  const t = { ...redeliveryTiming, ...opts };
  const isAgent = (p?: { id?: string; name?: string }) => !!p && (p.id === agent.participantId || p.name === agent.name);
  let joinedParticipantId = agent.participantId;
  let markJoined!: () => void;
  const joinedEvent = new Promise<void>(resolve => { markJoined = resolve; });
  const listener = (event: { type: string; data: unknown }) => {
    const d = event.data as { channelId?: string; action?: string; participant?: { id?: string; name?: string } } | undefined;
    if (event.type === 'collab:participant' && d?.channelId === channelId && d.action === 'joined' && isAgent(d.participant)) {
      if (d.participant?.id) joinedParticipantId = d.participant.id;
      markJoined();
    }
  };
  eventBus.on('sse-event', listener);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (opts.since !== undefined) {
      const data = await readJsonFile<{ channels: CollabChannel[] }>(DataPaths.collabChannels, { channels: [] });
      const entry = data.channels.find(c => c.id === channelId)?.participants.find(isAgent);
      if (entry?.lastSeen && Date.parse(entry.lastSeen) >= opts.since) {
        if (entry.id) joinedParticipantId = entry.id;
        markJoined();
      }
    }
    const joined = await Promise.race([
      joinedEvent.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(/*turbopackIgnore: true*/ false), t.timeoutMs); }),
    ]);
    if (!joined) return false;
  } finally {
    clearTimeout(timer);
    eventBus.off('sse-event', listener);
  }
  await waitForCollabSubscriber(channelId, joinedParticipantId, t.settleMs);
  eventBus.emitEvent('collab:message', { channelId, message });
  await sleep(t.repeatMs);
  eventBus.emitEvent('collab:message', { channelId, message });
  return true;
}

/** The channel of a live twin of this roster entry (a fresh read of the channels file), or null. Read-only. */
async function liveTwinOf(channelId: string, agentId: string): Promise<{ channelName: string } | null> {
  const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
  const entry = data.channels.find(c => c.id === channelId)?.roster?.agents.find(a => a.id === agentId);
  if (!entry) return null;
  const twin = await findLiveTwin(data, entry, tmuxSessionExists, Date.now(), isManagerSeatAlive);
  return twin ? { channelName: twin.channelName } : null;
}

export function realDeps(
  channel: CollabChannel,
  message?: CollabMessage,
  opts?: { targetParticipantIds?: ReadonlySet<string>; recovered?: ReadonlySet<string> },
): WakeDeps {
  const since = Date.now();  // before any start, so a join that beats the listener still counts
  const seatAlive = createSeatLivenessChecker();
  const targetIds = opts?.targetParticipantIds ?? (Array.isArray(message?.recipients) ? new Set(message.recipients) : undefined);
  return {
    redeliver: message ? async agent => { await redeliverAfterJoin(channel.id, agent, message, { since }); } : undefined,
    now: () => Date.now(),
    withLedger: withWakeLedger,
    migrateOnce,
    freshAgents: async () => {
      const data = await readJsonFile<{ channels: CollabChannel[] }>(DataPaths.collabChannels, { channels: [] });
      const now = Date.now();
      const recovered = opts?.recovered ?? await recoveredLogins(now);
      const roster = data.channels.find(c => c.id === channel.id)?.roster?.agents ?? [];
      return Promise.all(roster.map(async a => {
        const isTargeted = !targetIds || targetIds.has(a.participantId);
        if (isTargeted && (a.status === 'stopped' || a.status === 'crashed' || a.status === 'hibernating') && a.managerSeatId) {
          const alive = await seatAlive(a.managerSeatId, a.managerHost, a.runLocation).catch(() => null);
          if (alive === true) return toWakeAgent({ ...a, status: 'running' }, now, recovered);
        }
        return toWakeAgent(a, now, recovered);
      }));
    },
    health,
    laptopReady: async () => (await laptopReadiness()).ready,
    makeRoom: (_agent, location) => makeRoomOn(location),
    serverHasProject,
    liveTwin: agent => liveTwinOf(channel.id, agent.id),
    start: (agent, location) => start(channel.id, agent, location),
    // A cross-channel sender is not in this channel, so a note posted here would reach nobody: the send call's own answer tells it.
    notify: async (to, content, visible) => { if (channel.participants.some(p => p.id === to.id)) await notify(channel, to, content, visible); },
    log: (summary, severity) => emitApiEvent({ action: 'wake.mention', status: 200, durationMs: 0, severity: severity === 'warn' ? 'medium' : 'info', channelId: channel.id, summary }),
  };
}

/** Called from deliverMessage with the channel's own recipient list (undefined for a broadcast). Fire and forget. */
export function wakeForDeliveredMessage(senderId: string, message: CollabMessage, channel: CollabChannel): void {
  void wakeForDeliveredMessageAsync(senderId, message, channel);
}

/** Never rejects: a fault in here must not become an unhandled rejection in the server. */
export async function wakeForDeliveredMessageAsync(senderId: string, message: CollabMessage, channel: CollabChannel): Promise<WakeOutcome[]> {
  try {
    return await wakeForDelivered(senderId, message, channel);
  } catch (err) {
    emitApiEvent({ action: 'wake.mention', status: 500, durationMs: 0, severity: 'medium', channelId: channel?.id, summary: `Wake on mention failed before it started: ${(err as Error)?.message ?? String(err)}` });
    return [];
  }
}

async function wakeForDelivered(senderId: string, message: CollabMessage, channel: CollabChannel): Promise<WakeOutcome[]> {
  if (process.env.DEVFLOW_WAKE_ON_MENTION === 'off') return [];
  // deliverMessage() runs inside the send handler's channels transaction; starting an agent and recording where it runs write the
  // roster, so wait until that transaction has ended instead of being refused as a nested one.
  await whenChannelsTransactionEnds();
  const recipients = message.recipients;
  if (!Array.isArray(recipients) || recipients.length === 0) return [];
  const roster = channel.roster?.agents ?? [];
  if (!roster.some(a => a.participantId !== senderId && recipients.includes(a.participantId) && (a.status === 'stopped' || a.status === 'crashed' || a.status === 'hibernating'))) return [];
  const senderP = channel.participants.find(p => p.id === senderId);
  const senderAgent = roster.find(a => a.participantId === senderId);
  // A person is only someone the channel itself lists as one. A sender nobody knows (a cross-channel agent, an API client, an agent that
  // was removed) is treated as an agent, so it stays inside the agent budget. An agent in the roster is an agent whatever its participant says.
  const sender: WakeParticipant = senderP
    ? { id: senderP.id, name: senderP.name, type: senderAgent && senderP.type === 'user' ? 'claude' : senderP.type }
    : { id: senderId, name: senderAgent?.name ?? (senderId === 'system' ? (message.from?.name || 'system') : senderId), type: 'claude' };
  const allowSystemWake = senderId === 'system'
    && message.metadata?.client?.kind === 'devflow.scheduled-agent-reminder';
  // The channel's owner when that is a person, else the first person in it.
  const people = channel.participants.filter(p => p.type === 'user' && p.id !== 'system');
  const ownerP = people.find(p => p.id === channel.ownerId) ?? people[0];
  const now = Date.now();
  const recovered = await recoveredLogins(now);
  const outcomes = await wakeMentioned(realDeps(channel, message, { targetParticipantIds: new Set(recipients), recovered }), channel.id, {
    channelName: channel.name,
    sender,
    recipients,
    agents: roster.map(a => toWakeAgent(a, now, recovered)),
    owner: ownerP ? { id: ownerP.id, name: ownerP.name, type: ownerP.type } : null,
    allowSystemWake,
  });
  // Route infrastructure wake refusals (low memory / unreachable host / failed start) through escalation.json
  // so agent-health owns them instead of leaving only an inline channel note to the owner.
  const infraRefusals = outcomes.filter((o): o is Extract<WakeOutcome, { result: 'not-started' }> =>
    o.result === 'not-started' && (o.code === 'no-room' || o.code === 'start-failed' || o.code === 'start-unclear'));
  if (infraRefusals.length > 0) {
    const bucket = Math.floor(now / (30 * 60 * 1000));
    void import('@/lib/escalation').then(({ escalateToRiley }) => Promise.all(infraRefusals.map(o =>
      escalateToRiley({
        kind: 'wake-refused',
        channelId: channel.id,
        channelName: channel.name,
        subject: `agent ${o.agent}`,
        event: `Could not wake ${o.agent} on mention (${o.code}).`,
        detail: o.detail,
        key: `wake-refused:${channel.id}:${o.agent}:${o.code}:${bucket}`,
        at: new Date(now),
      }).catch(() => undefined),
    ))).catch(() => undefined);
  }
  return outcomes;
}

/** roster.respawn by an agent counts in the same hourly budget. Returns a refusal text, or null when allowed (and recorded). */
export async function countAgentStart(senderId: string, agentId: string): Promise<string | null> {
  const now = Date.now();
  return withWakeLedger(ledger => {
    clampLedgerToClock(ledger, now);
    const refusal = budgetRefusal(ledger, now, senderId);
    if (refusal) {
      return refusal === 'budget-sender'
        ? 'You have already started 3 stopped agents this hour, which is the limit. Ask the owner to start it, or wait.'
        : 'Agents have already started 6 stopped agents between them this hour, which is the limit. Ask the owner to start it, or wait.';
    }
    ledger.starts.push({ at: now, by: senderId, agentId, byAgent: true });
    return null;
  });
}

/**
 * What a wake would do for each addressed stopped agent, without starting anything or recording anything. The cross-channel send
 * uses it: an addressed agent that would be woken is not "offline"; one that would not be woken is refused with the reason.
 */
export async function previewWake(
  channel: CollabChannel, recipients: string[], sender: WakeParticipant,
): Promise<Array<{ agent: WakeAgent; decision: WakeDecision; /** For a `no-room` or `twin-live` refusal: the exact sentence (see describeNoRoom and describeTwinLive). */ noRoomText?: string }>> {
  const deps = realDeps(channel, undefined, { targetParticipantIds: new Set(recipients) });
  const targets = (channel.roster?.agents ?? []).filter(a => recipients.includes(a.participantId) && a.participantId !== sender.id && (a.status === 'stopped' || a.status === 'crashed' || a.status === 'hibernating'));
  if (targets.length === 0 || process.env.DEVFLOW_WAKE_ON_MENTION === 'off') return [];
  // The send handler runs inside a channels transaction, so the migration (a roster write) is done before it: ensureWakeMigrated().
  const ledger = await readWakeLedger();
  if (!ledger.migratedAt) return [];
  const needsLaptopReady = targets.some(t => t.placement === 'flexible' && homeOf(t) !== 'server');
  const [fresh, h, laptopReady] = await Promise.all([
    deps.freshAgents!(),
    deps.health(),
    needsLaptopReady ? deps.laptopReady() : Promise.resolve(false),
  ]);
  const now = deps.now();
  const out: Array<{ agent: WakeAgent; decision: WakeDecision; noRoomText?: string }> = [];
  let wakes = 0;
  for (const t of targets) {
    const agent = fresh.find(a => a.id === t.id);
    if (!agent) continue;
    // A target whose twin is live would not be started, so it is refused with the truth rather than called offline-and-wakeable.
    const twin = await deps.liveTwin!(agent).catch(() => null);
    if (twin) {
      out.push({ agent, decision: { action: 'skip', code: 'twin-live', tellLiam: false }, noRoomText: describeTwinLive(agent.name, twin.channelName) });
      continue;
    }
    const projectOk = agent.placement === 'flexible' ? await serverHasProject(agent) : true;
    const decision = decideWake({ agent, senderKind: sender.type === 'user' ? 'person' : 'agent', senderId: sender.id, now, ledger, health: h, laptopReady, serverHasProject: projectOk, wakesThisMessage: wakes });
    if (decision.action === 'wake') wakes++;
    out.push({ agent, decision, ...(decision.action === 'skip' && decision.code === 'no-room' ? { noRoomText: describeNoRoom(agent, h, laptopReady, projectOk) } : {}) });
  }
  return out;
}

// Shared with the automatic restore (lib/agent-drops-runtime.ts): the same memory check, project check and start call as a mention wake.
export { health as machinesHealth, serverHasProject as serverSeesProject, start as startAgentOn };
