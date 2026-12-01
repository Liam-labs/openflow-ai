/** Reads what `install.sh --server` prints: the numbered steps, and the final OPENFLOW_RESULT line. */
const STEP = /^\[([1-4])\/4\]\s+(.+?)\s*$/;
const RESULT = 'OPENFLOW_RESULT ';
const CODE = /^[A-Za-z0-9_-]{32,128}$/;

/** @returns {{ step: number, text: string } | null} */
export function parseStep(line) {
  const match = STEP.exec(line.trim());
  return match ? { step: Number(match[1]), text: match[2].replace(/\.{3}$/, '').trim() } : null;
}

/** @returns {{ url: string, setupCode: string | null } | null} null for any other line. Throws on a damaged result line. */
export function parseResult(line) {
  if (!line.startsWith(RESULT)) return null;
  let data;
  try { data = JSON.parse(line.slice(RESULT.length)); } catch { throw new Error('The server sent a result the app could not read.'); }
  const url = siteOrigin(data?.url);
  if (!url) throw new Error('The server did not send a secure (https) web address.');
  const setupCode = data.setupCode ?? null;
  if (setupCode !== null && !(typeof setupCode === 'string' && CODE.test(setupCode))) throw new Error('The server sent a setup code the app could not read.');
  return { url, setupCode };
}

// The start of a line that apt, git, Docker, Python or install.sh uses to report a failure.
const FAILURE = /^(E: |error\b|fatal: |install: |[A-Za-z_.]*(Error|Exception): |failed to )/i;

/** The line that best explains why the install stopped: the last failure line, or else the last line. */
export function errorLine(lines) {
  const said = lines.map((line) => line.trim()).filter(Boolean);
  return said.findLast((line) => FAILURE.test(line)) ?? said.at(-1) ?? null;
}

/** The origin of an OpenFlow on this computer: http, and only on its own loopback address. */
export function localOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

/** The https origin of an address, or null. */
export function siteOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.origin : null;
  } catch { return null; }
}

export const isSetupCode = (value) => typeof value === 'string' && CODE.test(value);

/** The page to open first. The code goes after # so the browser never sends it to the server. */
export function firstOpenUrl({ url, setupCode }) {
  return setupCode ? `${url}/setup#code=${setupCode}` : url;
}

/** Splits a stream of chunks into whole lines. */
export function lineSplitter(onLine) {
  let rest = '';
  return {
    push(chunk) {
      const parts = (rest + chunk).split('\n');
      rest = parts.pop();
      for (const part of parts) onLine(part.replace(/\r$/, ''));
    },
    end() { if (rest) onLine(rest.replace(/\r$/, '')); rest = ''; },
  };
}
