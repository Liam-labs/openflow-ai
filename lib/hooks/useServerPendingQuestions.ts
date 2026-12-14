'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useEventStreamContext } from '@/lib/contexts/EventStreamContext';
import type { StructuredQuestion } from '@/lib/ask-owner/types';

/**
 * Every question card still waiting in a channel, read from the card store. The chat view only loads the newest messages, so a card asked earlier than
 * that is not in them. Read again when a message arrives in the channel (a card asked, answered or withdrawn is a message) and when the tab regains focus.
 * No timer.
 */
export function useServerPendingQuestions(channelId: string | undefined): StructuredQuestion[] {
  const [questions, setQuestions] = useState<StructuredQuestion[]>([]);
  const { subscribe } = useEventStreamContext();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gen = useRef(0);
  const load = useCallback(async () => {
    if (!channelId) { setQuestions([]); return; }
    const mine = ++gen.current;
    try {
      const res = await fetch(`/api/ask-owner/pending?channelId=${encodeURIComponent(channelId)}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!(res.headers.get('content-type') || '').includes('json') || !res.ok) return;
      const data = await res.json();
      if (mine === gen.current && Array.isArray(data.questions)) setQuestions(data.questions);
    } catch { /* the cards from the loaded messages still show */ }
  }, [channelId]);
  const soon = useCallback(() => { if (timer.current) clearTimeout(timer.current); timer.current = setTimeout(() => void load(), 700); }, [load]);
  useEffect(() => { setQuestions([]); void load(); return () => { if (timer.current) clearTimeout(timer.current); gen.current++; }; }, [load]);
  useEffect(() => {
    const off = subscribe('collab:message' as never, ((e: { channelId?: string }) => { if (!e || e.channelId === channelId) soon(); }) as never);
    const back = () => { if (document.visibilityState === 'visible') soon(); };
    window.addEventListener('focus', soon); document.addEventListener('visibilitychange', back);
    return () => { off?.(); window.removeEventListener('focus', soon); document.removeEventListener('visibilitychange', back); };
  }, [subscribe, soon, channelId]);
  return questions;
}
