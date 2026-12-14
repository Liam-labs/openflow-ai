/**
 * Checks for the project buttons and folder picker when they act on THIS machine's disk.
 * The PC's agent-hostd applies the same rules to its own disk (scripts/agent-hostd.py `_project_open_path`, `_tab_title`).
 */
import { promises as fs } from 'fs';
import path from 'path';
import { getHomeDir } from '@/lib/home-dir';

// Characters a folder path may hold before it is handed to a program as one argument: no quotes, ; $ ` \ & | < > or newlines.
const SAFE_PATH_RE = /^(?:\/[\w .,+@()[\]=~-]+)+$/;
// A tab title is display text only. Everything else is dropped, including the typographic quotes PowerShell treats as quotes.
const TITLE_DROP_RE = /[^A-Za-z0-9_ .,+@()[\]=~-]/g;

export function tabTitle(raw: unknown, fallback: string, limit = 100): string {
  const clean = (s: string) => s.replace(TITLE_DROP_RE, '').trim().slice(0, limit);
  return clean(typeof raw === 'string' ? raw : '') || clean(fallback) || 'Claude';
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + path.sep);
}

/** The real folder `p` points to when it lies inside the home folder; null when it resolves elsewhere or does not exist. */
export async function realFolderInHome(p: string): Promise<string | null> {
  let home: string;
  let real: string;
  try {
    home = await fs.realpath(getHomeDir());
    real = await fs.realpath(path.resolve(/*turbopackIgnore: true*/ home, p));
    if (!(await fs.stat(real)).isDirectory()) return null;
  } catch {
    return null;
  }
  return inside(real, home) ? real : null;
}

/**
 * The real project folder a button may open on this machine: inside home, no hidden folder on the way, and only
 * characters that are safe as a single program argument. Null otherwise.
 */
export async function localProjectFolder(p: unknown): Promise<string | null> {
  if (typeof p !== 'string' || !p.startsWith('/')) return null;
  const real = await realFolderInHome(p);
  if (!real || !SAFE_PATH_RE.test(real)) return null;
  const home = await fs.realpath(getHomeDir());
  if (path.relative(home, real).split(path.sep).some((seg) => seg.startsWith('.'))) return null;
  return real;
}
