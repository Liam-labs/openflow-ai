/**
 * Rollout config and deterministic slot IDs for native agentd agent-reminder execution (SG-1-PSS7M-0220).
 *
 * Guardrails:
 * 1. Deterministic slot ID: scheduled firings derive executionId from (jobId, scheduledMinuteUTC)
 *    rather than a random UUID, so appendMessageIfAbsent on the single authoritative server store
 *    guarantees exactly-once delivery even if a seat moves hosts on a minute boundary.
 * 2. Clean web-vs-manager handoff: lib/cron-scheduler.ts skips an agent-reminder only when the
 *    rollout config enables it AND the target seat is manager-owned (agent.runtime === 'manager').
 *    Legacy wrapper seats stay on the existing web scheduler path.
 * 3. Instant rollback: setting mode='off' returns every agent-reminder to lib/cron-scheduler.ts
 *    with zero orphaned jobs.
 */
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { readJsonFile, writeJsonFile } from '@/lib/data-io';
import type { CollabChannelsData, CronJob } from '@/lib/types';

export type AgentdRemindersMode = 'off' | 'allowlist' | 'all';

export interface AgentdRemindersConfig {
  mode: AgentdRemindersMode;
  jobIds: string[];
  updatedAt?: string;
}

export const DEFAULT_AGENTD_REMINDERS_CONFIG: AgentdRemindersConfig = {
  mode: 'off',
  jobIds: [],
};

export function agentdRemindersConfigPath(): string {
  return path.join(/*turbopackIgnore: true*/ DataPaths.appData, 'agentd-reminders.json');
}

export async function readAgentdRemindersConfig(): Promise<AgentdRemindersConfig> {
  const raw = await readJsonFile<Partial<AgentdRemindersConfig>>(
    agentdRemindersConfigPath(),
    DEFAULT_AGENTD_REMINDERS_CONFIG,
  );
  const mode: AgentdRemindersMode =
    raw.mode === 'all' || raw.mode === 'allowlist' || raw.mode === 'off' ? raw.mode : 'off';
  const jobIds = Array.isArray(raw.jobIds)
    ? raw.jobIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : [];
  return { mode, jobIds, ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}) };
}

export async function writeAgentdRemindersConfig(cfg: AgentdRemindersConfig): Promise<AgentdRemindersConfig> {
  const clean: AgentdRemindersConfig = {
    mode: cfg.mode === 'all' || cfg.mode === 'allowlist' ? cfg.mode : 'off',
    jobIds: Array.from(new Set(cfg.jobIds.filter(id => typeof id === 'string' && id.trim().length > 0))),
    updatedAt: new Date().toISOString(),
  };
  await writeJsonFile(agentdRemindersConfigPath(), clean);
  return clean;
}

/**
 * Deterministic execution ID for a scheduled firing at a UTC minute boundary.
 * Must match scripts/agentd/reminder_scheduler.py `slot_execution_id()` byte-for-byte.
 */
export function slotExecutionId(jobId: string, when: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getUTCFullYear()}${pad(when.getUTCMonth() + 1)}${pad(when.getUTCDate())}T${pad(when.getUTCHours())}${pad(when.getUTCMinutes())}Z`;
  return `slot-${jobId.slice(0, 8)}-${stamp}`;
}

/**
 * True when `devflow-agentd` owns scheduled execution for this job (so `lib/cron-scheduler.ts`
 * should skip it). Requires:
 *  - job.jobType === 'agent-reminder'
 *  - rollout config covers job.id ('all' or 'allowlist' containing job.id)
 *  - target seat in channels roster is manager-owned (agent.runtime === 'manager').
 */
export function isAgentdManagedReminder(
  job: Pick<CronJob, 'id' | 'jobType' | 'reminderChannelId' | 'reminderParticipantId'>,
  cfg: AgentdRemindersConfig,
  channels: CollabChannelsData | null | undefined,
): boolean {
  if (job.jobType !== 'agent-reminder') return false;
  if (cfg.mode === 'off') return false;
  if (cfg.mode === 'allowlist' && !cfg.jobIds.includes(job.id)) return false;
  if (!channels || !job.reminderChannelId || !job.reminderParticipantId) return false;
  const ch = channels.channels.find(c => c.id === job.reminderChannelId);
  if (!ch) return false;
  let agent = ch.roster?.agents.find(a => a.participantId === job.reminderParticipantId);
  if (!agent) {
    const removed = ch.removedRoster?.find(r => r.participantId === job.reminderParticipantId);
    if (removed?.name) {
      agent = ch.roster?.agents.find(a => a.name.toLowerCase() === removed.name.toLowerCase());
    }
  }
  return agent?.runtime === 'manager';
}
