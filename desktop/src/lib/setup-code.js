/**
 * A new user can close the app before pressing Open, or leave the setup page for more than an hour. Either way the
 * installer's one-time code is gone: the app never saves it. While the server still has no login, the app asks the
 * server for a new one over SSH with its own key. The code stays in memory and is never logged or saved.
 */
import { connect, run } from './ssh.js';
import { SETUP_CODE_SCRIPT } from './remote.js';
import { firstOpenUrl, isSetupCode } from './result.js';

/** True only when the site itself says it is a server install with no login yet. Any doubt is false. */
export async function needsLogin(origin, fetchPage, timeoutMs = 10_000) {
  try {
    const response = await fetchPage(`${origin}/api/auth/setup`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const status = await response.json();
    return status.serverMode === true && status.needsSetup === true;
  } catch { return false; }
}

/** A fresh code from the server this install lives on. */
export async function newSetupCode(store) {
  const target = store.server();
  const privateKey = target && store.privateKey(target.id);
  const expected = target && store.fingerprint(target.id);
  // Without a remembered fingerprint the app signs in to nothing.
  if (!privateKey || !expected) throw new Error('The app has no saved key for this server.');
  const session = await connect({ host: target.host, port: target.port, auth: { privateKey }, expected });
  try {
    let output = '';
    await run(session, SETUP_CODE_SCRIPT, (chunk) => { output += chunk; });
    const code = output.trim().split('\n').pop();
    if (!isSetupCode(code)) throw new Error('The server did not send a setup code.');
    return code;
  } finally {
    session.end();
  }
}

/** Where to send the user: the setup page with a fresh code while there is no login, otherwise their OpenFlow. */
export async function entryAddress({ origin, store, fetchPage }) {
  if (!(await needsLogin(origin, fetchPage))) return { address: origin, error: null };
  try {
    return { address: firstOpenUrl({ url: origin, setupCode: await newSetupCode(store) }), error: null };
  } catch (error) {
    // The setup page itself says how to get a code by hand.
    return { address: `${origin}/setup`, error: error.message };
  }
}

/** The page's attempt to create the login was refused because its code is wrong or has run out. */
export function isRefusedCode(details, origin) {
  return details.method === 'POST' && details.statusCode === 401 && details.url === `${origin}/api/auth/setup`;
}
