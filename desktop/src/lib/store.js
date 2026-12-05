/**
 * What the app remembers: each server's SSH fingerprint, the app's own key for it, and the web address.
 * The root password and the setup code are never written here.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export function createStore(dir) {
  const file = path.join(dir, 'openflow.json');
  const keyFile = (server) => path.join(dir, 'keys', createHash('sha256').update(server).digest('hex').slice(0, 32));
  const writePrivate = (target, text) => {
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target + '.tmp', text, { mode: 0o600 });
    chmodSync(target + '.tmp', 0o600);
    renameSync(target + '.tmp', target);
  };
  const read = () => {
    if (!existsSync(file)) return { servers: {}, url: null };
    // A damaged file must stop the app: silently starting empty would forget a remembered fingerprint.
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const write = (data) => writePrivate(file, JSON.stringify(data, null, 2) + '\n');
  return {
    fingerprint: (server) => read().servers[server]?.fingerprint ?? null,
    rememberFingerprint(server, fingerprint) {
      const data = read();
      data.servers[server] = { ...data.servers[server], fingerprint };
      write(data);
    },
    privateKey: (server) => (existsSync(keyFile(server)) ? readFileSync(keyFile(server), 'utf8') : null),
    savePrivateKey: (server, key) => writePrivate(keyFile(server), key),
    url: () => read().url,
    /** The server behind the web address. An older settings file that knows only one server means that one. */
    server() {
      const data = read();
      const known = Object.keys(data.servers);
      const id = 'server' in data ? data.server : (known.length === 1 ? known[0] : null);
      if (!id) return null;
      const at = id.lastIndexOf(':');
      return { id, host: id.slice(0, at), port: Number(id.slice(at + 1)) };
    },
    saveUrl(url, server) { write({ ...read(), url, server, local: null }); },
    /** OpenFlow on this computer: its port, or null. */
    localPort: () => read().local?.port ?? null,
    saveLocal(port) { write({ ...read(), url: `http://127.0.0.1:${port}`, server: null, local: { port } }); },
    /** Saved microphone choice for an address origin: true, false, or null if not answered yet. */
    microphone(origin) {
      const value = read().microphone?.[origin];
      return typeof value === 'boolean' ? value : null;
    },
    saveMicrophone(origin, allowed) {
      const data = read();
      data.microphone = { ...(data.microphone ?? {}), [origin]: Boolean(allowed) };
      write(data);
    },
    clearMicrophone(origin) {
      const data = read();
      if (!data.microphone || !(origin in data.microphone)) return;
      delete data.microphone[origin];
      write(data);
    },
  };
}
