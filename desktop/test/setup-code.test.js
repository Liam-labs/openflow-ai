import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { install } from '../src/lib/install.js';
import { createStore } from '../src/lib/store.js';
import { entryAddress, isRefusedCode } from '../src/lib/setup-code.js';
import { stubVps, PASSWORD, CODE } from './stub-server.js';

const ORIGIN = 'https://amber-fox.example.com';
const site = (body, ok = true) => async () => ({ ok, json: async () => body });
const noLogin = site({ serverMode: true, needsSetup: true });
const everyFile = (dir) => readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => statSync(f).isFile());

async function installed(options, body) {
  const vps = await stubVps(options);
  const dir = mkdtempSync(path.join(tmpdir(), 'openflow-desktop-'));
  try {
    await install({ server: vps.address, password: PASSWORD, store: createStore(dir) });
    // A new store, as after the app was closed and opened again.
    await body({ vps, dir, store: createStore(dir) });
  } finally { await vps.close(); }
}

test('closed before Open: reopening gets a new code with the saved key and fills it in', () => installed({}, async ({ vps, dir, store }) => {
  const seen = vps.state.passwordsSeen;
  const entry = await entryAddress({ origin: ORIGIN, store, fetchPage: noLogin });
  assert.deepEqual(entry, { address: `${ORIGIN}/setup#code=${CODE}`, error: null });
  assert.equal(vps.state.events.at(-1), 'key:setup-code');
  assert.equal(vps.state.passwordsSeen, seen);
  for (const file of everyFile(dir)) assert.ok(!readFileSync(file, 'utf8').includes(CODE), `setup code found in ${file}`);
}));

test('once there is a login, or when in doubt, the app opens the site and asks the server for nothing', () => installed({}, async ({ vps, store }) => {
  const before = vps.state.events.length;
  const doubts = [site({ serverMode: true, needsSetup: false }), site({ serverMode: false, needsSetup: true }), site({}, false), async () => { throw new Error('offline'); }];
  for (const fetchPage of doubts) assert.deepEqual(await entryAddress({ origin: ORIGIN, store, fetchPage }), { address: ORIGIN, error: null });
  assert.equal(vps.state.events.length, before);
}));

test('a server that cannot give a code still opens the setup page, which says how to get one', () => {
  const options = {};
  return installed(options, async ({ store }) => {
    options.setupCode = () => 'Error: No such container: openflow';
    assert.deepEqual(await entryAddress({ origin: ORIGIN, store, fetchPage: noLogin }), { address: `${ORIGIN}/setup`, error: 'The server did not send a setup code.' });
  });
});

test('an expired code: only the refused attempt to create the login asks for a new one', () => {
  const refused = { method: 'POST', statusCode: 401, url: `${ORIGIN}/api/auth/setup` };
  assert.ok(isRefusedCode(refused, ORIGIN));
  for (const other of [{ ...refused, statusCode: 200 }, { ...refused, method: 'GET' }, { ...refused, url: `${ORIGIN}/api/auth/login` }, { ...refused, url: 'https://other.example.com/api/auth/setup' }]) {
    assert.ok(!isRefusedCode(other, ORIGIN));
  }
});
