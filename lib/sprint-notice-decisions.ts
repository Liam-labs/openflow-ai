import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock } from '@/lib/data-io';
import { teamNoticeId } from '@/lib/team-notice-id';

export type SprintNoticeDecision = {
  ts: string;
  channelId: string;
  mode: 'shadow' | 'on';
  kind: 'done_tester' | 'done_unblocked';
  key: string;
  to: string;
  text?: string;
};

export async function recordSprintNoticeDecision(file: string, decision: SprintNoticeDecision): Promise<void> {
  await withFileLock(file, async () => {
    const messageId = teamNoticeId(decision.channelId, decision.key);
    const journal = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const replay = journal.split('\n').some(line => {
      if (!line.includes(decision.key) && !line.includes(messageId)) return false;
      try {
        const row = JSON.parse(line);
        return row.kind === decision.kind && row.channelId === decision.channelId
          && row.key === decision.key && row.mode === decision.mode;
      } catch {
        return false;
      }
    });

    await mkdir(path.dirname(file), { recursive: true });
    const row = replay
      ? { ...decision, kind: 'notice_decision_replay', originalKind: decision.kind, messageId }
      : { ...decision, messageId };
    // A previous interrupted append may have left an incomplete final line.
    const separator = journal && !journal.endsWith('\n') ? '\n' : '';
    await appendFile(file, separator + JSON.stringify(row) + '\n', { flush: true });
  });
}
