import { DataPaths } from './data-paths';
import { readJsonFile } from './data-io';
import type { CronJob, CronJobsData } from './types';

export function cronJobStatus(job: Pick<CronJob, 'enabled' | 'status'>): CronJob['status'] {
  if (!job.enabled) return 'paused';
  return job.status === 'error' ? 'error' : 'active';
}

/** Existing rows are read consistently even when their stored status predates this rule. */
export async function readCronJobs(): Promise<CronJobsData> {
  const data = await readJsonFile<CronJobsData>(DataPaths.cronJobs, { jobs: [], lastUpdated: '' });
  for (const job of data.jobs) job.status = cronJobStatus(job);
  return data;
}

export function setCronJobEnabled(job: CronJob, enabled: boolean): void {
  job.enabled = enabled;
  job.status = enabled ? 'active' : 'paused';
}
