/**
 * Delivery-failure notice.
 *
 * When a runtime reports that it could not answer a message (a provider error
 * that survived every retry, or a usage limit) the delivery goes to the ledger's
 * dead-letter state. Nothing else tells the sender, so the message looks ignored.
 * This module posts ONE short system note to the sender, in the message's channel.
 *
 * Loop safety:
 *   - the note is appended directly, never through a write path that routes it;
 *   - it is sent from 'system' with metadata.client.kind set, and the structured
 *     kind makes other notice code skip it;
 *   - it is targeted at the original sender only, so no other agent gets a turn;
 *   - it is posted only by the dead-letter transition, which succeeds once per
 *     record, so a record can never produce a second note.
 */

import { randomUUID } from 'crypto';
import { appendMessage } from '@/lib/collab-message-io';
import { eventBus } from '@/lib/event-bus';
import { deliverMessage } from '@/lib/collab-delivery';
import { enqueueDurableDeliveries, prepareDurableDelivery } from '@/lib/collab-delivery-ledger';
import type { DeliveryRecord } from '@/lib/collab-delivery-ledger';
import type { CollabChannel, CollabMessage } from '@/lib/types';

export const DELIVERY_FAILURE_NOTICE_KIND = 'devflow.delivery-failure-notice';
export const DELIVERY_FAILURE_REASON_PREFIX = 'codex_turn_failed';
const MAX_NOTICE_CHARS = 400;

/** Single-line plain text, no control characters, bounded length. */
export function sanitiseNoticeText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NOTICE_CHARS);
}

function mentionOf(name: string): string {
  return /\s/.test(name) ? `@"${name}"` : `@${name}`;
}

/**
 * Post the notice to the message's sender. Never throws: a failure here must not
 * undo the dead-letter transition. Returns the notice message ID, or null when
 * nothing was posted.
 */
export async function postDeliveryFailureNotice(args: {
  channel: CollabChannel | undefined;
  record: DeliveryRecord;
  text: unknown;
  now?: number;
}): Promise<string | null> {
  const { channel, record } = args;
  const text = sanitiseNoticeText(args.text);
  const sender = record.message?.from;
  if (!channel || !text || !sender || sender.id === 'system') return null;

  try {
    const iso = new Date(args.now ?? Date.now()).toISOString();
    const message: CollabMessage = {
      id: `delivery-failure-${randomUUID()}`,
      channelId: channel.id,
      from: { id: 'system', type: 'user', name: 'System', source: 'DevFlow', joinedAt: iso, lastSeen: iso },
      content: `${mentionOf(sender.name)} ${text}`,
      timestamp: iso,
      mentions: [sender.id],
      recipients: [sender.id],
      metadata: {
        deliveryMode: 'targeted',
        systemKind: 'error',
        // A hidden chase stays hidden: mirror the original message's flag.
        ...(record.message.metadata?.isHidden === true && { isHidden: true }),
        client: {
          kind: DELIVERY_FAILURE_NOTICE_KIND,
          failedMessageId: record.messageId,
          recipientId: record.participantId,
        },
      },
    };
    prepareDurableDelivery('system', message, channel);
    await appendMessage(channel.id, message);
    await enqueueDurableDeliveries('system', message, channel);
    eventBus.emitEvent('collab:message', { channelId: channel.id, message });
    deliverMessage('system', message, channel);
    return message.id;
  } catch (error) {
    console.error('[Collab] Delivery-failure notice failed:', error);
    return null;
  }
}
