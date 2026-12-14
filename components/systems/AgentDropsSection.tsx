'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  RefreshCw, Search, ChevronDown, ChevronLeft, ChevronRight,
  Monitor, Server, Clock, ArrowLeft, ArrowUp, ArrowDown, Check,
} from 'lucide-react';

// What went down and why (GET /api/agents/drops, lib/agent-drops.ts): one row per drop, newest first.

interface DropRow {
  id: string;
  at: string;
  agentName: string;
  channelName: string;
  machine: 'desktop' | 'server';
  reason: string;
  detail: string;
  restore: 'none' | 'pending' | 'restored' | 'skipped' | 'expired';
  restoreNote?: string;
}

interface DropsResponse {
  success: boolean;
  drops: DropRow[];
  byReason: Record<string, number>;
  pending: number;
  autoRestore: 'on' | 'off';
}

interface AgentDropsSectionProps {
  onSummaryChange?: (summary: { count: number; windowLabel: string }) => void;
}

type CauseFilter = 'all' | 'sleep' | 'stopped-on-purpose' | 'other';
type MachineFilter = 'all' | 'desktop' | 'server';
type SortKey = 'at' | 'agent' | 'machine' | 'reason' | 'restore';

const PAGE_SIZE = 25;

const WINDOWS = [
  ['24h', 'Last 24 hours'],
  ['3d', 'Last 3 days'],
  ['7d', 'Last 7 days'],
] as const;

const REASON_TEXT: Record<string, string> = {
  'stopped-on-purpose': 'Stopped on purpose',
  restart: 'Restart',
  sleep: 'Went to sleep (idle)',
  'login-or-limit': 'Sign-in or usage limit',
  'host-reboot': 'Machine rebooted',
  'oom-kill': 'Memory guard killed it',
  'tmux-server-lost': 'Terminal server lost',
  'starting-timeout': 'Never finished starting',
  'devflow-restart': 'DevFlow restarted',
  'presence-expired': 'Heartbeats stopped',
  'wrapper-exit': 'Wrapper exited',
  'session-gone': 'Session gone, cause unknown',
};

const SHORT_REASON_TEXT: Record<string, string> = {
  sleep: 'Went to sleep',
  'stopped-on-purpose': 'Stopped on purpose',
};

