import { createHash } from 'node:crypto';

export function teamNoticeId(channelId: string, key: string): string {
  const digest = createHash('sha256').update(`${channelId}|${key}`).digest('hex');
  return `team-notice-${digest.slice(0, 32)}`;
}
