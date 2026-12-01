import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientGateway, probeSite, waitForSite } from '../src/lib/site-loader.js';

const origin = 'https://calm-otter-4821.my.openflow-ai.com';

test('isTransientGateway matches main-frame 502/503/504 on our origin only', () => {
  for (const statusCode of [502, 503, 504]) {
    assert.equal(isTransientGateway({ url: `${origin}/setup`, statusCode, resourceType: 'mainFrame' }, origin), true);
  }
  assert.equal(isTransientGateway({ url: `${origin}/setup`, statusCode: 200, resourceType: 'mainFrame' }, origin), false);
  assert.equal(isTransientGateway({ url: `${origin}/setup`, statusCode: 401, resourceType: 'mainFrame' }, origin), false);
  assert.equal(isTransientGateway({ url: `${origin}/api/health`, statusCode: 502, resourceType: 'xhr' }, origin), false);
  assert.equal(isTransientGateway({ url: 'https://other-site.example/setup', statusCode: 502, resourceType: 'mainFrame' }, origin), false);
});

test('probeSite treats any HTTP status below 500 as ready and retries 502/503/504 and TLS errors', async () => {
  for (const status of [200, 307, 401]) {
    const res = await probeSite(origin, { fetchPage: async () => ({ status }) });
    assert.equal(res.ok, true);
  }
  const badGateway = await probeSite(origin, { fetchPage: async () => ({ status: 502 }) });
  assert.equal(badGateway.ok, false);
  assert.equal(badGateway.retryable, true);
  assert.match(badGateway.reason, /502/);

  const tlsErr = await probeSite(origin, { fetchPage: async () => { throw new Error('ERR_SSL_PROTOCOL_ERROR'); } });
  assert.equal(tlsErr.ok, false);
  assert.equal(tlsErr.retryable, true);
  assert.match(tlsErr.reason, /ERR_SSL_PROTOCOL_ERROR/);
});

test('waitForSite retries through slow TLS and 502/503/504 until OpenFlow answers', async () => {
  const sequence = [
    () => { throw new Error('ERR_SSL_PROTOCOL_ERROR'); },
    () => ({ status: 502 }),
    () => ({ status: 503 }),
    () => ({ status: 504 }),
    () => ({ status: 200 }),
  ];
  let idx = 0;
  let t = 0;
  const res = await waitForSite({
    origin,
    fetchPage: async () => sequence[idx++](),
    timeoutMs: 30_000,
    intervalMs: 1_000,
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 5);
});

test('waitForSite stops with the last error on timeout and stops immediately when aborted', async () => {
  let t = 0;
  const timedOut = await waitForSite({
    origin,
    fetchPage: async () => ({ status: 502 }),
    timeoutMs: 4_000,
    intervalMs: 2_000,
    now: () => t,
    sleep: async (ms) => { t += ms; },
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.aborted, false);
  assert.match(timedOut.reason, /502/);

  const controller = new AbortController();
  let calls = 0;
  const aborted = await waitForSite({
    origin,
    fetchPage: async () => {
      calls++;
      controller.abort();
      throw new Error('ECONNREFUSED');
    },
    signal: controller.signal,
    timeoutMs: 30_000,
    intervalMs: 2_000,
  });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.aborted, true);
  assert.equal(calls, 1);
});
