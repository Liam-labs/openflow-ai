/**
 * Keeps the Desktop app's OpenFlow window from ever sitting on a blank dark screen.
 * While a new server is still finishing TLS setup or booting behind Caddy (502/503/504),
 * `waitForSite` retries until OpenFlow itself answers, while the window displays `loading.html`.
 */

export const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/** True when a main-frame response from our own site is a transient gateway error (502/503/504). */
export function isTransientGateway(details, origin) {
  if (!details || !TRANSIENT_STATUSES.has(details.statusCode)) return false;
  if (details.resourceType && details.resourceType !== 'mainFrame') return false;
  try { return new URL(details.url).origin === origin; } catch { return false; }
}

/** Single readiness probe against `${origin}/setup`. Any HTTP status < 500 means TLS and OpenFlow both answered. */
export async function probeSite(origin, { fetchPage = fetch, requestTimeoutMs = 8_000, signal } = {}) {
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchPage(`${origin}/setup`, { cache: 'no-store', redirect: 'manual', signal: combined });
    if (response.status < 500) return { ok: true, status: response.status };
    const retryable = TRANSIENT_STATUSES.has(response.status);
    return {
      ok: false,
      retryable,
      reason: retryable ? `Server returned HTTP ${response.status} (still starting).` : `Server returned HTTP ${response.status}.`,
    };
  } catch (error) {
    if (signal?.aborted) return { ok: false, retryable: false, aborted: true, reason: 'Cancelled.' };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, retryable: true, reason: message || 'Could not reach the server.' };
  }
}

const defaultSleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); resolve(); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

/**
 * Retries `probeSite` while the server is still starting or setting up TLS, up to `timeoutMs`.
 * Stops immediately if `signal` aborts (for example when the user closes the window).
 */
export async function waitForSite({
  origin,
  fetchPage = fetch,
  timeoutMs = 90_000,
  intervalMs = 2_000,
  requestTimeoutMs = 8_000,
  signal,
  now = Date.now,
  sleep = defaultSleep,
}) {
  const deadline = now() + timeoutMs;
  let attempts = 0;
  let lastReason = 'The server did not answer.';
  while (!signal?.aborted) {
    attempts++;
    const result = await probeSite(origin, { fetchPage, requestTimeoutMs, signal });
    if (result.ok) return { ok: true, attempts, status: result.status };
    if (result.aborted || signal?.aborted) return { ok: false, aborted: true, attempts, reason: 'Cancelled.' };
    lastReason = result.reason;
    if (!result.retryable || now() >= deadline) return { ok: false, aborted: false, attempts, reason: lastReason };
    const remaining = Math.max(0, deadline - now());
    await sleep(Math.min(intervalMs, remaining), signal);
  }
  return { ok: false, aborted: true, attempts, reason: 'Cancelled.' };
}
