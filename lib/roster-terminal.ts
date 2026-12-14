import type { AgentRosterEntry } from "@/lib/types";

/** Whether a roster card shows "Open terminal": the agent has a terminal session of ours, or the session manager holds it and it is running (the manager's own terminal; roster_open_terminal attaches to it). */
export function canOpenTerminal(agent: Pick<AgentRosterEntry, "runtime" | "status" | "tmuxSessionName"> | null | undefined): boolean {
  if (!agent) return false;
  return !!agent.tmuxSessionName || (agent.runtime === "manager" && agent.status === "running");
}
