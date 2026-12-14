/** Read-only CU ownership evidence. Never calls lifecycle list/get (which clean zombies). */
import { promises as fs } from 'fs';
import { DataPaths } from '@/lib/data-paths';
import { agentdCall } from '@/lib/agentd-client';
import { defaultHost } from '@/lib/host-executor';
import type { AgentApiRequest, AgentAuthContext, ComputerUseSessionsData } from '@/lib/types';

const IDLE_MS = 30 * 60 * 1000;
const LIMIT = 10;
const MAX_JSON_CHARS = 18000; // voice_tools.capped must never cut this JSON mid-record.
const short = (value: unknown, limit = 160): string | null => typeof value === 'string' ? value.slice(0, limit) : null;
interface NativeSeat {
  seat_id?: string; agent?: string; host?: string; state?: string; job?: unknown; service?: unknown;
  bridge?: { joined?: boolean; participant_id?: string; channel_id?: string; channel_name?: string };
}
interface Owner {
  participant_id: string; seat_id: string; agent: string; channel_id: string;
  channel: string | null; agent_machine: string | null;
}

export async function computerUseStatus(_body: AgentApiRequest, _auth: AgentAuthContext): Promise<unknown> {
  let data: ComputerUseSessionsData;
  try {
    // Missing store: no recorded sessions. Permission, parse and shape errors are
    // lookup failures, never a claim that nobody is using the computer.
    try { data = JSON.parse(await fs.readFile(DataPaths.computerUseSessions, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      data = { sessions: [], tasks: [], bridgeStatus: null };
    }
    if (!Array.isArray(data.sessions) || !Array.isArray(data.tasks)
      || !data.sessions.every(s => s && typeof s.id === 'string' && typeof s.status === 'string'
        && (s.createdBy === undefined || typeof s.createdBy === 'string')
        && [s.createdAt, s.lastActionAt, s.mode, s.target].every(v => v === undefined || typeof v === 'string')
        && (s.actions === undefined || (Array.isArray(s.actions) && s.actions.every(a => a
          && typeof a.type === 'string' && typeof a.timestamp === 'string'))))
      || !data.tasks.every(t => t && typeof t.id === 'string' && typeof t.status === 'string'
        && (t.createdBy === undefined || typeof t.createdBy === 'string')
        && [t.startedAt, t.sessionId].every(v => v === undefined || typeof v === 'string'))) throw new Error('invalid session store');
  } catch {
    return { success: false, state: 'unknown', code: 'COMPUTER_USE_STATUS_UNAVAILABLE',
      error: 'Computer-use session records could not be read.' };
  }
  const open = data.sessions.filter(s => s.status === 'active');
  const running = data.tasks.filter(t => t.status === 'running');
  // seat.list is the existing authoritative, read-only native interface. It
  // returns records only; no transcript/history, session cleanup or lifecycle work.
  const owners: Owner[] = [];
  const unavailable: string[] = [];
  if (open.length || running.length) {
    const hosts: Array<string | null> = [...new Set([null, defaultHost()])];
    const replies = await Promise.all(hosts.map(async host => {
      try { return await agentdCall<{ seats?: NativeSeat[] }>('seat.list', {}, { host, timeoutMs: 3000 }); }
      catch { return { ok: false } as const; }
    }));
    replies.forEach((reply, i) => {
      if (reply.ok && 'result' in reply && Array.isArray(reply.result?.seats)) {
        for (const seat of reply.result.seats) {
          const b = seat?.bridge;
          if (!seat || seat.state === 'ended' || seat.job || seat.service || b?.joined !== true
            || typeof b.participant_id !== 'string' || typeof b.channel_id !== 'string'
            || typeof seat.seat_id !== 'string' || typeof seat.agent !== 'string') continue;
          owners.push({ participant_id: b.participant_id, seat_id: seat.seat_id, agent: seat.agent,
            channel_id: b.channel_id, channel: b.channel_name || null, agent_machine: seat.host || hosts[i] });
        }
      } else unavailable.push(hosts[i] || 'local');
    });
  }
  const ownerFor = (creator: string) => {
    // createdBy is usually a token display label. Only an exact participant ID
    // uniquely linked to a joined native bridge identifies an agent and channel.
    const matches = [...new Map(owners.filter(o => o.participant_id === creator)
      .map(o => [JSON.stringify([o.seat_id, o.agent_machine]), o])).values()];
    if (matches.length !== 1) return null;
    const o = matches[0];
    return { agent: short(o.agent), channel: short(o.channel), channel_id: short(o.channel_id),
      seat_id: short(o.seat_id), agent_machine: short(o.agent_machine), source: 'native joined seat bridge' };
  };
  const now = Date.now();
  const sessions = open.slice(0, LIMIT).map(s => {
    const owner = ownerFor(s.createdBy);
    const last = (s.actions || []).reduce<{ type: string; timestamp: string } | null>((prev, a) =>
      !prev || Date.parse(a.timestamp) > Date.parse(prev.timestamp) ? { type: a.type, timestamp: a.timestamp } : prev, null);
    const at = s.lastActionAt || last?.timestamp || s.createdAt;
    const age = now - Date.parse(at);
    return { session_id: short(s.id), state: !Number.isFinite(age) || age < 0 ? 'unknown' : age >= IDLE_MS ? 'stale' : 'active_record',
      mode: short(s.mode || 'desktop'), target: short(s.target), machine: null, agent_machine: owner?.agent_machine || null,
      owner, creator_label: short(s.createdBy), created_at: short(s.createdAt, 40), last_activity_at: short(at, 40),
      control: 'unknown', activity: last ? { type: short(last.type, 80), timestamp: short(last.timestamp, 40) } : null,
      actions_count: (s.actions || []).length };
  });
  const result = { success: true, source: 'computer-use session records and native seat bridges',
    state: open.length || running.length ? 'sessions_recorded' : 'none', exclusive_control: 'unknown',
    note: 'Open records and recorded actions do not prove current exclusive control. A creator label alone does not identify an agent or channel. machine is the target computer (unknown); agent_machine is where the linked agent runs.',
    sessions, open_sessions: open.length, truncated: open.length > LIMIT,
    tasks: running.slice(0, LIMIT).map(t => ({ task_id: short(t.id), session_id: short(t.sessionId),
      state: t.status, creator_label: short(t.createdBy), started_at: short(t.startedAt, 40), owner: ownerFor(t.createdBy) })),
    running_tasks: running.length, truncated_tasks: running.length > LIMIT,
    ownership_lookup: unavailable.length ? 'partial' : 'complete', unavailable_managers: unavailable.map(h => short(h)) };
  while (JSON.stringify(result).length > MAX_JSON_CHARS && (result.tasks.length || result.sessions.length)) {
    if (result.tasks.length) { result.tasks.pop(); result.truncated_tasks = true; }
    else { result.sessions.pop(); result.truncated = true; }
  }
  return result;
}
