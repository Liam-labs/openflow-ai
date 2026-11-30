/** A stand-in VPS: a real SSH server (ssh2) that keeps its own authorized keys and password switch, and records every event. */
import ssh2 from 'ssh2';
import { fingerprintOf } from '../src/lib/ssh.js';
import { newKeyPair } from '../src/lib/keys.js';

const { Server, utils } = ssh2;
export const PASSWORD = 'correct horse battery';
export const CODE = 'A1b2-C3d4_E5f6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u';

export async function stubVps(options = {}) {
  const hostKey = newKeyPair();
  const state = { events: [], authorized: [], passwordLogin: true, connections: new Set(), passwordsSeen: 0 };
  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    state.connections.add(client);
    let how = null;
    client.on('error', () => {});
    client.on('close', () => state.connections.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password') {
        state.passwordsSeen += 1;
        if (state.passwordLogin && ctx.password === PASSWORD) { how = 'password'; return ctx.accept(); }
      } else if (ctx.method === 'publickey' && !options.refuseKeys?.(state)) {
        const known = state.authorized.map((line) => utils.parseKey(line)).find((key) => key.getPublicSSH().equals(ctx.key.data));
        if (known) {
          if (!ctx.signature) return ctx.accept(); // the client is asking whether this key would do
          if (known.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) { how = 'key'; return ctx.accept(); }
        }
      }
      ctx.reject(state.passwordLogin ? ['password', 'publickey'] : ['publickey']);
    });
    client.on('ready', () => {
      state.events.push(`login:${how}`);
      client.on('session', (accept) => accept().on('exec', (acceptExec) => {
        const channel = acceptExec();
        let script = '';
        channel.on('data', (data) => { script += data; });
        channel.on('end', () => {
          const name = /^# openflow:([a-z-]+)/.exec(script)?.[1] ?? 'unknown';
          state.events.push(`${how}:${name}`);
          let code = 0;
          if (name === 'add-key' && !options.dropKey) state.authorized.push(/printf '%s\\n' '(ssh-ed25519 [^']+)'/.exec(script)[1]);
          if (name === 'disable-password') {
            if (options.disableFails) { channel.stderr.write('sshd still allows passwords with the new settings\n'); code = 1; } else state.passwordLogin = false;
          }
          if (name === 'restore-password') state.passwordLogin = true;
          if (name === 'setup-code') {
            const issued = options.setupCode ? options.setupCode() : CODE;
            channel.write(`${issued}\n`);
          }
          if (name === 'install') {
            const output = options.installOutput ?? [
              '[1/4] Installing required server packages (Docker, Compose, Caddy, git)...', '[2/4] Downloading OpenFlow...',
              '[3/4] Configuring HTTPS, managed hostname, and container...', 'OpenFlow address: https://amber-fox.example.com',
              `OPENFLOW_RESULT {"url":"https://amber-fox.example.com","setupCode":"${CODE}"}`, '',
            ].join('\n');
            // Split mid-line, as a real network can.
            channel.write(output.slice(0, 37));
            channel.write(output.slice(37));
            code = options.installExit ?? 0;
          }
          channel.exit(code);
          channel.end();
        });
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    address: `127.0.0.1:${server.address().port}`,
    fingerprint: fingerprintOf(utils.parseKey(hostKey.public).getPublicSSH()),
    close: () => new Promise((resolve) => { for (const c of state.connections) c.end(); server.close(resolve); }),
  };
}
