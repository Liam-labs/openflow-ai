// Which agent types the session manager can run, with a plain reason for the others (task X6b, updated for fb3eeff8).
// The server decides (lib/seat-runtime-default.ts, app/api/collab/pty/_handlers/roster-ops.ts). This table is what screens say.
export interface ManagerSupport { onManager: boolean; reason: string }

const SUPPORTED = new Set(['claude', 'codex', 'grok', 'antigravity', 'deepseek']);
const NOT_YET: Record<string, string> = {};

export function managerSupport(agentType: string | undefined | null): ManagerSupport {
  const t = (agentType || '').toLowerCase();
  if (SUPPORTED.has(t)) return { onManager: true, reason: '' };
  return { onManager: false, reason: NOT_YET[t] ?? `${agentType || 'This agent type'} is not on the manager yet. It runs on the wrapper.` };
}

/** Short tag for a menu line. */
export const managerTag = (agentType: string | undefined | null): string => (managerSupport(agentType).onManager ? '' : 'not on the manager yet');
