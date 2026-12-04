/**
 * The sprint driver, running (R40+ `22b8952e`). It listens to the board's own task events (no timer scans) and asks lib/sprint-driver.ts what to do.
 * Modes (.AppData/sprint-driver.json, default shadow): off = nothing; shadow = every decision is written to .AppData/sprint-driver/decisions.jsonl and nothing is
 * said or changed; on = it hands over a task a person or an agent explicitly assigned, tells the sign-off owner, tells the lead. The channels listed in the config are
 * driven, and so is every channel that has a team (see withTeamChannels). It never marks anything done.
 * It NEVER chooses or writes a task owner: no automatic assignment in any project, existing or created later. Unowned tasks are reported by
 * lib/unowned-task-watch.ts (Team Lead, else the channel's manager agent, else fallback owner); a human or an agent assigns. Explicit assignment, hand-over and manual ownership stay.
 * The one timer is a one-shot per phase for the "nothing moved for a working day" note, re-armed by every event of that phase.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'fs/promises';
import path from 'path';
import { appPath } from '@/lib/app-paths';
import { readJsonFile, writeJsonFile, withFileLock } from '@/lib/data-io';
import { DataPaths } from '@/lib/data-paths';
import { eventBus } from '@/lib/event-bus';
import {
  WORKING_DAY_MS, handOverKey, handOverText, hasCurrentHandOver, hasDoneWhen, isSignOffTask, nextPhaseAfterSignoff, notices, phaseReadyForSignoff, phaseStaleNote, shouldSay,
  type Member, type OwnerState,
} from '@/lib/sprint-driver';
import type { CollabChannelsData, CollabPhase, CollabSprint, CollabTask, CollabTasksData } from '@/lib/types';
import { sprintWorkFinished } from '@/lib/task-closure';
import { recordSprintNoticeDecision, type SprintNoticeDecision } from '@/lib/sprint-notice-decisions';
import { isChannelPaused } from '@/lib/channel-paused';
import { createSeenCounter, type SeenState } from '@/lib/sprint-driver-seen';
import { selectAskLeadTarget, type AskLeadChannel, type AskLeadTarget } from '@/lib/lead-target';
export type { AskLeadTarget };

export type DriverMode = 'off' | 'shadow' | 'on';
/** `mode` is the default for every watched channel. `modes` overrides it for one channel (a throwaway test channel can be `on` while the real channel stays `shadow`). */
export interface DriverConfig { mode: DriverMode; channels: string[]; modes?: Record<string, DriverMode> }
export const modeOf = (cfg: DriverConfig, channelId: string): DriverMode => cfg.modes?.[channelId] ?? cfg.mode;
export const DEFAULT_CONFIG: DriverConfig = { mode: 'shadow', channels: [] };   // no project is named here: a channel with a team joins by withTeamChannels, a new channel the moment it has one

/** Whether the sprint driver watches this channel at all (listed, and not `off`). Drive mode's default at sprint activation (S1) is limited to these channels. */
export async function driverWatches(channelId: string): Promise<boolean> {
  try {
    const cfg = await realDeps().config();
    return cfg.channels.includes(channelId) && modeOf(cfg, channelId) !== 'off';
  } catch { return false; }
}

/**
 * A channel has a team when its roster holds at least one agent and the lead is one of them.
 * The channel's own `teamLeadId` is a participant id; the roster entry that carries it is the lead.
 */
export function channelHasTeam(channel: { teamLeadId?: string; roster?: { agents?: Array<{ participantId?: string; id?: string }> } } | undefined): boolean {
  const agents = channel?.roster?.agents ?? [];
  if (agents.length === 0 || !channel?.teamLeadId) return false;
  return agents.some(a => a.participantId === channel.teamLeadId || a.id === channel.teamLeadId);
}

/**
 * The driver's config with every channel that has a team laid over it: a channel the file does not list is driven in mode `on` once it has a team, and a
 * channel created later is covered the moment its roster has one, with no list to edit. A listed channel keeps its own mode, and a channel the file sets to
 * `off` in `modes` stays off (the one way to opt a channel out). Pure: the caller passes the channels it just read.
 */
