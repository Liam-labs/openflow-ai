/**
 * OpenFlow on this Windows computer: a private Linux space made from the published OpenFlow archive with Windows' own
 * `wsl --import`. No Docker. The user's data stays inside that space, so an update replaces only the app's files.
 *
 * Every command here names its own space. Nothing ever stops WSL as a whole: Linux spaces the user already has keep running.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const SPACE = process.env.OPENFLOW_WSL_NAME || 'OpenFlow';
export const ARCHIVE = 'openflow-linux-x64.tar.gz';
export const ARCHIVE_URL = `https://github.com/Liam-labs/openflow-ai/releases/latest/download/${ARCHIVE}`;
export const LOCAL_CHOICE_BUNDLED = 'Everything it needs is inside this app. Nothing else to install.';
export const LOCAL_CHOICE_DOWNLOAD = 'Downloads OpenFlow first (about 1.1 GB), then sets it up on this computer.';
const WSL = 'wsl.exe';

/** The environment the published image sets for itself. `wsl --import` keeps only the files, so the app sets it again. */
export const IMAGE_ENV = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/data/home',
  NODE_ENV: 'production',
  NEXT_TELEMETRY_DISABLED: '1',
  DEVFLOW_BIND_HOST: '127.0.0.1',
  OPENFLOW_CONTAINER: '1',
  OPENFLOW_MANAGED_QDRANT: '1',
  OPENFLOW_MEMORY_VENV: '/opt/openflow-memory/venv',
  FASTEMBED_CACHE_PATH: '/opt/openflow-memory/models',
  // Empty: no second listener on all addresses. Windows reaches the app on 127.0.0.1 through WSL's own forwarding.
  OPENFLOW_PUBLIC_PORT: '',
};

/** wsl.exe writes UTF-16 unless WSL_UTF8 is honoured, so read both. */
export function wslText(buffer) {
  const raw = Buffer.from(buffer ?? []);
  return (raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8')).replace(/^﻿/, '').replace(/\r/g, '');
}

/** Runs wsl.exe and resolves with its exit code and text. A missing wsl.exe resolves with code null. */
export function runWsl(args, { spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    let out = Buffer.alloc(0);
    let child;
    try { child = spawnFn(WSL, args, { windowsHide: true, env: { ...process.env, WSL_UTF8: '1' } }); } catch { return resolve({ code: null, text: '' }); }
    child.stdout?.on('data', (d) => { out = Buffer.concat([out, d]); });
    child.stderr?.on('data', (d) => { out = Buffer.concat([out, d]); });
    child.on('error', () => resolve({ code: null, text: wslText(out) }));
    child.on('close', (code) => resolve({ code, text: wslText(out) }));
  });
}

/** 'no-wsl' (WSL itself is missing), 'ready' (our space exists) or 'new' (WSL is there, our space is not). */
export async function localState(run = runWsl) {
  const version = await run(['--version']);
  if (version.code !== 0) return 'no-wsl';
  const list = await run(['--list', '--quiet']);
  const names = list.code === 0 ? list.text.split('\n').map((n) => n.trim()) : [];
  return names.includes(SPACE) ? 'ready' : 'new';
}

/** Turns WSL on. Windows asks the user for permission itself and needs one restart afterwards. */
export async function installWsl(run = runWsl) {
  const result = await run(['--install', '--no-distribution']);
  if (result.code !== 0) throw new Error(`Windows could not turn on WSL. ${lastLine(result.text)}`);
}

/** True when the OpenFlow archive is bundled inside this app's resources folder. */
export function hasBundledArchive(resources, archive = ARCHIVE) {
  return Boolean(resources) && existsSync(path.join(resources, 'bundle', archive));
}

/** Copy for the "On this computer" choice on the first screen. */
export function localChoiceDescription({ resources, archive = ARCHIVE } = {}) {
  return hasBundledArchive(resources, archive) ? LOCAL_CHOICE_BUNDLED : LOCAL_CHOICE_DOWNLOAD;
}

