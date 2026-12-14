/**
 * Puts KB articles into Qdrant by running scripts/kb-index.py with the rag-stack Python.
 *
 * The script reuses rag-stack/watcher.py for chunking, embeddings, point ids and payload, so these points are the
 * same as the file watcher's. Point ids come from the file path, chunk position and heading, and a file's old points
 * are replaced, so indexing the same article twice never duplicates it.
 *
 * Every function throws on failure with a plain message; callers decide how to report it.
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { getDevflowHome, getHomeDir } from '@/lib/home-dir';

const execFileAsync = promisify(execFile);
// The longest article so far has 26 sections: four embedding requests and five Qdrant writes, up to 118 s each while the backup runs (SG-1-PSS7M-0714).
const INDEX_TIMEOUT_MS = 20 * 60_000;

export interface KbIndexResult {
  indexed: Array<{ file: string; chunks: number }>;
  noIndexableContent: string[];
}

export interface KbSweepResult {
  mode: 'dry-run' | 'apply';
  articlesFound: number;
  alreadyIndexed: number;
  noIndexableContent: number;
  toIndexCount: number;
  toIndex: string[];
  indexedCount?: number;
}

async function runKbIndex(args: string[]): Promise<Record<string, unknown>> {
  const python = process.env.KB_INDEX_PYTHON || path.join(/*turbopackIgnore: true*/ getHomeDir(), 'rag-stack', 'venv', 'bin', 'python');
  const script = path.join(/*turbopackIgnore: true*/ getDevflowHome(), 'scripts', 'kb-index.py');
  let stdout = '';
  let failure = '';
  try {
    ({ stdout } = await execFileAsync(python, [script, ...args], { timeout: INDEX_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, env: process.env }));
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: unknown; killed?: boolean; message: string };
    stdout = e.stdout ?? '';
    failure = e.killed ? `timed out after ${INDEX_TIMEOUT_MS / 1000}s` : (e.stderr || e.message).trim().split('\n').slice(-3).join(' ');
  }
  let parsed: Record<string, unknown> | undefined;
  try { parsed = JSON.parse(stdout.trim().split('\n').filter(Boolean).pop() ?? ''); } catch { /* handled below */ }
  if (!parsed) throw new Error(`KB indexing did not run: ${failure || 'no result from kb-index.py'}`);
  if (parsed.ok !== true) {
    const failed = Array.isArray(parsed.failed) ? (parsed.failed as Array<{ file: string; error: string }>).map(f => `${path.basename(f.file)}: ${f.error}`).join('; ') : '';
    throw new Error(`KB indexing failed: ${(parsed.error as string) || failed || failure || 'unknown error'}`);
  }
  return parsed;
}

/** Index these files into Qdrant right now (the trigger that fires when an article is written). */
export async function indexKbFiles(files: string[]): Promise<KbIndexResult> {
  const r = await runKbIndex(['index', ...files]);
  return { indexed: (r.indexed as KbIndexResult['indexed']) ?? [], noIndexableContent: (r.noIndexableContent as string[]) ?? [] };
}

/** Remove these files' chunks from Qdrant (a channel's RAG switch went off). Files that were never indexed are not an error. */
export async function forgetKbFiles(files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const r = await runKbIndex(['forget', ...files]);
  return (r.removed as string[]) ?? [];
}

/** Catch-up sweep: find sprint articles missing from Qdrant and (when apply is true) index them. */
export async function sweepKb(apply: boolean): Promise<KbSweepResult> {
  return await runKbIndex(['sweep', '--json', ...(apply ? ['--apply'] : [])]) as unknown as KbSweepResult;
}
