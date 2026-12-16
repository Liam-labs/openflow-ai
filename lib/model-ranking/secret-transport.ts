import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appPath } from '@/lib/app-paths';

interface Options {
  launcher?: string;
  helper?: string;
  /** Fixture-only loopback server; the production worker uses the fixed AA endpoint. */
  fixtureEndpoint?: string;
  /** Fixture-only loopback server for text-to-image rankings. */
  imageFixtureEndpoint?: string;
}

/** One launcher invocation per pass. Only the child holds the provider key. */
export async function openSecretTransport(options: Options = {}) {
  const directory = await fs.mkdtemp(path.join(/*turbopackIgnore: true*/ tmpdir(), 'aa-pass-'));
  const socketPath = path.join(/*turbopackIgnore: true*/ directory, 'worker.sock');
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? 'production' };
  for (const name of ['PATH', 'HOME', 'LANG', 'XDG_RUNTIME_DIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const args = ['model-ranking', '--', '/usr/bin/python3', options.helper ?? appPath('scripts/model-ranking-fetch.py'), '--socket', socketPath];
  if (options.fixtureEndpoint) args.push('--fixture-endpoint', options.fixtureEndpoint);
  if (options.imageFixtureEndpoint) args.push('--image-fixture-endpoint', options.imageFixtureEndpoint);
  const child = spawn(/*turbopackIgnore: true*/ options.launcher ?? appPath('scripts/devflow-secret-exec'), args, {
    env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  // Do not include child errors, argv or stderr in logs or the API response.
  child.on('error', () => undefined);
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
  let socket: ReturnType<typeof createConnection> | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  async function close() {
    lines?.close(); socket?.destroy();
    if (child.pid && child.exitCode === null) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already exited */ }
      const kill = setTimeout(() => {
        try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already exited */ }
      }, 1000);
      await exited;
      clearTimeout(kill);
    }
    await fs.rm(directory, { recursive: true, force: true });
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(false), 30_000);
      const onData = (chunk: Buffer) => finish(chunk.toString() === 'ready\n');
      const onError = () => finish(false);
      function finish(ok: boolean) {
        clearTimeout(timeout);
        child.stdout.removeListener('data', onData);
        child.removeListener('error', onError);
        child.removeListener('close', onError);
        if (ok) resolve(); else reject(new Error('secret launcher unavailable'));
      }
      child.stdout.once('data', onData);
      child.once('error', onError); child.once('close', onError);
    });
    socket = createConnection(socketPath);
    socket.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => { socket!.once('connect', resolve); socket!.once('error', reject); });
    lines = createInterface({ input: socket, crlfDelay: Infinity });
    const responses = lines[Symbol.asyncIterator]();
    const request: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const page = Number(url.searchParams.get('page'));
      if (!Number.isInteger(page) || page < 1 || page > 20) throw new Error('invalid AA pagination');
      const isImage = url.pathname.includes('text-to-image') || url.searchParams.get('aa_kind') === 'text-to-image';
      const abort = () => socket!.destroy();
      init?.signal?.addEventListener('abort', abort, { once: true });
      try {
        if (init?.signal?.aborted) throw new Error('AA unreachable');
        socket!.write(JSON.stringify(isImage ? { kind: 'text-to-image', page } : { page }) + '\n');
        const line = await responses.next();
        if (line.done) throw new Error('AA unreachable');
        const reply = JSON.parse(line.value) as { status: number; body?: unknown };
        return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status });
      } finally { init?.signal?.removeEventListener('abort', abort); }
    };
    return { fetch: request, close };
  } catch {
    await close();
    throw new Error('secret launcher unavailable');
  }
}
