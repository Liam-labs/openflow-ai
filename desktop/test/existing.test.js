import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connectExisting, existingOrigin, validateExistingUrl } from '../src/lib/existing.js';
import { createStore } from '../src/lib/store.js';
import { entryAddress } from '../src/lib/setup-code.js';

function startStubHttp(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('existingOrigin accepts https remote addresses and http loopback addresses only', () => {
  assert.equal(existingOrigin('https://openflow.example.com'), 'https://openflow.example.com');
  assert.equal(existingOrigin('  https://openflow.example.com/operations?tab=1#top  '), 'https://openflow.example.com');
  assert.equal(existingOrigin('https://openflow.example.com:8443/login'), 'https://openflow.example.com:8443');
  assert.equal(existingOrigin('http://localhost:3000/operations'), 'http://localhost:3000');
  assert.equal(existingOrigin('http://localhost'), 'http://localhost');
  assert.equal(existingOrigin('http://127.0.0.1:3000/setup'), 'http://127.0.0.1:3000');
  assert.equal(existingOrigin('http://127.0.0.1'), 'http://127.0.0.1');
  assert.equal(existingOrigin('http://[::1]:3000/'), 'http://[::1]:3000');
  assert.equal(existingOrigin('https://localhost:3000'), 'https://localhost:3000');

  for (const bad of [
    '',
    '   ',
    'openflow.example.com',
    'http://openflow.example.com',
    'http://openflow.example.com:3000',
    'http://192.168.1.10:3000',
    'http://10.0.0.5:3000',
    'http://localhost.example.com:3000',
    'https://user:pass@openflow.example.com',
    'http://user:pass@localhost:3000',
    'file:///etc/passwd',
    'ftp://openflow.example.com',
    'javascript:alert(1)',
  ]) {
    assert.equal(existingOrigin(bad), null, `expected null for ${bad}`);
    assert.equal(validateExistingUrl(bad).ok, false, `expected invalid for ${bad}`);
  }
});

test('validateExistingUrl gives a clear reason for non-https remote URLs', () => {
  const result = validateExistingUrl('http://openflow.example.com');
  assert.equal(result.ok, false);
  assert.match(result.error, /https:\/\//i);
});

test('stub server: connectExisting verifies, saves with no SSH key, and reopens directly', async () => {
  const stub = await startStubHttp((req, res) => {
    if (req.url === '/api/auth/setup') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ needsSetup: false, serverMode: true, commands: { setupCode: 'x', setPassword: 'y', inFolder: false } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'openflow-existing-'));
  try {
    const store = createStore(dir);
    // Even if an earlier VPS fingerprint existed, switching to an existing OpenFlow clears store.server().
    store.rememberFingerprint('203.0.113.10:22', 'SHA256:old-fingerprint');

    const result = await connectExisting({ address: `${stub.url}/operations`, store });
    assert.deepEqual(result, { ok: true, origin: stub.url });
    assert.equal(store.url(), stub.url);
    assert.equal(store.server(), null);
    assert.equal(store.localPort(), null);
    assert.equal(existsSync(path.join(dir, 'keys')), false, 'no SSH key folder should be created');

    // Reopen with a fresh store instance (as after app restart): opens straight to the site with no SSH key.
    const reopened = createStore(dir);
    assert.equal(reopened.url(), stub.url);
    assert.equal(reopened.server(), null);
    const entry = await entryAddress({ origin: reopened.url(), store: reopened, fetchPage: fetch });
    assert.deepEqual(entry, { address: stub.url, error: null });
  } finally {
    await stub.close();
  }
});

test('stub server: non-OpenFlow address is refused and nothing is saved', async () => {
  const stub = await startStubHttp((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ hello: 'world' }));
  });
  const dir = mkdtempSync(path.join(tmpdir(), 'openflow-not-openflow-'));
  try {
    const store = createStore(dir);
    const result = await connectExisting({ address: stub.url, store });
    assert.equal(result.ok, false);
    assert.match(result.error, /did not answer as OpenFlow/i);
    assert.equal(store.url(), null);
  } finally {
    await stub.close();
  }
});
