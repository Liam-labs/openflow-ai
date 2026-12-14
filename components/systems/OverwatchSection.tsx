'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ChevronDown, Eye, Loader2, RefreshCw, Search, Undo2, X, ArrowLeft,
} from 'lucide-react';

// ─── Types ────────────────────────────────────────────────────────────────────

interface ChannelRow {
  id: string;
  name: string;
}

interface LogRow {
  ts: string;
  messageId: string;
  kind: 'feature' | 'delivery';
  from: string;
  decision: string;
  to?: string;
  snippet: string | null;
  scores: Record<string, number | undefined>;
  picked: { sprint?: string | null; task?: string | null; taskId?: string };
  auto?: { mode: string; action: string; reason?: string; title?: string; taskId?: string; applied?: boolean };
  suggestion?: 'open' | 'accepted' | 'dismissed';
}

interface AutoRow {
  id: string;
  ts: string;
  messageId: string;
  question: 'feature' | 'delivery' | 'cleanup';
  action: 'create_draft' | 'append_note' | 'start_task' | 'cancel_stale';
  taskId: string;
  scores: Record<string, number>;
  undone: boolean;
  undoneBy?: string;
  undoneAt?: string;
}

interface ConfigView {
  project?: { mode?: 'off' | 'shadow' | 'on'; autoWrite?: 'off' | 'shadow' | 'on' };
}

interface OverwatchItem {
  key: string;
  category: 'automatic' | 'suggestions' | 'undone';
  kindTag: string;
  title: string;
  ts: string;
  snippet: string | null;
  from?: string;
  scores: Record<string, number | undefined>;
  undone: boolean;
  undoneBy?: string;
  autoRow?: AutoRow;
  logRow?: LogRow;
}

interface OverwatchSectionProps {
  onSummaryChange?: (summary: { count: number; channel: string }) => void;
}

type FilterTab = 'automatic' | 'suggestions' | 'undone';

const INITIAL_LIMIT = 5;

const KIND_TAG: Record<AutoRow['action'], string> = {
  create_draft: 'Drafted task',
  append_note: 'Progress line',
  start_task: 'Started task',
  cancel_stale: 'Cancelled draft',
};

const ACTION_FALLBACK_TITLE: Record<AutoRow['action'], string> = {
  create_draft: 'Drafted a task',
  append_note: 'Added a progress line',
  start_task: 'Started a task',
  cancel_stale: 'Cancelled a stale draft',
};

const RAW_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{16,}$/i;

function isRawId(text: string | null | undefined): boolean {
  if (!text) return true;
  return RAW_ID_RE.test(text.trim());
}

const SCORE_PLAIN_LABELS: Record<string, string> = {
  feature: 'Looks like a feature',
  newWork: 'New work',
  noneCovers: 'No existing task covers it',
  delivery: 'Looks like a delivery update',
  covers: 'Matches an existing task',
  matchesTask: 'Matches an existing task',
  stale: 'Looks untouched and stale',
};

const UNDO_REFUSED: Record<string, string> = {
  task_changed: 'Someone has changed that task since, so nothing was touched.',
  already_undone: 'That change was already undone.',
  task_missing: 'That task is gone.',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    return res.ok && body?.success !== false ? (body as T) : null;
  } catch {
    return null;
  }
}

