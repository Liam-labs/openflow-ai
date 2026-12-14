/**
 * Port Monitoring Utilities
 *
 * Shared port scanning logic used by both the /api/ports route
 * and the server-side SSE port monitor in instrumentation.ts.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { PortInfo } from '@/lib/types';

const execAsync = promisify(exec);

/**
 * Scan for all listening TCP ports.
 * Uses `ss` with fallback to `lsof`.
 *
 * Handles all address formats (0.0.0.0:PORT, *:PORT, [::]:PORT, 127.0.0.1:PORT)
 * and includes ports where process info is unavailable (WSL2 proxied ports, etc.).
 */
export async function getListeningPorts(): Promise<PortInfo[]> {
  const ports: PortInfo[] = [];

  try {
    // Print the full line so we can parse port AND optional process info
    const { stdout } = await execAsync('ss -tlnp 2>/dev/null');
    const lines = stdout.trim().split('\n').filter(l => l.includes('LISTEN'));

    for (const line of lines) {
      // Extract port from local address field — handles all formats:
      // 0.0.0.0:3000, 127.0.0.1:3000, *:3000, [::]:3000, [::1]:3000
      const portMatch = line.match(/[:\]](\d{2,5})\s+\S+:\*/);
      if (!portMatch) continue;
      const port = parseInt(portMatch[1], 10);
      if (isNaN(port) || port < 1 || port > 65535) continue;

      // Extract process info — optional (WSL2 proxied ports, foreign-user procs won't have it)
      const pidMatch  = line.match(/pid=(\d+)/);
      const nameMatch = line.match(/"([^"]+)"/);
      const pid     = pidMatch  ? parseInt(pidMatch[1], 10)  : 0;
      const process = nameMatch ? nameMatch[1]               : 'unknown';

      ports.push({ port, pid, process, status: 'listening' });
    }
  } catch {
    // Fallback to lsof if ss fails
    try {
      const { stdout } = await execAsync(
        'lsof -iTCP -sTCP:LISTEN -n -P 2>/dev/null'
      );
      const lines = stdout.trim().split('\n').filter(Boolean).slice(1); // skip header

      for (const line of lines) {
        const parts = line.split(/\s+/);
        if (parts.length < 9) continue;
        const processName = parts[0];
        const pid = parseInt(parts[1], 10);
        const addrField = parts[8]; // e.g. "127.0.0.1:3000" or "*:3000"
        const portMatch = addrField.match(/:(\d+)$/);
        if (!portMatch) continue;
        const port = parseInt(portMatch[1], 10);
        if (isNaN(port)) continue;
        ports.push({ port, pid, process: processName, status: 'listening' });
      }
    } catch {
      // Both commands failed, return empty
    }
  }

  // Deduplicate: prefer entries with process info over 'unknown'
  const uniquePorts = new Map<number, PortInfo>();
  for (const entry of ports) {
    const existing = uniquePorts.get(entry.port);
    if (!existing || (existing.process === 'unknown' && entry.process !== 'unknown')) {
      uniquePorts.set(entry.port, entry);
    }
  }

  return Array.from(uniquePorts.values()).sort((a, b) => a.port - b.port);
}

/**
 * Build a fingerprint of port state for change detection.
 * Only includes port number and process name (ignores PID which can change on restart).
 */
export function buildPortFingerprint(ports: PortInfo[]): string {
  return ports
    .map(p => `${p.port}:${p.process}`)
    .sort()
    .join('|');
}

/** PID → port for every process that really listens, from `ss -tlnp`. This is ground truth, not based on env vars. */
export function parseListenerPids(ss: string): Map<number, number> {
  const pidToPort = new Map<number, number>();
  for (const line of ss.split('\n')) {
    if (!line.includes('LISTEN')) continue;
    const port = parseInt(line.match(/:(\d+)\s/)?.[1] ?? '', 10);
    const pid = parseInt(line.match(/pid=(\d+)/)?.[1] ?? '', 10);
    if (port && pid) pidToPort.set(pid, port);
  }
  return pidToPort;
}

/**
 * Parent PID → child PIDs, from `ps -eo pid,ppid`. Resolves ports for dev servers where PM2 tracks the parent (npm)
 * but the actual listener is a child process (next-server, node, etc.).
 */
export function parseChildPids(ps: string): Map<number, number[]> {
  const parentToChildren = new Map<number, number[]>();
  for (const line of ps.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(v => parseInt(v, 10));
    if (!pid || !ppid) continue;
    const existing = parentToChildren.get(ppid);
    if (existing) existing.push(pid);
    else parentToChildren.set(ppid, [pid]);
  }
  return parentToChildren;
}

const PART = '\x1e';

/**
 * What the PM2 view needs, from ONE child process. DevFlow is about 1 GB, so starting each child holds its main thread for about 60 ms, and this runs
 * every 5 seconds: three starts were a steady part of slow lookups (SG-1-PSS7M-0699). A PM2 failure rejects, as running it alone did; `ss` or `ps`
 * failing only leaves that map empty.
 */
export async function readPm2Snapshot(): Promise<{ pm2: string; actualPorts: Map<number, number>; childPidMap: Map<number, number[]> }> {
  const { stdout } = await execAsync(
    `pm2 jlist && { printf '\\036'; timeout 5 ss -tlnp 2>/dev/null; printf '\\036'; timeout 5 ps -eo pid,ppid --no-headers 2>/dev/null; true; }`,
    { timeout: 15000, maxBuffer: 16 * 1024 * 1024 }
  );
  const [pm2, ss = '', ps = ''] = stdout.split(PART);
  return { pm2, actualPorts: parseListenerPids(ss), childPidMap: parseChildPids(ps) };
}
