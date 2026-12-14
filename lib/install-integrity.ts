import { promises as fs } from 'fs';
import path from 'path';
import { appRoot } from './app-paths';
import type { HealthCheckResult, ProjectHealthStatus } from './types';

/**
 * Files whose absence means the installed dependencies are gone. A running server
 * keeps working from memory, so the damage shows only at the next restart or build.
 */
const REQUIRED_FILES = ['node_modules/next/package.json'];

export const INSTALL_HEALTH_ID = 'devflow-install';

export interface InstallIntegrity {
  ok: boolean;
  missing: string[];
}

export async function checkInstallIntegrity(root: string = appRoot()): Promise<InstallIntegrity> {
  const missing: string[] = [];
  for (const rel of REQUIRED_FILES) {
    try {
      const stat = await fs.stat(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ root, rel));
      if (!stat.isFile() || stat.size === 0) missing.push(rel);
    } catch {
      missing.push(rel);
    }
  }
  return { ok: missing.length === 0, missing };
}

/** The result as one more health card, so the same red/green display shows it. */
export function installHealthStatus(integrity: InstallIntegrity, now: Date = new Date()): ProjectHealthStatus {
  const check: HealthCheckResult = integrity.ok
    ? { checkId: 'check-0', label: 'Dependencies installed', status: 'online', message: 'node_modules is present' }
    : {
        checkId: 'check-0',
        label: 'Dependencies installed',
        status: 'offline',
        message: `Missing ${integrity.missing.join(', ')}. The next restart or build will fail: run npm ci.`,
      };
  return {
    projectId: INSTALL_HEALTH_ID,
    overallStatus: check.status,
    checks: [check],
    lastChecked: now.toISOString(),
  };
}