export function withTeamChannels(cfg: DriverConfig, channels: { channels?: Array<{ id: string; teamLeadId?: string; roster?: { agents?: Array<{ participantId?: string; id?: string }> } }> } | null): DriverConfig {
  const extra = (channels?.channels ?? []).filter(c => !cfg.channels.includes(c.id) && cfg.modes?.[c.id] !== 'off' && channelHasTeam(c)).map(c => c.id);
  if (extra.length === 0) return cfg;
  const modes: Record<string, DriverMode> = { ...(cfg.modes ?? {}) };
  for (const id of extra) modes[id] = modes[id] ?? 'on';
  return { ...cfg, channels: [...cfg.channels, ...extra], modes };
}

/** A paused channel (lib/channel-paused.ts) is `off` whatever else says: the driver, S1 and S4 leave it alone. Only the explicit flag counts. */
export function withPausedOff(cfg: DriverConfig, channels: { channels?: Array<{ id: string; settings?: { paused?: boolean } }> } | null): DriverConfig {
  const paused = (channels?.channels ?? []).filter(c => c.settings?.paused === true).map(c => c.id);
  if (paused.length === 0) return cfg;
  const modes: Record<string, DriverMode> = { ...(cfg.modes ?? {}) };
  for (const id of paused) modes[id] = 'off';
  return { ...cfg, modes };
}



/**
 * Channels without a valid Team Lead (P3, task 541eff15): covered in mode `on` with no list to edit,
 * unless paused or opted out (`modes[id] === 'off'`). Separate from `withTeamChannels` so empty-board (`channelHasTeam`) is preserved.
 */
export function withNoLeadChannels(cfg: DriverConfig, channels: { channels?: Array<AskLeadChannel & { id: string }> } | null): DriverConfig {
  const extra = (channels?.channels ?? [])
    .filter(c => !cfg.channels.includes(c.id) && cfg.modes?.[c.id] !== 'off' && c.settings?.paused !== true && !channelHasTeam(c))
    .map(c => c.id);
  if (extra.length === 0) return cfg;
  const modes: Record<string, DriverMode> = { ...(cfg.modes ?? {}) };
  for (const id of extra) modes[id] = modes[id] ?? 'on';
  return { ...cfg, channels: [...cfg.channels, ...extra], modes };
}

export { selectAskLeadTarget };

export function parseConfig(raw: unknown): DriverConfig {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const mode: DriverMode = r.mode === 'off' || r.mode === 'on' || r.mode === 'shadow' ? r.mode : DEFAULT_CONFIG.mode;
  const channels = Array.isArray(r.channels) ? r.channels.filter((c): c is string => typeof c === 'string' && c.length > 0) : DEFAULT_CONFIG.channels;
  const modes: Record<string, DriverMode> = {};
  if (r.modes && typeof r.modes === 'object' && !Array.isArray(r.modes)) {
    for (const [id, m] of Object.entries(r.modes as Record<string, unknown>)) if (id && (m === 'off' || m === 'on' || m === 'shadow')) modes[id] = m;
  }
  return Object.keys(modes).length ? { mode, channels, modes } : { mode, channels };
}

export interface Board { tasks: CollabTask[]; phases: CollabPhase[]; sprints: CollabSprint[] }
export interface DriverDeps {
  offerApprovedContinuation?(channelId: string, participantId: string, approval: CollabTask): Promise<boolean>;
  config(): Promise<DriverConfig>;
  board(): Promise<Board>;
  members(channelId: string): Promise<{ members: Member[]; ownerStates: Map<string, OwnerState> }>;
  say(input: { channelId: string; text: string; key: string; toParticipantId?: string; audience?: 'agent' | 'channel' }): Promise<void>;
  log(record: Record<string, unknown>): Promise<void>;
  recordNoticeDecision?(decision: SprintNoticeDecision): Promise<void>;
  now(): number;
  /** What the driver did with one task event in a watched channel (lib/sprint-driver-seen.ts). Optional: a test or a caller may leave it out. */
  seen?(channelId: string, outcome: string): void | Promise<void>;
  /** Target for a notice meant for "the lead": the Team Lead, the first running manager seat, or Riley Voice. */
  resolveAskLead?(channelId: string): Promise<AskLeadTarget>;
  /** A notice meant for the lead of a channel that has no Team Lead and no running manager seat: escalates to Riley when configured, or returns false to fall back to the channel. */
  escalateNotice?(input: { channelId: string; channelName: string; text: string; key: string }): Promise<boolean | void>;
  /** P4/b71d7420: wake sleeping owner when a hand-over is sent on explicit assignment. */
  wake?(channelId: string, ownerId: string): Promise<unknown>;
  /** b71d7420: record `handOverAt` + `handOverNotes` snapshot on the task without re-emitting an event. */
  markHandOver?(channelId: string, taskId: string, notesSnapshot: string): Promise<void>;
  /** SG-1-PSS7M-0216: schedule a one-shot follow-up check after a sprint finishes to ensure it was archived off the board. */
  scheduleCloseoutCheck?(channelId: string, sprintId: string): void;
}

