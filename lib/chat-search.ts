export interface ChatSearchResult {
  id: string;
  channelId: string;
  channelName: string;
  author: string;
  timestamp: string;
  excerpt: string;
}

export function chatSearchExcerpt(content: string, query: string): string {
  const text = content.replace(/\s+/g, ' ').trim();
  const match = text.toLowerCase().indexOf(query);
  const start = Math.max(0, match - 60);
  const end = start + Math.max(180, query.length + 60);
  return (start ? '…' : '') + text.slice(start, end) + (text.length > end ? '…' : '');
}
