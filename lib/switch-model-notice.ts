/**
 * What the AgentChat model picker says after POST /api/agent/switch-model answers (task 251f434e). One sentence per outcome, in the words of the result the seat really gave: a
 * queued switch says it waits, a stopped agent says it will start on the model, an unconfirmed one says it has not confirmed. `null` means "applied": the caller says it is
 * switching and then confirms from the seat's own report.
 */
export function switchNotice(outcome: string | undefined, agentName: string, modelLabel: string, reason?: string): string | null {
  switch (outcome) {
    case 'queued': return reason || `${agentName} switches to ${modelLabel} when it is next idle`;
    case 'stored': return `${agentName} is stopped. It will start on ${modelLabel}.`;
    case 'unconfirmed': return reason || `${agentName} was saved on ${modelLabel}. It has not confirmed yet.`;
    default: return null;
  }
}
