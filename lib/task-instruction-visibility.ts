/** Routine agent instructions remain deliverable and inspectable, while normal channel chat stays readable. */
import type { CollabMessage } from '@/lib/types';
type Message = Pick<CollabMessage, 'from' | 'metadata' | 'content'>;
export function isRoutineTaskInstruction(message: Message): boolean {
  if (message.from.id !== 'system' || message.metadata?.client?.kind !== 'devflow.team-notice') return false;
  if (message.metadata.client.audience === 'agent') return true;
  // Notices written before the audience field existed: require both the driver envelope and its instruction wording.
  const text = message.content.trim();
  const taskEnvelope = /^(?:Next:\s*(?:sprint\b|task\b)|Sprint\s+"[^\"]+",\s*task\b|Task\s+[0-9a-f]{8}\b)/i.test(text);
  if (taskEnvelope && (text.includes('You own this task and it is not complete')
    || text.includes('you own this task and it is not complete')
    || text.includes('You own the recorded test and it is not complete')
    || (text.includes('but it has no Test line') && text.includes('Please add a "Test:" line')))) return true;
  return /^"[^\"]+"\s+\([0-9a-f]{8}\)/i.test(text)
    && (text.includes('has an owner but no "Done when:" line')
      || text.includes('has no owner. I could not tell which role it needs:'));
}