/** How long a finished sprint may sit unarchived on the board before escalating once to its named owner (SG-1-PSS7M-0216). */
export const SPRINT_CLOSEOUT_FOLLOWUP_MS = 30 * 60 * 1000;

export interface TaskEvent { action: string; task: CollabTask; channelId?: string; assigned?: boolean }

function continuationTaskIds(approval: CollabTask): Set<string> {
  const saved = approval.continuationApproval;
  return approval.status === 'done' && saved && approval.completedAt === saved.completedAt
    ? new Set(Object.keys(saved.tasks)) : new Set();
}

export function createSprintDriver(deps: DriverDeps) {
  const said: Record<string, number> = {};
  const doneNow = new Set<string>();                         // tasks seen done: a task seen done again is the same done event until it is reopened
  const doneRuns = new Map<string, number>();                // task id -> how often it was reopened after done
  const lastEventAt = new Map<string, number>();            // phase id -> ms of its last task event
  const continuationOffers = new Map<string, Promise<boolean>>();

  async function offerContinuation(approval: CollabTask, board: Board): Promise<Set<string>> {
    const offered = new Set<string>();
    if (!deps.offerApprovedContinuation || !continuationTaskIds(approval).size) return offered;
    const saved = approval.continuationApproval!;
    const owners = new Set(board.tasks.flatMap(task => {
      const revision = saved.tasks[task.id];
      return revision && task.channelId === approval.channelId && task.status === 'in_progress'
        && revision.participantId === task.assigneeId && revision.assignedAt === task.assignedAt
        && revision.updatedAt === task.updatedAt ? [revision.participantId] : [];
    }));
    for (const owner of owners) {
      const key = JSON.stringify([approval.channelId, approval.id, saved.completedAt, owner]);
      let pending = continuationOffers.get(key);
      if (!pending) {
        pending = deps.offerApprovedContinuation(approval.channelId, owner, approval)
          .catch(error => {
            console.warn('[sprint-driver] approved continuation registration failed:', error);
            return false;
          });
        continuationOffers.set(key, pending);
      }
      if (await pending) offered.add(owner);
      else if (continuationOffers.get(key) === pending) continuationOffers.delete(key);
    }
    return offered;
  }

  async function recoverApprovedContinuations(): Promise<void> {
    const cfg = await deps.config();
    const board = await deps.board();
    for (const approval of board.tasks) {
      if (!continuationTaskIds(approval).size || !cfg.channels.includes(approval.channelId)
        || modeOf(cfg, approval.channelId) !== 'on') continue;
      await offerContinuation(approval, board);
    }
  }

  async function decide(kind: string, channelId: string, detail: Record<string, unknown>, act: () => Promise<void>, mode: DriverMode) {
    await deps.log({ ts: new Date(deps.now()).toISOString(), channelId, mode, kind, ...detail });
    if (mode === 'on') await act();
  }
  async function sayOnce(mode: DriverMode, channelId: string, key: string, text: string, toParticipantId?: string, kind = 'notice', onSend?: () => Promise<void>) {
    if (!shouldSay(said, key, deps.now())) return;
    said[key] = deps.now();
    // A notice for "the lead" in a channel with no Team Lead went to nobody (Thorne, 14 Nov): it goes to the first running manager seat, then to Riley.
    let to = toParticipantId; let viaRiley: string | null = null;
    if (!to && deps.resolveAskLead) {
      const t = await deps.resolveAskLead(channelId);
      if (t.kind === 'lead' || t.kind === 'manager') to = t.participantId;
      else if (t.kind === 'riley') viaRiley = t.channelName;
    }
    const send = async () => {
      if (viaRiley !== null && deps.escalateNotice) {
        const escalated = await deps.escalateNotice({ channelId, channelName: viaRiley, text, key });
        if (escalated !== false) return;
        // No lead, no running manager seat, and no Riley/escalation target configured: fall back to the channel.
        await deps.say({ channelId, text, key, audience: 'channel' });
        if (onSend) await onSend();
        return;
      }
      const internal = !!to || ['done_tester_no_test', 'no_done_when', 'ask_lead', 'phase_stale', 'sprint_finished', 'sprint_closeout_overdue'].includes(kind);
      await deps.say({ channelId, text, key, toParticipantId: to, ...(internal ? { audience: 'agent' as const } : {}) });
      if (onSend) await onSend();
    };
    const target = to ?? (viaRiley ? 'riley' : 'lead');
    if (mode !== 'off' && deps.recordNoticeDecision && (kind === 'done_tester' || kind === 'done_unblocked')) {
      await deps.recordNoticeDecision({ ts: new Date(deps.now()).toISOString(), channelId, mode, kind, key, to: target, text: text.slice(0, 300) });
      // A restart can occur after a decision but before its send. The canonical
      // notice sender can resume using the same key without creating a new post.
      if (mode === 'on') await send();
      return;
    }
    await decide(kind, channelId, { key, text: text.slice(0, 300), to: target }, send, mode);
  }
  async function onTaskEvent(event: TaskEvent): Promise<void> {
    const cfg = await deps.config();
    const channelId = event.channelId ?? event.task.channelId;
    if (modeOf(cfg, channelId) === 'off' || !cfg.channels.includes(channelId)) return;
    const task = event.task;
    const board = await deps.board();
    const saw = (outcome: string) => { void Promise.resolve(deps.seen?.(channelId, outcome)).catch(() => undefined); };
    const fresh = board.tasks.find(t => t.id === task.id) ?? task;
    const sprint = board.sprints.find(s => s.id === fresh.sprintId && s.channelId === channelId);
    if (sprint?.backlog) {
      saw('ignored: backlog');
      return;
    }
    const phase = board.phases.find(p => p.id === fresh.phaseId);
    if (task.phaseId) lastEventAt.set(task.phaseId, deps.now());
    const sprintActive = sprint?.status === 'active';
    const isExplicitAssign =
      event.action === 'assign'
      || (event.action === 'create' && !!fresh.assigneeId)
      || (event.action === 'update' && event.assigned === true && !!fresh.assigneeId);

    saw(event.action === 'complete' ? (fresh.status === 'done' ? 'complete' : `complete: task is ${fresh.status}`)
      : isExplicitAssign
        ? (sprintActive && fresh.status === 'todo' && fresh.assigneeId ? 'handover: assigned'
          : `ignored: ${!sprintActive ? 'not in an active sprint' : fresh.status !== 'todo' ? `task is ${fresh.status}` : 'no owner'}`)
        : event.action === 'create' || event.action === 'update'
          ? (sprintActive && fresh.status === 'todo' && !fresh.assigneeId
            ? 'unowned: left to the unowned-task watch (reported, never assigned)'
            : `ignored: ${!sprintActive ? 'not in an active sprint' : fresh.status !== 'todo' ? `task is ${fresh.status}` : 'already owned'}`)
          : `other action: ${event.action}`);

    // A task went to done: wake the owners it unblocks and the tester, once per done event (lib/done-wake.ts). A reopened task that is done again is a new event.
    if ((event.action === 'complete' || event.action === 'update') && fresh.status === 'done' && !doneNow.has(fresh.id)) {
      doneNow.add(fresh.id);
      const { doneWakes } = await import('@/lib/done-wake');
      const { members } = await deps.members(channelId);
      const linked = event.action === 'complete' && mode(cfg, channelId) === 'on' && board.tasks.includes(fresh)
        ? continuationTaskIds(fresh)
        : new Set<string>();
      const offered = linked.size ? await offerContinuation(fresh, board) : new Set<string>();
      for (const w of doneWakes(fresh, board, members, doneRuns.get(fresh.id) ?? 0)) {
        if (w.kind === 'unblocked' && w.to && offered.has(w.to) && linked.has(w.key.split(':')[1])) continue;
        await sayOnce(mode(cfg, channelId), channelId, w.key, w.text, w.to, `done_${w.kind}`, w.wake && w.to ? async () => { await deps.wake?.(channelId, w.to!); } : undefined);
      }
    } else if (fresh.status !== 'done' && doneNow.delete(fresh.id)) {
      doneRuns.set(fresh.id, (doneRuns.get(fresh.id) ?? 0) + 1);
    }

    if (event.action === 'complete' && fresh.status === 'done') {
      const channelTasks = board.tasks.filter(t => t.channelId === channelId);
      if (sprint && sprintWorkFinished(sprint, channelTasks)) {
        const target = deps.resolveAskLead ? await deps.resolveAskLead(channelId) : undefined;
        const to = target && (target.kind === 'lead' || target.kind === 'manager') ? target.participantId : undefined;
        const ownerName = to
          ? ((await deps.members(channelId)).members.find(m => m.id === to)?.name ?? (target?.kind === 'manager' ? target.name : undefined))
          : undefined;
        const m = mode(cfg, channelId);
        await sayOnce(
          m,
          channelId,
          `sprint-finished:${sprint.id}`,
          notices.sprintFinished(sprint.name, ownerName),
          to,
          'sprint_finished',
          async () => {
            if (to) await deps.wake?.(channelId, to);
            deps.scheduleCloseoutCheck?.(channelId, sprint.id);
          },
        );
      }
      if (phase) {
        const ready = phaseReadyForSignoff(phase, channelTasks);
        if (ready.ready) {
          // Evidence for a notice that could be wrong (14 Nov: one fired before the last build task closed): what the driver saw, per task, when it said "ready". Ids and states only.
          await deps.log({ ts: new Date(deps.now()).toISOString(), channelId, mode: mode(cfg, channelId), kind: 'phase_ready_facts', phase: phase.name, trigger: fresh.id,
            tasks: channelTasks.filter(t => t.phaseId === phase.id).map(t => ({ id: t.id.slice(0, 8), status: t.status, owned: !!t.assigneeId, signOff: isSignOffTask(t), updatedAt: t.updatedAt })) });
          for (const owner of ready.signOffOwners) {
            const name = (await deps.members(channelId)).members.find(m => m.id === owner)?.name ?? 'sign-off owner';
            await sayOnce(mode(cfg, channelId), channelId, `ready:${phase.id}:${owner}`, notices.ready(phase, name), owner, 'phase_ready');
          }
        }
      }
      const next = nextPhaseAfterSignoff(fresh, board.phases, channelTasks);
      if (next && phase) {
        await sayOnce(mode(cfg, channelId), channelId, `next-phase:${next.phase.id}`, notices.nextPhase(phase, next.phase), undefined, 'next_phase');
        // Its unowned tasks are reported (never assigned) by lib/unowned-task-watch.ts on the same event: Team Lead, else manager agent, else Riley.
      }
    } else if (isExplicitAssign && sprintActive && fresh.status === 'todo' && fresh.assigneeId) {
      // Immediate concrete hand-over on explicit assignment by a person or an agent (P29 b71d7420): beats phase order; wakes sleeping owner; stamps handOverAt.
      if (!hasDoneWhen(fresh)) { await sayOnce(mode(cfg, channelId), channelId, `no-done-when:${fresh.id}`, notices.noDoneWhen(fresh), undefined, 'no_done_when'); return; }
      const why = fresh.assignedBy ? 'it was assigned to you' : 'you were named owner at creation';
      const text = handOverText(fresh, sprint?.name, why);
      const hoKey = handOverKey(fresh);
      await sayOnce(mode(cfg, channelId), channelId, hoKey, text, fresh.assigneeId, 'handover', async () => {
        await deps.wake?.(channelId, fresh.assigneeId!);
        await deps.markHandOver?.(channelId, fresh.id, fresh.notes ?? '');
      });
    } else if ((event.action === 'create' || event.action === 'update' || event.action === 'assign') && modeOf(cfg, channelId) === 'on') {
      // A channel set to on says why an event did nothing, so a silent driver can be told apart from a driver that never saw the event.
      if (!fresh.assigneeId && sprintActive && fresh.status === 'todo') return;       // unowned: the unowned-task watch reports it; the driver never assigns
      const why = !sprintActive ? 'the task is not in an active sprint' : fresh.status !== 'todo' ? `the task is ${fresh.status}, not todo` : 'the task already has an owner';
      await deps.log({ ts: new Date(deps.now()).toISOString(), channelId, mode: modeOf(cfg, channelId), kind: 'event_ignored', taskId: fresh.id, reason: why });
    }
  }

  const mode = (cfg: DriverConfig, channelId: string) => modeOf(cfg, channelId);

  /** The one timer: the stale note for a phase, checked a working day after its last event. */
  async function checkStale(channelId: string, phaseId: string): Promise<void> {
    const cfg = await deps.config();
    if (modeOf(cfg, channelId) === 'off' || !cfg.channels.includes(channelId)) return;
    const board = await deps.board();
    const phase = board.phases.find(p => p.id === phaseId);
    if (!phase || board.sprints.some(s => s.id === phase.sprintId && s.backlog)) return;
    const { ownerStates } = await deps.members(channelId);
    const note = phaseStaleNote(phase, board.tasks.filter(t => t.channelId === channelId), lastEventAt.get(phaseId) ?? NaN, deps.now(), ownerStates);
    if (note) await sayOnce(modeOf(cfg, channelId), channelId, `stale:${phaseId}:${Math.floor(deps.now() / WORKING_DAY_MS)}`, note, undefined, 'phase_stale');
  }

  /** SG-1-PSS7M-0216: if a finished sprint is still sitting unarchived on the board after the follow-up interval, escalate once to its named owner (or Riley). */
  async function checkCloseout(channelId: string, sprintId: string): Promise<void> {
    const cfg = await deps.config();
    const m = modeOf(cfg, channelId);
    if (m === 'off' || !cfg.channels.includes(channelId)) return;
    const board = await deps.board();
    const sprint = board.sprints.find(s => s.id === sprintId && s.channelId === channelId);
    if (!sprint || sprint.backlog || sprint.status !== 'completed') return;
    const target = deps.resolveAskLead ? await deps.resolveAskLead(channelId) : undefined;
    const to = target && (target.kind === 'lead' || target.kind === 'manager') ? target.participantId : undefined;
    const ownerName = to
      ? ((await deps.members(channelId)).members.find(m => m.id === to)?.name ?? (target?.kind === 'manager' ? target.name : undefined))
      : undefined;
    await sayOnce(
      m,
      channelId,
      `sprint-closeout-overdue:${sprint.id}`,
      notices.sprintCloseoutOverdue(sprint.name, ownerName),
      to,
      'sprint_closeout_overdue',
      to ? async () => { await deps.wake?.(channelId, to); } : undefined,
    );
  }

  return { onTaskEvent, checkStale, checkCloseout, lastEventAt, recoverApprovedContinuations };
}

