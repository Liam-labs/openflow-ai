/**
 * The whole first run, and the guard that stops it locking the owner out:
 *   1. connect once with the password,
 *   2. make a new key, save it on this computer, put its public half on the server,
 *   3. close that connection and log in again with the saved key alone,
 *   4. only then turn password login off, and prove the key still logs in (undo if it does not),
 *   5. run the server installer over the key connection.
 * The password is used for one connection. It is never written, logged or sent anywhere else.
 */
import ssh2 from 'ssh2';
import { newKeyPair } from './keys.js';
import { addKeyScript, DISABLE_PASSWORD_SCRIPT, RESTORE_PASSWORD_SCRIPT, installScript } from './remote.js';
import { connect, run } from './ssh.js';
import { lineSplitter, parseResult, parseStep } from './result.js';

export function parseServer(input) {
  const text = String(input ?? '').trim().replace(/^ssh\s+/i, '').replace(/^root@/i, '');
  const match = /^(?:\[([0-9a-f:]+)\]|([a-z0-9.-]+)|([0-9a-f]*:[0-9a-f:]+))(?::(\d{1,5}))?$/i.exec(text);
  const port = Number(match?.[4] ?? 22);
  if (!match || port < 1 || port > 65535) throw new Error('Enter the server address as it appears in your provider’s email, for example 203.0.113.10.');
  const host = (match[1] ?? match[2] ?? match[3]).toLowerCase();
  return { host, port, id: `${host}:${port}` };
}

export async function install({ server, password, store, onEvent = () => {}, makeKey = newKeyPair, installUrl }) {
  const target = parseServer(server);
  const pinned = () => store.fingerprint(target.id);
  const seen = (fingerprint) => {
    if (!pinned()) store.rememberFingerprint(target.id, fingerprint);
    onEvent({ type: 'fingerprint', fingerprint });
  };
  const withKey = (privateKey) => connect({ ...target, auth: { privateKey }, expected: pinned(), onFingerprint: seen });

  onEvent({ type: 'stage', stage: 'connect' });
  let session = null;
  let passwordOff = false;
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
    onEvent({ type: 'stage', stage: 'secure' });
    try {
      await run(session, DISABLE_PASSWORD_SCRIPT);
      try {
        (await withKey(store.privateKey(target.id))).end();
      } catch (error) {
        await run(session, RESTORE_PASSWORD_SCRIPT);
        throw new Error(`The key stopped working after the change, so it was undone. (${error.message})`);
      }
      passwordOff = true;
      onEvent({ type: 'password-off' });
    } catch (error) {
      onEvent({ type: 'warning', message: `Password login is still on. ${error.message}` });
    }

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
      throw Object.assign(new Error(`The server installer stopped. ${error.message}`), { log: recent });
    }
    lines.end();
    if (badResult) throw badResult;
    if (!result) throw Object.assign(new Error('The server installer finished without a web address.'), { log: recent });
    store.saveUrl(result.url);
    return { ...result, passwordOff };
  } finally {
    session.end();
  }
}

function publicHalf(privateKey) {
  const parsed = ssh2.utils.parseKey(privateKey);
  if (parsed instanceof Error) throw new Error('The saved key could not be read.');
  return `ssh-ed25519 ${parsed.getPublicSSH().toString('base64')} openflow-desktop`;
}
