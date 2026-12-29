import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * scripts/agentd arrives from DevFlow file by file. When one file ships without a file or a name it imports, the session manager cannot
 * start, and nothing else in the checks loads it: v0.1.7 went out that way (agentd.finish_check and wall.PASSPORT_LOOKUP_TOOL missing).
 */
describe('the session manager loads', () => {
  const load = (code: string) => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'agentd-load-'));
    try {
      const env = { PATH: process.env.PATH ?? '', HOME: home, PYTHONDONTWRITEBYTECODE: '1' } as unknown as NodeJS.ProcessEnv;
      return execFileSync('python3', ['-c', code], { cwd: path.resolve('scripts'), env, encoding: 'utf8', timeout: 30_000 }).trim();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  it.each(['agentd.manager', 'agentd.channel_server'])('%s imports with only the files in this repository', (name) => {
    expect(load(`import ${name}; print('loaded')`)).toBe('loaded');
  });

  it('the tool server also loads the way an agent program starts it, as a script with its own folder on the path', () => {
    expect(readFileSync('scripts/agentd/manager.py', 'utf8')).toContain('"channel_server.py"');
    expect(load("import sys; sys.path[0] = 'agentd'; import channel_server; print('loaded')")).toBe('loaded');
  });
});
