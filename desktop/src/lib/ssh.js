import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';

const { Client } = ssh2;

/** The same text `ssh-keygen -lf` shows. */
export function fingerprintOf(hostKey) {
  return 'SHA256:' + createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
}

/**
 * One SSH connection as root, with either a password or a key. When a fingerprint is already remembered, any other
 * one is refused during the handshake, before a password or key is offered.
 */
export function connect({ host, port, auth, expected, onFingerprint, timeoutMs = 20_000 }) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let mismatch = null;
    let offered = null;
    let settled = false;
    const fail = (error) => { if (!settled) { settled = true; client.end(); reject(error); } };
    client.on('ready', () => { settled = true; onFingerprint?.(offered); resolve(client); });
    client.on('error', (error) => {
      if (mismatch) return fail(Object.assign(new Error(mismatch), { code: 'fingerprint' }));
      if (error.level === 'client-authentication') {
        return fail(Object.assign(new Error(auth.password ? 'The server did not accept that password.' : 'The server did not accept the app’s key.'), { code: 'auth' }));
      }
      fail(Object.assign(new Error(`Could not connect to the server. ${error.message}`), { code: 'network' }));
    });
    client.on('close', () => fail(Object.assign(new Error('The server closed the connection.'), { code: 'network' })));
    // Some providers ask for the password as a "keyboard-interactive" question.
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => finish(prompts.map(() => auth.password ?? '')));
    client.connect({
      host, port, username: 'root', readyTimeout: timeoutMs, keepaliveInterval: 15_000, keepaliveCountMax: 8,
      ...(auth.password ? { password: auth.password, tryKeyboard: true, authHandler: ['password', 'keyboard-interactive'] }
        : { privateKey: auth.privateKey, authHandler: ['publickey'] }),
      hostVerifier: (hostKey) => {
        offered = fingerprintOf(hostKey);
        if (expected && offered !== expected) {
          mismatch = `This server's fingerprint has changed (saved ${expected}, now ${offered}). Another machine may be answering at this address, so the app did not sign in.`;
          return false;
        }
        return true;
      },
    });
  });
}

/** Runs one script through `sh` on the server. The script goes over standard input, not the command line. */
export function run(client, script, onData) {
  return new Promise((resolve, reject) => {
    client.exec('sh -s', (error, channel) => {
      if (error) return reject(error);
      let errors = '';
      let code = null;
      channel.on('data', (data) => onData?.(data.toString('utf8')));
      channel.stderr.on('data', (data) => { errors = (errors + data.toString('utf8')).slice(-2000); });
      channel.on('exit', (status) => { code = status; });
      channel.on('close', () => (code === 0 ? resolve() : reject(new Error(errors.trim().split('\n').pop() || (code === null ? 'The connection was lost.' : `It ended with code ${code}.`)))));
      channel.end(script);
    });
  });
}
