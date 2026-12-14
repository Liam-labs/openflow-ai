/**
 * Build tmux calls as argument lists, never as one shell string.
 *
 * The old code wrapped the whole command in single quotes and then put quoted arguments inside them, so an argument containing
 * a single quote ended the outer quote early and the rest ran as shell text. Now every value is its own argv entry, and the one
 * piece of text that tmux hands to a shell (the session's command) is quoted by `shellQuote`.
 */

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_HISTORY = 50_000;
const MAX_HISTORY = 1_000_000;

/** Quote text for a POSIX shell: one single-quoted word, with every embedded single quote written as '\'' . */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The command line tmux runs in the new session: NAME='value' prefixes, then the command and its quoted arguments. */
export function buildSessionCommand(command: string | undefined, args: string[] | undefined, env: Record<string, string> | undefined): string {
  let line = command || 'bash';
  if (args && args.length > 0) line += ' ' + args.map((a) => shellQuote(String(a))).join(' ');
  if (!env) return line;
  const prefix = Object.entries(env).map(([name, value]) => {
    if (!ENV_NAME_RE.test(name)) throw new Error(`Invalid environment variable name: ${name.slice(0, 40)}`);
    return `${name}=${shellQuote(String(value))}`;
  });
  return prefix.length ? `${prefix.join(' ')} ${line}` : line;
}

export function historyLimit(requested: unknown): number {
  return typeof requested === 'number' && Number.isInteger(requested) && requested > 0 && requested <= MAX_HISTORY ? requested : DEFAULT_HISTORY;
}

export function newSessionArgs(tmuxName: string, workingDirectory: string, sessionCommand: string): string[] {
  return ['new-session', '-d', '-s', tmuxName, '-c', workingDirectory, sessionCommand];
}

export function pipePaneArgs(tmuxName: string, pipeLog: string): string[] {
  return ['pipe-pane', '-t', tmuxName, '-o', `cat >> ${shellQuote(pipeLog)}`];
}

/** Literal text for the session, whatever it contains (a leading dash, quotes, dollar signs, backticks). */
export function sendTextArgs(tmuxName: string, input: string): string[] {
  return ['send-keys', '-t', tmuxName, '-l', '--', input];
}
