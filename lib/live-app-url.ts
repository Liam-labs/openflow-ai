/**
 * Browser-safe URL validation for live local dev apps embedded in the Artifact Panel (SG-1-YV7MY-0007).
 *
 * Security boundary (locked):
 * - Local loopback only: `http://localhost:<port>` or `http://127.0.0.1:<port>`.
 * - Unprivileged ports only: 1024–65535.
 * - Never DevFlow's own ports (3000, 3300, or current process PORT).
 * - Never external hosts, LAN IPs, HTTPS remote origins, wildcards, or embedded credentials.
 * - Live app origins belong ONLY in `frame-src` and this allow-list — never CORS or `DEVFLOW_ALLOWED_ORIGINS`.
 */

export const DEFAULT_LIVE_APP_ORIGINS: readonly string[] = [
  'http://localhost:8791',
  'http://127.0.0.1:8791',
];

export const MIN_LIVE_APP_PORT = 1024;
export const MAX_LIVE_APP_PORT = 65535;
export const MAX_LIVE_APP_URL_LENGTH = 1024;
const RESERVED_DEVFLOW_PORTS = new Set([3000, 3300]);

export type ParsedLiveAppUrl =
  | { ok: true; url: string; origin: string; host: 'localhost' | '127.0.0.1'; port: number }
  | { ok: false; error: string };

function devflowReservedPorts(): Set<number> {
  const ports = new Set(RESERVED_DEVFLOW_PORTS);
  const envPort = typeof process !== 'undefined' && process.env ? Number(process.env.PORT) : NaN;
  if (Number.isInteger(envPort) && envPort > 0) ports.add(envPort);
  return ports;
}

/** Validate and normalise a candidate live local app URL. */
export function parseLocalLiveAppUrl(raw: unknown, reservedPorts: ReadonlySet<number> = devflowReservedPorts()): ParsedLiveAppUrl {
  if (typeof raw !== 'string') return { ok: false, error: 'Live app URL is required.' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_LIVE_APP_URL_LENGTH) {
    return { ok: false, error: `Live app URL must be between 1 and ${MAX_LIVE_APP_URL_LENGTH} characters.` };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid local URL such as http://localhost:8791.' };
  }
  if (parsed.protocol !== 'http:') {
    return { ok: false, error: 'Live apps must use http:// on localhost or 127.0.0.1.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Live app URLs must not contain credentials.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1') {
    return { ok: false, error: 'Only local loopback apps (localhost or 127.0.0.1) are allowed.' };
  }
  if (!parsed.port || !/^\d+$/.test(parsed.port)) {
    return { ok: false, error: `Specify an explicit local port between ${MIN_LIVE_APP_PORT} and ${MAX_LIVE_APP_PORT}.` };
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < MIN_LIVE_APP_PORT || port > MAX_LIVE_APP_PORT) {
    return { ok: false, error: `Local port must be between ${MIN_LIVE_APP_PORT} and ${MAX_LIVE_APP_PORT}.` };
  }
  if (reservedPorts.has(port)) {
    return { ok: false, error: `Port ${port} belongs to DevFlow and cannot be framed as a live app.` };
  }
  return {
    ok: true,
    url: parsed.toString(),
    origin: `http://${host}:${port}`,
    host,
    port,
  };
}

/** Return true only if `origin` is a valid local loopback origin present in `allowList`. */
export function isLiveAppOriginAllowed(origin: string, allowList: ReadonlyArray<string>): boolean {
  const parsed = parseLocalLiveAppUrl(origin);
  if (!parsed.ok) return false;
  return allowList.includes(parsed.origin);
}