/** The bundled archive, or else one downloaded from the latest release into the app's own folder. */
export async function findArchive({ resources, cache, onProgress = () => {}, fetchFn = fetch }) {
  const bundled = path.join(resources, 'bundle', ARCHIVE);
  if (hasBundledArchive(resources)) return bundled;
  const target = path.join(cache, ARCHIVE);
  if (existsSync(target)) return target;
  mkdirSync(cache, { recursive: true });
  const response = await fetchFn(ARCHIVE_URL);
  if (!response.ok || !response.body) throw new Error(`Could not download OpenFlow (HTTP ${response.status}). Check your internet connection, then try again.`);
  const total = Number(response.headers.get('content-length')) || 0;
  let done = 0;
  const counted = Readable.fromWeb(response.body);
  counted.on('data', (chunk) => { done += chunk.length; if (total) onProgress(Math.floor((done / total) * 100)); });
  // A cut-off download is never used: it only gets its real name once it is whole.
  await pipeline(counted, createWriteStream(target + '.part'));
  renameSync(target + '.part', target);
  return target;
}

/** Unpacks the archive as our own space, then stops Windows' folders from leaking into its PATH. */
export async function importSpace({ archive, folder, run = runWsl }) {
  mkdirSync(folder, { recursive: true });
  const result = await run(['--import', SPACE, folder, archive, '--version', '2']);
  if (result.code !== 0) throw new Error(`Windows could not unpack OpenFlow. ${lastLine(result.text)}`);
  const conf = await run(['-d', SPACE, '-u', 'root', '--', 'sh', '-c', "printf '[interop]\\nappendWindowsPath=false\\n' > /etc/wsl.conf"]);
  if (conf.code !== 0) throw new Error(`OpenFlow was unpacked but could not be set up. ${lastLine(conf.text)}`);
}

/** The first free port from `first` on, on this computer's own address. */
export async function freePort(first = 3000, isFree = portIsFree) {
  for (let port = first; port < first + 100; port++) if (await isFree(port)) return port;
  throw new Error('No free port between 3000 and 3099.');
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer().once('error', () => resolve(false)).once('listening', () => probe.close(() => resolve(true)));
    probe.listen(port, '127.0.0.1');
  });
}

/** The arguments that start OpenFlow in our space as the image's own user. */
export function startArgs(port) {
  const env = Object.entries({ ...IMAGE_ENV, PORT: String(port) }).map(([k, v]) => `${k}=${v}`);
  return ['-d', SPACE, '-u', 'node', '--cd', '/opt/openflow', '--', 'env', '-i', ...env, '/opt/openflow/docker/entrypoint.sh'];
}

/** Starts OpenFlow. The child lives as long as the app; `stopSpace` ends it. */
export function startSpace(port, { spawnFn = spawn, onLine = () => {} } = {}) {
  const child = spawnFn(WSL, startArgs(port), { windowsHide: true });
  let rest = '';
  const lines = (d) => { const parts = (rest + wslText(d)).split('\n'); rest = parts.pop(); parts.forEach(onLine); };
  child.stdout?.on('data', lines);
  child.stderr?.on('data', lines);
  return child;
}

/** Waits until the setup page answers. A process start has no other signal to wait for. */
export async function waitReady(url, { fetchFn = fetch, tries = 180, delayMs = 1000, alive = () => true } = {}) {
  for (let i = 0; i < tries; i++) {
    if (!alive()) throw new Error('OpenFlow stopped while it was starting.');
    try { if ((await fetchFn(`${url}/setup`, { signal: AbortSignal.timeout(3000) })).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error('OpenFlow did not start within 3 minutes.');
}

/** Stops only our own space. */
export function stopSpace(run = runWsl) {
  return run(['--terminate', SPACE]);
}

export function removeTemporary(cache) {
  rmSync(path.join(cache, ARCHIVE + '.part'), { force: true });
}

const lastLine = (text) => text.trim().split('\n').pop() ?? '';
