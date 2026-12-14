// The browser side of "Set goal" (task 770e0a1d). One call: POST /api/roster/goal (Riley's roster.goal, signed-in session only).
// Claude Code's /goal can only be typed by a person, so DevFlow types it for a person's click and never for an agent.
export type GoalOp = 'set' | 'clear' | 'show';

export interface GoalAnswer {
  ok: boolean;
  op?: GoalOp;
  agent?: string;
  active?: boolean;
  condition?: string | null;
  readback?: string | null;
  refused?: string | null;
  warning?: string | null;
  error?: string;
}

export interface GoalResult { status: number; data: GoalAnswer; reachable: boolean }

export const MAX_GOAL_CHARS = 1000;

/** The same checks the server makes, so a bad goal is explained before anything is sent. Returns plain words, or null when fine. */
export function goalProblem(text: string): string | null {
  const t = text.trim();
  if (!t) return 'Write the goal first.';
  if (t.length > MAX_GOAL_CHARS) return `Keep the goal under ${MAX_GOAL_CHARS} characters.`;
  if (/[\r\n]/.test(t)) return 'A goal is one line. Remove the line breaks.';
  if (/^(clear|stop|off|reset|none|cancel)$/i.test(t)) return 'That would clear the goal. Use Clear goal instead.';
  if (t.endsWith(';')) return 'Remove the semicolon at the end.';
  return null;
}

export async function callGoal(body: { channelId: string; agentName: string; op: GoalOp; condition?: string }): Promise<GoalResult> {
  try {
    const res = await fetch('/api/roster/goal', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const isJson = (res.headers.get('content-type') || '').includes('json');
    const data = isJson ? ((await res.json().catch(() => ({}))) as GoalAnswer) : ({ ok: false } as GoalAnswer);
    return { status: res.status, data, reachable: isJson };
  } catch {
    return { status: 0, data: { ok: false }, reachable: false };
  }
}

/** Plain words for whatever came back. */
export function goalMessage(op: GoalOp, r: GoalResult): { ok: boolean; text: string } {
  if (!r.reachable) {
    return { ok: false, text: r.status === 404 ? 'Goals are not switched on in this DevFlow yet.' : 'Could not reach DevFlow. Check the connection and try again.' };
  }
  const d = r.data;
  if (r.status === 401) return { ok: false, text: 'Sign in to DevFlow first. Only a signed-in person can set a goal.' };
  if (r.status === 403) return { ok: false, text: 'Only a signed-in person can set a goal, and an agent cannot set its own.' };
  if (r.status === 404) return { ok: false, text: d.error || 'That agent or channel was not found.' };
  if (r.status === 400) return { ok: false, text: d.error || 'That goal was not accepted.' };
  if (r.status === 409) return { ok: false, text: `${d.error || d.refused || 'The agent could not take it right now.'} Nothing was typed.` };
  if (!d.ok) return { ok: false, text: d.error || d.refused || 'The goal was not set.' };
  const warn = d.warning ? ` ${d.warning}` : '';
  if (op === 'clear') return { ok: true, text: (d.readback || 'Goal cleared.') + warn };
  if (op === 'show') return { ok: true, text: d.active && d.condition ? `Active goal: ${d.condition}` : 'No goal is set.' };
  return { ok: true, text: (d.readback || 'Goal set.') + warn };
}

// What the agent row shows: the last goal this browser saw for each agent. Kept in memory and in localStorage so a reload keeps it.
export interface KnownGoal { condition: string; at: number }
const KEY = 'devflow-agent-goals';
const EVENT = 'devflow:agent-goals';
const keyOf = (channelId: string, agentName: string) => `${channelId}:${agentName}`;

export function readKnownGoals(): Record<string, KnownGoal> {
  try { return JSON.parse(localStorage.getItem(KEY) || '{}') as Record<string, KnownGoal>; } catch { return {}; }
}

export function rememberGoal(channelId: string, agentName: string, condition: string | null): void {
  const all = readKnownGoals();
  if (condition) all[keyOf(channelId, agentName)] = { condition: condition.slice(0, 400), at: Date.now() };
  else delete all[keyOf(channelId, agentName)];
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* shown for this page load only */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(EVENT));
}

export const knownGoalFor = (all: Record<string, KnownGoal>, channelId: string, agentName: string): KnownGoal | null => all[keyOf(channelId, agentName)] ?? null;
export const GOALS_CHANGED_EVENT = EVENT;

/** True when this DevFlow has the goal route. A missing route answers with an HTML page, a present one answers JSON (here a 400 for the empty name). */
let probe: Promise<boolean> | null = null;
export function goalApiReady(): Promise<boolean> {
  probe ??= callGoal({ channelId: '', agentName: '', op: 'show' }).then(r => r.reachable);
  return probe;
}
