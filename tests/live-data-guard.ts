/**
 * Keeps every test away from DevFlow's live data (incident eda222f5, 13 Nov 2026: a test's teardown ran rm -rf on a path built from DataPaths while
 * DEVFLOW_APP_DATA_DIR was unset, and emptied the live .AppData).
 *
 * installLiveDataGuard() wraps fs.rmSync, fs.rm, fs.promises.rm, fs.rmdirSync and fs.promises.rmdir. A call is refused, before anything is deleted, when
 * its target is the live .AppData, .UserData or data folder of this DevFlow checkout, or a folder that contains one of them (the checkout itself, the
 * home folder, /). A private test folder (a temp dir, `.AppData-test-*`, `.AppData-g1test`) is not on that list and works as before.
 * A single file inside the live folder is not covered: this stops the whole-folder mistake, not every stray unlink.
 *
 * It also refuses to start the programs that write agents' safety hooks (28 Dec 2026, SG-1-PSS7M-1224: a test in a scratch copy started sync.py, which
 * pointed the hooks of 35 live agent folders at that copy). Its reports stay allowed, and so is a run in which both DEVFLOW_HOME
 * and the target folder are private temporary folders. Any other test replaces child_process.
 */
const nodeFs = process.getBuiltinModule('node:fs') as typeof import('node:fs');
const nodePath = process.getBuiltinModule('node:path') as typeof import('node:path');
const { promisify } = process.getBuiltinModule('node:util') as typeof import('node:util');
const REAL_HOME = process.env.HOME || '/';

export function liveDataRefusal(target: unknown, root: string): string | null {
  if (typeof target !== 'string' && !(target instanceof URL) && !Buffer.isBuffer(target)) return null;
  const raw = target instanceof URL ? nodePath.resolve(target.pathname) : nodePath.resolve(String(target));
  let real = raw;
  try { real = nodeFs.realpathSync(raw); } catch { /* it does not exist: its own spelling is checked */ }
  const live = ['.AppData', '.UserData', 'data'].map(d => nodePath.join(root, d));
  // A folder directly inside the live .AppData or .UserData (whatsapp-switchboard holds Switchboard's login and message store; others hold more login
  // state) is as live as the folder itself: refuse a delete of it too. A file in there is not covered, and neither is anything deeper.
  let isDir = false;
  try { isDir = nodeFs.statSync(real).isDirectory(); } catch { /* not there */ }
  if (isDir) {
    for (const d of ['.AppData', '.UserData']) {
      for (const parent of [nodePath.join(root, d)]) {
        let parentReal = parent;
        try { parentReal = nodeFs.realpathSync(parent); } catch { /* not there */ }
        if (nodePath.dirname(real) === parentReal || nodePath.dirname(real) === parent || nodePath.dirname(raw) === parent) {
          return `refused: ${raw} is a folder inside DevFlow's live data folder (${parent}). It can hold login or message state. A test or script must use a private folder and delete only that.`;
        }
      }
    }
  }
  // Switchboard's login and message store now lives OUTSIDE .AppData (incident eda222f5): ~/.local/share/devflow-switchboard, or SWITCHBOARD_HOME / SWITCHBOARD_LIVE_DIR's
  // parent when set. A delete of it, of a folder holding it, or of a folder directly inside it (live, backups) is refused like the live data folder.
  const switchboard = [nodePath.join(REAL_HOME, '.local', 'share', 'devflow-switchboard'), process.env.SWITCHBOARD_HOME,
    process.env.SWITCHBOARD_LIVE_DIR ? nodePath.dirname(process.env.SWITCHBOARD_LIVE_DIR) : undefined].filter((d): d is string => !!d);
  for (const sb of switchboard) {
    let sbReal = sb;
    try { sbReal = nodeFs.realpathSync(sb); } catch { /* not there */ }
    for (const dir of [sb, sbReal]) {
      for (const t of [raw, real]) {
        const inside = isDir && nodePath.dirname(t) === dir;
        if (t === dir || dir.startsWith(t.endsWith(nodePath.sep) ? t : t + nodePath.sep) || inside) {
          return `refused: ${raw} is, contains, or is a folder inside Switchboard's live folder (${dir}). It holds the WhatsApp login and message store. A test or script must use a private folder and delete only that.`;
        }
      }
    }
  }
  for (const l of live) {
    let liveReal = l;
    try { liveReal = nodeFs.realpathSync(l); } catch { /* not there */ }
    for (const dir of [l, liveReal]) {
      for (const t of [raw, real]) {
        if (t === dir || dir.startsWith(t.endsWith(nodePath.sep) ? t : t + nodePath.sep)) {
          return `refused: ${raw} is, or contains, DevFlow's live data folder (${dir}). A test or script must use a private folder (a mkdtemp dir, or .AppData-test-<name>) and delete only that.`;
        }
      }
    }
  }
  return null;
}

const SYNC_REPORTS = /(^|\s)--(adapters|verify-only|manifest|check|dry-run)(\s|$)/;

