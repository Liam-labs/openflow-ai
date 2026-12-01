import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  MAC_ARCHIVE,
  findMacArchive,
  macLocalState,
  macRuntimeEnv,
  prepareMacRuntime,
  removeMacTemporary,
  startMacApp,
  stopMacApp,
  unpackMacBundle,
} from '../src/lib/local-mac.js';

const dir = () => mkdtempSync(path.join(tmpdir(), 'openflow-mac-'));

function makeFakeBundleLayout(root, version = '1') {
  mkdirSync(path.join(root, 'runtime', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'runtime', 'node', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'runtime', 'python', 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'runtime', 'memory', 'models'), { recursive: true });
  mkdirSync(path.join(root, 'app', '.AppData'), { recursive: true });
  mkdirSync(path.join(root, 'app', '.UserData'), { recursive: true });
  mkdirSync(path.join(root, 'app', 'logs'), { recursive: true });
  writeFileSync(path.join(root, 'runtime', 'bin', 'tmux'), 'tmux-bin');
  writeFileSync(path.join(root, 'app', 'package.json'), JSON.stringify({ version }));
}

test('macLocalState reports new before unpack and ready afterwards', () => {
  const dataDir = dir();
  assert.equal(macLocalState({ dataDir }), 'new');
  makeFakeBundleLayout(dataDir);
  assert.equal(macLocalState({ dataDir }), 'ready');
});

test('findMacArchive prefers bundled archive, else downloads once cleanly', async () => {
  const resources = dir();
  const cache = path.join(dir(), 'download');
  const never = async () => { throw new Error('should not download'); };
  mkdirSync(path.join(resources, 'bundle'), { recursive: true });
  writeFileSync(path.join(resources, 'bundle', MAC_ARCHIVE), 'bundle-bytes');
  assert.equal(await findMacArchive({ resources, cache, fetchFn: never }), path.join(resources, 'bundle', MAC_ARCHIVE));

  const empty = dir();
  const seen = [];
  const body = new Blob(['0123456789']).stream();
  const got = await findMacArchive({
    resources: empty,
    cache,
    onProgress: (p) => seen.push(p),
    fetchFn: async () => new Response(body, { headers: { 'content-length': '10' } }),
  });
  assert.equal(readFileSync(got, 'utf8'), '0123456789');
  assert.equal(seen.at(-1), 100);
  assert.equal(await findMacArchive({ resources: empty, cache, fetchFn: never }), got);

  const other = path.join(dir(), 'download');
  await assert.rejects(
    findMacArchive({ resources: empty, cache: other, fetchFn: async () => new Response('missing', { status: 404 }) }),
    /HTTP 404/,
  );
  assert.ok(!existsSync(path.join(other, MAC_ARCHIVE)));
  writeFileSync(path.join(other, MAC_ARCHIVE + '.part'), 'partial');
  removeMacTemporary(other);
  assert.ok(!existsSync(path.join(other, MAC_ARCHIVE + '.part')));
});

test('unpackMacBundle unpacks once, skips identical stamp, and preserves user data on update', async () => {
  const dataDir = dir();
  const archive = path.join(dir(), MAC_ARCHIVE);
  writeFileSync(archive, 'v1');
  let extractCalls = 0;
  let versionToWrite = '0.1.2';
  const fakeTar = async (file, args) => {
    assert.equal(file, '/usr/bin/tar');
    assert.equal(args[0], '-xzf');
    assert.equal(args[1], archive);
    extractCalls++;
    makeFakeBundleLayout(args[3], versionToWrite);
    return { code: 0, text: '' };
  };

  assert.equal(await unpackMacBundle({ archive, dataDir, run: fakeTar }), true);
  assert.equal(extractCalls, 1);
  assert.equal(macLocalState({ dataDir }), 'ready');

  // Same archive stamp is a fast no-op.
  assert.equal(await unpackMacBundle({ archive, dataDir, run: fakeTar }), false);
  assert.equal(extractCalls, 1);

  // User data written inside app/ survives an update when the archive changes.
  writeFileSync(path.join(dataDir, 'app', '.AppData', 'channels.json'), 'keep-me');
  writeFileSync(path.join(dataDir, 'app', '.UserData', 'profile.json'), 'user-me');
  writeFileSync(path.join(dataDir, 'app', 'logs', 'run.log'), 'log-me');
  writeFileSync(path.join(dataDir, 'app', '.env'), 'PORT=3000\n');

  versionToWrite = '0.1.3';
  writeFileSync(archive, 'v2-larger-archive');
  assert.equal(await unpackMacBundle({ archive, dataDir, run: fakeTar }), true);
  assert.equal(extractCalls, 2);
  assert.equal(JSON.parse(readFileSync(path.join(dataDir, 'app', 'package.json'), 'utf8')).version, '0.1.3');
  assert.equal(readFileSync(path.join(dataDir, 'app', '.AppData', 'channels.json'), 'utf8'), 'keep-me');
  assert.equal(readFileSync(path.join(dataDir, 'app', '.UserData', 'profile.json'), 'utf8'), 'user-me');
  assert.equal(readFileSync(path.join(dataDir, 'app', 'logs', 'run.log'), 'utf8'), 'log-me');
  assert.equal(readFileSync(path.join(dataDir, 'app', '.env'), 'utf8'), 'PORT=3000\n');
});

