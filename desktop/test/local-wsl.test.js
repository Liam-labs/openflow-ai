import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE, LOCAL_CHOICE_BUNDLED, LOCAL_CHOICE_DOWNLOAD, SPACE, findArchive, freePort, hasBundledArchive, importSpace, installWsl, localChoiceDescription, localState, startArgs, waitReady, wslText } from '../src/lib/local-wsl.js';
import { localOrigin, siteOrigin } from '../src/lib/result.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = () => mkdtempSync(path.join(tmpdir(), 'openflow-wsl-'));
/** A stand-in wsl.exe: answers from a table and records every call. */
function stubWsl(answers = {}) {
  const calls = [];
  const run = async (args) => { calls.push(args.join(' ')); return answers[args[0]] ?? { code: 0, text: '' }; };
  return { run, calls };
}

test('nothing in the app or its uninstaller can stop every Linux space on the PC', () => {
  const files = [...readdirSync(path.join(here, '../src'), { recursive: true }).map((f) => path.join(here, '../src', f)), path.join(here, '../build/uninstall.nsh')];
  for (const file of files.filter((f) => /\.(js|cjs|html|nsh)$/.test(f))) {
    assert.ok(!/--shutdown|\bshutdown\b/i.test(readFileSync(file, 'utf8')), `${file} mentions shutdown`);
  }
  assert.ok(!/--unregister(?! OpenFlow')/.test(readFileSync(path.join(here, '../build/uninstall.nsh'), 'utf8')));
});

test('which state the computer is in', async () => {
  assert.equal(await localState(stubWsl({ '--version': { code: 1, text: 'not installed' } }).run), 'no-wsl');
  assert.equal(await localState(stubWsl({ '--version': { code: null, text: '' } }).run), 'no-wsl');
  assert.equal(await localState(stubWsl({ '--list': { code: 0, text: 'Ubuntu\nDebian\n' } }).run), 'new');
  assert.equal(await localState(stubWsl({ '--list': { code: 0, text: `Ubuntu\n${SPACE}\n` } }).run), 'ready');
  // A name that only contains ours is someone else's space.
  assert.equal(await localState(stubWsl({ '--list': { code: 0, text: `${SPACE}-old\n` } }).run), 'new');
});

test('wsl.exe output in UTF-16 or UTF-8 reads the same', () => {
  assert.equal(wslText(Buffer.from('\uFEFFUbuntu\r\nOpenFlow\r\n', 'utf16le')), 'Ubuntu\nOpenFlow\n');
  assert.equal(wslText(Buffer.from('Ubuntu\nOpenFlow\n')), 'Ubuntu\nOpenFlow\n');
});

test('turning WSL on asks Windows for WSL alone, and says why it failed', async () => {
  const ok = stubWsl();
  await installWsl(ok.run);
  assert.deepEqual(ok.calls, ['--install --no-distribution']);
  await assert.rejects(installWsl(stubWsl({ '--install': { code: 1, text: 'line\nThe requested operation requires elevation.\n' } }).run), /requires elevation/);
});

test('import makes our own space from the archive and keeps Windows folders out of its PATH', async () => {
  const folder = path.join(dir(), 'wsl');
  const wsl = stubWsl();
  await importSpace({ archive: 'C:\\a\\openflow.tar.gz', folder, run: wsl.run });
  assert.equal(wsl.calls[0], `--import ${SPACE} ${folder} C:\\a\\openflow.tar.gz --version 2`);
  assert.match(wsl.calls[1], new RegExp(`^-d ${SPACE} -u root -- sh -c .*appendWindowsPath=false.*/etc/wsl.conf`));
  assert.ok(existsSync(folder));
  await assert.rejects(importSpace({ archive: 'x', folder, run: stubWsl({ '--import': { code: 1, text: 'Not enough space on the disk.' } }).run }), /Not enough space on the disk/);
});

test('OpenFlow starts as the image user, with the image settings, on the chosen port and no listener on every address', () => {
  const args = startArgs(3007);
  assert.deepEqual(args.slice(0, 8), ['-d', SPACE, '-u', 'node', '--cd', '/opt/openflow', '--', 'env']);
  assert.equal(args.at(-1), '/opt/openflow/docker/entrypoint.sh');
  for (const item of ['-i', 'PORT=3007', 'HOME=/data/home', 'DEVFLOW_BIND_HOST=127.0.0.1', 'OPENFLOW_PUBLIC_PORT=', 'NODE_ENV=production']) assert.ok(args.includes(item), item);
  assert.ok(!args.some((a) => /SERVER_MODE/.test(a)));
});

test('the first free port from 3000 is used', async () => {
  const taken = new Set([3000, 3001]);
  assert.equal(await freePort(3000, async (p) => !taken.has(p)), 3002);
  await assert.rejects(freePort(3000, async () => false), /No free port/);
});

test('the bundled archive wins; otherwise it downloads once and never keeps a cut-off file', async () => {
  const resources = dir();
  const cache = path.join(dir(), 'download');
  const never = async () => { throw new Error('should not download'); };
  readdirSync(resources);
  await import('node:fs').then(({ mkdirSync }) => mkdirSync(path.join(resources, 'bundle')));
  writeFileSync(path.join(resources, 'bundle', ARCHIVE), 'x');
  assert.equal(await findArchive({ resources, cache, fetchFn: never }), path.join(resources, 'bundle', ARCHIVE));

  const empty = dir();
  const seen = [];
  const body = new Blob(['abcdefghij']).stream();
  const got = await findArchive({ resources: empty, cache, onProgress: (p) => seen.push(p), fetchFn: async () => new Response(body, { headers: { 'content-length': '10' } }) });
  assert.equal(readFileSync(got, 'utf8'), 'abcdefghij');
  assert.equal(seen.at(-1), 100);
  assert.equal(await findArchive({ resources: empty, cache, fetchFn: never }), got);

  const other = path.join(dir(), 'download');
  await assert.rejects(findArchive({ resources: empty, cache: other, fetchFn: async () => new Response('gone', { status: 404 }) }), /HTTP 404/);
  assert.ok(!existsSync(path.join(other, ARCHIVE)));
});

test('waiting for the start gives up when OpenFlow stops', async () => {
  let n = 0;
  await waitReady('http://127.0.0.1:3000', { fetchFn: async () => ({ ok: ++n > 2 }), delayMs: 1 });
  assert.equal(n, 3);
  await assert.rejects(waitReady('http://127.0.0.1:3000', { fetchFn: async () => ({ ok: false }), delayMs: 1, alive: () => false }), /stopped while it was starting/);
});

test('only this computer’s own address may be plain http', () => {
  assert.equal(localOrigin('http://127.0.0.1:3002/setup'), 'http://127.0.0.1:3002');
  for (const bad of ['http://localhost:3000', 'http://192.168.1.5:3000', 'http://127.0.0.1', 'https://127.0.0.1:3000', 'http://u:p@127.0.0.1:3000']) assert.equal(localOrigin(bad), null, bad);
  assert.equal(siteOrigin('http://127.0.0.1:3002'), null);
});

test('first-screen local choice names the download and size when the archive is not bundled', async () => {
  const withBundle = dir();
  await import('node:fs').then(({ mkdirSync }) => mkdirSync(path.join(withBundle, 'bundle')));
  writeFileSync(path.join(withBundle, 'bundle', ARCHIVE), 'x');

  assert.equal(hasBundledArchive(withBundle), true);
  assert.equal(localChoiceDescription({ resources: withBundle }), LOCAL_CHOICE_BUNDLED);

  const withoutBundle = dir();
  assert.equal(hasBundledArchive(withoutBundle), false);
  const smallText = localChoiceDescription({ resources: withoutBundle });
  assert.equal(smallText, LOCAL_CHOICE_DOWNLOAD);
  assert.match(smallText, /download/i);
  assert.match(smallText, /1\.1\s*GB/i);

  // Default HTML copy matches the bundled sentence so the 1.2 GB build is unchanged.
  const html = readFileSync(path.join(here, '../src/installer/index.html'), 'utf8');
  assert.ok(html.includes(`<span id="pick-local-desc">${LOCAL_CHOICE_BUNDLED}</span>`));
});
