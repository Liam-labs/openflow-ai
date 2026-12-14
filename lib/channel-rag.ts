/**
 * The per-channel RAG switch. Off means nothing from the channel's project folder and nothing from its sprint summaries is put
 * into RAG/Qdrant memory; agents in the channel still read their own files, and summaries and archiving still happen.
 *
 * Project folder: the RAG watcher skips any tree that holds a file named .rag-ignore (rag-stack/watcher.py). The watcher runs on
 * the agent machine, so the file is written through that host's agent-hostd op `rag-marker` (or on local disk when there is no
 * agent host). The watcher reacts to the file appearing, being touched or going away, so no restart or polling is needed.
 * Summaries: the articles live in DevFlow's own data folder, outside the project, so an off channel's go to
 * sprint-summaries-private (skipped by name) and are not indexed.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import { defaultHost, hostCall } from '@/lib/host-executor';

export const RAG_MARKER = '.rag-ignore';
const MARKER_TEXT = 'RAG ingestion is switched off for this folder (DevFlow channel setting). Delete this file or switch it on in DevFlow.\n';
const HOST_WAIT_MS = 15_000;

export function channelRagOn(channel?: { settings?: { ragIngest?: boolean } } | null): boolean {
  return channel?.settings?.ragIngest !== false;
}

export function summariesDirFor(ragOn: boolean): string {
  return ragOn ? DataPaths.sprintSummaries : DataPaths.sprintSummariesPrivate;
}

export type RagMarkerResult =
  | { ok: true; marker: boolean }
  | { ok: false; status: 'no-folder' | 'host-offline' | 'host-outdated' | 'error'; message: string };

export interface RagMarkerDeps {
  host: () => string | null;
  hostCall: <T>(host: string, op: string, args: Record<string, unknown>, waitMs?: number) => Promise<T>;
}

const defaultDeps: RagMarkerDeps = { host: defaultHost, hostCall };

/** Writes (ignore) or removes the .rag-ignore file in a channel's project folder. `forget` touches an existing file so the watcher drops the stored chunks again. */
export async function setRagMarker(
  projectPath: string | undefined,
  ignore: boolean,
  forget = false,
  deps: RagMarkerDeps = defaultDeps,
): Promise<RagMarkerResult> {
  if (!projectPath || !path.isAbsolute(projectPath)) {
    return { ok: false, status: 'no-folder', message: 'This channel has no project folder, so only its sprint summaries are kept out of RAG.' };
  }
  const host = deps.host();
  if (host) {
    try {
      const reply = await deps.hostCall<{ folderExists: boolean; marker: boolean }>(host, 'rag-marker', { dir: projectPath, ignore, forget }, HOST_WAIT_MS);
      if (!reply.folderExists) return { ok: false, status: 'no-folder', message: 'The project folder does not exist on the agent machine.' };
      return { ok: true, marker: reply.marker };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if ((error as { code?: string })?.code === 'EHOSTTIMEOUT') {
        return { ok: false, status: 'host-offline', message: "The agent machine isn't answering, so the project folder could not be marked." };
      }
      if (/unknown op/i.test(message)) {
        return { ok: false, status: 'host-outdated', message: "The agent machine's helper (agent-hostd) needs a restart before it can mark project folders." };
      }
      return { ok: false, status: 'error', message: `The project folder could not be marked: ${message.slice(0, 200)}` };
    }
  }
  try {
    if (!(await fs.stat(projectPath)).isDirectory()) return { ok: false, status: 'no-folder', message: 'The project folder does not exist.' };
    const marker = path.join(/*turbopackIgnore: true*/ projectPath, RAG_MARKER);
    if (ignore) {
      let exists = true;
      try { await fs.access(marker); } catch { exists = false; }
      if (!exists) await fs.writeFile(marker, MARKER_TEXT, 'utf-8');
      else if (forget) { const now = new Date(); await fs.utimes(marker, now, now); }
      return { ok: true, marker: true };
    }
    await fs.rm(marker, { force: true });
    return { ok: true, marker: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, status: 'error', message: `The project folder could not be marked: ${message.slice(0, 200)}` };
  }
}
