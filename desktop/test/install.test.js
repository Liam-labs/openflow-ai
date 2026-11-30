import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { install, parseServer } from '../src/lib/install.js';
import { createStore } from '../src/lib/store.js';
import { errorLine } from '../src/lib/result.js';
import { stubVps, PASSWORD, CODE } from './stub-server.js';

const newDir = () => mkdtempSync(path.join(tmpdir(), 'openflow-desktop-'));
const everyFile = (dir) => readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => statSync(f).isFile());

async function withVps(options, body) {
  const vps = await stubVps(options);
  const dir = newDir();
  const events = [];
  const go = (extra = {}) => install({ server: vps.address, password: PASSWORD, store: createStore(dir), onEvent: (e) => events.push(e), ...extra });
  try { await body({ vps, dir, events, go }); } finally { await vps.close(); }
}

test('password used once, key-only login proven, password login turned off only after it', () => withVps({}, async ({ vps, dir, events, go }) => {
  const result = await go();
  assert.deepEqual(vps.state.events, [
    'login:password', 'password:add-key',
    'login:key', 'key:install', // the install runs before password login is touched
    'login:key', 'key:disable-password',
    'login:key', // still able to get in after the change
  ]);
  assert.equal(vps.state.passwordsSeen, 1);
  assert.equal(vps.state.passwordLogin, false);
  assert.deepEqual(result, { url: 'https://amber-fox.example.com', setupCode: CODE, passwordOff: true });
  assert.deepEqual(events.filter((e) => e.type === 'step').map((e) => e.step), [1, 2, 3]);
  assert.equal(events.find((e) => e.type === 'fingerprint').fingerprint, vps.fingerprint);
  assert.ok(!JSON.stringify(events).includes(CODE), 'the setup code never reaches the progress log');
  for (const file of everyFile(dir)) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes(PASSWORD), `password found in ${file}`);
    assert.ok(!text.includes(CODE), `setup code found in ${file}`);
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0, `${file} is readable by others`);
  }
}));

test('a key that never reaches the server leaves password login on', () => withVps({ dropKey: true }, async ({ vps, go }) => {
  await assert.rejects(go(), /password login was left on\. Nothing is locked/);
  assert.equal(vps.state.passwordLogin, true);
  assert.ok(!vps.state.events.some((e) => /disable-password|install/.test(e)));
}));

test('a failed install leaves password login on and shows the line that explains it', () => {
  const installOutput = [
    '[1/4] Installing required server packages (Docker, Compose, Caddy, git)...',
    'debconf: delaying package configuration, since apt-utils is not installed',
    'Setting up liberror-perl (0.17029-2) ...',
    'E: Unable to locate package docker-compose-plugin',
    'Reading package lists...',
    '',
  ].join('\n');
  return withVps({ installOutput, installExit: 100 }, async ({ vps, go }) => {
    await assert.rejects(go(), { message: 'The server installer stopped. E: Unable to locate package docker-compose-plugin' });
    assert.equal(vps.state.passwordLogin, true);
    assert.ok(!vps.state.events.some((e) => /disable-password/.test(e)));
  });
});

test('the red message is the last failure line, or else the last line', () => {
  assert.equal(errorLine(['E: first', 'ERROR: failed to solve: no space left on device', 'tidying up']), 'ERROR: failed to solve: no space left on device');
  assert.equal(errorLine(['[3/4] Configuring...', 'Address provisioning did not finish', '  ']), 'Address provisioning did not finish');
  assert.equal(errorLine(["install: this server runs Debian 11.", '  Nothing was changed.']), 'install: this server runs Debian 11.');
  assert.equal(errorLine([]), null);
});

test('if the key stops working after the change, the change is undone', () => {
  const refuseKeys = (state) => !state.passwordLogin;
  return withVps({ refuseKeys }, async ({ vps, events, go }) => {
    // The key must work for the install, then stop once password login is off.
    const result = await go();
    assert.ok(vps.state.events.includes('key:restore-password'));
    assert.equal(vps.state.passwordLogin, true);
    assert.equal(result.passwordOff, false);
    assert.match(events.find((e) => e.type === 'warning').message, /Password login is still on/);
  });
});

test('a server that cannot turn password login off is installed with a clear warning', () => withVps({ disableFails: true }, async ({ events, go }) => {
  assert.equal((await go()).passwordOff, false);
  assert.match(events.find((e) => e.type === 'warning').message, /still allows passwords/);
}));

test('a different fingerprint is refused before any password is sent', () => withVps({}, async ({ vps, dir, go }) => {
  createStore(dir).rememberFingerprint(vps.address, 'SHA256:somethingElseEntirely');
  await assert.rejects(go(), /fingerprint has changed/);
  assert.equal(vps.state.passwordsSeen, 0);
  assert.deepEqual(vps.state.events, []);
}));

test('a wrong password changes nothing', () => withVps({}, async ({ vps, go }) => {
  await assert.rejects(go({ password: 'wrong' }), /did not accept that password/);
  assert.deepEqual(vps.state.events, []);
  assert.equal(vps.state.passwordLogin, true);
}));

test('a second run after a failed install gets in with the saved key, without the password', () => {
  const options = { installExit: 1 };
  return withVps(options, async ({ vps, go }) => {
    await assert.rejects(go(), /server installer stopped/);
    options.installExit = 0;
    const seen = vps.state.passwordsSeen;
    assert.equal((await go({ password: '' })).url, 'https://amber-fox.example.com');
    assert.equal(vps.state.passwordsSeen, seen);
  });
});

test('an installer that ends without a result, or with a plain http address, is an error', async () => {
  await withVps({ installOutput: '[1/4] Installing...\n' }, async ({ go }) => { await assert.rejects(go(), /without a web address/); });
  await withVps({ installOutput: 'OPENFLOW_RESULT {"url":"http://x.example.com","setupCode":null}\n' }, async ({ go }) => { await assert.rejects(go(), /secure \(https\)/); });
});

test('server addresses', () => {
  assert.deepEqual(parseServer(' root@203.0.113.10 '), { host: '203.0.113.10', port: 22, id: '203.0.113.10:22' });
  assert.equal(parseServer('ssh root@vps.example.com:2222').port, 2222);
  assert.equal(parseServer('[2001:db8::1]:22').host, '2001:db8::1');
  assert.equal(parseServer('2001:db8::1').port, 22);
  for (const bad of ['', 'https://x.example.com', 'admin@host', 'a b', 'host:99999']) assert.throws(() => parseServer(bad), /Enter the server address/);
});
