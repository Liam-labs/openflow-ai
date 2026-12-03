/** Exercise startup, durable Stop flush and retired scripts in temporary workspaces. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  mkdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const REPO = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
// The hook scripts find each other through DEVFLOW_HOME, else $HOME/DevFlow: point them at this copy of the repo.
process.env.DEVFLOW_HOME = REPO;

const HOOKS_DIR = join(REPO, 'scripts', 'hooks');
const INIT_SCRIPT = `${HOOKS_DIR}/session-scratch-init.sh`;
const FLUSH_SCRIPT = `${HOOKS_DIR}/flush.sh`;
const FLUSH_JOURNAL_SCRIPT = `${HOOKS_DIR}/flush-journal.sh`;
const COUNTER_SCRIPT = `${HOOKS_DIR}/scratch-flush-counter.sh`;

type RunResult = { stdout: string; stderr: string; status: number };

function run(
  script: string,
  args: string[],
  env: Record<string, string> = {}
): RunResult {
  try {
    const stdout = execFileSync('bash', [script, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    return { stdout, stderr: '', status: 0 };
  } catch (e) {
    const err = e as {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      status?: number;
    };
    return {
      stdout: err.stdout?.toString() ?? '',
      stderr: err.stderr?.toString() ?? '',
      status: err.status ?? 1,
    };
  }
}

interface Fixture {
  baseDir: string;
  fakeHome: string;
  agentDir: string;
  scratchDir: string;
  journalBuf: string;
  memoryBuf: string;
  expertiseBuf: string;
  todayMd: string;
  memoryMd: string;
  expertiseMd: string;
  flushLog: string;
}

function makeFixture(): Fixture {
  const baseDir = mkdtempSync(join(tmpdir(), 'p1b-int-'));
  const fakeHome = join(baseDir, 'home');
  const agentDir = join(baseDir, 'agent', 'TestAgent');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(agentDir, 'logs'), { recursive: true });

  // Initialise scratch layout via the real init script
  execFileSync('bash', [INIT_SCRIPT, 'TestAgent', agentDir], { stdio: 'ignore' });

  const scratchDir = join(agentDir, '.session-scratch');
  const logsDir = join(agentDir, 'logs');

  // Project-key derivation matches flush.sh:  "/a/b/c" → "-a-b-c"
  const projectKey = agentDir.split('/').join('-');
  const memoryDir = join(fakeHome, '.claude', 'projects', projectKey, 'memory');

  return {
    baseDir,
    fakeHome,
    agentDir,
    scratchDir,
    journalBuf: join(scratchDir, 'journal.md'),
    memoryBuf: join(scratchDir, 'memory-pending.md'),
    expertiseBuf: join(scratchDir, 'expertise-pending.md'),
    todayMd: join(logsDir, 'today.md'),
    memoryMd: join(memoryDir, 'MEMORY.md'),
    expertiseMd: join(agentDir, 'Expertise.md'),
    flushLog: join(scratchDir, 'flush.log'),
  };
}

describe('Durable session scratch flush', () => {
  let fx: Fixture;

  beforeEach(() => {
    fx = makeFixture();
  });

  afterEach(() => {
    rmSync(fx.baseDir, { recursive: true, force: true });
  });

  it('session-scratch-init creates durable scratch without recreating the retired journal', () => {
    expect(existsSync(fx.scratchDir)).toBe(true);
    expect(existsSync(fx.journalBuf)).toBe(false);
    expect(existsSync(fx.memoryBuf)).toBe(true);
    expect(existsSync(fx.expertiseBuf)).toBe(true);
    expect(existsSync(join(fx.scratchDir, 'flush.lock'))).toBe(true);

    // Write content, re-run init, confirm content survives (idempotency)
    writeFileSync(fx.journalBuf, 'existing journal content\n');
    const r = run(INIT_SCRIPT, ['TestAgent', fx.agentDir]);
    expect(r.status).toBe(0);
    expect(readFileSync(fx.journalBuf, 'utf8')).toBe('existing journal content\n');
  });

  it('all mode drains durable buffers and preserves the archived journal', () => {
    writeFileSync(fx.journalBuf, '## 10:00 — test journal entry\n- did a thing\n');
    writeFileSync(fx.memoryBuf, '- learned X is now Y\n');
    writeFileSync(fx.expertiseBuf, '- pattern: always Z\n');

    const r = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r.status).toBe(0);

    // Targets created + content landed
    expect(existsSync(fx.todayMd)).toBe(false);
    expect(readFileSync(fx.memoryMd, 'utf8')).toContain('learned X is now Y');
    expect(readFileSync(fx.expertiseMd, 'utf8')).toContain('pattern: always Z');

    // Buffers truncated (exist but empty)
    expect(readFileSync(fx.journalBuf, 'utf8')).toContain('did a thing');
    expect(statSync(fx.memoryBuf).size).toBe(0);
    expect(statSync(fx.expertiseBuf).size).toBe(0);

    // flush.log records the two durable flush events
    const log = readFileSync(fx.flushLog, 'utf8');
    expect(log).not.toMatch(/flushed journal/);
    expect(log).toMatch(/flushed memory/);
    expect(log).toMatch(/flushed expertise/);
  });

  it('retired journal command and turn counter leave a legacy entry alone', () => {
    const oldEntry = 'archive entry\n';
    writeFileSync(fx.journalBuf, oldEntry);

    expect(run(FLUSH_JOURNAL_SCRIPT, [], { HOME: fx.fakeHome }).status).toBe(0);
    expect(run(COUNTER_SCRIPT, ['TestAgent', fx.agentDir], { HOME: fx.fakeHome }).status).toBe(0);

    expect(readFileSync(fx.journalBuf, 'utf8')).toBe(oldEntry);
    expect(existsSync(fx.todayMd)).toBe(false);
    expect(existsSync(join(fx.agentDir, '.claude', '.scratch-flush-counter'))).toBe(false);
  });

  it('flush-journal.sh --all still drains the two durable buffers', () => {
    writeFileSync(fx.journalBuf, 'j\n');
    writeFileSync(fx.memoryBuf, 'm\n');
    writeFileSync(fx.expertiseBuf, 'e\n');

    const sessionFile = join(fx.baseDir, 'session.json');
    writeFileSync(
      sessionFile,
      JSON.stringify({ displayName: 'TestAgent', projectPath: fx.agentDir })
    );

    const r = run(FLUSH_JOURNAL_SCRIPT, ['--all'], {
      HOME: fx.fakeHome,
      FLUSH_SESSION_FILE: sessionFile,
    });
    expect(r.status).toBe(0);

    expect(existsSync(fx.todayMd)).toBe(false);
    expect(readFileSync(fx.memoryMd, 'utf8')).toBe('m\n');
    expect(readFileSync(fx.expertiseMd, 'utf8')).toBe('e\n');
    expect(readFileSync(fx.journalBuf, 'utf8')).toBe('j\n');
    expect(statSync(fx.memoryBuf).size).toBe(0);
    expect(statSync(fx.expertiseBuf).size).toBe(0);
  });

  it('flush.sh on empty buffers does not create target files or log entries', () => {
    // Buffers exist but are empty (init state)
    expect(existsSync(fx.journalBuf)).toBe(false);

    const r = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r.status).toBe(0);

    // No target files created
    expect(existsSync(fx.todayMd)).toBe(false);
    expect(existsSync(fx.memoryMd)).toBe(false);
    expect(existsSync(fx.expertiseMd)).toBe(false);

    // flush.log should have no flushed-* entries (empty file is fine)
    if (existsSync(fx.flushLog)) {
      const log = readFileSync(fx.flushLog, 'utf8');
      expect(log).not.toMatch(/flushed journal/);
      expect(log).not.toMatch(/flushed memory/);
      expect(log).not.toMatch(/flushed expertise/);
    }
  });

  it('flush.sh skips gracefully when flush.lock is held externally', async () => {
    writeFileSync(fx.memoryBuf, 'content that should NOT be flushed under contention\n');

    // Hold the flock externally via a background bash that acquires and sleeps
    const lockHolder = spawn(
      'bash',
      ['-c', `exec 9>${fx.scratchDir}/flush.lock && flock 9 && sleep 2`],
      { stdio: 'ignore' }
    );

    // Give the holder a moment to acquire
    await new Promise((r) => setTimeout(r, 200));

    const r = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });

    // Release the holder
    lockHolder.kill();
    await new Promise((r) => setTimeout(r, 100));

    // flush.sh should exit 0 (clean skip), buffer preserved, log shows skip
    expect(r.status).toBe(0);
    expect(readFileSync(fx.memoryBuf, 'utf8')).toContain('should NOT be flushed');
    expect(existsSync(fx.todayMd)).toBe(false);
    const log = readFileSync(fx.flushLog, 'utf8');
    expect(log).toMatch(/skip: another flush holds the lock/);
  });

  it('memory cap exit 1 preserves the pending buffer and target', () => {
    const oversized = 'x'.repeat(2201);
    writeFileSync(fx.memoryBuf, oversized);

    const r = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'memory'], { HOME: fx.fakeHome });

    expect(r.status).toBe(0);
    expect(readFileSync(fx.memoryBuf, 'utf8')).toBe(oversized);
    expect(existsSync(fx.memoryMd)).toBe(false);
    expect(readFileSync(fx.flushLog, 'utf8')).toMatch(/cap-gate: BLOCKED memory flush/);
  });

  it('atomic-rename leaves no .tmp files in the target directories', () => {
    writeFileSync(fx.memoryBuf, 'some memory\n');
    writeFileSync(fx.expertiseBuf, 'some expertise\n');

    const r = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r.status).toBe(0);

    // No *.flush.*.tmp files anywhere in the fixture
    function walk(dir: string): string[] {
      const out: string[] = [];
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, name.name);
        if (name.isDirectory()) {
          out.push(...walk(full));
        } else {
          out.push(full);
        }
      }
      return out;
    }
    const allFiles = walk(fx.baseDir);
    const leaks = allFiles.filter((f) => /\.flush\.\d+\.tmp$/.test(f));
    expect(leaks).toEqual([]);
  });

  it('full round-trip: write → flush → empty → re-flush is a no-op', () => {
    writeFileSync(fx.memoryBuf, 'memory delta\n');
    writeFileSync(fx.expertiseBuf, 'expertise delta\n');

    // First flush: content lands
    const r1 = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r1.status).toBe(0);
    expect(readFileSync(fx.memoryMd, 'utf8')).toBe('memory delta\n');

    // Second flush on empty buffers: targets unchanged, no new log entries
    const beforeLog = existsSync(fx.flushLog) ? readFileSync(fx.flushLog, 'utf8') : '';
    const r2 = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r2.status).toBe(0);
    expect(readFileSync(fx.memoryMd, 'utf8')).toBe('memory delta\n');
    const afterLog = existsSync(fx.flushLog) ? readFileSync(fx.flushLog, 'utf8') : '';
    // Log file unchanged (no new 'flushed *' entries)
    const newFlushLines =
      afterLog.split('\n').filter((l) => /flushed (journal|memory|expertise)/.test(l)).length -
      beforeLog.split('\n').filter((l) => /flushed (journal|memory|expertise)/.test(l)).length;
    expect(newFlushLines).toBe(0);

    // Write new content, third flush: appends to existing target without
    // clobbering the memory delta
    writeFileSync(fx.memoryBuf, 'turn 2 entry\n');
    const r3 = run(FLUSH_SCRIPT, ['TestAgent', fx.agentDir, 'all'], { HOME: fx.fakeHome });
    expect(r3.status).toBe(0);
    const finalContent = readFileSync(fx.memoryMd, 'utf8');
    expect(finalContent).toContain('memory delta');
    expect(finalContent).toContain('turn 2 entry');
    // Order matters: turn 1 came first
    expect(finalContent.indexOf('memory delta')).toBeLessThan(finalContent.indexOf('turn 2 entry'));
  });
});
