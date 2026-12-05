import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore } from '../src/lib/store.js';
import { createPermissionHandlers } from '../src/lib/permissions.js';

function withTempStore(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'openflow-perm-'));
  try {
    return fn(createStore(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const askOnce = (handler, permission, details) =>
  new Promise((resolve) => handler.request(null, permission, resolve, details));

test('allows microphone for saved address after Yes and remembers without asking again', async () => {
  await withTempStore(async (store) => {
    const asked = [];
    const handlers = createPermissionHandlers({
      allowedOrigin: 'https://openflow.example.com',
      store,
      ask: async (origin) => { asked.push(origin); return true; },
    });

    // Before answering, check returns false so Chromium triggers the request prompt.
    assert.equal(
      handlers.check(null, 'media', 'https://openflow.example.com/', {
        isMainFrame: true,
        mediaType: 'audio',
        securityOrigin: 'https://openflow.example.com/',
        requestingUrl: 'https://openflow.example.com/operations',
      }),
      false,
    );

    const first = await askOnce(handlers, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      securityOrigin: 'https://openflow.example.com/',
      requestingUrl: 'https://openflow.example.com/operations',
    });
    assert.equal(first, true);
    assert.deepEqual(asked, ['https://openflow.example.com']);
    assert.equal(store.microphone('https://openflow.example.com'), true);

    // Subsequent check and request succeed immediately without asking again.
    assert.equal(
      handlers.check(null, 'media', 'https://openflow.example.com/', {
        isMainFrame: true,
        mediaType: 'audio',
        securityOrigin: 'https://openflow.example.com/',
        requestingUrl: 'https://openflow.example.com/operations',
      }),
      true,
    );
    const second = await askOnce(handlers, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      securityOrigin: 'https://openflow.example.com/',
      requestingUrl: 'https://openflow.example.com/',
    });
    assert.equal(second, true);
    assert.equal(asked.length, 1);
  });
});

test('refuses microphone for saved address after No and remembers without asking again', async () => {
  await withTempStore(async (store) => {
    let askCount = 0;
    const handlers = createPermissionHandlers({
      allowedOrigin: 'http://localhost:3000',
      store,
      ask: async () => { askCount += 1; return false; },
    });

    const first = await askOnce(handlers, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      securityOrigin: 'http://localhost:3000/',
      requestingUrl: 'http://localhost:3000/',
    });
    assert.equal(first, false);
    assert.equal(askCount, 1);
    assert.equal(store.microphone('http://localhost:3000'), false);

    const second = await askOnce(handlers, 'media', {
      isMainFrame: true,
      mediaTypes: ['audio'],
      securityOrigin: 'http://localhost:3000/',
      requestingUrl: 'http://localhost:3000/',
    });
    assert.equal(second, false);
    assert.equal(askCount, 1);
    assert.equal(
      handlers.check(null, 'media', 'http://localhost:3000/', {
        isMainFrame: true,
        mediaType: 'audio',
        securityOrigin: 'http://localhost:3000/',
      }),
      false,
    );
  });
});

test('refuses camera (video or audio+video) without prompting even after microphone was allowed', async () => {
  await withTempStore(async (store) => {
    store.saveMicrophone('https://openflow.example.com', true);
    let asked = false;
    const handlers = createPermissionHandlers({
      allowedOrigin: 'https://openflow.example.com',
      store,
      ask: async () => { asked = true; return true; },
    });

    assert.equal(
      await askOnce(handlers, 'media', {
        isMainFrame: true,
        mediaTypes: ['video'],
        securityOrigin: 'https://openflow.example.com/',
        requestingUrl: 'https://openflow.example.com/',
      }),
      false,
    );
    assert.equal(
      await askOnce(handlers, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio', 'video'],
        securityOrigin: 'https://openflow.example.com/',
        requestingUrl: 'https://openflow.example.com/',
      }),
      false,
    );
    assert.equal(
      handlers.check(null, 'media', 'https://openflow.example.com/', {
        isMainFrame: true,
        mediaType: 'video',
        securityOrigin: 'https://openflow.example.com/',
      }),
      false,
    );
    assert.equal(asked, false);
  });
});

