/**
 * Agents that run on the DevFlow machine (roster runLocation 'server') while their working folders live on the desktop.
 *
 * The desktop shares chosen folders (scripts/devflow_share.py); this machine mounts them and registers them in
 * ~/.config/devflow-files/roots.json. scripts/devflow-agent-view starts a command in a private view where each shared folder appears at its
 * desktop path. This file decides WHICH folders an agent's view needs and builds the launch command; it never starts anything itself
 * except the availability check.
 *
 * The rules, so an agent never works on the wrong copy of its files:
 *   - every shared folder that holds the agent's working folder or project is overlaid, plus the agent's own Claude memory folder;
 *   - if no shared folder holds the working folder, or the folder that does is read-only, the agent does not start, with a plain reason;
 *   - if a needed folder is not mounted and answering right now, the agent does not start.
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { defaultHost, hostCall } from './host-executor';

const execFileAsync = promisify(execFile);

export interface FilesRoot { id: string; desktopPath: string; viewPath: string }

export class LaptopViewError extends Error {
  constructor(message: string, readonly code: 'NOT_SHARED' | 'READ_ONLY' | 'NO_MEMORY' | 'UNAVAILABLE' | 'BAD_REGISTRY', readonly shareDirectory?: string) { super(message); }
}

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export const filesRegistryPath = (): string => process.env.DEVFLOW_FILES_ROOTS || path.join(/*turbopackIgnore: true*/ os.homedir(), '.config', 'devflow-files', 'roots.json');
export const viewScriptPath = (): string => process.env.DEVFLOW_AGENT_VIEW || path.join(/*turbopackIgnore: true*/ process.cwd(), 'scripts', 'devflow-agent-view');

/** The registered folders. Anything malformed is ignored, never guessed at. */
export function parseRegistry(raw: unknown): FilesRoot[] {
  const roots = raw && typeof raw === 'object' ? (raw as { roots?: unknown }).roots : null;
  if (!roots || typeof roots !== 'object' || Array.isArray(roots)) return [];
  const out: FilesRoot[] = [];
  for (const [id, info] of Object.entries(roots as Record<string, unknown>)) {
    const entry = info && typeof info === 'object' ? (info as { desktopPath?: unknown; viewPath?: unknown }) : null;
    if (!ID_RE.test(id) || !entry || typeof entry.desktopPath !== 'string' || !entry.desktopPath.startsWith('/')) continue;
    const view = typeof entry.viewPath === 'string' && entry.viewPath.startsWith('/') ? entry.viewPath : entry.desktopPath;
    out.push({ id, desktopPath: path.posix.normalize(entry.desktopPath), viewPath: path.posix.normalize(view) });
  }
  return out;
}

/** The folder name Claude Code uses under ~/.claude/projects for a working directory: every character that is not a letter or digit becomes "-". */
export function claudeProjectKey(workingDirectory: string): string {
  return workingDirectory.replace(/[^a-zA-Z0-9]/g, '-');
}

const within = (parent: string, child: string): boolean => child === parent || child.startsWith(parent.endsWith('/') ? parent : parent + '/');

export interface ViewPlan {
  roots: FilesRoot[];            // everything to overlay
  work: FilesRoot[];             // the folders that hold the working folder or project (at least one is required)
  memory: FilesRoot | null;      // the agent's own Claude memory folder
}

/** Which registered folders an agent's view needs. */
export function chooseViewRoots(registry: FilesRoot[], want: { workingDirectory: string; projectPath?: string | null }): ViewPlan {
  const wd = path.posix.normalize(want.workingDirectory);
  const project = want.projectPath ? path.posix.normalize(want.projectPath) : null;
  const key = claudeProjectKey(wd);
  const work = registry.filter(r => within(r.desktopPath, wd) || (project !== null && within(r.desktopPath, project)));
  const memory = registry.find(r => r.desktopPath.endsWith(`/.claude/projects/${key}`)) ?? null;
  const roots = [...work];
  if (memory && !roots.includes(memory)) roots.push(memory);
  return { roots, work, memory };
}

