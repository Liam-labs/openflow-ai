/**
 * Running programs without a shell.
 *
 * A command built as one string (`tmux send-keys -t ${name} "${text}"`) is read by a shell, so a value that holds a quote, `$(...)` or `;`
 * changes the command. These helpers pass every value as its own argument instead (execFile), and check the few values that must have a
 * fixed shape (tmux session names, ports, process ids) before they are used. Where a shell really is needed (a command line the owner
 * wrote, or `cd dir && command` inside a tmux session), `shellQuote` makes one value safe to put in it.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';

export const execFileAsync = promisify(execFile);

const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/;

/** Bad input from the caller (400), not a fault of the server: a route that passes the status on raises no alert (SG-1-PSS7M-1225). */
const badInput = (message: string): Error => Object.assign(new Error(message), { statusCode: 400 });

/** A tmux session name made only of letters, digits, "_", "." and "-". Throws for anything else. */
export function sessionName(name: unknown): string {
  if (typeof name !== 'string' || !SESSION_NAME_RE.test(name)) throw badInput('invalid tmux session name');
  return name;
}

const APP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const SCRIPT_FILE_RE = /\.(?:[cm]?[jt]sx?|json|ya?ml|py|sh|php|rb|pl)$/i;

/**
 * The name of an app pm2 already runs. Throws for a path, an option, shell text, or a file name: "pm2 start x.js" would start that file.
 * Also for "all", which pm2 reads as every app it has (SG-1-PSS7M-1177).
 */
export function appName(name: unknown): string {
  if (typeof name !== 'string' || !APP_NAME_RE.test(name) || SCRIPT_FILE_RE.test(name) || name === 'all') throw badInput('invalid app name');
  return name;
}

/** A model name as the CLIs take it (gemma4:26b, org/model, name@sha). Throws for anything else. */
export function modelName(name: unknown): string {
  if (typeof name !== 'string' || !MODEL_NAME_RE.test(name)) throw badInput('invalid model name');
  return name;
}

/** An integer in [min, max]. Throws otherwise (a port, a process id, a line count). */
export function boundedInt(value: unknown, min: number, max: number, what = 'number'): number {
  const n = typeof value === 'string' && /^\d{1,10}$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw badInput(`invalid ${what}`);
  return n;
}

/** One value as one word for a POSIX shell: single-quoted, each embedded single quote written as '\'' . */
export function shellQuote(text: string): string {
  if (text.includes('\0')) throw new Error('value contains a NUL byte');
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Run tmux with its arguments as an argument list. */
export function tmuxRun(args: string[], options: { timeout?: number } = {}) {
  return execFileAsync('tmux', args, { timeout: 10_000, ...options });
}

/**
 * A value that will sit inside a double-quoted word of a command line built elsewhere (`--name "${name}"`). A double quote, `$`, a backtick,
 * a backslash, a newline or a NUL would let the value end the word or run something. Throws for those; returns the value.
 * A single quote is harmless inside double quotes; pass `{ apostrophe: false }` when the word is single-quoted instead.
 */
export function plainArg(label: string, value: unknown, options: { apostrophe?: boolean } = {}): string {
  const bad = options.apostrophe === false ? /["$`\\'\0\r\n]/ : /["$`\\\0\r\n]/;
  if (typeof value !== 'string' || bad.test(value)) throw new Error(`${label} contains a character that cannot be used in a launch command`);
  return value;
}
