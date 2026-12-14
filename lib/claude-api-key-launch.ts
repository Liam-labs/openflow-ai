/**
 * The file-system half of starting a Claude agent on the saved API key (authMode 'api-key'):
 *   - a private one-shot file that carries the key into the launch shell without it ever appearing on a command line (so `ps` shows nothing);
 *   - the answer to Claude Code's "use this API key?" question, written into ~/.claude.json (customApiKeyResponses.approved holds the
 *     LAST 20 CHARACTERS of an approved key; see apiKeyApprovalId in lib/claude-first-run.ts).
 * Nothing here prints or logs the key. Errors name the problem, never the value.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { apiKeyApprovalId } from './claude-first-run';
import { isAnthropicApiKeyShape } from './claude-spawn-env';

export const KEY_FILE_NAME = 'anthropic-key.env';

export function apiKeyEnvFileText(key: string): string {
  if (!isAnthropicApiKeyShape(key)) throw new Error('not an Anthropic API key');
  return `ANTHROPIC_API_KEY='${key}'\n`;
}

export interface KeyFile {
  path: string;
  /** Delete the file and its folder. Safe to call twice; the launch shell normally has deleted the file already. */
  cleanup(): void;
}

/**
 * Write the key to a new file in a new private folder (mode 0700 folder, 0600 file) on memory-backed storage when the machine has it
 * ($XDG_RUNTIME_DIR, else the temp folder). The launch shell reads the file once and deletes it; the caller also calls cleanup() when the
 * launch is over, so a launch that failed halfway leaves nothing behind.
 */
export function writeApiKeyFile(key: string, env: Record<string, string | undefined> = process.env): KeyFile {
  const text = apiKeyEnvFileText(key);
  const runtime = env.XDG_RUNTIME_DIR && fs.existsSync(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(/*turbopackIgnore: true*/ runtime, `dfk-${randomBytes(3).toString('hex')}-`));
  fs.chmodSync(dir, 0o700);
  const file = path.join(/*turbopackIgnore: true*/ dir, KEY_FILE_NAME);
  try {
    fs.writeFileSync(file, text, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    path: file,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface ApprovalResult {
  changed: boolean;
}

/** Pure: the next ~/.claude.json with this key approved (and no longer rejected). The owner chose this key, so an old "no" does not stand. */
export function approveKeyInClaudeJson(current: Record<string, unknown>, key: string): { next: Record<string, unknown>; changed: boolean } {
  const id = apiKeyApprovalId(key.trim());
  const old = (current.customApiKeyResponses && typeof current.customApiKeyResponses === 'object' ? current.customApiKeyResponses : {}) as { approved?: unknown; rejected?: unknown };
  const approved = Array.isArray(old.approved) ? (old.approved as string[]) : [];
  const rejected = Array.isArray(old.rejected) ? (old.rejected as string[]) : [];
  if (approved.includes(id) && !rejected.includes(id)) return { next: current, changed: false };
  return {
    next: {
      ...current,
      customApiKeyResponses: {
        ...old,
        approved: approved.includes(id) ? approved : [...approved, id],
        rejected: rejected.filter((r) => r !== id),
      },
    },
    changed: true,
  };
}

/**
 * Make Claude Code accept this key without asking. Claude Code rewrites ~/.claude.json itself while agents run, so the update is a
 * read, change, write-to-temp, check-the-file-did-not-move, rename; if it moved meanwhile, try again (a few times).
 * A file that is missing is created (mode 0600); one that is not a JSON object is left alone and reported.
 */
export function approveApiKeyForClaude(key: string, homeDir: string = process.env.HOME || os.homedir()): ApprovalResult {
  const file = path.join(/*turbopackIgnore: true*/ homeDir, '.claude.json');
  for (let attempt = 0; attempt < 4; attempt++) {
    let text: string | null = null;
    let before: fs.Stats | null = null;
    try {
      before = fs.statSync(file);
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`cannot read ${file}: ${(error as NodeJS.ErrnoException).code || 'error'}`);
    }
    let current: Record<string, unknown> = {};
    if (text !== null) {
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        current = parsed as Record<string, unknown>;
      } catch {
        throw new Error(`${file} is not a JSON object; it was left alone`);
      }
    }
    const { next, changed } = approveKeyInClaudeJson(current, key);
    if (!changed) return { changed: false };
    const tmp = `${file}.devflow-${process.pid}-${randomBytes(3).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      const now = before ? fs.statSync(file) : null;
      if (before && now && (now.mtimeMs !== before.mtimeMs || now.size !== before.size)) {
        fs.rmSync(tmp, { force: true });
        continue;                                   // Claude Code wrote it while we worked: start again from its newer content
      }
      fs.renameSync(tmp, file);
      return { changed: true };
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && before) continue;
      throw error;
    }
  }
  throw new Error(`${file} kept changing; the API key approval was not written`);
}
