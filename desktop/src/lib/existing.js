/**
 * Connects the desktop app to an OpenFlow that is already running (on a server or on this computer),
 * with no SSH key and no local install.
 */

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Accepts https:// for any host, or http:// only for loopback hosts on this computer.
 * Rejects embedded credentials and all other schemes or non-https remote addresses.
 * @returns {string | null} Normalized origin, or null if not allowed.
 */
export function existingOrigin(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url;
  try { url = new URL(trimmed); } catch { return null; }
  if (url.username || url.password || !url.hostname) return null;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname.toLowerCase())) return url.origin;
  return null;
}

/**
 * Validates a user-entered OpenFlow address and returns either `{ ok: true, origin }`
 * or `{ ok: false, error }` with a plain-English explanation.
 */
export function validateExistingUrl(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return { ok: false, error: 'Enter your OpenFlow web address.' };
  let url;
  try { url = new URL(trimmed); } catch {
    return { ok: false, error: 'Start the address with https:// (for example https://openflow.example.com).' };
  }
  if (url.username || url.password) {
    return { ok: false, error: 'Remove the username or password from the web address.' };
  }
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(url.hostname.toLowerCase())) {
    return { ok: false, error: 'Use an https:// address for a remote OpenFlow. Only localhost or 127.0.0.1 can use http://.' };
  }
  const origin = existingOrigin(trimmed);
  if (!origin) {
    return { ok: false, error: 'Use an https:// address, or http://localhost / http://127.0.0.1 on this computer.' };
  }
  return { ok: true, origin };
}

/**
 * Checks that `origin` answers as an OpenFlow instance via GET /api/auth/setup.
 */
export async function checkOpenFlow(origin, { fetchPage = fetch, timeoutMs = 10_000 } = {}) {
  let response;
  try {
    response = await fetchPage(`${origin}/api/auth/setup`, {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, error: 'Could not reach that address. Check that OpenFlow is running and try again.' };
  }
  if (response.status !== 200) {
    return { ok: false, error: 'That address did not answer as OpenFlow. Check the web address and try again.' };
  }
  let data;
  try { data = await response.json(); } catch {
    return { ok: false, error: 'That address did not answer as OpenFlow. Check the web address and try again.' };
  }
  if (!data || typeof data !== 'object' || typeof data.needsSetup !== 'boolean' || typeof data.serverMode !== 'boolean') {
    return { ok: false, error: 'That address did not answer as OpenFlow. Check the web address and try again.' };
  }
  return { ok: true, origin };
}

/**
 * Validates, verifies, and saves an existing OpenFlow address with no server and no SSH key.
 */
export async function connectExisting({ address, store, fetchPage = fetch, timeoutMs = 10_000 }) {
  const checked = validateExistingUrl(address);
  if (!checked.ok) return checked;
  const probe = await checkOpenFlow(checked.origin, { fetchPage, timeoutMs });
  if (!probe.ok) return probe;
  store.saveUrl(checked.origin, null);
  return { ok: true, origin: checked.origin };
}