test('macRuntimeEnv puts bundled tools first and wires managed Qdrant and Light model paths', () => {
  const dataDir = '/Users/alice/Library/Application Support/OpenFlow';
  const env = macRuntimeEnv({ dataDir, port: 3005, home: '/Users/alice', basePath: '/usr/bin:/bin' });
  const parts = env.PATH.split(':');
  assert.equal(parts[0], `${dataDir}/runtime/node/bin`);
  assert.equal(parts[1], `${dataDir}/runtime/python/bin`);
  assert.equal(parts[2], `${dataDir}/runtime/bin`);
  assert.equal(parts[3], `${dataDir}/tools/claude-code/bin`);
  assert.equal(env.PORT, '3005');
  assert.equal(env.DEVFLOW_BIND_HOST, '127.0.0.1');
  assert.equal(env.OPENFLOW_MANAGED_QDRANT, '1');
  assert.equal(env.OPENFLOW_QDRANT_BIN, `${dataDir}/runtime/bin/openflow-qdrant`);
  assert.equal(env.OPENFLOW_MEMORY_VENV, `${dataDir}/runtime/python`);
  assert.equal(env.FASTEMBED_CACHE_PATH, `${dataDir}/runtime/memory/models`);
});

test('prepareMacRuntime initializes .env once and fetches Claude Code when missing (non-fatal offline)', async () => {
  const dataDir = dir();
  makeFakeBundleLayout(dataDir);
  const calls = [];
  const run = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'scripts/setup.py') writeFileSync(path.join(dataDir, 'app', '.env'), 'PORT=3002\n');
    return { code: 1, text: 'offline' };
  };
  const lines = [];
  // Failed Claude fetch is non-fatal, but setup.py failure would throw; return 0 for setup.py.
  const runMixed = async (file, args) => {
    calls.push([path.basename(file), ...args]);
    if (args[0] === 'scripts/setup.py') {
      writeFileSync(path.join(dataDir, 'app', '.env'), 'PORT=3002\n');
      return { code: 0, text: 'ok' };
    }
    return { code: 1, text: 'ENOTFOUND' };
  };
  await prepareMacRuntime({ dataDir, port: 3002, onLine: (l) => lines.push(l), run: runMixed, basePath: '/nonexistent', skipAiFetch: false });
  assert.equal(calls[0][0], 'python3');
  assert.ok(calls[0].includes('--container-init'));
  assert.equal(calls[1][0], 'npm');
  assert.ok(calls[1].includes('@anthropic-ai/claude-code'));
  assert.ok(lines.some((l) => l.includes('OpenFlow starts without it')));

  // Second run skips setup.py because .env already exists; skipAiFetch skips npm.
  calls.length = 0;
  await prepareMacRuntime({ dataDir, port: 3002, run, basePath: '/nonexistent', skipAiFetch: true });
  assert.equal(calls.length, 0);
});

test('startMacApp spawns detached bundled Next.js and stopMacApp signals the process group', async () => {
  const dataDir = dir();
  makeFakeBundleLayout(dataDir);
  let spawned = null;
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill() {},
  });
  const child = startMacApp({
    dataDir,
    port: 3010,
    spawnFn: (file, args, opts) => { spawned = { file, args, opts }; return fakeChild; },
    basePath: '/usr/bin:/bin',
  });
  assert.equal(child, fakeChild);
  assert.equal(spawned.file, path.join(dataDir, 'runtime', 'node', 'bin', 'node'));
  assert.deepEqual(spawned.args.slice(-5), ['start', '-H', '127.0.0.1', '-p', '3010']);
  assert.equal(spawned.opts.detached, true);

  const killed = [];
  const stopping = stopMacApp(fakeChild, {
    killFn: (pid, sig) => { killed.push([pid, sig]); fakeChild.exitCode = 0; fakeChild.emit('exit', 0); },
    timeoutMs: 200,
  });
  await stopping;
  assert.deepEqual(killed, [[-4242, 'SIGTERM']]);
});