const HOOK_WRITERS = ['data/scaffolding/sync.py', 'scripts/patch-hooks.py', 'scripts/hooks/rollout-hooks.py', 'scripts/rollout-agent-dirs.py'];
const TARGET_OPTIONS = ['--target-dir', '--workspace', '--working-dir'];

/** Why a test may not start this command, or null. `root` is the DevFlow checkout. */
export function syncRefusal(command: unknown, args: unknown, root: string): string | null {
  const words = [String(command), ...(Array.isArray(args) ? args.map(String) : [])].join(' ');
  const wanted = HOOK_WRITERS.filter(w => words.includes(nodePath.basename(w)));
  if (!wanted.length || SYNC_REPORTS.test(words)) return null;
  const temp = (p: string | undefined) => !!p && [process.getBuiltinModule('node:os').tmpdir(), '/tmp'].some(t => nodePath.resolve(p).startsWith(t + nodePath.sep)) && nodePath.resolve(p) !== root;
  const option = Array.isArray(args) ? args.findIndex(a => TARGET_OPTIONS.includes(String(a))) : -1;
  if (option >= 0 && temp(process.env.DEVFLOW_HOME) && temp(String((args as unknown[])[option + 1]))) return null;
  const named = (words.match(/[^\s'"]+\.py/g) ?? []).map(p => nodePath.resolve(root, p));
  const real = wanted.flatMap(w => [nodePath.join(root, w), nodePath.join(REAL_HOME, 'DevFlow', w)]).find(p => named.includes(p));
  return real ? `refused: a test may not start the real ${real}: it writes in live agent folders. Replace child_process in the test, or give DEVFLOW_HOME and the target folder a private temporary folder each.` : null;
}

function refusal(target: unknown, roots: string[]): string | null {
  for (const r of roots) { const why = liveDataRefusal(target, r); if (why) return why; }
  return null;
}

/** Guards `root` (a DevFlow checkout). Calling it again with another root adds that root; the wrapping is done once. */
export function installLiveDataGuard(root: string): void {
  const marker = Symbol.for('devflow.liveDataGuard');
  const fsAny = nodeFs as unknown as Record<string | symbol, unknown>;
  const known = fsAny[marker] as string[] | undefined;
  if (known) { if (!known.includes(root)) known.push(root); return; }
  const roots = [root];
  fsAny[marker] = roots;
  const wrapSync = (obj: Record<string, unknown>, name: string) => {
    const orig = obj[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof orig !== 'function') return;
    obj[name] = function guarded(this: unknown, target: unknown, ...rest: unknown[]) {
      const why = refusal(target, roots);
      if (why) throw Object.assign(new Error(why), { code: 'EPERM' });
      return orig.call(this, target, ...rest);
    };
  };
  const wrapAsync = (obj: Record<string, unknown>, name: string) => {
    const orig = obj[name] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof orig !== 'function') return;
    obj[name] = function guarded(this: unknown, target: unknown, ...rest: unknown[]) {
      const why = refusal(target, roots);
      if (why) {
        const err = Object.assign(new Error(why), { code: 'EPERM' });
        const cb = rest[rest.length - 1];
        if (typeof cb === 'function') { (cb as (e: Error) => void)(err); return undefined; }
        return Promise.reject(err);
      }
      return orig.call(this, target, ...rest);
    };
  };
  wrapSync(fsAny, 'rmSync'); wrapSync(fsAny, 'rmdirSync');
  wrapAsync(fsAny, 'rm'); wrapAsync(fsAny, 'rmdir');
  const promises = nodeFs.promises as unknown as Record<string, unknown>;
  wrapAsync(promises, 'rm'); wrapAsync(promises, 'rmdir');
  const cp = process.getBuiltinModule('node:child_process') as unknown as Record<string, unknown>;
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    const orig = cp[name] as ((...a: unknown[]) => unknown) & { [promisify.custom]?: (...a: unknown[]) => unknown };
    const check = (command: unknown, args: unknown) => {
      for (const r of roots) { const why = syncRefusal(command, args, r); if (why) throw Object.assign(new Error(why), { code: 'EPERM' }); }
    };
    const guarded = function (this: unknown, command: unknown, ...rest: unknown[]) { check(command, rest[0]); return orig.call(this, command, ...rest); };
    Object.defineProperty(guarded, 'name', { value: name });
    const later = orig[promisify.custom];   // exec and execFile have their own promise version
    if (later) Object.defineProperty(guarded, promisify.custom, { value: async (command: unknown, ...rest: unknown[]) => { check(command, rest[0]); return later(command, ...rest); } });
    cp[name] = guarded;
  }
  // Named imports (`import { rmSync } from 'fs'`, and the same from 'fs/promises') are copies of the exports made when the module loads, so they would
  // keep the original functions. This copies the wrapped ones into them (found by McKay's mutation review, 13 Nov 2026: a named-import recursive delete
  // emptied the folder and only then tripped the guard on the folder itself).
  (process.getBuiltinModule('node:module') as typeof import('node:module')).syncBuiltinESMExports();
}