/** POSIX single-quote quoting. */
export function shq(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Server agents run as their own Linux user, devflow-agent (task 82b8d491, 30 Oct 2026): no sudo, no access to DevFlow's tree, its data or
 * the approvals relay token. scripts/devflow-agent-launch (installed root-owned at AGENT_LAUNCH, started through one sudoers line) builds
 * the view and drops to that user. Agents move over one at a time: AGENT_USER_FILE names them, or says all. The file goes once all have moved.
 */
export const AGENT_LAUNCH = '/usr/local/lib/devflow/agent-launch';
export const agentUserFile = (): string => process.env.DEVFLOW_AGENT_USER_FILE || path.join(/*turbopackIgnore: true*/ os.homedir(), '.config', 'devflow', 'agent-user.json');

/** Whether this agent starts as devflow-agent. A missing or unreadable file means nobody does (today's launch). */
export function runsAsAgentUser(agentName: string, raw: unknown = readAgentUserFile()): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const cfg = raw as { all?: unknown; agents?: unknown };
  if (cfg.all === true) return true;
  return Array.isArray(cfg.agents) && cfg.agents.some((a) => typeof a === 'string' && a.toLowerCase() === agentName.toLowerCase());
}

function readAgentUserFile(): unknown {
  try { return JSON.parse(readFileSync(/*turbopackIgnore: true*/ agentUserFile(), 'utf8')); } catch { return null; }
}

/**
 * The launch command for an agent that runs as devflow-agent. The agent's own env file (its agent token) is read inside the view, after the
 * user change: the token never passes through DevFlow or a command line.
 */
export function wrapLaunchAsAgentUser(input: { command: string; roots: string[]; workingDirectory: string; launcher?: string }): string {
  for (const id of input.roots) if (!ID_RE.test(id)) throw new Error(`bad folder id ${id}`);
  const shares = input.roots.map((id) => `--share ${id}`).join(' ');
  const inner = `[ -r "$HOME/.secrets" ] && { set -a; . "$HOME/.secrets"; set +a; }; ${input.command}`;
  return `exec sudo -n ${input.launcher ?? AGENT_LAUNCH} ${shares} --chdir ${shq(input.workingDirectory)} -- /bin/bash -c ${shq(inner)}`;
}

/** The launch command with the view around it. `command` is the shell command that would otherwise start the agent (it keeps its own `cd` and `exec`). */
export function wrapLaunchForView(input: { command: string; roots: string[]; workingDirectory: string; viewScript?: string }): string {
  for (const id of input.roots) if (!ID_RE.test(id)) throw new Error(`bad folder id ${id}`);
  const script = input.viewScript ?? viewScriptPath();
  return `exec python3 ${shq(script)} --roots ${input.roots.join(',')} --chdir ${shq(input.workingDirectory)} -- /bin/bash -c ${shq(input.command)}`;
}

/**
 * Environment the agent needs on this machine: programs the agent machine's PATH has but a service's does not, and Playwright's platform name
 * (Playwright 1.59 has no Chromium build for Ubuntu 26.04, so it is told to use the 24.04 one, which runs here once its libraries are installed).
 * Temporary files and Claude's scratch folders go to disk: `/tmp` here is a RAM disk, and agents' test copies in it (7 GB on 26 Oct 2026) left
 * no memory for a DevFlow build, so the kernel killed three builds in a row.
 */
export const AGENT_TMP_DIR = '$HOME/.cache/devflow-agent-tmp';
export const LAPTOP_AGENT_ENV_PREFIX =
  'export DEVFLOW_RUN_LOCATION=server PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 PATH="$HOME/.local/bin:$HOME/bin:$HOME/.npm-global/bin:$PATH"' +
  ` TMPDIR="${AGENT_TMP_DIR}" CLAUDE_CODE_TMPDIR="${AGENT_TMP_DIR}"; mkdir -p -m 700 "$TMPDIR";`;

/**
 * Git identity for an agent that runs here: `git commit` in a view otherwise stops with "Please tell me who you are", because this machine has no global
 * identity. The author is the agent, as on the desktop (commits read "an agent <user@example.com>"). A value the caller already set wins.
 */
export const GIT_IDENTITY_SNIPPET =
  'export GIT_AUTHOR_NAME="${GIT_AUTHOR_NAME:-$DEVFLOW_AGENT_NAME}" GIT_COMMITTER_NAME="${GIT_COMMITTER_NAME:-$DEVFLOW_AGENT_NAME}"; '
  + 'DEVFLOW_GIT_MAIL="$(printf %s "$DEVFLOW_AGENT_NAME" | tr \'[:upper:] \' \'[:lower:]-\')@devflow.local"; '
  + 'export GIT_AUTHOR_EMAIL="${GIT_AUTHOR_EMAIL:-$DEVFLOW_GIT_MAIL}" GIT_COMMITTER_EMAIL="${GIT_COMMITTER_EMAIL:-$DEVFLOW_GIT_MAIL}";';

