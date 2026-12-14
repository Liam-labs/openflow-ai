'use client';

import type { KeyboardEvent } from 'react';
import { ArrowDown, ArrowUp, Search, X } from 'lucide-react';
import type { useChatSearch } from './useChatSearch';
import styles from './ChatSearchResults.module.css';

export function ChatSearchResults({ search }: { search: ReturnType<typeof useChatSearch> }) {
  const activeIndex = Math.max(0, search.results.findIndex(result => result.id === search.activeResultId));
  const active = search.results[activeIndex];

  function step(delta: number) {
    if (!search.results.length) return;
    const result = search.results[(activeIndex + delta + search.results.length) % search.results.length];
    search.setActiveResultId(result.id);
    document.getElementById('search-result-' + result.id)?.scrollIntoView({ block: 'nearest' });
  }

  function onSearchKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter' && active && !search.opening) {
      event.preventDefault();
      search.select(active);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      step(event.key === 'ArrowDown' ? 1 : -1);
    }
  }

  const hasQuery = Boolean(search.query.trim());
  const status = search.error || (search.opening ? 'Opening message…' : search.searching ? 'Searching…'
    : !hasQuery ? '' : !search.results.length ? 'No messages found.' : '');

  return (
    <section aria-label="Message search" className={`mg-scope ${styles.search}`}>
      <div className={styles.controls}>
        <div className={styles.field}>
          <Search size={16} aria-hidden="true" />
          <input
            ref={search.inputRef}
            aria-label="Search messages"
            placeholder="Search messages"
            value={search.query}
            maxLength={200}
            autoFocus
            onChange={event => search.changeQuery(event.target.value)}
            onKeyDown={onSearchKey}
          />
          <button type="button" aria-label="Close search" onClick={search.close}><X size={18} /></button>
        </div>
        <div className={styles.options}>
          <select aria-label="Search scope" value={search.scope} onChange={event => search.changeScope(event.target.value === 'all' ? 'all' : 'channel')}>
            <option value="channel">This channel</option>
            <option value="all">All channels</option>
          </select>
          {active && (
            <div className={styles.steps}>
              <span aria-live="polite">{activeIndex + 1}/{search.results.length}{search.hasMore && '+'}</span>
              <button type="button" aria-label="Previous result" onClick={() => step(-1)}><ArrowUp size={15} /></button>
              <button type="button" aria-label="Next result" onClick={() => step(1)}><ArrowDown size={15} /></button>
            </div>
          )}
        </div>
      </div>
      <div className={styles.results}>
        {status && <p className={styles.status} role="status">{status}</p>}
        <ul aria-label="Search results">
          {search.results.map(result => (
            <li key={result.id}>
              <button
                type="button"
                id={'search-result-' + result.id}
                className={styles.result}
                aria-current={active?.id === result.id || undefined}
                onClick={() => search.select(result)}
              >
                <span className={styles.meta}>
                  <strong>{result.author}</strong>
                  {search.scope === 'all' && <span>#{result.channelName}</span>}
                  <time dateTime={result.timestamp}>{new Date(result.timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</time>
                </span>
                <span className={styles.excerpt}>{result.excerpt}</span>
              </button>
            </li>
          ))}
        </ul>
        {search.hasMore && <p className={styles.status}>Showing the 50 most recent matches. Refine your search to see others.</p>}
      </div>
    </section>
  );
}
