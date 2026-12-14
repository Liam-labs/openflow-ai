/**
 * The access token for the Computer Use bridge.
 *
 * The bridge (scripts/computer_use_bridge.py) drives the mouse and keyboard of a PC and listens on a network address so DevFlow can reach
 * it. It answers only requests that carry this token (`Authorization: Bearer <token>`). DevFlow makes the token on first use and keeps it
 * in a private file (mode 0600); the bridge gets it from DevFlow in the CU_BRIDGE_TOKEN environment variable when DevFlow starts it.
 * COMPUTER_USE_BRIDGE_TOKEN overrides the file, for a bridge started by hand on another computer.
 */
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from './data-paths';

/** What the bridge accepts as a token: 32 to 128 letters, digits, "-" or "_" (the same rule scripts/agent-hostd.py applies). */
export const BRIDGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

let cached: string | null = null;

/** Forget the remembered token (tests, and after the file is replaced). */
export function resetBridgeTokenCache(): void {
  cached = null;
}

async function readFileToken(file: string): Promise<string | null> {
  try {
    const text = (await fs.readFile(file, 'utf8')).trim();
    return BRIDGE_TOKEN_PATTERN.test(text) ? text : null;
  } catch {
    return null;
  }
}

/** Make the token file, complete from its first moment: write a private temporary file, then link it into place (the link fails if one exists). */
async function createTokenFile(file: string): Promise<string | null> {
  const fresh = randomBytes(32).toString('base64url');
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, fresh + '\n', { mode: 0o600, flag: 'wx' });
  try {
    await fs.link(temp, file);
    return fresh;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
}

async function loadOrCreate(file: string): Promise<string> {
  const existing = await readFileToken(file);
  if (existing) return existing;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const created = await createTokenFile(file);
  if (created) return created;
  const raced = await readFileToken(file);           // someone else made it a moment ago
  if (raced) return raced;
  // The file exists but holds something else (empty, damaged): remove it and make a good one, still private.
  await fs.unlink(file).catch(() => {});
  const replaced = await createTokenFile(file);
  if (replaced) return replaced;
  const last = await readFileToken(file);
  if (!last) throw new Error('could not create the bridge token file');
  return last;
}

export async function getBridgeToken(file: string = DataPaths.computerUseBridgeToken): Promise<string> {
  const fromEnv = (process.env.COMPUTER_USE_BRIDGE_TOKEN || '').trim();
  if (fromEnv) {
    if (!BRIDGE_TOKEN_PATTERN.test(fromEnv)) throw new Error('COMPUTER_USE_BRIDGE_TOKEN must be 32 to 128 letters, digits, "-" or "_"');
    return fromEnv;
  }
  if (cached) return cached;
  return (cached = await loadOrCreate(file));
}