export interface ViewProbe { ok: boolean; message: string }
export interface LaptopViewDeps {
  readRegistry: () => Promise<unknown>;
  /** Checks resolved coverage and write access inside the view, returning its canonical directory. */
  probe: (roots: string[], workingDirectory: string) => Promise<{ code: number; stderr: string; resolvedDirectory?: string }>;
  /** Asks the desktop to share this agent's working folder and memory folder (hostd op "share-agent"). Throws with a plain reason if it cannot. */
  /** The answer may carry the REAL folder when the one asked about goes through a link (a project registered under ~/Games/X -> /mnt/e/...). */
  requestShare?: (input: { agentName: string; workingDirectory: string }) => Promise<{ workingDirectory?: string } | void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Whether the agent starts as devflow-agent (default: the agent-user file). */
  runsAsAgentUser?: (agentName: string) => boolean;
}

/** How long to wait, after the desktop accepts a share request, for the folders to be registered here and answering. */
export const SHARE_WAIT_MS = 45_000;
const SHARE_POLL_MS = 2_000;

/** Runs inside the view: a link into an unshared host folder must not satisfy availability. */
export function checkedDirectoryCommand(directory: string, sharedRoots: string[]): string[] {
  const script = `import json, os, sys\nrequested = sys.argv[1]\nresolved = os.path.realpath(requested)\nroots = sys.argv[2:]\nif not any(resolved == root or resolved.startswith(root.rstrip('/') + '/') for root in roots):\n    print('resolved folder is outside the selected shared roots: ' + requested, file=sys.stderr)\n    sys.exit(3)\nif not os.path.isdir(requested) or not os.access(requested, os.W_OK):\n    sys.exit(1)\nprint(json.dumps({'resolvedDirectory': resolved}))\n`;
  return ['/usr/bin/python3', '-c', script, directory, ...sharedRoots];
}

export const defaultDeps: LaptopViewDeps = {
  readRegistry: async () => {
    try { return JSON.parse(await readFile(/*turbopackIgnore: true*/ filesRegistryPath(), 'utf8')); } catch { return null; }
  },
  probe: async (roots, workingDirectory) => {
    try {
      const registry = parseRegistry(JSON.parse(await readFile(/*turbopackIgnore: true*/ filesRegistryPath(), 'utf8')));
      const selected = roots.map(id => registry.find(root => root.id === id));
      if (selected.some(root => !root)) return { code: 3, stderr: 'A selected desktop folder is no longer registered.' };
      const command = checkedDirectoryCommand(workingDirectory, selected.map(root => root!.desktopPath));
      const { stdout } = await execFileAsync('python3', [viewScriptPath(), '--roots', roots.join(','), '--chdir', workingDirectory, '--', ...command],
        { timeout: 20_000 });
      const resolvedDirectory = JSON.parse(stdout).resolvedDirectory;
      if (typeof resolvedDirectory !== 'string' || !path.posix.isAbsolute(resolvedDirectory)) return { code: 3, stderr: 'The view did not report its resolved folder.' };
      return { code: 0, stderr: '', resolvedDirectory };
    } catch (error) {
      const e = error as { code?: number | string; stderr?: string; killed?: boolean };
      return { code: typeof e.code === 'number' ? e.code : 99, stderr: String(e.stderr ?? (e.killed ? 'timed out' : '')).trim() };
    }
  },
  requestShare: async ({ agentName, workingDirectory }) => {
    const host = defaultHost();
    if (!host) throw new Error('no desktop host is configured');
    const answer = await hostCall(host, 'share-agent', { agent: agentName, cwd: workingDirectory }, 60_000) as { workingDirectory?: unknown } | null;
    return { workingDirectory: typeof answer?.workingDirectory === 'string' ? answer.workingDirectory : undefined };
  },
};

