/**
 * The record of a manager-seat move that is in flight (task aa7b7bde, R17+), kept on disk so a DevFlow restart in the middle of a move does not leave the seat stopped.
 *
 * Thorne, 14 Nov: "a move that was in flight when DevFlow restarted died with 'Remote end closed connection'. The seat was left STOPPED ... roster.spawn brought it back".
 * The mover writes one record before it stops the seat and removes it in a finally. If the process dies in between, the record stays, and the next start finishes the job
 * (lib/manager-seat-move.ts recoverMoves). The folder is .AppData, which is runtime state of this instance.
 */
import fs from 'fs';
import path from 'path';
import { DataPaths } from '@/lib/data-paths';
import type { MoveRecord } from '@/lib/manager-seat-move';

const defaultFile = () => path.join(/*turbopackIgnore: true*/ DataPaths.appData, 'seat-moves.json');

export function readMoveRecords(file = defaultFile()): MoveRecord[] {
  try {
    const rows = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ file, 'utf8')) as unknown;
    return Array.isArray(rows) ? (rows.filter(r => r && typeof (r as MoveRecord).agentId === 'string') as MoveRecord[]) : [];
  } catch {
    return [];
  }
}

function writeAll(rows: MoveRecord[], file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** One record per agent: a new one replaces an older one for the same agent. */
export function saveMoveRecord(record: MoveRecord, file = defaultFile()): void {
  writeAll([...readMoveRecords(file).filter(r => r.agentId !== record.agentId), record], file);
}

export function dropMoveRecord(agentId: string, file = defaultFile()): void {
  const rows = readMoveRecords(file);
  if (rows.some(r => r.agentId === agentId)) writeAll(rows.filter(r => r.agentId !== agentId), file);
}
