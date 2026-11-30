/**
 * Reads an overdue agent's tmux pane once on demand and classifies why it has not answered.
 * Separated from Next.js route exports because route files may export only HTTP handlers.
 */
import { tmuxRun } from '@/lib/host-executor';
import { classifySilentAgentPane, plainSession, type SilentReason } from '@/lib/silent-agents';

export async function captureSilentAgentReason(
  session: string,
  toolHint?: string,
  attachCmd?: string,
): Promise<SilentReason> {
  const safe = plainSession(session);
  if (!safe) return { code: 'unknown', reason: '', fix: '' };
  try {
    const { stdout } = await tmuxRun(['capture-pane', '-p', '-t', safe, '-S', '-40'], { timeout: 3_000 });
    return classifySilentAgentPane(stdout, toolHint, attachCmd);
  } catch {
    return { code: 'unknown', reason: '', fix: '' };
  }
}
