'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Cpu, RefreshCw, Search, RotateCcw, Square, AlertTriangle,
  MoreHorizontal, ChevronLeft, ChevronRight, ArrowLeft, ArrowUp, ArrowDown,
} from 'lucide-react';
import { useEventStream } from '@/lib/contexts/EventStreamContext';
import type { PM2Process, PM2Response } from '@/lib/types';
import type { SystemsNavState, ContextPanelEntity } from './systems-types';

function fmtMem(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const STATUS_FILTERS = [
  { value: 'all',     label: 'All' },
  { value: 'online',  label: 'Online' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'errored', label: 'Errored' },
] as const;

type ProcStatusFilter = (typeof STATUS_FILTERS)[number]['value'];
type SortKey = 'default' | 'name' | 'uptime' | 'cpu' | 'memory' | 'restarts';

const PAGE_SIZE = 30;

interface ProcessesSectionProps {
  onNavigate: (partial: Partial<SystemsNavState>) => void;
  onEntitySelect: (entity: ContextPanelEntity) => void;
  onProcessCountChange?: (count: number) => void;
  onSummaryChange?: (summary: { online: number; total: number }) => void;
}

function StatusPillNonOnline({ status }: { status: string }) {
  if (status === 'errored') {
    return (
      <span className="ops-pill ops-pill--danger">
        <span className="ops-pill__dot" />
        Errored
      </span>
    );
  }
  if (status === 'stopped') {
    return (
      <span className="ops-pill ops-pill--muted">
        <span className="ops-pill__dot" />
        Stopped
      </span>
    );
  }
  if (status === 'launching' || status === 'starting') {
    return (
      <span className="ops-pill">
        <span className="ops-pill__dot" />
        Launching
      </span>
    );
  }
  return null;
}

function RestartsBadge({ count }: { count: number }) {
  if (count <= 0) return null;
  if (count >= 10) {
    return (
      <span className="ops-pill ops-pill--danger" title={`${count} restarts`}>
        <AlertTriangle size={11} strokeWidth={1.75} aria-hidden="true" />
        {count}
      </span>
    );
  }
  return (
    <span className="ops-pill" title={`${count} restart${count === 1 ? '' : 's'}`}>
      {count}
    </span>
  );
}

export function ProcessesSection({
  onEntitySelect,
  onProcessCountChange,
  onSummaryChange,
}: ProcessesSectionProps) {
  const [processes, setProcesses] = useState<PM2Process[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<ProcStatusFilter>('all');
  const [query, setQuery] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(0);
  const [menuOpenKey, setMenuOpenKey] = useState<string | null>(null);
  const [mobileProc, setMobileProc] = useState<PM2Process | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const { data: sseData } = useEventStream<PM2Response>('pm2:status', {
    fallbackUrl: '/api/pm2',
    fallbackInterval: 10000,
  });

  useEffect(() => {
    if (!sseData?.processes) return;
    setProcesses(sseData.processes);
    onProcessCountChange?.(sseData.processes.length);
  }, [sseData, onProcessCountChange]);

  const fetchProcesses = useCallback(async () => {
    try {
      const res = await fetch('/api/pm2');
      const data: PM2Response = await res.json();
      setProcesses(data.processes ?? []);
      onProcessCountChange?.(data.processes?.length ?? 0);
    } catch {
      // SSE covers live updates
    } finally {
      setIsLoading(false);
    }
  }, [onProcessCountChange]);

  useEffect(() => { void fetchProcesses(); }, [fetchProcesses]);

  // Close row action menu on outside click or Escape
  useEffect(() => {
    if (!menuOpenKey) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpenKey(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpenKey(null); };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpenKey]);

  const handleAction = useCallback(async (proc: PM2Process, action: 'start' | 'stop' | 'restart') => {
    setActionBusy(proc.name);
    setMenuOpenKey(null);
    try {
      await fetch('/api/pm2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, target: proc.name, port: proc.port }),
      });
      await fetchProcesses();
    } finally {
      setActionBusy(null);
    }
  }, [fetchProcesses]);

  const handleRowSelect = useCallback((proc: PM2Process) => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setMobileProc(proc);
      return;
    }
    onEntitySelect({
      id: String(proc.pm_id),
      name: proc.name,
      type: 'process',
      status: proc.status as ContextPanelEntity['status'],
      port: proc.port ?? undefined,
      pid: proc.pid,
      uptime: proc.uptimeFormatted,
      cpu: proc.cpu,
      memory: proc.memory,
    });
  }, [onEntitySelect]);

  const onlineCount = processes.filter(p => p.status === 'online').length;
  const erroredCount = processes.filter(p => p.status === 'errored').length;
  const stoppedCount = processes.filter(p => p.status === 'stopped').length;
  const totalCpu = processes.reduce((sum, p) => sum + p.cpu, 0);
  const totalMem = processes.reduce((sum, p) => sum + p.memory, 0);
  const maxMem = Math.max(...processes.map(p => p.memory), 1);

  useEffect(() => {
    onSummaryChange?.({ online: onlineCount, total: processes.length });
  }, [onlineCount, processes.length, onSummaryChange]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = processes.filter(p => {
      if (statusFilter !== 'all' && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || String(p.pid).includes(q);
    });

    const attentionRank = (p: PM2Process) => {
      if (p.status === 'errored') return 0;
      if (p.status === 'stopped') return 1;
      if (p.restarts >= 10) return 2;
      return 3;
    };

    return [...list].sort((a, b) => {
      if (sortKey === 'default') {
        return attentionRank(a) - attentionRank(b) || a.name.localeCompare(b.name);
      }
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name);
      else if (sortKey === 'uptime') cmp = a.uptime - b.uptime;
      else if (sortKey === 'cpu') cmp = a.cpu - b.cpu;
      else if (sortKey === 'memory') cmp = a.memory - b.memory;
      else if (sortKey === 'restarts') cmp = a.restarts - b.restarts;
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [processes, statusFilter, query, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = sorted.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const rangeStart = sorted.length === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min(sorted.length, (safePage + 1) * PAGE_SIZE);

  useEffect(() => { setPage(0); }, [statusFilter, query]);

  const toggleSort = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey === key) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'name' ? 'asc' : 'desc');
    }
  };

  const SortIcon = ({ col }: { col: Exclude<SortKey, 'default'> }) => {
    if (sortKey !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  if (isLoading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading processes">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 280, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-proc-scroll">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 40, borderRadius: 10, marginBottom: 4 }} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mg-panel ops-svc-shell">
      {/* Shared Services toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <label className="ops-svc-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Filter processes"
              aria-label="Filter processes"
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void fetchProcesses()}
            aria-label="Refresh processes"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
        </div>

        <div className="ops-svc-filters" role="group" aria-label="Filter by status">
          {STATUS_FILTERS.map(sf => {
            const count =
              sf.value === 'all' ? processes.length :
              sf.value === 'online' ? onlineCount :
              sf.value === 'stopped' ? stoppedCount :
              erroredCount;
            const active = statusFilter === sf.value;
            return (
              <button
                key={sf.value}
                type="button"
                className={`ops-filter-pill${active ? ' ops-filter-pill--active' : ''}`}
                onClick={() => setStatusFilter(sf.value)}
                aria-pressed={active}
              >
                <span>{sf.label}</span>
                <span className="ops-filter-pill__count">{count}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="mg-iconbtn ops-svc-toolbar__refresh"
          onClick={() => void fetchProcesses()}
          aria-label="Refresh processes"
          title="Refresh"
        >
          <RefreshCw size={15} strokeWidth={1.5} />
        </button>
      </div>

      {/* Quiet totals line */}
      <div className="ops-proc-summary">
        <span>{totalCpu.toFixed(1)}% CPU</span>
        <span style={{ opacity: 0.45 }}>·</span>
        <span>{fmtMem(totalMem)} total memory</span>
      </div>

      {/* Calm list */}
      <div className="ops-proc-wrap">
        {/* Desktop sortable header row */}
        <div className="ops-proc-hdr" role="row">
          <button
            type="button"
            className={`ops-proc-col-btn${sortKey === 'name' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('name')}
          >
            Name <SortIcon col="name" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'uptime' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('uptime')}
          >
            Uptime <SortIcon col="uptime" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'cpu' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('cpu')}
          >
            CPU <SortIcon col="cpu" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'memory' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('memory')}
          >
            Memory <SortIcon col="memory" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'restarts' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('restarts')}
          >
            Restarts <SortIcon col="restarts" />
          </button>
          <span aria-hidden="true" />
        </div>

        <div className="ops-proc-scroll">
          {pageItems.length === 0 ? (
            <div className="ops-empty-line">
              <Cpu className="ops-empty-line__icon" strokeWidth={1.5} aria-hidden="true" />
              <span>No processes match the current filter</span>
            </div>
          ) : (
            pageItems.map(proc => {
              const key = `${proc.pm_id}-${proc.name}`;
              const isOnline = proc.status === 'online';
              const isStopped = proc.status === 'stopped';
              const isErrored = proc.status === 'errored';
              const isRunning = isOnline || proc.status === 'launching';
              const needsAttn = isErrored || isStopped || proc.restarts >= 10;
              const isMenuOpen = menuOpenKey === key;
              const dotClass = isOnline
                ? 'ops-svc-dot--online'
                : isErrored
                ? 'ops-svc-dot--errored'
                : isStopped
                ? 'ops-svc-dot--hollow'
                : 'ops-svc-dot--launching';
              const memPct = Math.max(3, Math.min(100, (proc.memory / maxMem) * 100));

              return (
                <React.Fragment key={key}>
                  {/* Desktop row */}
                  <div
                    className={`ops-proc-row${isStopped ? ' ops-proc-row--stopped' : ''}${needsAttn ? ' ops-proc-row--attention' : ''}${isMenuOpen ? ' ops-proc-row--menu-open' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => handleRowSelect(proc)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRowSelect(proc);
                      }
                    }}
                  >
                    <div className="ops-proc-name-cell">
                      <span className={`ops-svc-dot ${dotClass}`} aria-hidden="true" />
                      <span className="ops-proc-name" title={proc.name}>{proc.name}</span>
                      <StatusPillNonOnline status={proc.status} />
                      {proc.pid > 0 && (
                        <span className="ops-proc-pid-chip">PID {proc.pid}</span>
                      )}
                    </div>

                    <span className="ops-proc-num">{proc.uptimeFormatted || '—'}</span>

                    <div className="ops-proc-cpu-cell">
                      {proc.cpu > 1 ? (
                        <>
                          <span className="ops-proc-cpu-bar" aria-hidden="true">
                            <i style={{ width: `${Math.min(100, proc.cpu)}%` }} />
                          </span>
                          <span style={{ color: proc.cpu > 80 ? 'var(--danger)' : 'var(--text)' }}>
                            {proc.cpu.toFixed(1)}%
                          </span>
                        </>
                      ) : (
                        <span style={{ color: 'var(--faint)' }}>
                          {proc.cpu > 0 ? `${proc.cpu.toFixed(1)}%` : '0%'}
                        </span>
                      )}
                    </div>

                    <div className="ops-proc-mem-cell">
                      <span className="ops-proc-mem-val">{fmtMem(proc.memory)}</span>
                      <span className="ops-proc-mem-bar" aria-hidden="true">
                        <i style={{ width: `${memPct.toFixed(1)}%` }} />
                      </span>
                    </div>

                    <div className="ops-proc-restarts-cell">
                      <RestartsBadge count={proc.restarts} />
                    </div>

                    <div className="ops-proc-acts" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className="mg-act"
                        title={`Restart ${proc.name}`}
                        aria-label={`Restart ${proc.name}`}
                        disabled={actionBusy === proc.name}
                        onClick={() => void handleAction(proc, 'restart')}
                      >
                        <RotateCcw size={13} strokeWidth={1.5} />
                      </button>
                      <div className="ops-sd__more-wrap" ref={isMenuOpen ? menuRef : undefined}>
                        <button
                          type="button"
                          className="mg-act"
                          title="More actions"
                          aria-label={`More actions for ${proc.name}`}
                          aria-haspopup="menu"
                          aria-expanded={isMenuOpen}
                          onClick={() => setMenuOpenKey(isMenuOpen ? null : key)}
                        >
                          <MoreHorizontal size={14} strokeWidth={1.5} />
                        </button>
                        {isMenuOpen && (
                          <div className="mg-menu ops-sd__more-menu" role="menu">
                            <button
                              type="button"
                              role="menuitem"
                              className="mg-mi"
                              onClick={() => void handleAction(proc, 'restart')}
                            >
                              <span className="mg-ti"><RotateCcw size={14} strokeWidth={1.5} /></span>
                              <span className="mg-tx">
                                <span>Restart</span>
                                <small>Reload {proc.name}</small>
                              </span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="mg-mi mg-mi--danger"
                              disabled={!isRunning}
                              onClick={() => isRunning && void handleAction(proc, 'stop')}
                            >
                              <span className="mg-ti"><Square size={13} strokeWidth={1.5} /></span>
                              <span className="mg-tx">
                                <span>Stop</span>
                                <small>{isRunning ? 'Stop this process' : 'Already stopped'}</small>
                              </span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Mobile 2-line touch row */}
                  <button
                    type="button"
                    className={`ops-proc-mobile-row${needsAttn ? ' ops-proc-row--attention' : ''}`}
                    onClick={() => setMobileProc(proc)}
                  >
                    <div className="ops-proc-mobile-row__top">
                      <span className={`ops-svc-dot ${dotClass}`} aria-hidden="true" />
                      <span className="ops-proc-mobile-row__name">{proc.name}</span>
                      <StatusPillNonOnline status={proc.status} />
                      <RestartsBadge count={proc.restarts} />
                      <ChevronRight size={14} strokeWidth={1.5} style={{ color: 'var(--faint)', flex: 'none' }} aria-hidden="true" />
                    </div>
                    <div className="ops-proc-mobile-row__meta">
                      {proc.uptimeFormatted || '—'} · {fmtMem(proc.memory)} · {proc.cpu > 0 ? `${proc.cpu.toFixed(1)}%` : '0%'} CPU
                    </div>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>

      {/* Quiet pagination footer inside the panel (never overlays rows) */}
      <footer className="ops-proc-footer">
        <span>{rangeStart}–{rangeEnd} of {sorted.length}</span>
        <div className="ops-proc-footer__nav">
          <button
            type="button"
            className="mg-iconbtn"
            disabled={safePage <= 0}
            onClick={() => setPage(p => Math.max(0, p - 1))}
            aria-label="Previous page"
            title="Previous page"
          >
            <ChevronLeft size={15} strokeWidth={1.5} />
          </button>
          <span style={{ padding: '0 6px' }}>{safePage + 1} / {totalPages}</span>
          <button
            type="button"
            className="mg-iconbtn"
            disabled={safePage >= totalPages - 1}
            onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}
            aria-label="Next page"
            title="Next page"
          >
            <ChevronRight size={15} strokeWidth={1.5} />
          </button>
        </div>
      </footer>

      {/* Mobile full-screen process detail sheet (reuses Services sheet pattern) */}
      {mobileProc && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-modal="true" aria-label={mobileProc.name}>
          <div className="ops-sd">
            <header className="ops-sd__header">
              <button
                type="button"
                className="mg-iconbtn ops-sd__back"
                onClick={() => setMobileProc(null)}
                aria-label="Back to processes"
              >
                <ArrowLeft size={16} strokeWidth={1.5} />
              </button>
              <div className="ops-sd__icon" aria-hidden="true">
                <Cpu size={16} strokeWidth={1.5} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h2 className="ops-sd__name">{mobileProc.name}</h2>
              </div>
              <span className={`ops-pill ${mobileProc.status === 'online' ? 'ops-pill--online' : mobileProc.status === 'errored' ? 'ops-pill--danger' : 'ops-pill--muted'}`}>
                <span className="ops-pill__dot" />
                {mobileProc.status === 'online' ? 'Online' : mobileProc.status === 'errored' ? 'Errored' : 'Stopped'}
              </span>
            </header>

            <div className="ops-sd__body">
              <div className="ops-sd__metrics">
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">PID</span>
                  <span className="ops-sd__metric-val">{mobileProc.pid || '—'}</span>
                </div>
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">Uptime</span>
                  <span className="ops-sd__metric-val">{mobileProc.uptimeFormatted || '—'}</span>
                </div>
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">CPU</span>
                  <span className="ops-sd__metric-val">{mobileProc.cpu.toFixed(1)}%</span>
                </div>
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">Memory</span>
                  <span className="ops-sd__metric-val">{fmtMem(mobileProc.memory)}</span>
                </div>
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">Restarts</span>
                  <span className="ops-sd__metric-val" style={{ color: mobileProc.restarts >= 10 ? 'var(--danger)' : mobileProc.restarts > 0 ? 'var(--accent-soft)' : undefined }}>
                    {mobileProc.restarts}
                  </span>
                </div>
                <div className="ops-sd__metric-tile">
                  <span className="ops-sd__metric-label">Port</span>
                  <span className="ops-sd__metric-val">{mobileProc.port ?? '—'}</span>
                </div>
              </div>
            </div>

            <div className="ops-sd__mobile-bar">
              <button
                type="button"
                className="ops-btn ops-btn--primary"
                disabled={actionBusy === mobileProc.name}
                onClick={() => void handleAction(mobileProc, 'restart')}
              >
                Restart
              </button>
              <button
                type="button"
                className="ops-btn"
                disabled={(mobileProc.status !== 'online' && mobileProc.status !== 'launching') || actionBusy === mobileProc.name}
                onClick={() => void handleAction(mobileProc, 'stop')}
              >
                Stop
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
