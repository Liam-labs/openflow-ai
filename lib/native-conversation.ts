/**
 * B12b (20 Nov 2026): one native conversation per runtime for a seat, and the rules that keep a wake in exactly that conversation.
 *
 * A seat's `lastClaudeSessionId` names a Claude conversation. A seat that runs on Antigravity has its own conversation in agy's store, and a seat that moved
 * between runtimes has one of each. `nativeConversations` records them side by side, so a change of runtime picks the conversation recorded for the new runtime,
 * never reads the other runtime's id and never deletes it.
 *
 * The hard rule: a seat bound to an Antigravity conversation is started only into that conversation. When it is missing, the start and the wake stay refused
 * and say so. Nothing here, and no path that uses it, starts a fresh conversation for such a seat.
 */
import type { AgentRosterEntry, NativeConversation } from '@/lib/types';

export type NativeRuntime = 'claude' | 'codex' | 'grok' | 'antigravity';
const RUNTIME_LABEL: Record<NativeRuntime, string> = { claude: 'Claude', codex: 'Codex', grok: 'Grok', antigravity: 'Antigravity' };
export const ANTIGRAVITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The runtime a seat runs on, in the words the record uses. A seat with no agent type runs Claude, and so does a local or DeepSeek model in Claude Code. */
export function nativeRuntimeOf(agent: Pick<AgentRosterEntry, 'agentType'>): NativeRuntime {
  const type = agent.agentType;
  return type === 'antigravity' || type === 'codex' || type === 'grok' ? type : 'claude';
}

/** The conversation recorded for one runtime, or null. Only that runtime's own record counts. */
export function recordedConversation(agent: Pick<AgentRosterEntry, 'nativeConversations'>, runtime: NativeRuntime): NativeConversation | null {
  const c = agent.nativeConversations?.[runtime];
  return c && typeof c.id === 'string' && c.id ? c : null;
}

/** Has this seat ever been bound to an Antigravity conversation? Then it never starts a fresh one. */
export const isBoundToAntigravity = (agent: Pick<AgentRosterEntry, 'nativeConversations'>): boolean => recordedConversation(agent, 'antigravity') !== null;

/** The start parameter for the manager: the bound conversation for an Antigravity seat, nothing for any other runtime. */
export function bindingForStart(agent: Pick<AgentRosterEntry, 'agentType' | 'nativeConversations'>): string | undefined {
  if (nativeRuntimeOf(agent) !== 'antigravity') return undefined;
  return recordedConversation(agent, 'antigravity')?.id;
}

/** Why a wake or a start stops when the roster runtime has no conversation recorded. Names the other runtimes' kept conversations so nobody thinks they were lost. */
export function noConversationReason(agent: Pick<AgentRosterEntry, 'agentType' | 'nativeConversations' | 'lastClaudeSessionId'>): string {
  const runtime = nativeRuntimeOf(agent);
  const label = RUNTIME_LABEL[runtime];
  const kept: string[] = [];
  for (const other of ['claude', 'codex', 'grok', 'antigravity'] as const) {
    if (other === runtime) continue;
    const id = recordedConversation(agent, other)?.id ?? (other === 'claude' ? agent.lastClaudeSessionId : undefined);
    if (id) kept.push(`the ${RUNTIME_LABEL[other]} one ${id.slice(0, 8)}`);
  }
  return `no ${label} conversation is recorded${kept.length ? `, ${kept.join(' and ')} ${kept.length > 1 ? 'are' : 'is'} kept` : ''}`;
}

