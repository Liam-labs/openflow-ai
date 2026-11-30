/**
 * The address OpenFlow's agents use to reach this app (DEVFLOW_URL).
 *
 * Setup writes DEVFLOW_URL=http://localhost:3000 to .env. When the app runs on another port (`PORT=4000 npm start`, or a free port
 * chosen by the Windows app), the agents still called port 3000. On a machine where something else holds 3000 they reached the
 * wrong app and none of them answered. At startup this points a same-machine DEVFLOW_URL at the port the server really listens on.
 * A server's own web address (https://name.example) is left alone.
 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function alignedOwnUrl(currentUrl: string | undefined, listeningPort: string | undefined): string | undefined {
  const port = (listeningPort || '').trim();
  if (!/^\d{1,5}$/.test(port)) return undefined;
  if (!currentUrl || !currentUrl.trim()) return `http://localhost:${port}`;
  let url: URL;
  try { url = new URL(currentUrl.trim()); } catch { return undefined; }
  if (!LOOPBACK.has(url.hostname) || url.protocol !== 'http:') return undefined;
  const effective = url.port || '80';
  if (effective === port) return undefined;
  url.port = port;
  return url.toString().replace(/\/$/, '');
}

/** Correct process.env.DEVFLOW_URL in place. Returns the new value when it changed. */
export function alignOwnUrlInEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const next = alignedOwnUrl(env.DEVFLOW_URL, env.PORT);
  if (next) env.DEVFLOW_URL = next;
  return next;
}
