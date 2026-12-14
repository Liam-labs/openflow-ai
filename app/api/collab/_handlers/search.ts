import { NextResponse } from 'next/server';
import { loadArchivedMessages, readChannelMessages } from '@/lib/collab-message-io';
import { isPgMessageStore } from '@/lib/collab-message-pg';
import { chatSearchExcerpt, type ChatSearchResult } from '@/lib/chat-search';
import { formatCrossChannelMessageForHumans, isMessageHiddenFromHumans } from '@/lib/hidden-messages';
import { isRoutineTaskInstruction } from '@/lib/task-instruction-visibility';
import type { CollabChannel, CollabMessage } from '@/lib/types';

const MAX_RESULTS = 50;
const CONTEXT_RADIUS = 20;

function visibleMessage(message: CollabMessage) {
  return !message.silent && !isMessageHiddenFromHumans(message) && !isRoutineTaskInstruction(message);
}

async function history(channelId: string): Promise<CollabMessage[]> {
  if (isPgMessageStore()) {
    const active = await readChannelMessages(channelId);
    return active.messages.filter(visibleMessage);
  }
  const [archive, active] = await Promise.all([
    loadArchivedMessages(channelId, new Date().toISOString()),
    readChannelMessages(channelId),
  ]);
  const messages = new Map([...archive, ...active.messages].map(message => [message.id, message]));
  return [...messages.values()].filter(visibleMessage);
}

export async function searchChatMessages(
  channels: CollabChannel[],
  channelId: string,
  allChannels: boolean,
  queryValue: string,
  signal: AbortSignal,
) {
  const query = queryValue.trim().toLowerCase();
  if (query.length > 200) return NextResponse.json({ error: 'Search is limited to 200 characters.' }, { status: 400 });
  const origin = channels.find(channel => channel.id === channelId);
  if (!origin) return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
  if (!query) return NextResponse.json({ results: [], hasMore: false });

  const scope = allChannels
    ? channels.filter(channel => Boolean(channel.testRun) === Boolean(origin.testRun))
    : [origin];
  let results: ChatSearchResult[] = [];
  for (const channel of scope) {
    if (signal.aborted) break;
    const matches: ChatSearchResult[] = [];
    for (const raw of (await history(channel.id)).reverse()) {
      const message = formatCrossChannelMessageForHumans(raw);
      const author = message.from.displayName || message.from.name;
      const content = message.content ?? '';
      if (content.toLowerCase().includes(query) || author.toLowerCase().includes(query) || message.from.name.toLowerCase().includes(query)) {
        matches.push({
          id: message.id,
          channelId: channel.id,
          channelName: channel.name,
          author,
          timestamp: message.timestamp,
          excerpt: chatSearchExcerpt(content, query),
        });
        if (matches.length > MAX_RESULTS) break;
      }
    }
    results = [...results, ...matches]
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, MAX_RESULTS + 1);
  }
  return NextResponse.json({ results: results.slice(0, MAX_RESULTS), hasMore: results.length > MAX_RESULTS });
}

export async function getChatMessageContext(channels: CollabChannel[], channelId: string, messageId: string) {
  if (!channels.some(channel => channel.id === channelId)) {
    return NextResponse.json({ error: 'Channel not found.' }, { status: 404 });
  }
  const messages = await history(channelId);
  const index = messages.findIndex(message => message.id === messageId);
  if (index === -1) return NextResponse.json({ error: 'This message is no longer available.' }, { status: 404 });
  const from = Math.max(0, index - CONTEXT_RADIUS);
  const to = index + CONTEXT_RADIUS + 1;
  return NextResponse.json({
    messages: messages.slice(from, to).map(formatCrossChannelMessageForHumans),
    hasNewer: to < messages.length,
  });
}