function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  const days = Math.floor(diff / 86_400_000);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function formatFullUK(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

function humanizeScoreKey(key: string): string {
  if (SCORE_PLAIN_LABELS[key]) return SCORE_PLAIN_LABELS[key];
  const spaced = key.replace(/([A-Z])/g, ' $1').trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}

function getScoreEntries(scores: Record<string, number | undefined>): Array<{ key: string; label: string; pct: number }> {
  return Object.entries(scores)
    .filter(([, v]) => typeof v === 'number' && !Number.isNaN(v))
    .slice(0, 3)
    .map(([k, v]) => ({
      key: k,
      label: humanizeScoreKey(k),
      pct: Math.max(0, Math.min(100, Math.round((v as number) * 100))),
    }));
}

function getMinConfidencePct(scores: Record<string, number | undefined>): number | null {
  const vals = Object.values(scores).filter((v): v is number => typeof v === 'number' && !Number.isNaN(v));
  if (vals.length === 0) return null;
  return Math.max(0, Math.min(100, Math.round(Math.min(...vals) * 100)));
}

function formatScoreTooltip(scores: Record<string, number | undefined>): string {
  return getScoreEntries(scores).map(s => `${s.label} ${s.pct}%`).join(' · ');
}

// ─── Component ────────────────────────────────────────────────────────────────

export function OverwatchSection({ onSummaryChange }: OverwatchSectionProps) {
  const [channels, setChannels] = useState<ChannelRow[]>([]);
  const [channelId, setChannelId] = useState('');
  const [config, setConfig] = useState<ConfigView | null>(null);
  const [log, setLog] = useState<LogRow[]>([]);
  const [auto, setAuto] = useState<AutoRow[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);

  const [query, setQuery] = useState('');
  const [filterTab, setFilterTab] = useState<FilterTab>('automatic');
  const [channelMenuOpen, setChannelMenuOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);

  const channelMenuRef = useRef<HTMLDivElement>(null);

  // Load non-archived channels
  useEffect(() => {
    let live = true;
    fetch('/api/collab', { cache: 'no-store' })
      .then(r => r.json())
      .then(d => {
        if (!live) return;
        const rows: ChannelRow[] = (d.channels || [])
          .filter((c: { archivedAt?: string | null }) => !c.archivedAt)
          .map((c: { id: string; name: string }) => ({ id: c.id, name: c.name }));
        rows.sort((a, b) => a.name.localeCompare(b.name));
        setChannels(rows);
        setChannelId(prev => prev || rows.find(r => r.name === 'SG-1')?.id || rows[0]?.id || '');
      })
      .catch(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);

  const load = useCallback(async () => {
    if (!channelId) return;
    setLoading(true);
    const id = encodeURIComponent(channelId);
    const [c, l, a, t] = await Promise.all([
      getJson<ConfigView>(`/api/sprint-overwatch/config?channelId=${id}`),
      getJson<{ rows: LogRow[] }>(`/api/sprint-overwatch/log?channelId=${id}&filter=all&limit=100`),
      getJson<{ rows: AutoRow[] }>(`/api/sprint-overwatch/auto?channelId=${id}&limit=30`),
      getJson<{ tasks: Array<{ id: string; title: string }> }>(`/api/collab/tasks?channelId=${id}`),
    ]);
    setConfig(c);
    setLog(l?.rows ?? []);
    setAuto(a?.rows ?? []);
    setTitles(Object.fromEntries((t?.tasks ?? []).map(x => [x.id, x.title])));
    setLoading(false);
  }, [channelId]);

  useEffect(() => {
    if (!channelId) return;
    setProblem(null);
    setShowAll(false);
    setSelectedKey(null);
    setMobileOpen(false);
    void load();
  }, [channelId, load]);

  // Close channel menu on outside click or Escape
  useEffect(() => {
    if (!channelMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (channelMenuRef.current && !channelMenuRef.current.contains(e.target as Node)) {
        setChannelMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setChannelMenuOpen(false); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [channelMenuOpen]);

  const activeChannelName = useMemo(
    () => channels.find(c => c.id === channelId)?.name ?? 'Channel',
    [channels, channelId]
  );

  const snippets = useMemo(() => new Map(log.map(r => [r.messageId, r.snippet])), [log]);

  const allItems = useMemo<OverwatchItem[]>(() => {
    const out: OverwatchItem[] = [];
    for (const r of auto) {
      const candidate = titles[r.taskId] || snippets.get(r.messageId) || '';
      const taskTitle = isRawId(candidate)
        ? (ACTION_FALLBACK_TITLE[r.action] ?? 'Drafted a task')
        : candidate;
      out.push({
        key: `auto-${r.id}`,
        category: r.undone ? 'undone' : 'automatic',
        kindTag: KIND_TAG[r.action] ?? 'Automatic',
        title: taskTitle,
        ts: r.ts,
        snippet: snippets.get(r.messageId) ?? null,
        scores: r.scores ?? {},
        undone: r.undone,
        undoneBy: r.undoneBy,
        autoRow: r,
      });
    }
    for (const r of log) {
      if (r.suggestion !== 'open') continue;
      const title = r.kind === 'feature'
        ? (r.snippet || 'Looks like new work no sprint covers')
        : (r.picked.task || r.snippet || 'Looks like a task update');
      out.push({
        key: `sug-${r.kind}-${r.messageId}`,
        category: 'suggestions',
        kindTag: 'Suggestion',
        title,
        ts: r.ts,
        snippet: r.snippet,
        from: r.from,
        scores: r.scores ?? {},
        undone: false,
        logRow: r,
      });
    }
    return out;
  }, [auto, log, titles, snippets]);

  const autoCount = useMemo(() => allItems.filter(i => i.category === 'automatic').length, [allItems]);
  const sugCount = useMemo(() => allItems.filter(i => i.category === 'suggestions').length, [allItems]);
  const undoneCount = useMemo(() => allItems.filter(i => i.category === 'undone').length, [allItems]);

  useEffect(() => {
    if (!channelId) return;
    onSummaryChange?.({ count: autoCount, channel: activeChannelName });
  }, [autoCount, activeChannelName, channelId, onSummaryChange]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems.filter(item => {
      if (item.category !== filterTab) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.kindTag.toLowerCase().includes(q) ||
        (item.snippet?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [allItems, filterTab, query]);

  const visibleItems = showAll ? filtered : filtered.slice(0, INITIAL_LIMIT);
  const selectedItem = useMemo(
    () => allItems.find(i => i.key === selectedKey) ?? null,
    [allItems, selectedKey]
  );

  const undo = async (row: AutoRow) => {
    setBusyId(row.id);
    setProblem(null);
    try {
      const res = await fetch('/api/sprint-overwatch/auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'undo', id: row.id, by: 'an operator' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) {
        setProblem({ id: row.id, text: UNDO_REFUSED[body?.reason] ?? body?.error ?? 'That did not work. Nothing was changed.' });
      }
      await load();
    } catch {
      setProblem({ id: row.id, text: 'That did not reach the server. Try again.' });
    } finally {
      setBusyId(null);
    }
  };

  const decide = async (row: LogRow, action: 'accept' | 'dismiss') => {
    setBusyId(row.messageId);
    setProblem(null);
    try {
      const res = await fetch('/api/sprint-overwatch/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, channelId, messageId: row.messageId, question: row.kind, by: 'an operator' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) {
        setProblem({ id: row.messageId, text: typeof body?.error === 'string' ? body.error : 'That did not work. Nothing was changed.' });
      }
      await load();
    } catch {
      setProblem({ id: row.messageId, text: 'That did not reach the server. Try again.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleRowSelect = (item: OverwatchItem) => {
    setSelectedKey(item.key);
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setMobileOpen(true);
    }
  };

  const statusPills: { value: FilterTab; label: string; count: number }[] = [
    { value: 'automatic', label: 'Automatic', count: autoCount },
    { value: 'suggestions', label: 'Suggestions', count: sugCount },
    { value: 'undone', label: 'Undone', count: undoneCount },
  ];

  const isOff = config && (config.project?.mode ?? 'off') === 'off' && allItems.length === 0;

  if (loading && !config) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading Overwatch">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 240, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-proc-scroll">
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 52, borderRadius: 10, marginBottom: 6 }} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mg-panel ops-svc-shell">
      {/* Services-style toolbar (no native <select>) */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <label className="ops-svc-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search changes"
              aria-label="Search changes"
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void load()}
            aria-label="Refresh Overwatch"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} className={loading ? 'sjs-spin' : undefined} />
          </button>
        </div>

        <div className="ops-sched-toolbar__filters">
          <div className="ops-sched-type-wrap" ref={channelMenuRef}>
            <button
              type="button"
              className="ops-filter-pill ops-filter-pill--active"
              onClick={() => setChannelMenuOpen(v => !v)}
              aria-haspopup="menu"
              aria-expanded={channelMenuOpen}
            >
              <span>{activeChannelName}</span>
              <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
            {channelMenuOpen && (
              <div className="mg-menu ops-sched-type-menu ops-ow-ch-menu" role="menu">
                {channels.map(ch => (
                  <button
                    key={ch.id}
                    type="button"
                    className="ops-menu__item"
                    role="menuitemradio"
                    aria-checked={channelId === ch.id}
                    onClick={() => { setChannelId(ch.id); setChannelMenuOpen(false); }}
                  >
                    <span className="ops-sched-menu-check">{channelId === ch.id ? <Check size={12} /> : null}</span>
                    <span>{ch.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="ops-svc-filters" role="group" aria-label="Filter by status">
            {statusPills.map(sp => {
              const active = filterTab === sp.value;
              return (
                <button
                  key={sp.value}
                  type="button"
                  className={`ops-filter-pill${active ? ' ops-filter-pill--active' : ''}`}
                  onClick={() => { setFilterTab(sp.value); setShowAll(false); }}
                  aria-pressed={active}
                >
                  <span>{sp.label}</span>
                  <span className="ops-filter-pill__count">{sp.count}</span>
                </button>
              );
            })}
          </div>
        </div>

        <button
          type="button"
          className="mg-iconbtn ops-svc-toolbar__refresh"
          onClick={() => void load()}
          aria-label="Refresh Overwatch"
          title="Refresh"
        >
          <RefreshCw size={15} strokeWidth={1.5} className={loading ? 'sjs-spin' : undefined} />
        </button>
      </div>

      {/* Main split: list + optional desktop right inspector */}
      {isOff || filtered.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <Eye size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">
            {query.trim() ? 'No changes match this filter' : 'No automatic changes yet'}
          </h2>
          <p className="ops-wd-empty__desc">
            {query.trim()
              ? 'Try clearing your search or switching channels.'
              : isOff
                ? `Overwatch is off for ${activeChannelName}, or has nothing to show yet.`
                : 'Automatic board updates and suggestions for this channel will appear here.'}
          </p>
          {query.trim() && (
            <button type="button" className="ops-btn ops-wd-empty__btn" onClick={() => setQuery('')}>
              Clear search
            </button>
          )}
        </div>
      ) : (
        <div className={`ops-ow-split${selectedItem ? ' ops-ow-split--with-inspector' : ''}`}>
          <div className="ops-ow-list-pane">
            <div className="ops-ow-hdr" role="row">
              <span className="ops-proc-col-btn" style={{ cursor: 'default' }}>Change</span>
              <span className="ops-proc-col-btn" style={{ cursor: 'default' }}>When</span>
              <span className="ops-proc-col-btn ops-proc-col-btn--right" style={{ cursor: 'default' }}>Confidence</span>
              <span aria-hidden="true" />
            </div>

            <div className="ops-proc-scroll">
              {visibleItems.map(item => {
                const conf = getMinConfidencePct(item.scores);
                const scoreTip = formatScoreTooltip(item.scores);
                const isSelected = selectedKey === item.key;
                const rowBusy = (item.autoRow && busyId === item.autoRow.id) || (item.logRow && busyId === item.logRow.messageId);

                return (
                  <React.Fragment key={item.key}>
                    {/* Desktop 56px single-line row */}
                    <div
                      role="button"
                      tabIndex={0}
                      className={`mg-row ops-ow-row${isSelected ? ' ops-ow-row--selected' : ''}${item.undone ? ' ops-sched-row--paused' : ''}`}
                      onClick={() => handleRowSelect(item)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleRowSelect(item);
                        }
                      }}
                    >
                      <div className="ops-ow-change-cell">
                        <span className="ops-ds-tag">{item.kindTag}</span>
                        <span className="ops-ow-title" title={item.title}>{item.title}</span>
                        {item.undone && <span className="ops-pill ops-pill--muted ops-ai-status-pill">Undone</span>}
                      </div>

                      <span className="ops-ai-created" title={formatFullUK(item.ts)}>
                        {formatRelative(item.ts)}
                      </span>

                      <div className="ops-ow-conf-cell" title={scoreTip || undefined}>
                        {conf !== null ? (
                          <>
                            <span className="ops-ow-conf-bar" aria-hidden="true">
                              <i style={{ width: `${conf}%` }} />
                            </span>
                            <span className="ops-ow-conf-val">{conf}%</span>
                          </>
                        ) : (
                          <span className="ops-proc-num">-</span>
                        )}
                      </div>

                      <div className="ops-ow-acts" onClick={e => e.stopPropagation()}>
                        {item.autoRow && !item.undone && (
                          <button
                            type="button"
                            className="mg-act"
                            disabled={Boolean(rowBusy)}
                            onClick={() => void undo(item.autoRow!)}
                            title="Undo change"
                            aria-label={`Undo ${item.title}`}
                          >
                            {rowBusy ? <Loader2 size={13} className="sjs-spin" /> : <Undo2 size={13} strokeWidth={1.6} />}
                          </button>
                        )}
                        {item.logRow && (
                          <>
                            <button
                              type="button"
                              className="mg-act"
                              disabled={Boolean(rowBusy)}
                              onClick={() => void decide(item.logRow!, 'accept')}
                              title="Accept suggestion"
                              aria-label={`Accept ${item.title}`}
                            >
                              <Check size={13} strokeWidth={1.6} />
                            </button>
                            <button
                              type="button"
                              className="mg-act"
                              disabled={Boolean(rowBusy)}
                              onClick={() => void decide(item.logRow!, 'dismiss')}
                              title="Dismiss suggestion"
                              aria-label={`Dismiss ${item.title}`}
                            >
                              <X size={13} strokeWidth={1.6} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Mobile 2-line 64px row */}
                    <button
                      type="button"
                      className={`ops-ds-mobile-row${item.undone ? ' ops-sched-mobile-row--paused' : ''}`}
                      onClick={() => handleRowSelect(item)}
                    >
                      <div className="ops-proc-mobile-row__top">
                        <span className="ops-ds-tag">{item.kindTag}</span>
                        <span className="ops-proc-mobile-row__name">{item.title}</span>
                        {item.undone && <span className="ops-pill ops-pill--muted ops-ai-status-pill">Undone</span>}
                      </div>
                      <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta" style={{ paddingLeft: 0 }}>
                        {formatRelative(item.ts)}{conf !== null ? ` · ${conf}% confidence` : ''}
                      </div>
                    </button>
                  </React.Fragment>
                );
              })}
            </div>

            {/* Shared pagination footer */}
            <div className="ops-proc-footer">
              <span>Showing {visibleItems.length} of {filtered.length}</span>
              {filtered.length > INITIAL_LIMIT && (
                <button
                  type="button"
                  className="ops-btn ops-disk-group-row__btn"
                  onClick={() => setShowAll(v => !v)}
                >
                  {showAll ? 'Show fewer' : 'Show more'}
                </button>
              )}
            </div>
          </div>

          {/* Desktop right inspector */}
          {selectedItem && (
            <aside className="ops-ow-inspector" aria-label="Change details">
              <div className="ops-ow-inspector__hdr">
                <span className="ops-ds-tag">{selectedItem.kindTag}</span>
                <button
                  type="button"
                  className="mg-iconbtn"
                  onClick={() => setSelectedKey(null)}
                  aria-label="Close inspector"
                  title="Close"
                >
                  <X size={14} strokeWidth={1.6} />
                </button>
              </div>

              <div className="ops-ow-inspector__body">
                <h3 className="ops-ow-inspector__title">{selectedItem.title}</h3>
                <div className="ops-ow-inspector__time">{formatFullUK(selectedItem.ts)}</div>

                {selectedItem.snippet && selectedItem.snippet !== selectedItem.title && (
                  <div className="ops-sched-sheet-card">
                    <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                      <span className="ops-sched-sheet-k">
                        {selectedItem.from ? `From ${selectedItem.from}` : 'Source message'}
                      </span>
                      <span className="ops-sched-sheet-v" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--muted)' }}>
                        {selectedItem.snippet}
                      </span>
                    </div>
                  </div>
                )}

                {getScoreEntries(selectedItem.scores).length > 0 && (
                  <div className="ops-sched-sheet-card">
                    <div className="ops-sched-sheet-k" style={{ marginBottom: 2 }}>Confidence breakdown</div>
                    {getScoreEntries(selectedItem.scores).map(s => (
                      <div key={s.key} className="ops-ow-score-row">
                        <div className="ops-ow-score-row__top">
                          <span>{s.label}</span>
                          <span className="ops-ow-score-row__pct">{s.pct}%</span>
                        </div>
                        <div className="ops-ow-score-row__bar">
                          <i style={{ width: `${s.pct}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {problem && (problem.id === selectedItem.autoRow?.id || problem.id === selectedItem.logRow?.messageId) && (
                  <p role="alert" style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--danger)' }}>
                    {problem.text}
                  </p>
                )}

                <div className="ops-ow-inspector__acts">
                  {selectedItem.autoRow && (
                    selectedItem.undone ? (
                      <span className="ops-pill ops-pill--muted">
                        Undone{selectedItem.undoneBy ? ` by ${selectedItem.undoneBy}` : ''}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="ops-btn"
                        disabled={busyId === selectedItem.autoRow.id}
                        onClick={() => void undo(selectedItem.autoRow!)}
                      >
                        <Undo2 size={13} strokeWidth={1.6} />
                        <span>Undo</span>
                      </button>
                    )
                  )}
                  {selectedItem.logRow && (
                    <>
                      <button
                        type="button"
                        className="ops-btn ops-btn--primary"
                        disabled={busyId === selectedItem.logRow.messageId}
                        onClick={() => void decide(selectedItem.logRow!, 'accept')}
                      >
                        <Check size={13} strokeWidth={1.6} />
                        <span>Accept</span>
                      </button>
                      <button
                        type="button"
                        className="ops-btn"
                        disabled={busyId === selectedItem.logRow.messageId}
                        onClick={() => void decide(selectedItem.logRow!, 'dismiss')}
                      >
                        <X size={13} strokeWidth={1.6} />
                        <span>Dismiss</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Mobile full-screen detail sheet with sticky Undo bar */}
      {mobileOpen && selectedItem && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={selectedItem.title}>
          <div className="ops-sd">
            <div className="ops-sched-sheet-hdr">
              <button
                type="button"
                className="mg-iconbtn ops-sched-sheet-back"
                onClick={() => setMobileOpen(false)}
                aria-label="Back to Overwatch"
              >
                <ArrowLeft size={16} strokeWidth={1.6} />
              </button>
              <div className="ops-sched-sheet-titles">
                <div className="ops-sched-sheet-title-row">
                  <span className="ops-ds-tag">{selectedItem.kindTag}</span>
                </div>
                <h2 className="ops-sched-sheet-name" style={{ marginTop: 4 }}>{selectedItem.title}</h2>
                <span className="ops-sched-sheet-sub" style={{ paddingLeft: 0 }}>
                  {formatFullUK(selectedItem.ts)}
                </span>
              </div>
            </div>

            <div className="ops-sd__body">
              {selectedItem.snippet && selectedItem.snippet !== selectedItem.title && (
                <p className="ops-sched-sheet-desc">{selectedItem.snippet}</p>
              )}

              {getScoreEntries(selectedItem.scores).length > 0 && (
                <div className="ops-sched-sheet-card" style={{ marginTop: 0 }}>
                  <div className="ops-sched-sheet-k" style={{ marginBottom: 2 }}>Confidence breakdown</div>
                  {getScoreEntries(selectedItem.scores).map(s => (
                    <div key={s.key} className="ops-ow-score-row">
                      <div className="ops-ow-score-row__top">
                        <span>{s.label}</span>
                        <span className="ops-ow-score-row__pct">{s.pct}%</span>
                      </div>
                      <div className="ops-ow-score-row__bar">
                        <i style={{ width: `${s.pct}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {problem && (problem.id === selectedItem.autoRow?.id || problem.id === selectedItem.logRow?.messageId) && (
                <p role="alert" style={{ margin: '10px 0 0', fontSize: 12.5, color: 'var(--danger)' }}>
                  {problem.text}
                </p>
              )}
            </div>

            <div className="ops-sd__mobile-bar">
              {selectedItem.autoRow && (
                selectedItem.undone ? (
                  <span className="ops-pill ops-pill--muted" style={{ margin: '0 auto' }}>
                    Undone{selectedItem.undoneBy ? ` by ${selectedItem.undoneBy}` : ''}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="ops-btn"
                    disabled={busyId === selectedItem.autoRow.id}
                    onClick={() => void undo(selectedItem.autoRow!)}
                  >
                    <Undo2 size={14} strokeWidth={1.6} />
                    <span>Undo</span>
                  </button>
                )
              )}
              {selectedItem.logRow && (
                <>
                  <button
                    type="button"
                    className="ops-btn ops-btn--primary"
                    disabled={busyId === selectedItem.logRow.messageId}
                    onClick={() => void decide(selectedItem.logRow!, 'accept')}
                  >
                    <Check size={14} strokeWidth={1.6} />
                    <span>Accept</span>
                  </button>
                  <button
                    type="button"
                    className="ops-btn"
                    disabled={busyId === selectedItem.logRow.messageId}
                    onClick={() => void decide(selectedItem.logRow!, 'dismiss')}
                  >
                    <X size={14} strokeWidth={1.6} />
                    <span>Dismiss</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
