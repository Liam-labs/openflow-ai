/**
 * OpenFlow on this Mac (Apple Silicon): unpacks the ready-built OpenFlow runtime (Node, Python with pexpect, tmux,
 * Qdrant and the Light shared-memory model) into `~/Library/Application Support/OpenFlow`, fetches Claude Code on
 * first start, and runs OpenFlow natively with no Homebrew or Docker required.
 *
 * Updates replace `runtime/` and the app's code while keeping `.AppData`, `.UserData`, `logs`, `.env` and `tools/`.
 */
import { spawn } from 'node:child_process';
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAC_ARCHIVE = 'openflow-macos-arm64.tar.gz';
export const MAC_ARCHIVE_URL = `https://github.com/Liam-labs/openflow-ai/releases/latest/download/${MAC_ARCHIVE}`;
const PRESERVED_APP_ENTRIES = ['.AppData', '.UserData', 'logs', '.env'];

/** 'ready' when our unpacked runtime and app are present, otherwise 'new'. */
export function macLocalState({ dataDir }) {
  const ready = existsSync(path.join(dataDir, 'runtime', 'bin', 'tmux'))
    && existsSync(path.join(dataDir, 'app', 'package.json'));
  return ready ? 'ready' : 'new';
}

/** Runs a child program and resolves with its exit code and combined output. */
export function runProgram(file, args, { cwd, env, spawnFn = spawn, onLine } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let rest = '';
    let child;
    try { child = spawnFn(file, args, { cwd, env }); } catch (error) { return resolve({ code: null, text: error.message }); }
    const collect = (chunk) => {
      const text = Buffer.from(chunk).toString('utf8').replace(/\r/g, '');
      out += text;
      if (onLine) {
        const parts = (rest + text).split('\n');
        rest = parts.pop();
        parts.forEach(onLine);
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', (error) => resolve({ code: null, text: out || error.message }));
    child.on('close', (code) => {
      if (onLine && rest) onLine(rest);
      resolve({ code, text: out });
    });
  });
}

/** The bundled archive inside the .app, or else one downloaded from the latest release into the app's own folder. */
export async function findMacArchive({ resources, cache, onProgress = () => {}, fetchFn = fetch }) {
  const bundled = path.join(resources, 'bundle', MAC_ARCHIVE);
  if (existsSync(bundled)) return bundled;
  const target = path.join(cache, MAC_ARCHIVE);
  if (existsSync(target)) return target;
  mkdirSync(cache, { recursive: true });
  const response = await fetchFn(MAC_ARCHIVE_URL);
  if (!response.ok || !response.body) throw new Error(`Could not download OpenFlow (HTTP ${response.status}). Check your internet connection, then try again.`);
  const total = Number(response.headers.get('content-length')) || 0;
  let done = 0;
  const counted = Readable.fromWeb(response.body);
  counted.on('data', (chunk) => { done += chunk.length; if (total) onProgress(Math.floor((done / total) * 100)); });
  await pipeline(counted, createWriteStream(target + '.part'));
  renameSync(target + '.part', target);
  return target;
}

export function archiveStamp(archive) {
  const info = statSync(archive);
  return `${info.size}:${Math.floor(info.mtimeMs)}`;
}

/**
 * Unpacks the Mac runtime archive into `dataDir`. Skips work when the same archive is already unpacked.
 * On an update, replaces `runtime/` and `app/` while keeping the user's `.AppData`, `.UserData`, `logs` and `.env`.
 */