// ── wiring ────────────────────────────────────────────────────────────────────

let registered = false;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const closeoutTimers = new Map<string, ReturnType<typeof setTimeout>>();

const seenPath = () => appPath('.AppData', 'sprint-driver', 'seen.json');
let seenCounter: ReturnType<typeof createSeenCounter> | null = null;
function realSeen() {
  return seenCounter ??= createSeenCounter({
    read: async () => { try { return JSON.parse(await readFile(seenPath(), 'utf8')) as SeenState; } catch { return null; } },
    write: async state => { await mkdir(path.dirname(seenPath()), { recursive: true }); const tmp = `${seenPath()}.tmp`; await writeFile(tmp, JSON.stringify(state, null, 1) + '\n'); await rename(tmp, seenPath()); },
    now: () => Date.now(),
    timer: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
  });
}

/**
 * A task handed to a sleeping owner wakes it, once (P4 3b157f11): a message from DevFlow's own system sender never wakes an agent (lib/wake-on-mention.ts skips it), so
 * the hand-over does it itself with the ordinary wake. Awake owners and owners in other states are left alone.
 */
export async function markTaskHandOver(channelId: string, taskId: string, notesSnapshot: string, receipt?: { key: string; at: string }): Promise<void> {
  await withFileLock(DataPaths.collabTasks, async () => {
    const data = await readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], lastUpdated: '' });
    const task = data.tasks.find(row => row.id === taskId && row.channelId === channelId);
    if (!task || (receipt && (task.status !== 'todo' || handOverKey(task) !== receipt.key || hasCurrentHandOver(task)))) return;
    task.handOverAt = receipt?.at ?? new Date().toISOString();
    task.handOverNotes = notesSnapshot;
    await writeJsonFile(DataPaths.collabTasks, data);
  });
}