/** A Claude conversation id is a random (version 4) UUID. A Codex or Grok one is a version 7. */
export const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The runtime a SLEEPING seat last ran on, or null when its records do not say (then the roster's own runtime stands). SG-1-PSS7M-0626.
 * Going to sleep stamps an Antigravity record with the sleep time and leaves any other runtime's id in `lastClaudeSessionId`, so this does not depend on
 * `agentType`, which a person can change while the seat sleeps. An Antigravity record older than the sleep therefore means the seat slept on another runtime,
 * even when that runtime's own record is missing or old (Vala in SEO Engine, 7 Dec 2026). One written during the sleep was put there by hand and proves nothing.
 */
export function sleptOn(agent: Pick<AgentRosterEntry, 'hibernatedAt' | 'nativeConversations' | 'lastClaudeSessionId'>): NativeRuntime | null {
  if (!agent.hibernatedAt) return null;
  const agy = recordedConversation(agent, 'antigravity');
  if (agy?.recordedAt === agent.hibernatedAt) return 'antigravity';
  if (agy && !(agy.recordedAt && agy.recordedAt < agent.hibernatedAt)) return null;
  const last = agent.lastClaudeSessionId?.toLowerCase();
  if (!last) return null;
  for (const runtime of ['codex', 'grok', 'claude'] as const) {
    const id = recordedConversation(agent, runtime)?.id.toLowerCase();
    if (id && last.endsWith(id)) return runtime === 'claude' && ANTIGRAVITY_ID.test(id) && !CLAUDE_ID.test(id) ? null : runtime;   // until Dec 2026 a Grok id was filed as Claude's
  }
  return agy && CLAUDE_ID.test(last) ? 'claude' : null;
}

/**
 * The runtime change to defer until a sleeping or stopped manager seat runs again, or null. The seat's work is in the conversation it last ran, so the start opens
 * that one and the live switch carries it across. A stopped seat counts too: 14 agents that a PC restart had marked as stopped were moved to another runtime on
 * 29 Dec 2026, and each would have started in an old or empty conversation (SG-1-PSS7M-1304). An older conversation in the new runtime is no reason to skip this: the seat would wake into old work, or into a
 * transcript that no longer exists (Signal Jack, 12 Dec 2026). Going back to the runtime it slept on needs no switch.
 */
export function sleepingRuntimeChangeToDefer(
  agent: Pick<AgentRosterEntry, 'status' | 'runtime' | 'agentType' | 'model' | 'nativeConversations' | 'lastClaudeSessionId' | 'hibernatedAt'>,
  previousAgentType: string | undefined,
  previousModel: string | undefined,
): { agentType: string; model?: string } | null {
  if (!['hibernating', 'stopped', 'crashed'].includes(agent.status) || agent.runtime !== 'manager') return null;
  const from = nativeRuntimeOf({ agentType: previousAgentType as AgentRosterEntry['agentType'] });
  const to = nativeRuntimeOf(agent);
  // The sleep mark speaks only for a seat that sleeps now: one that was started by hand since then can still carry an old mark.
  if (from === to || (agent.status === 'hibernating' && sleptOn(agent) === to)) return null;
  // A Grok seat that went to sleep before Grok had its own record holds its id only here (Ronon in SG-5, 28 Dec 2026, SG-1-PSS7M-1241).
  if (!recordedConversation(agent, from) && !((from === 'claude' || from === 'grok') && agent.lastClaudeSessionId)) return null;
  return { agentType: agent.agentType || 'claude', ...(agent.model && agent.model !== previousModel ? { model: agent.model } : {}) };
}

/** Files the conversation a seat now runs under the runtime that runs it. An Antigravity id never goes in the Claude field (B12b). */
export function recordRunningConversation(agent: AgentRosterEntry, id: string, source: string, at: string): void {
  const runtime = nativeRuntimeOf(agent);
  agent.nativeConversations = withRecordedConversation(agent.nativeConversations, runtime, id, agent.managerHost, source, at);
  if (runtime !== 'antigravity') agent.lastClaudeSessionId = id;
}

export interface ConversationCheck { exists?: boolean; held_by?: { agent?: string; seat_id?: string } }

const TRANSIENT_CHECK_ERROR = /did not answer agentd-call in time|command expired before execution/i;

/**
 * The wake proof for an Antigravity seat: the conversation exists in agy's store on the machine that runs the seat (the manager's own answer, from the same
 * store its bound start reads), and no other agent's seat holds it. `ask` is the manager call `conversation.check`.
 */
export async function proveAntigravity(
  agent: Pick<AgentRosterEntry, 'name' | 'agentType' | 'nativeConversations' | 'lastClaudeSessionId'>,
  ask: (id: string) => Promise<{ ok: true; result?: ConversationCheck } | { ok: false; error?: string }>,
  authoritativeId?: string | null,
  retryDelayMs = 2000,
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const id = (authoritativeId || recordedConversation(agent, 'antigravity')?.id || '').toLowerCase();
  if (!id) return { ok: false, reason: noConversationReason(agent) };
  if (!ANTIGRAVITY_ID.test(id)) return { ok: false, reason: `the recorded Antigravity conversation id (${id.slice(0, 8)}) is not valid` };
  let r = await ask(id);
  // SG-1-PSS7M-0786: conversation.check is read-only and idempotent; retry once on transient
  // hostd/agentd relay timeouts (e.g. WSL boot / seat recovery) before failing the wake.
  if (!r.ok && TRANSIENT_CHECK_ERROR.test(r.error ?? '')) {
    if (retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    r = await ask(id);
  }
  if (!r.ok) return { ok: false, reason: `the session manager could not check the Antigravity conversation: ${r.error || 'no answer'}` };
  if (r.result?.exists !== true) return { ok: false, reason: `the Antigravity conversation ${id.slice(0, 8)} is not in agy's store on the machine that runs the seat` };
  const holder = r.result.held_by?.agent;
  if (holder && holder.toLowerCase() !== agent.name.toLowerCase()) return { ok: false, reason: `the Antigravity conversation ${id.slice(0, 8)} is held by ${holder}'s seat` };
  return { ok: true, sessionId: id };
}

/** The roster record after a start: the conversation the manager ran, filed under the runtime that ran it. Other runtimes' records are left exactly as they were. */
export function withRecordedConversation(
  current: AgentRosterEntry['nativeConversations'],
  runtime: NativeRuntime,
  id: string,
  host: string | null | undefined,
  source: string,
  at: string,
): NonNullable<AgentRosterEntry['nativeConversations']> {
  if (runtime === 'claude' && ANTIGRAVITY_ID.test(id) && !CLAUDE_ID.test(id)) return { ...(current ?? {}) };   // another program's conversation: Claude Code could never open it
  return { ...(current ?? {}), [runtime]: { id, ...(host ? { host } : {}), source, recordedAt: at } };
}
