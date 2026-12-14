import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from './data-paths';

/**
 * Durable per-agent role prompt storage under `.AppData/role-prompts` (0700 dir, 0600 files).
 * Replaces `/tmp/role-prompt-<agentId>.md` so restarts do not wipe prompts needed to restore seats
 * (SG-1-PSS7M-0368).
 */
export function rolePromptPath(agentId: string, dir = DataPaths.rolePrompts): string {
  return path.join(/*turbopackIgnore: true*/ dir, `role-prompt-${agentId}.md`);
}

export async function writeRolePromptFile(
  agentId: string,
  content: string,
  dir = DataPaths.rolePrompts,
): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.chmod(dir, 0o700);
  const filePath = rolePromptPath(agentId, dir);
  await fs.writeFile(filePath, content, { encoding: 'utf-8', mode: 0o600 });
  await fs.chmod(filePath, 0o600);
  return filePath;
}