const RESTORE_TEXT: Record<DropRow['restore'], string> = {
  none: 'Not restored (not applicable)',
  pending: 'Waiting to be restored',
  restored: 'Restored',
  skipped: 'Not restored',
  expired: 'Gave up',
};

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatWhenUK(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfYesterday = startOfToday - 86_400_000;
    const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (startOfDay === startOfToday) return `Today ${clock}`;
    if (startOfDay === startOfYesterday) return `Yesterday ${clock}`;
    return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]}, ${clock}`;
  } catch {
    return iso;
  }
}

function formatWhenMobile(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfYesterday = startOfToday - 86_400_000;
    const startOfDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    if (startOfDay === startOfToday) return clock;
    if (startOfDay === startOfYesterday) return `Yesterday ${clock}`;
    return `${d.getDate()} ${MONTH_NAMES[d.getMonth()]} ${clock}`;
  } catch {
    return iso;
  }
}

function formatFullUK(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

function getReasonDotClass(reason: string): string {
  if (reason === 'sleep') return 'ops-svc-dot ops-drops-dot--idle';
  if (reason === 'stopped-on-purpose') return 'ops-svc-dot ops-drops-dot--accent';
  return 'ops-svc-dot ops-wd-dot--warn';
}

function isNormalReason(reason: string): boolean {
  return reason === 'sleep' || reason === 'stopped-on-purpose';
}

function RestoreTag({ restore, note }: { restore: DropRow['restore']; note?: string }) {
  if (restore === 'restored') {
    return <span className="ops-wd-etag ops-wd-etag--ok" title={note}>Restored</span>;
  }
  if (restore === 'expired') {
    return <span className="ops-wd-etag ops-wd-etag--danger" title={note}>Restore failed</span>;
  }
  if (restore === 'pending') {
    return <span className="ops-wd-etag ops-wd-etag--accent" title={note}>Waiting</span>;
  }
  return null;
}

export function AgentDropsSection({ onSummaryChange }: AgentDropsSectionProps) {
  const [since, setSince] = useState<string>('24h');
  const [data, setData] = useState<DropsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [causeFilter, setCauseFilter] = useState<CauseFilter>('all');
  const [machineFilter, setMachineFilter] = useState<MachineFilter>('all');
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false);
  const [machineMenuOpen, setMachineMenuOpen] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(0);
  const [mobileDrop, setMobileDrop] = useState<DropRow | null>(null);

  const rangeMenuRef = useRef<HTMLDivElement>(null);
  const machineMenuRef = useRef<HTMLDivElement>(null);

  const windowLabel = useMemo(
    () => WINDOWS.find(([v]) => v === since)?.[1] ?? 'Last 24 hours',
    [since]
  );

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/drops?since=${encodeURIComponent(since)}`);
      const body = await res.json() as DropsResponse & { error?: string };
      if (!res.ok || !body.success) throw new Error(body.error ?? `HTTP ${res.status}`);
      setData(body);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the list');
    } finally {
      setLoading(false);
    }
  }, [since]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!data) return;
    onSummaryChange?.({ count: data.drops.length, windowLabel });
  }, [data, windowLabel, onSummaryChange]);

  useEffect(() => {
    if (!rangeMenuOpen && !machineMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rangeMenuOpen && rangeMenuRef.current && !rangeMenuRef.current.contains(t)) setRangeMenuOpen(false);
      if (machineMenuOpen && machineMenuRef.current && !machineMenuRef.current.contains(t)) setMachineMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRangeMenuOpen(false);
        setMachineMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [rangeMenuOpen, machineMenuOpen]);

  const drops = data?.drops ?? [];

  const topReason = useMemo(() => {
    if (!data) return undefined;
    return Object.entries(data.byReason).sort((a, b) => b[1] - a[1])[0];
  }, [data]);

  const sleepCount = useMemo(() => drops.filter(d => d.reason === 'sleep').length, [drops]);
  const stoppedCount = useMemo(() => drops.filter(d => d.reason === 'stopped-on-purpose').length, [drops]);
  const otherCount = useMemo(
    () => drops.filter(d => d.reason !== 'sleep' && d.reason !== 'stopped-on-purpose').length,
    [drops]
  );

  const desktopCount = useMemo(() => drops.filter(d => d.machine === 'desktop').length, [drops]);
  const serverCount = useMemo(() => drops.filter(d => d.machine === 'server').length, [drops]);

  const causePills = useMemo(() => {
    const list: { value: CauseFilter; label: string; count: number }[] = [
      { value: 'all', label: 'All', count: drops.length },
    ];
    if (sleepCount > 0) list.push({ value: 'sleep', label: 'Went to sleep', count: sleepCount });
    if (stoppedCount > 0) list.push({ value: 'stopped-on-purpose', label: 'Stopped on purpose', count: stoppedCount });
    if (otherCount > 0) list.push({ value: 'other', label: 'Other', count: otherCount });
    return list;
  }, [drops.length, sleepCount, stoppedCount, otherCount]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = drops.filter(d => {
      if (causeFilter === 'sleep' && d.reason !== 'sleep') return false;
      if (causeFilter === 'stopped-on-purpose' && d.reason !== 'stopped-on-purpose') return false;
      if (causeFilter === 'other' && (d.reason === 'sleep' || d.reason === 'stopped-on-purpose')) return false;
      if (machineFilter !== 'all' && d.machine !== machineFilter) return false;
      if (!q) return true;
      const reasonStr = (REASON_TEXT[d.reason] ?? d.reason).toLowerCase();
      return (
        d.agentName.toLowerCase().includes(q) ||
        d.channelName.toLowerCase().includes(q) ||
        d.machine.toLowerCase().includes(q) ||
        reasonStr.includes(q) ||
        (d.detail?.toLowerCase().includes(q) ?? false)
      );
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'at') {
        cmp = new Date(a.at).getTime() - new Date(b.at).getTime();
      } else if (sortKey === 'agent') {
        cmp = a.agentName.localeCompare(b.agentName);
      } else if (sortKey === 'machine') {
        cmp = a.machine.localeCompare(b.machine);
      } else if (sortKey === 'reason') {
        cmp = (REASON_TEXT[a.reason] ?? a.reason).localeCompare(REASON_TEXT[b.reason] ?? b.reason);
      } else if (sortKey === 'restore') {
        cmp = a.restore.localeCompare(b.restore);
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [drops, causeFilter, machineFilter, query, sortKey, sortDir]);

  useEffect(() => { setPage(0); }, [since, causeFilter, machineFilter, query]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = sorted.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const rangeStart = sorted.length === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min(sorted.length, (safePage + 1) * PAGE_SIZE);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir(key === 'at' ? 'desc' : 'asc');
    }
  };

  const SortIcon = ({ col }: { col: SortKey }) => {
    if (sortKey !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const machineLabel = machineFilter === 'all' ? 'All machines' : machineFilter === 'desktop' ? 'Desktop' : 'Server';

  if (loading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading agent drops">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 240, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-proc-scroll">
          {Array.from({ length: 9 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 48, borderRadius: 10, marginBottom: 6 }} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mg-panel ops-svc-shell">
      {/* Quiet single-line summary strip */}
      {data && (
        <div className="ops-drops-summary">
          <span>{data.drops.length} {data.drops.length === 1 ? 'drop' : 'drops'}</span>
          {topReason && (
            <>
              <span className="ops-drops-sep" aria-hidden="true">·</span>
              <span>
                Top cause:{' '}
                <span className={isNormalReason(topReason[0]) ? 'ops-drops-top-val' : 'ops-drops-top-val ops-drops-top-val--warn'}>
                  {REASON_TEXT[topReason[0]] ?? topReason[0]}, {topReason[1]}
                </span>
              </span>
            </>
          )}
          <span className="ops-drops-sep" aria-hidden="true">·</span>
          <span className="ops-drops-autorestore">
            <span
              className={`ops-svc-dot ${data.autoRestore === 'on' ? 'ops-svc-dot--online' : 'ops-svc-dot--stopped'}`}
              aria-hidden="true"
            />
            Automatic restore {data.autoRestore}
            {data.pending > 0 ? `, ${data.pending} waiting` : ''}
          </span>
        </div>
      )}

      {/* Services-pattern toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <label className="ops-svc-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Filter agents"
              aria-label="Filter agents"
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void load()}
            aria-label="Refresh agent drops"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
        </div>

        <div className="ops-sched-toolbar__filters">
          <div className="ops-svc-filters" role="group" aria-label="Filter by cause">
            {causePills.map(cp => {
              const active = causeFilter === cp.value;
              return (
                <button
                  key={cp.value}
                  type="button"
                  className={`ops-filter-pill${active ? ' ops-filter-pill--active' : ''}`}
                  onClick={() => setCauseFilter(cp.value)}
                  aria-pressed={active}
                >
                  <span>{cp.label}</span>
                  <span className="ops-filter-pill__count">{cp.count}</span>
                </button>
              );
            })}
          </div>

          <div className="ops-drops-menus">
            <div className="ops-sched-type-wrap" ref={rangeMenuRef}>
              <button
                type="button"
                className="ops-filter-pill"
                onClick={() => { setRangeMenuOpen(v => !v); setMachineMenuOpen(false); }}
                aria-haspopup="menu"
                aria-expanded={rangeMenuOpen}
              >
                <span>{windowLabel}</span>
                <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
              </button>
              {rangeMenuOpen && (
                <div className="mg-menu ops-sched-type-menu ops-drops-menu-right" role="menu">
                  {WINDOWS.map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      className="ops-menu__item"
                      role="menuitemradio"
                      aria-checked={since === v}
                      onClick={() => { setSince(v); setRangeMenuOpen(false); }}
                    >
                      <span className="ops-sched-menu-check">{since === v ? <Check size={12} /> : null}</span>
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="ops-sched-type-wrap" ref={machineMenuRef}>
              <button
                type="button"
                className={`ops-filter-pill${machineFilter !== 'all' ? ' ops-filter-pill--active' : ''}`}
                onClick={() => { setMachineMenuOpen(v => !v); setRangeMenuOpen(false); }}
                aria-haspopup="menu"
                aria-expanded={machineMenuOpen}
              >
                <span>{machineLabel}</span>
                <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
              </button>
              {machineMenuOpen && (
                <div className="mg-menu ops-sched-type-menu ops-drops-menu-right" role="menu">
                  {([
                    ['all', 'All machines', drops.length],
                    ['desktop', 'Desktop', desktopCount],
                    ['server', 'Server', serverCount],
                  ] as const).map(([val, lbl, cnt]) => (
                    <button
                      key={val}
                      type="button"
                      className="ops-menu__item"
                      role="menuitemradio"
                      aria-checked={machineFilter === val}
                      onClick={() => { setMachineFilter(val); setMachineMenuOpen(false); }}
                    >
                      <span className="ops-sched-menu-check">{machineFilter === val ? <Check size={12} /> : null}</span>
                      <span>{lbl}</span>
                      <span className="ops-sched-menu-count">{cnt}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        <button
          type="button"
          className="mg-iconbtn ops-svc-toolbar__refresh"
          onClick={() => void load()}
          aria-label="Refresh agent drops"
          title="Refresh"
        >
          <RefreshCw size={15} strokeWidth={1.5} />
        </button>
      </div>

      {/* Content */}
      {error ? (
        <div className="ops-wd-empty" role="alert">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <Clock size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">Could not load agent drops</h2>
          <p className="ops-wd-empty__desc">{error}</p>
        </div>
      ) : sorted.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <Clock size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">No drops in this range</h2>
          <p className="ops-wd-empty__desc">
            {drops.length === 0
              ? 'No agents dropped in the selected time window.'
              : 'No agent drops match the current filter.'}
          </p>
        </div>
      ) : (
        <div className="ops-drops-wrap">
          <div className="ops-drops-hdr" role="row">
            <button
              type="button"
              className={`ops-proc-col-btn${sortKey === 'at' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('at')}
            >
              When <SortIcon col="at" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn${sortKey === 'agent' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('agent')}
            >
              Agent <SortIcon col="agent" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn${sortKey === 'machine' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('machine')}
            >
              Machine <SortIcon col="machine" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn${sortKey === 'reason' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('reason')}
            >
              Why <SortIcon col="reason" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn ops-drops-col-restore${sortKey === 'restore' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('restore')}
            >
              Restore <SortIcon col="restore" />
            </button>
          </div>

          <div className="ops-proc-scroll">
            {pageItems.map(row => {
              const whenStr = formatWhenUK(row.at);
              const fullTs = formatFullUK(row.at);
              const reasonLabel = REASON_TEXT[row.reason] ?? row.reason;
              const shortReason = SHORT_REASON_TEXT[row.reason] ?? reasonLabel;
              const machineText = row.machine === 'desktop' ? 'Desktop' : 'Server';

              return (
                <React.Fragment key={row.id}>
                  {/* Desktop 52px row */}
                  <div
                    role="button"
                    tabIndex={0}
                    className="mg-row ops-drops-row"
                    onClick={() => {
                      if (typeof window !== 'undefined' && window.innerWidth <= 768) {
                        setMobileDrop(row);
                      }
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setMobileDrop(row);
                      }
                    }}
                  >
                    <span className="ops-ai-created" title={fullTs}>{whenStr}</span>

                    <div className="ops-drops-agent-cell">
                      <span className="ops-drops-agent-name" title={row.agentName}>{row.agentName}</span>
                      <span className="ops-drops-agent-ch" title={row.channelName}>{row.channelName}</span>
                    </div>

                    <div>
                      <span className="ops-drops-machine">
                        {row.machine === 'desktop'
                          ? <Monitor size={12} strokeWidth={1.6} aria-hidden="true" />
                          : <Server size={12} strokeWidth={1.6} aria-hidden="true" />}
                        <span>{machineText}</span>
                      </span>
                    </div>

                    <div className="ops-drops-why-cell" title={row.detail || reasonLabel}>
                      <span className={getReasonDotClass(row.reason)} aria-hidden="true" />
                      <span className="ops-drops-why-text">{reasonLabel}</span>
                    </div>

                    <div className="ops-drops-col-restore">
                      <RestoreTag restore={row.restore} note={row.restoreNote} />
                    </div>
                  </div>

                  {/* Mobile 2-line 56px row */}
                  <button
                    type="button"
                    className="ops-sched-mobile-row"
                    onClick={() => setMobileDrop(row)}
                  >
                    <div className="ops-proc-mobile-row__top">
                      <span className={getReasonDotClass(row.reason)} aria-hidden="true" />
                      <span className="ops-proc-mobile-row__name">
                        {row.agentName}
                        <span className="ops-drops-mobile-ch"> · {row.channelName}</span>
                      </span>
                    </div>
                    <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                      {shortReason} · {row.machine} · {formatWhenMobile(row.at)}
                    </div>
                  </button>
                </React.Fragment>
              );
            })}
          </div>

          <div className="ops-proc-footer">
            <span>{rangeStart}–{rangeEnd} of {sorted.length}</span>
            {totalPages > 1 && (
              <div className="ops-proc-footer__nav">
                <button
                  type="button"
                  className="mg-act"
                  disabled={safePage === 0}
                  onClick={() => setPage(p => Math.max(0, p - 1))}
                  aria-label="Previous page"
                >
                  <ChevronLeft size={14} strokeWidth={1.6} />
                </button>
                <span style={{ padding: '0 6px' }}>{safePage + 1} / {totalPages}</span>
                <button
                  type="button"
                  className="mg-act"
                  disabled={safePage >= totalPages - 1}
                  onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
                  aria-label="Next page"
                >
                  <ChevronRight size={14} strokeWidth={1.6} />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Mobile full-screen detail sheet (no sticky action bar — read-only) */}
      {mobileDrop && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={mobileDrop.agentName}>
          <div className="ops-sd">
            <div className="ops-sched-sheet-hdr">
              <button
                type="button"
                className="mg-iconbtn ops-sched-sheet-back"
                onClick={() => setMobileDrop(null)}
                aria-label="Back to agent drops"
              >
                <ArrowLeft size={16} strokeWidth={1.6} />
              </button>
              <div className="ops-sched-sheet-titles">
                <div className="ops-sched-sheet-title-row">
                  <span className={getReasonDotClass(mobileDrop.reason)} aria-hidden="true" />
                  <h2 className="ops-sched-sheet-name">{mobileDrop.agentName}</h2>
                </div>
                <span className="ops-sched-sheet-sub">{mobileDrop.channelName}</span>
              </div>
            </div>

            <div className="ops-sd__body">
              <div className="ops-sched-sheet-card" style={{ marginTop: 0 }}>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">When</span>
                  <span className="ops-sched-sheet-v">{formatFullUK(mobileDrop.at)}</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Agent</span>
                  <span className="ops-sched-sheet-v">{mobileDrop.agentName} ({mobileDrop.channelName})</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Machine</span>
                  <span className="ops-sched-sheet-v">{mobileDrop.machine === 'desktop' ? 'Desktop' : 'Server'}</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Why</span>
                  <span className="ops-sched-sheet-v">{REASON_TEXT[mobileDrop.reason] ?? mobileDrop.reason}</span>
                </div>
                {mobileDrop.detail && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Detail</span>
                    <span className="ops-sched-sheet-v" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--muted)' }}>
                      {mobileDrop.detail}
                    </span>
                  </div>
                )}
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Restore</span>
                  <span className="ops-sched-sheet-v">
                    {RESTORE_TEXT[mobileDrop.restore]}
                    {mobileDrop.restoreNote ? `: ${mobileDrop.restoreNote}` : ''}
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
