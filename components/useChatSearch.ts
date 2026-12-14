'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChatSearchResult } from '@/lib/chat-search';
import type { CollabChannel, CollabMessage } from '@/lib/types';

type SearchScope = 'channel' | 'all';
type SearchJump = {
  originId: string;
  query: string;
  scope: SearchScope;
  result: ChatSearchResult;
};

type SearchHistoryEntry = { view: 'results' | 'message'; jump: SearchJump };
const HISTORY_KEY = 'devflowChatSearch';

export function useChatSearch(
  channelId: string | undefined,
  channels: CollabChannel[],
  selectChannel: (channel: CollabChannel) => void,
) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchScope>('channel');
  const [response, setResponse] = useState<{ key: string; results: ChatSearchResult[]; hasMore: boolean; error?: string }>();
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const [activeResultId, setActiveResultId] = useState<string>();
  const [context, setContext] = useState<{ jump: SearchJump; messages: CollabMessage[]; hasNewer: boolean }>();
  const [jump, setJump] = useState<SearchJump>();
  const pending = useRef<AbortController | null>(null);
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  const channelRef = useRef(channelId);
  channelRef.current = channelId;
  const inputRef = useRef<HTMLInputElement>(null);

  const cleanQuery = query.trim();
  const key = JSON.stringify([channelId, scope, cleanQuery]);
  const ready = response?.key === key ? response : undefined;
  const abortOpen = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setOpening(false);
  }, []);

  useEffect(() => {
    if (!open || !channelId || !cleanQuery) return;
    const request = new AbortController();
    const params = new URLSearchParams({ action: 'search_messages', channelId, scope, q: cleanQuery });
    const timer = window.setTimeout(async () => {
      try {
        const res = await fetch('/api/collab?' + params, { signal: request.signal });
        if (!res.ok) throw new Error('Could not search messages. Try again.');
        const data = await res.json();
        if (!request.signal.aborted) setResponse({ key, results: data.results, hasMore: data.hasMore });
      } catch {
        if (!request.signal.aborted) setResponse({ key, results: [], hasMore: false, error: 'Could not search messages. Try again.' });
      }
    }, 200);
    return () => {
      window.clearTimeout(timer);
      request.abort();
    };
  }, [open, channelId, scope, cleanQuery, key]);

  useEffect(() => () => pending.current?.abort(), []);

  const openJump = useCallback(async (next: SearchJump, addHistory: boolean) => {
    abortOpen();
    const target = channelsRef.current.find(channel => channel.id === next.result.channelId);
    if (!target) {
      setOpenError('This channel is no longer available.');
      return;
    }
    const request = new AbortController();
    const sourceId = channelRef.current;
    pending.current = request;
    setOpening(true);
    setOpenError(undefined);
    const params = new URLSearchParams({
      action: 'message_context',
      channelId: target.id,
      messageId: next.result.id,
    });
    try {
      const res = await fetch('/api/collab?' + params, { signal: request.signal });
      if (!res.ok) throw new Error(res.status === 404 ? 'This message is no longer available.' : 'Could not open this message. Try again.');
      const data = await res.json() as { messages: CollabMessage[]; hasNewer: boolean };
      if (request.signal.aborted || channelRef.current !== sourceId) return;
      if (addHistory) {
        const state = window.history.state;
        const entry: SearchHistoryEntry = { view: 'message', jump: next };
        if (state?.[HISTORY_KEY]?.view === 'message') {
          window.history.replaceState({ ...state, [HISTORY_KEY]: entry }, '');
        } else {
          const resultsEntry: SearchHistoryEntry = { view: 'results', jump: next };
          window.history.replaceState({ ...state, [HISTORY_KEY]: resultsEntry }, '');
          window.history.pushState({ ...state, [HISTORY_KEY]: entry }, '');
        }
      }
      setJump(next);
      setContext({ jump: next, messages: data.messages, hasNewer: data.hasNewer });
      setOpen(false);
      if (sourceId !== target.id) selectChannel(target);
    } catch (error) {
      if (!request.signal.aborted) setOpenError(error instanceof Error ? error.message : 'Could not open this message.');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setOpening(false);
      }
    }
  }, [abortOpen, selectChannel]);

  const restoreSearch = useCallback((previous: SearchJump) => {
    abortOpen();
    setJump(undefined);
    setContext(undefined);
    setOpenError(undefined);
    setQuery(previous.query);
    setScope(previous.scope);
    setActiveResultId(previous.result.id);
    const origin = channelsRef.current.find(channel => channel.id === previous.originId);
    if (origin && origin.id !== channelRef.current) selectChannel(origin);
    setOpen(true);
  }, [abortOpen, selectChannel]);

  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const entry = event.state?.[HISTORY_KEY] as SearchHistoryEntry | undefined;
      if (!entry) return;
      // These two entries share a URL and only change the chat view.
      event.stopImmediatePropagation();
      if (entry.view === 'results') restoreSearch(entry.jump);
      else void openJump(entry.jump, false);
    };
    window.addEventListener('popstate', onPop, true);
    return () => window.removeEventListener('popstate', onPop, true);
  }, [openJump, restoreSearch]);

  // A channel chosen independently of search should show its own live timeline.
  const visibleJump = jump?.result.channelId === channelId ? jump : undefined;
  useEffect(() => {
    if (jump && !visibleJump) {
      setJump(undefined);
      setContext(undefined);
    }
  }, [jump, visibleJump]);

  function back() {
    if (!visibleJump) return;
    if (window.history.state?.[HISTORY_KEY]?.view === 'message') window.history.back();
    else restoreSearch(visibleJump);
  }

  function close() {
    abortOpen();
    setOpen(false);
    setQuery('');
    setScope('channel');
    setActiveResultId(undefined);
    setOpenError(undefined);
  }

  function start() {
    if (visibleJump) back();
    else if (open) inputRef.current?.focus();
    else setOpen(true);
  }

  function changeQuery(value: string) {
    abortOpen();
    setQuery(value);
    setActiveResultId(undefined);
    setOpenError(undefined);
  }

  function changeScope(value: SearchScope) {
    abortOpen();
    setScope(value);
    setActiveResultId(undefined);
    setOpenError(undefined);
  }

  function select(result: ChatSearchResult) {
    if (!channelId) return;
    setActiveResultId(result.id);
    void openJump({ originId: channelId, query, scope, result }, true);
  }

  return {
    open, query, scope, changeQuery, changeScope, start, close, inputRef,
    results: ready?.results ?? [],
    hasMore: ready?.hasMore ?? false,
    searching: Boolean(cleanQuery && !ready),
    error: openError ?? ready?.error,
    opening, activeResultId, setActiveResultId, select,
    back, jump: visibleJump,
    context: visibleJump ? context : undefined,
    showLatest: () => setContext(undefined),
  };
}