/** `workingDirectory` is the folder to start in: the one asked for, or its real folder when that went through a link on the desktop. */
export interface LaptopLaunch { roots: string[]; wrap: (command: string) => string; workingDirectory: string; sharedWorkingDirectory: string; projectPath?: string | null; asAgentUser?: boolean }

type ViewCheck = { ok: true; ids: string[]; sharedWorkingDirectory: string; workingDirectory: string; projectPath: string | null } | { ok: false; error: LaptopViewError };

/** Whether asking the desktop to share the agent's folders could fix this failure. A desktop that is off or asleep is not fixable that way. */
const fixableByShare = (error: LaptopViewError): boolean => error.code === 'NOT_SHARED' || error.code === 'NO_MEMORY' || error.code === 'READ_ONLY';

/**
 * One look at a mount can say "empty" or "not available" for a moment while the share is busy or restarting (15 Nov 2026, 23:53 UTC: a live mount answered
 * with an empty listing, SG-1's start was refused with "not available: empty", and the same mount had 80 entries a few seconds later). So a folder that
 * is not available is looked at three times, four seconds apart, before the start is refused.
 */
export const PROBE_TRIES = 3;
export const PROBE_RETRY_MS = 4_000;
const notAvailable = (r: { code: number; stderr: string }) => r.code !== 0 && /not available/i.test(r.stderr);

async function checkView(input: { workingDirectory: string; projectPath?: string | null; agentName: string }, deps: LaptopViewDeps, resolvedOnce = false): Promise<ViewCheck> {
  const registry = parseRegistry(await deps.readRegistry());
  const plan = chooseViewRoots(registry, input);
  const wd = path.posix.normalize(input.workingDirectory);
  const project = input.projectPath ? path.posix.normalize(input.projectPath) : null;
  const containing = plan.work.filter(r => within(r.desktopPath, wd)).sort((a, b) => b.desktopPath.length - a.desktopPath.length);
  if (!containing.length) {
    return { ok: false, error: new LaptopViewError(`${input.workingDirectory} is not in a folder the desktop shares. On the desktop, run: devflow-share agent ${input.agentName} ${input.workingDirectory}`, 'NOT_SHARED') };
  }
  if (project && !plan.work.some(r => within(r.desktopPath, project))) {
    return { ok: false, error: new LaptopViewError(`The project folder ${project} is not shared by the desktop.`, 'NOT_SHARED', project) };
  }
  if (!plan.memory) {
    return { ok: false, error: new LaptopViewError(`${input.agentName}'s memory folder is not shared yet, so it would start without its memory. On the desktop, run: devflow-share agent ${input.agentName} ${input.workingDirectory}`, 'NO_MEMORY') };
  }
  const ids = plan.roots.map(r => r.id);
  let resolvedWorkingDirectory = wd;
  let resolvedProjectPath = project;
  for (const directory of [...new Set([wd, ...(project ? [project] : [])])]) {
    let result = await deps.probe(ids, directory);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    for (let n = 1; n < PROBE_TRIES && notAvailable(result); n++) {
      await sleep(PROBE_RETRY_MS);
      result = await deps.probe(ids, directory);
    }
    if (result.code !== 0) {
      if (notAvailable(result)) return { ok: false, error: new LaptopViewError(`A desktop folder this agent needs is not answering after ${PROBE_TRIES} tries over ${((PROBE_TRIES - 1) * PROBE_RETRY_MS) / 1000} seconds (the share may be restarting, or the desktop may be off or asleep): ${result.stderr.replace(/^devflow-agent-view:\s*/, '')}`, 'UNAVAILABLE') };
      if (result.code === 1) return { ok: false, error: new LaptopViewError(`${directory} cannot be written from here, so ${input.agentName} could not keep its work. On the desktop, run: devflow-share agent ${input.agentName} ${directory}`, 'READ_ONLY', directory) };
      return { ok: false, error: new LaptopViewError(`The desktop folders could not be checked: ${result.stderr || 'no answer'}`, 'UNAVAILABLE') };
    }
    if (result.resolvedDirectory) {
      if (directory === wd) resolvedWorkingDirectory = result.resolvedDirectory;
      if (directory === project) resolvedProjectPath = result.resolvedDirectory;
    }
  }
  if (resolvedWorkingDirectory !== wd || resolvedProjectPath !== project) {
    if (resolvedOnce) return { ok: false, error: new LaptopViewError('The shared folder changed while its resolved path was being checked.', 'UNAVAILABLE') };
    // Select and check the canonical cwd's memory too. A link must not retain
    // the old path's transcript share after the runtime cwd changes.
    return checkView({ ...input, workingDirectory: resolvedWorkingDirectory, projectPath: resolvedProjectPath }, deps, true);
  }
  const root = plan.work.filter(r => within(r.desktopPath, resolvedWorkingDirectory)).sort((a, b) => b.desktopPath.length - a.desktopPath.length)[0];
  if (!root || (resolvedProjectPath && !plan.work.some(r => within(r.desktopPath, resolvedProjectPath!)))) {
    return { ok: false, error: new LaptopViewError('The resolved working or project folder is outside the selected shared roots.', 'UNAVAILABLE') };
  }
  const mounts = process.env.DEVFLOW_FILES_MOUNTS || path.join(/*turbopackIgnore: true*/ os.homedir(), '.local', 'share', 'devflow-desktop');
  return { ok: true, ids, workingDirectory: resolvedWorkingDirectory, projectPath: resolvedProjectPath, sharedWorkingDirectory: path.join(/*turbopackIgnore: true*/ mounts, root.id, path.posix.relative(root.desktopPath, resolvedWorkingDirectory)) };
}

