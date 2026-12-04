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

export type NativeRuntime = 'claude' | 'codex' | 'antigravity';
export const ANTIGRAVITY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The runtime a seat runs on, in the words the record uses. A seat with no agent type runs Claude. */
export function nativeRuntimeOf(agent: Pick<AgentRosterEntry, 'agentType'>): NativeRuntime {
  return agent.agentType === 'antigravity' ? 'antigravity' : agent.agentType === 'codex' ? 'codex' : 'claude';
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
  const label = runtime === 'antigravity' ? 'Antigravity' : runtime === 'codex' ? 'Codex' : 'Claude';
  const kept: string[] = [];
  for (const other of ['claude', 'codex', 'antigravity'] as const) {
    if (other === runtime) continue;
    const id = recordedConversation(agent, other)?.id ?? (other === 'claude' ? agent.lastClaudeSessionId : undefined);
    if (id) kept.push(`the ${other === 'antigravity' ? 'Antigravity' : other === 'codex' ? 'Codex' : 'Claude'} one ${id.slice(0, 8)}`);
  }
  return `no ${label} conversation is recorded${kept.length ? `, ${kept.join(' and ')} ${kept.length > 1 ? 'are' : 'is'} kept` : ''}`;
}

export interface ConversationCheck { exists?: boolean; held_by?: { agent?: string; seat_id?: string } }

/**
 * The wake proof for an Antigravity seat: the conversation exists in agy's store on the machine that runs the seat (the manager's own answer, from the same
 * store its bound start reads), and no other agent's seat holds it. `ask` is the manager call `conversation.check`.
 */
export async function proveAntigravity(
  agent: Pick<AgentRosterEntry, 'name' | 'agentType' | 'nativeConversations' | 'lastClaudeSessionId'>,
  ask: (id: string) => Promise<{ ok: true; result?: ConversationCheck } | { ok: false; error?: string }>,
  authoritativeId?: string | null,
): Promise<{ ok: true; sessionId: string } | { ok: false; reason: string }> {
  const id = (authoritativeId || recordedConversation(agent, 'antigravity')?.id || '').toLowerCase();
  if (!id) return { ok: false, reason: noConversationReason(agent) };
  if (!ANTIGRAVITY_ID.test(id)) return { ok: false, reason: `the recorded Antigravity conversation id (${id.slice(0, 8)}) is not valid` };
  const r = await ask(id);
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
  return { ...(current ?? {}), [runtime]: { id, ...(host ? { host } : {}), source, recordedAt: at } };
}
