/**
 * The one-time setup code in a first-login link: <server>/setup#code=<code>.
 * It sits after the # so the browser never sends it to the server, and it stays out of proxy and access logs.
 */
const CODE = /^[A-Za-z0-9_-]{32,128}$/;

/** The code from a location hash, or '' when there is none or it is not shaped like a setup code. */
export function setupCodeFromHash(hash: string): string {
  const code = new URLSearchParams(hash.replace(/^#/, '')).get('code') ?? '';
  return CODE.test(code) ? code : '';
}
