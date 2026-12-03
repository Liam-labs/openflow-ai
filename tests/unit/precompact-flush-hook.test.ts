import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PRE_COMPACT_WRITE = join(REPO, 'scripts', 'hooks', 'pre-compact-write.sh');
const INIT = join(REPO, 'scripts', 'hooks', 'session-scratch-init.sh');

describe('Retired PreCompact compatibility hook', () => {
  let sandbox: string;
  let agentDir: string;
  let fakeHome: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'precompact-'));
    agentDir = join(sandbox, 'Agent');
    fakeHome = join(sandbox, 'home');
    mkdirSync(agentDir);
    mkdirSync(fakeHome);
    execFileSync('bash', [INIT, 'SandboxAgent', agentDir], {
      env: { ...process.env, HOME: fakeHome },
      stdio: 'pipe',
    });
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  function runRetiredHook() {
    execFileSync('bash', [PRE_COMPACT_WRITE, 'SandboxAgent', agentDir], {
      env: { ...process.env, HOME: fakeHome },
      stdio: 'pipe',
    });
  }

  it('preserves archived files and drains durable buffers when an old registration fires', () => {
    const scratch = join(agentDir, '.session-scratch');
    const journal = join(scratch, 'journal.md');
    const handoff = join(agentDir, 'logs', 'handoff.md');
    const dailyLog = join(agentDir, 'logs', 'today.md');
    mkdirSync(join(agentDir, 'logs'), { recursive: true });
    writeFileSync(journal, 'old scratch entry\n');
    writeFileSync(handoff, 'old recovery note\n');
    writeFileSync(dailyLog, 'old log entry\n');
    writeFileSync(join(scratch, 'memory-pending.md'), 'durable fact\n');
    writeFileSync(join(scratch, 'expertise-pending.md'), 'technical lesson\n');

    runRetiredHook();

    expect(readFileSync(journal, 'utf8')).toBe('old scratch entry\n');
    expect(readFileSync(handoff, 'utf8')).toBe('old recovery note\n');
    expect(readFileSync(dailyLog, 'utf8')).toBe('old log entry\n');
    expect(readFileSync(join(scratch, 'memory-pending.md'), 'utf8')).toBe('');
    expect(readFileSync(join(scratch, 'expertise-pending.md'), 'utf8')).toBe('');
    const projectKey = agentDir.replaceAll('/', '-');
    const memory = join(fakeHome, '.claude', 'projects', projectKey, 'memory', 'MEMORY.md');
    expect(readFileSync(memory, 'utf8')).toBe('durable fact\n');
    expect(readFileSync(join(agentDir, 'Expertise.md'), 'utf8')).toBe('technical lesson\n');
  });

  it('leaves retired session files absent when the workspace starts clean', () => {
    runRetiredHook();

    expect(existsSync(join(agentDir, '.session-scratch', 'journal.md'))).toBe(false);
    expect(existsSync(join(agentDir, 'logs', 'handoff.md'))).toBe(false);
    expect(existsSync(join(agentDir, 'logs', 'today.md'))).toBe(false);
  });
});
