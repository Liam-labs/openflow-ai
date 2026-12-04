/**
 * Client for the agent session manager (agentd) on this machine. One short connection per call: say hello with the admin token,
 * send one request, read one answer. See the Session Manager contract.
 *
 * DevFlow prepares an agent's launch and hands it to the manager (plan: SG-1/plans/session-manager-startup-setup.md). Nothing here runs
 * unless a roster entry says `runtime: 'manager'`.
 */
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hostCall } from '@/lib/host-executor';

export function agentdStateDir(): string {
  return process.env.AGENTD_STATE || path.join(/*turbopackIgnore: true*/ os.homedir(), '.local', 'state', 'devflow', 'agentd');
}

export interface AgentdResult<T = Record<string, unknown>> {
  ok: boolean;
  result?: T;
  error?: string;
  /** The call failed on the way (no answer in time, connection closed, manager or desktop unreachable), so the manager may or may not have received it. A refusal the manager itself gave never sets this. */
  transport?: boolean;
}

/** Send one request to the manager. Resolves with the manager's answer; a refusal comes back as ok:false with its plain reason. */
export function agentdCall<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown> = {},
  opts: { stateDir?: string; timeoutMs?: number; host?: string | null } = {},
): Promise<AgentdResult<T>> {
  // A seat that runs on another machine is reached through that machine's agent-hostd, which relays the one call to its own manager.
  // The manager's admin token never leaves the machine it belongs to.
  if (opts.host) return agentdCallOnHost<T>(opts.host, method, params, opts.timeoutMs ?? 20000);
  const dir = opts.stateDir ?? agentdStateDir();
  return new Promise(resolve => {
    let token: string;
    try {
      token = fs.readFileSync(path.join(/*turbopackIgnore: true*/ dir, 'admin.token'), 'utf-8').trim();
    } catch {
      resolve(/*turbopackIgnore: true*/ { ok: false, error: 'The session manager is not installed on this machine (no admin token found).' });
      return;
    }
    const socket = net.createConnection(path.join(/*turbopackIgnore: true*/ dir, 'agentd.sock'));
    let buffer = '';
    let step: 'hello' | 'call' = 'hello';
    let done = false;
    const finish = (r: AgentdResult<T>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(/*turbopackIgnore: true*/ r);
    };
    const timer = setTimeout(() => finish({ ok: false, transport: true, error: 'The session manager did not answer in time.' }), opts.timeoutMs ?? 20000);
    socket.on('error', () => finish({ ok: false, transport: true, error: 'The session manager is not running on this machine.' }));
    socket.on('close', () => finish({ ok: false, transport: true, error: 'The session manager closed the connection.' }));
    socket.on('connect', () => socket.write(JSON.stringify({ id: 'h', method: 'hello', params: { protocol: '0.7', token } }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk.toString('utf-8');
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let frame: { id?: string; ok?: boolean; result?: T; error?: { reason?: string }; event?: unknown };
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame.event) continue;
        if (step === 'hello') {
          if (!frame.ok) { finish({ ok: false, error: frame.error?.reason || 'The session manager refused the token.' }); return; }
          step = 'call';
          socket.write(JSON.stringify({ id: 'c', method, params }) + '\n');
        } else {
          finish(frame.ok ? { ok: true, result: frame.result } : { ok: false, error: frame.error?.reason || 'The session manager refused the request.' });
        }
      }
    });
  });
}

async function agentdCallOnHost<T>(host: string, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<AgentdResult<T>> {
  try {
    const r = await hostCall<AgentdResult<T>>(host, 'agentd-call', { method, params, timeout: Math.ceil(timeoutMs / 1000) }, timeoutMs + 8000);
    return r && typeof r.ok === 'boolean' ? r : { ok: false, transport: true, error: 'The desktop did not give a usable answer from its session manager.' };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, transport: true, error: /unknown op/i.test(msg) ? 'The desktop does not have the session manager relay yet: restart devflow-hostd on the PC.' : `The desktop could not reach its session manager: ${msg}` };
  }
}
