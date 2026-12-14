/**
 * Plain-English failure alerts to the Commander channel, for jobs that run without anyone watching
 * (Close and Summarize, sprint archive, KB indexing).
 *
 * The alert is a silent system message from a synthetic service identity, the same way `sprints.reminder`
 * and the scaffolding drift alarm post. Posting never throws: when the channel write fails the failure is
 * still written to the event log, and the caller reports its own failure to its caller.
 */
import { randomUUID } from 'crypto';
import { appendSilentMessage } from '@/lib/collab-message-io';
import { logEvent } from '@/lib/log-writer';
import type { CollabMessage } from '@/lib/types';

export const COMMANDER_CHANNEL_ID = process.env.CLOSE_SUMMARIZE_ALERT_CHANNEL_ID || '3b994a27-0a17-46a9-99eb-03e38b6832e6';

export async function postCommanderAlert(summary: string, detail?: string): Promise<boolean> {
  const now = new Date().toISOString();
  const content = [
    `**Close and Summarize problem:** ${summary}`,
    detail ? `\n${detail}` : '',
    '\nNothing was reported as done for the failed step. @Riley please check.',
  ].join('');

  logEvent('error', 'high', `Close and Summarize: ${summary}`, { detail }).catch(() => {});

  const message: CollabMessage = {
    id: randomUUID(),
    channelId: COMMANDER_CHANNEL_ID,
    from: { id: 'system-close-summarize', type: 'user', name: 'Close and Summarize', source: 'DevFlow Cron', joinedAt: now, lastSeen: now },
    content,
    timestamp: now,
    silent: true,
  };
  try {
    await appendSilentMessage(COMMANDER_CHANNEL_ID, message);
    return true;
  } catch (err) {
    console.error('[commander-alert] Could not post to the Commander channel:', err);
    logEvent('error', 'critical', 'Close and Summarize: could not post the failure to the Commander channel', {
      summary, error: err instanceof Error ? err.message : String(err),
    }).catch(() => {});
    return false;
  }
}