test('refuses microphone for another address and for subframes', async () => {
  await withTempStore(async (store) => {
    store.saveMicrophone('https://openflow.example.com', true);
    let asked = false;
    const handlers = createPermissionHandlers({
      allowedOrigin: 'https://openflow.example.com',
      store,
      ask: async () => { asked = true; return true; },
    });

    // Different address
    assert.equal(
      await askOnce(handlers, 'media', {
        isMainFrame: true,
        mediaTypes: ['audio'],
        securityOrigin: 'https://other.example.com/',
        requestingUrl: 'https://other.example.com/',
      }),
      false,
    );
    assert.equal(
      handlers.check(null, 'media', 'https://other.example.com/', {
        isMainFrame: true,
        mediaType: 'audio',
        securityOrigin: 'https://other.example.com/',
      }),
      false,
    );

    // Subframe from another address
    assert.equal(
      await askOnce(handlers, 'media', {
        isMainFrame: false,
        mediaTypes: ['audio'],
        securityOrigin: 'https://other.example.com/',
        requestingUrl: 'https://other.example.com/embed',
      }),
      false,
    );

    // Even a same-origin subframe is refused (top page only)
    assert.equal(
      await askOnce(handlers, 'media', {
        isMainFrame: false,
        mediaTypes: ['audio'],
        securityOrigin: 'https://openflow.example.com/',
        requestingUrl: 'https://openflow.example.com/embed',
      }),
      false,
    );
    assert.equal(
      handlers.check(null, 'media', 'https://openflow.example.com/', {
        isMainFrame: false,
        mediaType: 'audio',
        securityOrigin: 'https://openflow.example.com/',
      }),
      false,
    );
    assert.equal(asked, false);
  });
});

test('keeps clipboard-sanitized-write allowed and refuses other permissions', async () => {
  await withTempStore(async (store) => {
    const handlers = createPermissionHandlers({
      allowedOrigin: 'https://openflow.example.com',
      store,
      ask: async () => true,
    });

    assert.equal(handlers.check(null, 'clipboard-sanitized-write', 'https://openflow.example.com/', { isMainFrame: true }), true);
    assert.equal(await askOnce(handlers, 'clipboard-sanitized-write', { isMainFrame: true }), true);

    for (const perm of ['notifications', 'geolocation', 'display-capture', 'mediaKeySystem']) {
      assert.equal(handlers.check(null, perm, 'https://openflow.example.com/', { isMainFrame: true }), false);
      assert.equal(await askOnce(handlers, perm, { isMainFrame: true, requestingUrl: 'https://openflow.example.com/' }), false);
    }
  });
});

test('deduplicates concurrent microphone prompts and supports clearing the saved answer', async () => {
  await withTempStore(async (store) => {
    let askCount = 0;
    const handlers = createPermissionHandlers({
      allowedOrigin: 'http://localhost:3000',
      store,
      ask: async () => {
        askCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return true;
      },
    });

    const details = {
      isMainFrame: true,
      mediaTypes: ['audio'],
      securityOrigin: 'http://localhost:3000/',
      requestingUrl: 'http://localhost:3000/',
    };
    const [a, b] = await Promise.all([
      askOnce(handlers, 'media', details),
      askOnce(handlers, 'media', details),
    ]);
    assert.equal(a, true);
    assert.equal(b, true);
    assert.equal(askCount, 1);

    // Clearing removes only that address so the next request asks again.
    store.clearMicrophone('http://localhost:3000');
    assert.equal(store.microphone('http://localhost:3000'), null);
    const afterClear = await askOnce(handlers, 'media', details);
    assert.equal(afterClear, true);
    assert.equal(askCount, 2);
  });
});