export async function unpackMacBundle({ archive, dataDir, run = runProgram }) {
  const stampFile = path.join(dataDir, 'runtime', '.bundle-stamp');
  const stamp = archiveStamp(archive);
  if (macLocalState({ dataDir }) === 'ready' && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === stamp) {
    return false;
  }
  mkdirSync(dataDir, { recursive: true });
  const tmpDir = path.join(dataDir, '.unpack-tmp');
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  try {
    const result = await run('/usr/bin/tar', ['-xzf', archive, '-C', tmpDir]);
    if (result.code !== 0) throw new Error(`Could not unpack OpenFlow. ${lastLine(result.text)}`);
    const nextRuntime = path.join(tmpDir, 'runtime');
    const nextApp = path.join(tmpDir, 'app');
    if (!existsSync(path.join(nextRuntime, 'bin', 'tmux')) || !existsSync(path.join(nextApp, 'package.json'))) {
      throw new Error('The OpenFlow Mac bundle is incomplete.');
    }
    const currentApp = path.join(dataDir, 'app');
    if (existsSync(currentApp)) {
      for (const entry of PRESERVED_APP_ENTRIES) {
        const prev = path.join(currentApp, entry);
        if (!existsSync(prev)) continue;
        const dest = path.join(nextApp, entry);
        rmSync(dest, { recursive: true, force: true });
        renameSync(prev, dest);
      }
    }
    const currentRuntime = path.join(dataDir, 'runtime');
    rmSync(currentRuntime, { recursive: true, force: true });
    rmSync(currentApp, { recursive: true, force: true });
    renameSync(nextRuntime, currentRuntime);
    renameSync(nextApp, currentApp);
    writeFileSync(stampFile, `${stamp}\n`);
    return true;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Environment for OpenFlow and its agents on macOS, putting the bundled tools first on PATH. */
export function macRuntimeEnv({ dataDir, port, home = os.homedir(), basePath = '/usr/bin:/bin:/usr/sbin:/sbin' }) {
  const runtime = path.join(dataDir, 'runtime');
  const tools = path.join(dataDir, 'tools');
  const dirs = [
    path.join(runtime, 'node', 'bin'),
    path.join(runtime, 'python', 'bin'),
    path.join(runtime, 'bin'),
    path.join(tools, 'claude-code', 'bin'),
    path.join(tools, 'antigravity'),
    ...String(basePath || '').split(':').filter(Boolean),
  ];
  const seen = new Set();
  const pathValue = dirs.filter((d) => !seen.has(d) && seen.add(d)).join(':');
  return {
    HOME: home,
    PATH: pathValue,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    DEVFLOW_BIND_HOST: '127.0.0.1',
    PORT: String(port),
    OPENFLOW_MANAGED_QDRANT: '1',
    OPENFLOW_QDRANT_BIN: path.join(runtime, 'bin', 'openflow-qdrant'),
    OPENFLOW_MEMORY_VENV: path.join(runtime, 'python'),
    FASTEMBED_CACHE_PATH: path.join(runtime, 'memory', 'models'),
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
  };
}

function hasExecutable(name, pathValue) {
  for (const dir of String(pathValue || '').split(':').filter(Boolean)) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return true;
  }
  return false;
}

/**
 * First-start preparation: creates user folders, runs setup.py to write `.env` and the access token if missing,
 * and fetches Claude Code from its maker when it is not yet installed (non-fatal if offline).
 */
export async function prepareMacRuntime({
  dataDir,
  port,
  onLine = () => {},
  run = runProgram,
  home = os.homedir(),
  basePath = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
  skipAiFetch = process.env.OPENFLOW_SKIP_AI_FETCH === '1',
}) {
  const appDir = path.join(dataDir, 'app');
  const toolsDir = path.join(dataDir, 'tools');
  const claudePrefix = path.join(toolsDir, 'claude-code');
  const appDataDir = path.join(appDir, '.AppData');
  mkdirSync(appDataDir, { recursive: true });
  try { chmodSync(appDataDir, 0o700); } catch { /* ignore on non-posix */ }
  mkdirSync(path.join(appDir, '.UserData'), { recursive: true });
  mkdirSync(path.join(appDir, 'logs'), { recursive: true });
  mkdirSync(claudePrefix, { recursive: true });
  mkdirSync(path.join(toolsDir, 'antigravity'), { recursive: true });

  const env = macRuntimeEnv({ dataDir, port, home, basePath });
  if (!existsSync(path.join(appDir, '.env'))) {
    const py = path.join(dataDir, 'runtime', 'python', 'bin', 'python3');
    const init = await run(py, ['scripts/setup.py', '--no-install', '--no-build', '--container-init', '--port', String(port)], {
      cwd: appDir,
      env,
      onLine,
    });
    if (init.code !== 0) throw new Error(`OpenFlow could not finish first-time setup. ${lastLine(init.text)}`);
  }

  if (!skipAiFetch && !hasExecutable('claude', env.PATH)) {
    onLine('Fetching Claude Code from its maker (first start only, about a minute)...');
    const npm = path.join(dataDir, 'runtime', 'node', 'bin', 'npm');
    const cacheDir = path.join(dataDir, '.npm-cache');
    const fetched = await run(
      npm,
      ['install', '-g', '--prefix', claudePrefix, '--cache', cacheDir, '--fetch-retries=1', '--fetch-timeout=30000', '@anthropic-ai/claude-code'],
      { cwd: appDir, env, onLine },
    );
    rmSync(cacheDir, { recursive: true, force: true });
    if (fetched.code === 0 && hasExecutable('claude', env.PATH)) {
      onLine('Claude Code is ready.');
    } else {
      onLine('Could not fetch Claude Code now (no network?). OpenFlow starts without it. Restart the app to try again.');
    }
  }
}

/** Starts OpenFlow natively on macOS in its own process group so `stopMacApp` can stop it cleanly. */
export function startMacApp({
  dataDir,
  port,
  onLine = () => {},
  spawnFn = spawn,
  home = os.homedir(),
  basePath = process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
}) {
  const appDir = path.join(dataDir, 'app');
  const node = path.join(dataDir, 'runtime', 'node', 'bin', 'node');
  const nextBin = path.join(appDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  const env = macRuntimeEnv({ dataDir, port, home, basePath });
  const child = spawnFn(node, [nextBin, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: appDir,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let rest = '';
  const lines = (d) => {
    const parts = (rest + Buffer.from(d).toString('utf8').replace(/\r/g, '')).split('\n');
    rest = parts.pop();
    parts.forEach(onLine);
  };
  child.stdout?.on('data', lines);
  child.stderr?.on('data', lines);
  return child;
}

/** Stops the native macOS OpenFlow process group cleanly, escalating to SIGKILL after 5 seconds. */
export function stopMacApp(child, { killFn = process.kill, timeoutMs = 5000 } = {}) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const send = (signal) => {
      try { killFn(-child.pid, signal); } catch {
        try { child.kill(signal); } catch { /* already gone */ }
      }
    };
    const timer = setTimeout(() => { send('SIGKILL'); resolve(); }, timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    send('SIGTERM');
  });
}

export function removeMacTemporary(cache) {
  rmSync(path.join(cache, MAC_ARCHIVE + '.part'), { force: true });
}

const lastLine = (text) => text.trim().split('\n').pop() ?? '';
