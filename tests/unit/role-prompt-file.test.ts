import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { DataPaths } from '@/lib/data-paths';
import { rolePromptPath, writeRolePromptFile } from '@/lib/role-prompt-file';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('SG-1-PSS7M-0368: durable 0600 role prompt storage', () => {
  it('stores role prompts under .AppData/role-prompts rather than /tmp', () => {
    expect(DataPaths.rolePrompts).toBe(path.join(DataPaths.base, 'role-prompts'));
    expect(DataPaths.rolePrompts.endsWith(path.join('.AppData', 'role-prompts'))).toBe(true);
    expect(rolePromptPath('abc-123')).toBe(path.join(DataPaths.rolePrompts, 'role-prompt-abc-123.md'));
  });

  it('creates the folder with mode 0700 and writes prompt files with mode 0600', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'devflow-role-prompt-test-'));
    tempDirs.push(base);
    const promptDir = path.join(base, 'role-prompts');

    const filePath = await writeRolePromptFile('agent-1234', '# Active task context\n', promptDir);
    expect(filePath).toBe(path.join(promptDir, 'role-prompt-agent-1234.md'));

    const dirStat = await fs.stat(promptDir);
    const fileStat = await fs.stat(filePath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(fileStat.mode & 0o777).toBe(0o600);
    expect(await fs.readFile(filePath, 'utf-8')).toBe('# Active task context\n');

    // Tightens permissions back to 0600 if an existing file had wider mode.
    await fs.chmod(filePath, 0o644);
    await writeRolePromptFile('agent-1234', 'updated', promptDir);
    const updatedStat = await fs.stat(filePath);
    expect(updatedStat.mode & 0o777).toBe(0o600);
    expect(await fs.readFile(filePath, 'utf-8')).toBe('updated');
  });

  it('message-inject.ts no longer writes role prompts into /tmp', async () => {
    const src = await fs.readFile(
      path.resolve(process.cwd(), 'app/api/collab/pty/_handlers/message-inject.ts'),
      'utf-8',
    );
    expect(src).not.toContain('/tmp/role-prompt-');
    expect(src).toContain('writeRolePromptFile(');
  });
});
