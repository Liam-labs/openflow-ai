/**
 * The whole first run, and the guard that stops it locking the owner out:
 *   1. connect once with the password,
 *   2. make a new key, save it on this computer, put its public half on the server,
 *   3. close that connection and log in again with the saved key alone,
 *   4. run the server installer over the key connection,
 *   5. only when it has succeeded, turn password login off, and prove the key still logs in (undo if it does not).
 * The password is used for one connection. It is never written, logged or sent anywhere else.
 */
import ssh2 from 'ssh2';
import { newKeyPair } from './keys.js';
import { addKeyScript, DISABLE_PASSWORD_SCRIPT, RESTORE_PASSWORD_SCRIPT, installScript } from './remote.js';
import { connect, run } from './ssh.js';
import { errorLine, lineSplitter, parseResult, parseStep } from './result.js';

export function parseServer(input) {
  const text = String(input ?? '').trim().replace(/^ssh\s+/i, '').replace(/^root@/i, '');
  const match = /^(?:\[([0-9a-f:]+)\]|([a-z0-9.-]+)|([0-9a-f]*:[0-9a-f:]+))(?::(\d{1,5}))?$/i.exec(text);
  const port = Number(match?.[4] ?? 22);
  if (!match || port < 1 || port > 65535) throw new Error('Enter the server address as it appears in your provider’s email, for example 203.0.113.10.');
  const host = (match[1] ?? match[2] ?? match[3]).toLowerCase();
  return { host, port, id: `${host}:${port}` };
}

export async function install({ server, password, store, onEvent = () => {}, makeKey = newKeyPair, installUrl, retryDelayMs = 2000 }) {
  const target = parseServer(server);
  const pinned = () => store.fingerprint(target.id);
  const seen = (fingerprint) => {
    if (!pinned()) store.rememberFingerprint(target.id, fingerprint);
    onEvent({ type: 'fingerprint', fingerprint });
  };
  const withKey = (privateKey) => connect({ ...target, auth: { privateKey }, expected: pinned(), onFingerprint: seen });

  onEvent({ type: 'stage', stage: 'connect' });
  let session = null;
  const saved = store.privateKey(target.id);
  if (saved) {
    // A second run: password login may already be off, so the app's own key is tried first.
    session = await withKey(saved).catch((error) => { if (error.code !== 'auth') throw error; return null; });
  }
  if (!session) {
    if (!password) throw new Error('Enter the root password from your provider’s email.');
    const first = await connect({ ...target, auth: { password }, expected: pinned(), onFingerprint: seen });
    let key;
    try {
      onEvent({ type: 'stage', stage: 'secure' });
      // A key from an earlier attempt is reused. A new one is on disk before the server hears about it.
      let privateKey = saved;
      let publicKey = saved ? publicHalf(saved) : null;
      if (!privateKey) {
        const pair = makeKey();
        store.savePrivateKey(target.id, pair.private);
        privateKey = pair.private;
        publicKey = pair.public;
      }
      await run(first, addKeyScript(publicKey));
      key = store.privateKey(target.id);
    } finally {
      first.end();
    }
    try {
      session = await withKey(key);
    } catch (error) {
      throw new Error(`The new key did not log in, so password login was left on. Nothing is locked. (${error.message})`);
    }
  }

  try {
    onEvent({ type: 'stage', stage: 'install' });
    let result = null;
    let badResult = null;
    const recent = [];
    const lines = lineSplitter((line) => {
      try {
        const found = parseResult(line);
        if (found) { result = found; return; } // never logged: it holds the setup code
      } catch (error) { badResult = error; return; }
      recent.push(line);
      if (recent.length > 40) recent.shift();
      const step = parseStep(line);
      if (step) onEvent({ type: 'step', ...step });
      onEvent({ type: 'log', line });
    });
    try {
      await run(session, installScript(installUrl), (chunk) => lines.push(chunk));
    } catch (error) {
      lines.end();
      throw Object.assign(new Error(`The server installer stopped. ${errorLine(recent) ?? error.message}`), { log: recent });
    }
    lines.end();
    if (badResult) throw badResult;
    if (!result) throw Object.assign(new Error('The server installer finished without a web address.'), { log: recent });
    store.saveUrl(result.url, target.id);
    // Only now: a failed install must leave password login as the user found it.
    onEvent({ type: 'stage', stage: 'lock' });
    const passwordOff = await turnPasswordOff({ withKey, key: () => store.privateKey(target.id), onEvent, retryDelayMs });
    return { ...result, passwordOff };
  } finally {
    session.end();
  }
}

/**
 * Turns password login off over a fresh key connection, then proves the key still logs in, or undoes the change.
 * It never throws: OpenFlow is already installed, so a problem here is a warning.
 */
async function turnPasswordOff({ withKey, key, onEvent, retryDelayMs }) {
  let session = null;
  try {
    session = await withKey(key());
    await run(session, DISABLE_PASSWORD_SCRIPT);
    try {
      (await reconnect(() => withKey(key()), retryDelayMs)).end();
    } catch (error) {
      await run(session, RESTORE_PASSWORD_SCRIPT);
      throw new Error(`The key stopped working after the change, so it was undone. (${error.message})`);
    }
    onEvent({ type: 'password-off' });
    return true;
  } catch (error) {
    onEvent({ type: 'warning', message: `Password login is still on. ${error.message}` });
    return false;
  } finally {
    session?.end();
  }
}

/** The SSH service has just reloaded, so a dropped or refused connection gets two more tries. A refused key does not. */
async function reconnect(open, delayMs) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await open();
    } catch (error) {
      if (error.code !== 'network' || attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function publicHalf(privateKey) {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw new Error('The saved key could not be read.');
  return `ssh-ed25519 ${parsed.getPublicSSH().toString('base64')} openflow-desktop`;
}
