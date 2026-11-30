import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
import { keyWorks, newKeyPair } from '../src/lib/keys.js';
import { addKeyScript, DISABLE_PASSWORD_SCRIPT, installScript } from '../src/lib/remote.js';
import { firstOpenUrl, parseResult, parseStep } from '../src/lib/result.js';
import { isSameSite } from '../src/lib/window-rules.js';

test('a broken generated key is thrown away and another is made', () => {
  const good = newKeyPair();
  const other = newKeyPair();
  const pairs = [{ private: good.private, public: other.public }, { private: 'rubbish', public: good.public }, good];
  assert.equal(newKeyPair(() => pairs.shift()), good);
  for (let i = 0; i < 400; i++) assert.ok(keyWorks(newKeyPair(() => ssh2.utils.generateKeyPairSync('ed25519', { comment: 'openflow-desktop' }))));
});

test('result and step lines', () => {
  assert.deepEqual(parseStep('[2/4] Downloading OpenFlow...'), { step: 2, text: 'Downloading OpenFlow' });
  assert.equal(parseStep('Step 2'), null);
  assert.equal(parseResult('OpenFlow address: https://x.example.com'), null);
  assert.deepEqual(parseResult('OPENFLOW_RESULT {"url":"https://x.example.com/","setupCode":null}'), { url: 'https://x.example.com', setupCode: null });
  for (const bad of ['OPENFLOW_RESULT {', 'OPENFLOW_RESULT {"url":"file:///etc/passwd"}', 'OPENFLOW_RESULT {"url":"https://u:p@x.example.com"}', 'OPENFLOW_RESULT {"url":"https://x.example.com","setupCode":"a b"}']) {
    assert.throws(() => parseResult(bad));
  }
  assert.equal(firstOpenUrl({ url: 'https://x.example.com', setupCode: 'abc' }), 'https://x.example.com/setup#code=abc');
  assert.equal(firstOpenUrl({ url: 'https://x.example.com', setupCode: null }), 'https://x.example.com');
});

test('only the install’s own address stays in the window', () => {
  assert.ok(isSameSite('https://x.example.com/login?next=/', 'https://x.example.com'));
  for (const other of ['https://x.example.com.example.net/', 'http://x.example.com/', 'https://x.example.com:444/', 'file:///etc/passwd', 'https://x.example.com@other.example.net/', 'nonsense']) {
    assert.ok(!isSameSite(other, 'https://x.example.com'), other);
  }
});

// The two scripts run in a real shell, against a temporary folder and stand-in sshd and systemctl.
const unix = process.platform !== 'win32';
function fakeServer(passwordSetting) {
  const root = mkdtempSync(path.join(tmpdir(), 'openflow-sh-'));
  mkdirSync(path.join(root, 'bin'));
  const tool = (name, body) => { writeFileSync(path.join(root, 'bin', name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(root, 'bin', name), 0o755); };
  tool('sshd', `[ "$1" = -T ] && echo "passwordauthentication ${passwordSetting}"; exit 0`);
  tool('systemctl', `echo "$@" >> "${root}/systemctl.log"`);
  const env = { PATH: `${path.join(root, 'bin')}:/usr/bin:/bin`, HOME: root, OPENFLOW_SSHD_DIR: path.join(root, 'sshd.d') };
  return { root, sh: (script) => execFileSync('sh', ['-s'], { input: script, env, stdio: ['pipe', 'pipe', 'pipe'] }) };
}

test('adding the key keeps existing keys and adds it only once', { skip: !unix }, () => {
  const server = fakeServer('no');
  mkdirSync(path.join(server.root, '.ssh'));
  writeFileSync(path.join(server.root, '.ssh/authorized_keys'), 'ssh-rsa EXISTING owner'); // no final newline
  const { public: key } = newKeyPair();
  server.sh(addKeyScript(key)); server.sh(addKeyScript(key));
  assert.equal(readFileSync(path.join(server.root, '.ssh/authorized_keys'), 'utf8'), `ssh-rsa EXISTING owner\n${key.trim()}\n`);
  assert.throws(() => addKeyScript("ssh-ed25519 AAAA'; rm -rf /"));
});

test('password login is turned off, and undone if sshd would still allow it', { skip: !unix }, () => {
  const good = fakeServer('no');
  good.sh(DISABLE_PASSWORD_SCRIPT);
  assert.match(readFileSync(path.join(good.root, 'sshd.d/00-openflow.conf'), 'utf8'), /^PasswordAuthentication no$/m);
  assert.match(readFileSync(path.join(good.root, 'systemctl.log'), 'utf8'), /reload ssh/);
  const stubborn = fakeServer('yes');
  assert.throws(() => stubborn.sh(DISABLE_PASSWORD_SCRIPT), /still allows passwords/);
  assert.ok(!existsSync(path.join(stubborn.root, 'sshd.d/00-openflow.conf')));
  assert.ok(!existsSync(path.join(stubborn.root, 'systemctl.log')));
});

test('the install script is valid shell and downloads before it runs', { skip: !unix }, () => {
  execFileSync('sh', ['-n'], { input: installScript() });
  assert.match(installScript(), /-o "\$tmp"\nsh "\$tmp" --server/);
});

test('nothing the install script runs can swallow the rest of it from standard input', { skip: !unix }, () => {
  const server = fakeServer('no');
  const tool = (name, body) => { writeFileSync(path.join(server.root, 'bin', name), `#!/bin/sh\n${body}\n`); chmodSync(path.join(server.root, 'bin', name), 0o755); };
  // macOS and Linux keep these tools in different folders.
  const real = (name) => [`/bin/${name}`, `/usr/bin/${name}`].find((file) => existsSync(file));
  // A bare server: no curl until apt-get installs it, and both apt-get and the installer read whatever is on standard input.
  for (const name of ['sh', 'mktemp', 'rm', 'cat', 'chmod']) tool(name, `exec ${real(name)} "$@"`);
  tool('apt-get', `${real('cat')} > /dev/null
case "$*" in *" install "*) true ;; *) false ;; esac && { printf '#!/bin/sh\\nprintf "cat >/dev/null\\\\necho installer-ran \\\\$*\\\\n" > "$4"\\n' > "${server.root}/bin/curl"; ${real('chmod')} 755 "${server.root}/bin/curl"; }\ntrue`);
  // bash reads a piped script byte by byte, so a child that reads standard input shows up. dash reads ahead and can hide it.
  const output = execFileSync('/bin/bash', ['--posix', '-s'], { input: installScript(), env: { PATH: path.join(server.root, 'bin'), TMPDIR: server.root } }).toString();
  assert.match(output, /installer-ran --server/);
});