/**
 * Check that everything an agent needs on the desktop is there right now, and return how to start it. Throws LaptopViewError with a plain reason.
 *
 * If the agent's folders are not shared (a new agent, or an agent in a new project), the desktop is asked to share them and the check is repeated
 * until they answer, so nobody has to run a share command by hand. If the desktop cannot or will not, the error says why and names the manual command.
 */
export async function prepareLaptopLaunch(
  input: { workingDirectory: string; projectPath?: string | null; agentName: string },
  deps: LaptopViewDeps = defaultDeps,
): Promise<LaptopLaunch> {
  let want = input;
  let result = await checkView(want, deps);
  const requested = new Set<string>();
  while (!result.ok && fixableByShare(result.error) && deps.requestShare) {
    const directory = result.error.shareDirectory || want.workingDirectory;
    if (requested.has(directory)) break;
    requested.add(directory);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const now = deps.now ?? Date.now;
    const first = result.error;
    try {
      const shared = await deps.requestShare({ agentName: input.agentName, workingDirectory: directory });
      // The desktop shares REAL folders. When the folder asked about went through a link there, everything from here on (the registry match,
      // the check, the start folder) uses the real one, as the agent's memory is kept under that path too.
      if (shared && typeof shared.workingDirectory === 'string' && shared.workingDirectory.startsWith('/')) {
        const real = path.posix.normalize(shared.workingDirectory);
        if (directory === want.workingDirectory) want = { ...want, workingDirectory: real, ...(want.projectPath === directory ? { projectPath: real } : {}) };
        else want = { ...want, projectPath: real };
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new LaptopViewError(`${first.message} (Asking the desktop to share it automatically failed: ${reason})`, first.code, directory);
    }
    const deadline = now() + SHARE_WAIT_MS;
    do {
      await sleep(SHARE_POLL_MS);
      result = await checkView(want, deps);
      if (!result.ok && fixableByShare(result.error) && (result.error.shareDirectory || want.workingDirectory) !== directory) break;
    } while (!result.ok && now() < deadline && (fixableByShare(result.error) || result.error.code === 'UNAVAILABLE'));
  }
  if (!result.ok) throw result.error;
  want = { ...want, workingDirectory: result.workingDirectory, projectPath: result.projectPath };
  const ids = result.ids;
  const asAgentUser = (deps.runsAsAgentUser ?? runsAsAgentUser)(input.agentName);
  const wrap = asAgentUser ? wrapLaunchAsAgentUser : wrapLaunchForView;
  return { roots: ids, workingDirectory: want.workingDirectory, sharedWorkingDirectory: result.sharedWorkingDirectory, projectPath: want.projectPath, asAgentUser, wrap: command => wrap({ command: `${LAPTOP_AGENT_ENV_PREFIX} export DEVFLOW_AGENT_NAME=${/^[A-Za-z0-9._-]+$/.test(input.agentName) ? input.agentName : shq(input.agentName)}; ${GIT_IDENTITY_SNIPPET} ${command}`, roots: ids, workingDirectory: want.workingDirectory }) };
}
