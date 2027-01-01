import { agentdCall } from '@/lib/agentd-client';
import { defaultHost } from '@/lib/host-executor';
import { loadConfig } from '@/lib/config';
import { prepareLaptopLaunch } from '@/lib/laptop-view';
import { managerFieldsForView, RUNTIME_MISSING } from '@/lib/manager-spawn';
import type { AgentRosterEntry, CollabChannelsData } from '@/lib/types';

type Intent = 'check' | 'restart' | 'stop';
interface RestartResult {
  seat_id: string;
  session_ref: string;
  logical_session_id: string;
  outcome: 'ready' | 'restarted' | 'stopped';
  context: 'native' | 'portable';
  history?: Record<string, unknown>;
}

export async function restartFromJournal(
  agent: AgentRosterEntry,
  intent: Intent,
  channel?: Pick<CollabChannelsData['channels'][number], 'projectPath' | 'projectId'>,
  call = agentdCall<RestartResult>,
): Promise<{ ok: true; result: RestartResult } | { ok: false; reason: string; refused?: true }> {
  if (agent.runtime !== 'manager' || !agent.managerSeatId) {
    return { ok: false, reason: 'This agent has no managed recovery journal. Its session was left alone.' };
  }
  const host = agent.managerHost ?? (agent.runLocation === 'server' ? null : defaultHost());
  if (!host && agent.runLocation !== 'server') return { ok: false, reason: 'The seat’s manager host is unknown. Select its host before restarting.' };
  const request = { seat_id: agent.managerSeatId, intent };
  const options = { host, timeoutMs: 90_000 };
  let answer = await call('seat.restart', request, options);
  if (!answer.ok && answer.error?.includes('saved native launch descriptor is missing')
      && agent.runLocation === 'server' && defaultHost() && channel) {
    try {
      const workingDirectory = agent.effectiveWorkingDirectory || agent.workingDirectory;
      const projectPath = channel.projectPath?.trim() || (channel.projectId
        ? await loadConfig().then(config => config.projects.find(project => project.id === channel.projectId)?.path)
        : undefined);
      const view = await prepareLaptopLaunch({ workingDirectory, projectPath, agentName: agent.name });
      if (view.asAgentUser) return { ok: false, reason: 'This seat uses a separate agent user and needs its verified recovery path.' };
      const fields = managerFieldsForView(view, agent.agentType === 'codex' ? 'codex' : 'claude');
      answer = await call('seat.restart', { ...request, workspace: {
        cwd: fields.workDir, launch_wrapper: fields.launchWrapper,
        transcript_dir: fields.transcriptDir, inbox_dir: fields.inboxDir, project_path: view.projectPath || projectPath,
      } }, options);
    } catch (error) {
      return { ok: false, reason: `Could not prepare the seat’s existing workspace. ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (!answer.ok || !answer.result) {
    // `refused`: this runtime cannot start here at all, as opposed to a refusal that passes (a manager that is still starting, a folder that is not mounted yet).
    return { ok: false, reason: answer.error || 'The manager did not report a restart outcome.', ...(!answer.ok && RUNTIME_MISSING.test(answer.error ?? '') ? { refused: true as const } : {}) };
  }
  const expected = intent === 'check' ? 'ready' : intent === 'restart' ? 'restarted' : 'stopped';
  const result = answer.result;
  if (result.outcome !== expected || result.seat_id !== agent.managerSeatId || !result.session_ref || !result.logical_session_id) {
    return { ok: false, reason: 'The manager did not verify the saved conversation and restart outcome.' };
  }
  return { ok: true, result };
}