export async function wakeOwnerOnHandOver(channelId: string, ownerParticipantId: string, deps: { channels?: () => Promise<CollabChannelsData>; wake?: (channelId: string, agentId: string) => Promise<unknown>; start?: (channelId: string, agentId: string) => Promise<unknown>; log?: (m: string) => void } = {}): Promise<boolean> {
  try {
    const data = await (deps.channels ?? (() => readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' })))();
    const channel = data.channels.find(c => c.id === channelId);
    if (isChannelPaused(channel)) return false;
    const agent = channel?.roster?.agents.find(a => a.participantId === ownerParticipantId);
    if (!agent) return false;
    const log = deps.log ?? ((m: string) => console.log(m));
    if (agent.status === 'stopped' || agent.status === 'crashed') {
      // An owner that is stopped (by a person, or crashed) is started before it is handed work: the channel is not paused (the driver never reaches a paused channel), so
      // nothing but the explicit flag keeps an owner down. It comes back into the same conversation.
      await (deps.start ?? (async (c: string, a: string) => {
        const { selfOrigin } = await import('@/lib/self-origin'); const { getDevFlowApiToken } = await import('@/lib/api-auth');
        const res = await fetch(`${selfOrigin()}/api/agent`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getDevFlowApiToken()}` }, body: JSON.stringify({ action: 'roster.spawn', channelId: c, agentId: a }) });
        if (!res.ok) throw new Error(`could not start ${agent.name}: ${res.status}`);
      }))(channelId, agent.id);
      log(`[sprint-driver] started stopped owner ${agent.name} in ${channelId} for a hand-over`);
      return true;
    }
    if (agent.status !== 'hibernating') return false;
    await (deps.wake ?? (async (c: string, a: string) => (await import('@/lib/hibernation-runtime')).wake(c, a)))(channelId, agent.id);
    log(`[sprint-driver] woke sleeping owner ${agent.name} in ${channelId} for a hand-over`);
    return true;
  } catch (err) {
    console.warn('[sprint-driver] could not wake the owner for a hand-over:', err instanceof Error ? err.message : err);
    return false;
  }
}

export function realDeps(): DriverDeps {
  const decisionsPath = appPath('.AppData', 'sprint-driver', 'decisions.jsonl');
  return {
    config: async () => {
      const channels = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
      const pausedOff = withPausedOff(parseConfig(await readJsonFile<unknown>(appPath('.AppData', 'sprint-driver.json'), {})), channels);
      return withNoLeadChannels(withTeamChannels(pausedOff, channels), channels);
    },
    board: async () => {
      const d = await readJsonFile<CollabTasksData>(DataPaths.collabTasks, { tasks: [], lastUpdated: '' });
      return { tasks: d.tasks ?? [], phases: d.phases ?? [], sprints: d.sprints ?? [] };
    },
    members: async channelId => {
      const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
      const channel = data.channels.find(c => c.id === channelId);
      const agents = channel?.roster?.agents ?? [];
      const roles = await readJsonFile<Array<{ id: string; slug?: string }> | { roles?: Array<{ id: string; slug?: string }> }>(appPath('data', 'roles', 'roles.json'), []);
      const slugOf = new Map((Array.isArray(roles) ? roles : roles.roles ?? []).map(r => [r.id, r.slug] as [string, string | undefined]));
      const members: Member[] = []; const ownerStates = new Map<string, OwnerState>();
      for (const a of agents) {
        if (!a.participantId) continue;
        members.push({ id: a.participantId, name: a.name, roleSlug: a.roleId ? slugOf.get(a.roleId) : undefined, asleep: a.status === 'hibernating' });
        ownerStates.set(a.participantId, { name: a.name, state: a.status === 'running' ? ((channel?.participants.find(p => p.id === a.participantId)?.activityStatus) ?? 'running') : a.status });
      }
      return { members, ownerStates };
    },
    say: async input => { const { postTeamNotice } = await import('@/lib/team-notice'); await postTeamNotice(input); },
    offerApprovedContinuation: async (channelId, participantId, approval) => {
      const { managerTargetFor } = await import('@/lib/task-assigned-notify');
      const { agentdCall } = await import('@/lib/agentd-client');
      const channels = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
      const target = managerTargetFor(channels, channelId, participantId);
      if (!target) return false;
      const result = await agentdCall<{ action_id?: string; state?: string }>('seat.task_continuation', {
        seat_id: target.seatId, channel_id: channelId, participant_id: participantId,
        approval_id: approval.id, completed_at: approval.completedAt,
      }, { host: target.host });
      return result.ok && Boolean(result.result?.action_id) && result.result?.state !== 'failed';
    },
    resolveAskLead: async channelId => {
      const data = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
      return selectAskLeadTarget(data.channels.find(c => c.id === channelId));
    },
    wake: (channelId, ownerId) => wakeOwnerOnHandOver(channelId, ownerId),
    escalateNotice: async ({ channelId, channelName, text, key }) => {
      const { escalateToRiley, skipHealthAlertsForChannel } = await import('@/lib/escalation');
      const chans = await readJsonFile<CollabChannelsData>(DataPaths.collabChannels, { channels: [], lastUpdated: '' });
      const ch = chans.channels.find(c => c.id === channelId) ?? (channelName ? { name: channelName } : null);
      if (skipHealthAlertsForChannel(ch)) return true;
      if ((process.env.DEVFLOW_LEAD_ESCALATION ?? '').trim().toLowerCase() === 'channel') return false;
      console.warn('[sprint-driver] No Team Lead or running manager seat for channel; escalating notice to Riley', { channelId, channelName, key });
      const res = await escalateToRiley({ kind: 'driver-notice', channelId, channelName, subject: 'a sprint driver notice for a channel with no Team Lead', event: text.slice(0, 300), key: `driver-notice:${key}` });
      return res.to !== 'none';
    },
    markHandOver: markTaskHandOver,
    recordNoticeDecision: decision => recordSprintNoticeDecision(decisionsPath, decision),
    log: async record => { await mkdir(path.dirname(decisionsPath), { recursive: true }); await appendFile(decisionsPath, JSON.stringify(record) + '\n'); },
    now: () => Date.now(),
    seen: (channelId, outcome) => realSeen().record(channelId, outcome),
  };
}

/** Idempotent. Listens to the board's own task events. */
export function registerSprintDriver(deps: DriverDeps = realDeps()): void {
  if (registered) return;
  registered = true;
  let driver!: ReturnType<typeof createSprintDriver>;
  const wiredDeps: DriverDeps = {
    ...deps,
    scheduleCloseoutCheck: deps.scheduleCloseoutCheck ?? ((channelId, sprintId) => {
      const old = closeoutTimers.get(sprintId);
      if (old) clearTimeout(old);
      const t = setTimeout(() => {
        closeoutTimers.delete(sprintId);
        void driver.checkCloseout(channelId, sprintId).catch(err =>
          console.error('[sprint-driver] closeout follow-up failed:', err instanceof Error ? err.message : err));
      }, SPRINT_CLOSEOUT_FOLLOWUP_MS);
      t.unref?.();
      closeoutTimers.set(sprintId, t);
    }),
  };
  driver = createSprintDriver(wiredDeps);
  void driver.recoverApprovedContinuations().catch(error =>
    console.error('[sprint-driver] approved continuation recovery failed:', error));
  console.log('[sprint-driver] registered (default mode comes from .AppData/sprint-driver.json; shadow when absent; it never assigns an owner)');
  eventBus.on('sse-event', (event: { type: string; data: unknown }) => {
    if (event.type !== 'collab:task') return;
    const data = event.data as TaskEvent | undefined;
    if (!data?.task?.id) return;
    void driver.onTaskEvent(data).catch(err => console.error('[sprint-driver] failed:', err instanceof Error ? err.message : err));
    const phaseId = data.task.phaseId; const channelId = data.channelId ?? data.task.channelId;
    if (phaseId && channelId) {
      const old = timers.get(phaseId); if (old) clearTimeout(old);
      const t = setTimeout(() => { timers.delete(phaseId); void driver.checkStale(channelId, phaseId).catch(() => undefined); }, WORKING_DAY_MS);
      t.unref?.(); timers.set(phaseId, t);
    }
  });
}
