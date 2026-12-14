/** OpenFlow stand-in for DevFlow's Postgres message store (OpenFlow uses JSON message storage). */
import type { ChannelMessagesData, CollabMessage } from '@/lib/types';

const NOT_IN_OPENFLOW = 'Postgres message store is not enabled in OpenFlow.';

export function isPgMessageStore(): boolean {
  return false;
}

export async function closePgMessagePool(): Promise<void> {}

export async function pgReadChannelMessages(_channelId: string): Promise<ChannelMessagesData> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgWriteChannelMessages(_channelId: string, _data: ChannelMessagesData): Promise<void> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgAppendMessage(_channelId: string, _message: CollabMessage): Promise<void> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgAppendMessageIfAbsent(
  _channelId: string,
  _message: CollabMessage,
): Promise<{ message: CollabMessage; appended: boolean }> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgAppendMessages(_channelId: string, _messages: CollabMessage[]): Promise<void> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgReadSilentMessages(_channelId: string): Promise<ChannelMessagesData> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgAppendSilentMessage(_channelId: string, _message: CollabMessage): Promise<void> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgFindMessage(_channelId: string, _messageId: string): Promise<CollabMessage | undefined> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgFindRecentDuplicate(
  _channelId: string,
  _senderId: string,
  _content: string,
  _windowMs?: number,
): Promise<CollabMessage | undefined> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgUpdateMessage(
  _channelId: string,
  _messageId: string,
  _updater: (msg: CollabMessage) => void,
): Promise<boolean> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgDeleteMessage(_channelId: string, _messageId: string): Promise<boolean> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgGetMessagesPaginated(
  _channelId: string,
  _options?: {
    before?: string;
    since?: string;
    until?: string;
    sender?: string;
    limit?: number;
    participantId?: string;
    oldestFirst?: boolean;
  },
): Promise<{ messages: CollabMessage[]; hasMore: boolean; total: number }> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgLoadArchivedMessages(_channelId: string, _before: string): Promise<CollabMessage[]> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgDeleteChannelMessages(_channelId: string): Promise<void> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgVerifyChannelMessages(_channelId: string): Promise<number> {
  throw new Error(NOT_IN_OPENFLOW);
}

export interface PgUnreadSummary {
  counts: Map<string, number>;
  unreadMentionIds: Map<string, Set<string>>;
  askOwnerMessages: CollabMessage[];
  latestVisible: CollabMessage | null;
}

export async function pgReadChannelUnreadSummary(
  _channelId: string,
  _participants: ReadonlyArray<{ id: string; type: string; baseline?: string | null }>,
): Promise<PgUnreadSummary> {
  throw new Error(NOT_IN_OPENFLOW);
}

export async function pgGetLatestMessageTimestampForParticipant(
  _channelId: string,
  _participantId: string,
): Promise<string | null> {
  throw new Error(NOT_IN_OPENFLOW);
}
