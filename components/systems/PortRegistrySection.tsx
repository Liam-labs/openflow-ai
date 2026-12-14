'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown, ArrowLeft, ArrowUp, ChevronLeft, ChevronRight,
  Network, RefreshCw, Search, X,
} from 'lucide-react';
import type { PortInfo } from '@/lib/types';

// ─── Types ────────────────────────────────────────────────────────────────────

interface RegisteredPort {
  port: number;
  name: string;
  category?: string;
  owner?: string;
}

interface PortRow {
  port: number;
  process: string;
  pid: number;
  status: 'listening' | 'established';
  registered: boolean;
  registeredName?: string;
  registeredCategory?: string;
  /** True when a PM2 process claims this port but a different process is detected on it */
  conflict: boolean;
  conflictWith?: string;
}

interface PortRegistrySectionProps {
  onSummaryChange?: (summary: { listening: number; conflicts: number } | null) => void;
}

type StatusFilter = 'all' | 'registered' | 'unregistered' | 'conflict';
type SortKey = 'default' | 'port' | 'process' | 'registry' | 'pid';
type SortDir = 'asc' | 'desc';

const PAGE_SIZE = 30;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function registryRank(r: PortRow): number {
  if (r.conflict) return 0;
  if (r.registered) return 1;
  return 2;
}

function registryLabel(r: PortRow): string {
  if (r.conflict) return 'Conflict';
  return r.registered ? 'Registered' : 'Unregistered';
}

function isUnknownProcess(name: string | undefined): boolean {
  if (!name) return true;
  const trimmed = name.trim().toLowerCase();
  return !trimmed || trimmed === 'unknown' || trimmed === '-' || trimmed === '—';
}

function displayProcess(r: PortRow): { label: string; isUnknown: boolean } {
  const primary = r.registeredName?.trim() || r.process?.trim() || '';
  if (isUnknownProcess(primary)) {
    return { label: 'Unknown process', isUnknown: true };
  }
  return { label: primary, isUnknown: false };
}

function plainConflictDetail(r: PortRow): string {
  if (!r.conflict) return '';
  const detected = isUnknownProcess(r.process) ? 'an unknown process' : r.process.trim();
  if (r.conflictWith) {
    return `Detected ${detected}, owned by PM2 app ${r.conflictWith}`;
  }
  if (r.registeredName && r.registeredName !== r.process) {
    return `Detected ${detected}, expected ${r.registeredName}`;
  }
  return `Detected ${detected} on a port claimed by another service`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function PortRegistrySection({ onSummaryChange }: PortRegistrySectionProps) {
  const [rows, setRows] = useState<PortRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [page, setPage] = useState(1);
  const [selectedPort, setSelectedPort] = useState<number | null>(null);
  const [registryReady, setRegistryReady] = useState(false);
  const lastPm2PortsRef = useRef<Map<number, string> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  const fetchPorts = useCallback(async (manual = false) => {
    if (manual) setIsRefreshing(true);
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    try {
      const [portsRes, pm2Res, regRes] = await Promise.allSettled([
        fetch('/api/ports', { cache: 'no-store' }),
        fetch('/api/pm2', { cache: 'no-store' }),
        fetch('/api/ports/registry', { cache: 'no-store' }).catch(() => null),
      ]);

      if (!mountedRef.current) return;

      const detected: PortInfo[] = portsRes.status === 'fulfilled' && portsRes.value.ok
        ? (await portsRes.value.json()).ports ?? []
        : [];

      let pm2Ok = false;
      const pm2PortsInUse = new Map<number, string>();
      if (pm2Res.status === 'fulfilled' && pm2Res.value.ok) {
        try {
          const pm2Data = await pm2Res.value.json();
          if (pm2Data && typeof pm2Data === 'object' && pm2Data.portsInUse && typeof pm2Data.portsInUse === 'object') {
            const portsInUse: Record<string, string> = pm2Data.portsInUse;
            for (const [portStr, name] of Object.entries(portsInUse)) {
              const port = parseInt(portStr, 10);
              if (port && name) pm2PortsInUse.set(port, name as string);
            }
            pm2Ok = true;
            lastPm2PortsRef.current = pm2PortsInUse;
          }
        } catch { /* ignore */ }
      }

      if (!pm2Ok && !lastPm2PortsRef.current) {
        // Keep shimmer skeleton and "—" subtitle until PM2/registry ownership data arrives
        retryTimerRef.current = setTimeout(() => {
          if (mountedRef.current) fetchPorts();
        }, 1500);
        return;
      }

      const activePm2Ports = pm2Ok ? pm2PortsInUse : (lastPm2PortsRef.current ?? new Map<number, string>());

      let registered: RegisteredPort[] = [];
      if (regRes.status === 'fulfilled' && regRes.value && 'json' in regRes.value) {
        try {
          const data = await (regRes.value as Response).json();
          registered = data.ports ?? [];
        } catch { /* ignore */ }
      }

      const regMap = new Map(registered.map(r => [r.port, r]));

      const merged: PortRow[] = detected.map(p => {
        const reg = regMap.get(p.port);
        const pm2Owner = activePm2Ports.get(p.port);
        const conflict = !!pm2Owner
          && !p.process.toLowerCase().includes(pm2Owner.toLowerCase())
          && !pm2Owner.toLowerCase().includes(p.process.toLowerCase());
        return {
          port: p.port,
          process: p.process,
          pid: p.pid,
          status: p.status,
          registered: !!reg || !!pm2Owner,
          registeredName: reg?.name ?? pm2Owner,
          registeredCategory: reg?.category,
          conflict,
          conflictWith: conflict ? pm2Owner : undefined,
        };
      });

      for (const [port, name] of activePm2Ports) {
        if (!merged.find(m => m.port === port)) {
          merged.push({
            port,
            process: name,
            pid: 0,
            status: 'listening',
            registered: true,
            registeredName: name,
            conflict: false,
          });
        }
      }

      for (const r of registered) {
        if (!merged.find(m => m.port === r.port)) {
          merged.push({
            port: r.port,
            process: r.name,
            pid: 0,
            status: 'listening',
            registered: true,
            registeredName: r.name,
            registeredCategory: r.category,
            conflict: false,
          });
        }
      }

      merged.sort((a, b) => a.port - b.port);
      setRows(merged);
      setRegistryReady(true);
      setIsLoading(false);
    } catch {
      if (!lastPm2PortsRef.current && mountedRef.current) {
        retryTimerRef.current = setTimeout(() => {
          if (mountedRef.current) fetchPorts();
        }, 1500);
      }
    } finally {
      if (mountedRef.current) setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    fetchPorts();
    const id = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        fetchPorts();
      }
    }, 15_000);
    return () => {
      mountedRef.current = false;
      clearInterval(id);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [fetchPorts]);

  const registeredCount = useMemo(
    () => rows.filter(r => r.registered && !r.conflict).length,
    [rows],
  );
  const unregisteredCount = useMemo(
    () => rows.filter(r => !r.registered).length,
    [rows],
  );
  const conflictCount = useMemo(
    () => rows.filter(r => r.conflict).length,
    [rows],
  );

  useEffect(() => {
    if (!isLoading && registryReady) {
      onSummaryChange?.({ listening: rows.length, conflicts: conflictCount });
    } else {
      onSummaryChange?.(null);
    }
  }, [isLoading, registryReady, rows.length, conflictCount, onSummaryChange]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter(r => {
      if (filter === 'registered' && !(r.registered && !r.conflict)) return false;
      if (filter === 'unregistered' && r.registered) return false;
      if (filter === 'conflict' && !r.conflict) return false;
      if (!q) return true;
      return (
        String(r.port).includes(q)
        || (r.process || '').toLowerCase().includes(q)
        || (r.registeredName || '').toLowerCase().includes(q)
        || (r.conflictWith || '').toLowerCase().includes(q)
        || (r.pid ? String(r.pid).includes(q) : false)
      );
    });
  }, [rows, filter, search]);

  const sorted = useMemo(() => {
    const list = [...filtered];
    list.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'default' || sortKey === 'registry') {
        cmp = registryRank(a) - registryRank(b);
        if (cmp === 0) return a.port - b.port;
        return sortKey === 'registry' && sortDir === 'desc' ? -cmp : cmp;
      }
      if (sortKey === 'port') {
        cmp = a.port - b.port;
      } else if (sortKey === 'process') {
        cmp = displayProcess(a).label.localeCompare(displayProcess(b).label);
      } else if (sortKey === 'pid') {
        cmp = (a.pid || 0) - (b.pid || 0);
      }
      if (cmp === 0) cmp = a.port - b.port;
      return sortDir === 'desc' ? -cmp : cmp;
    });
    return list;
  }, [filtered, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * PAGE_SIZE;
  const pageEnd = Math.min(pageStart + PAGE_SIZE, sorted.length);
  const pageRows = sorted.slice(pageStart, pageEnd);

  useEffect(() => {
    setPage(1);
  }, [filter, search, sortKey, sortDir]);

  const selectedRow = useMemo(
    () => (selectedPort == null ? null : rows.find(r => r.port === selectedPort) ?? null),
    [rows, selectedPort],
  );

  useEffect(() => {
    if (selectedPort == null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedPort(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedPort]);

  const toggleSort = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey === key) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  };

  const renderSortIcon = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey !== key) return null;
    return sortDir === 'asc'
      ? <ArrowUp size={11} strokeWidth={1.8} />
      : <ArrowDown size={11} strokeWidth={1.8} />;
  };

  const clearFilters = () => {
    setSearch('');
    setFilter('all');
  };

  return (
    <div className="mg-panel ops-svc-shell ops-fade-in">
      {/* Services-style toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <div className="ops-svc-search">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search port or process"
              aria-label="Search port or process"
            />
            {search && (
              <button
                type="button"
                className="mg-act"
                onClick={() => setSearch('')}
                aria-label="Clear search"
                title="Clear search"
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh-mobile"
            onClick={() => fetchPorts(true)}
            title="Refresh ports"
            aria-label="Refresh ports"
          >
            <RefreshCw size={14} className={isRefreshing ? 'ops-spin' : undefined} />
          </button>
        </div>

        <div className="ops-svc-filters" role="tablist" aria-label="Filter ports by registry status">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={`ops-filter-pill${filter === 'all' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('all')}
          >
            All <span className="ops-filter-pill__count">{rows.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'registered'}
            className={`ops-filter-pill${filter === 'registered' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('registered')}
          >
            Registered <span className="ops-filter-pill__count">{registeredCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'unregistered'}
            className={`ops-filter-pill${filter === 'unregistered' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('unregistered')}
          >
            Unknown <span className="ops-filter-pill__count">{unregisteredCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'conflict'}
            className={`ops-filter-pill${conflictCount > 0 ? ' ops-ports-pill--danger' : ''}${filter === 'conflict' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setFilter('conflict')}
          >
            Conflicts <span className="ops-filter-pill__count">{conflictCount}</span>
          </button>
        </div>

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh"
            onClick={() => fetchPorts(true)}
            title="Refresh ports"
            aria-label="Refresh ports"
          >
            <RefreshCw size={14} className={isRefreshing ? 'ops-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Main split: list + optional desktop right inspector */}
      <div className={`ops-ow-split${selectedRow ? ' ops-ow-split--with-inspector' : ''}`}>
        <div className="ops-ow-list-pane">
          {isLoading ? (
            <div className="ops-proc-scroll" aria-busy="true">
              {Array.from({ length: 10 }).map((_, idx) => (
                <div key={idx} className="ops-ports-skel">
                  <span className="ops-skel" style={{ width: 52, height: 14 }} />
                  <span className="ops-skel" style={{ width: '46%', height: 14 }} />
                  <span className="ops-skel" style={{ width: 88, height: 14 }} />
                  <span className="ops-skel" style={{ width: 44, height: 14, marginLeft: 'auto' }} />
                </div>
              ))}
            </div>
          ) : sorted.length === 0 ? (
            <div className="ops-wd-empty">
              <div className="ops-wd-empty__icon">
                <Network size={22} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">
                {rows.length === 0 ? 'No ports detected' : 'No ports match'}
              </h2>
              <p className="ops-wd-empty__body">
                {rows.length === 0
                  ? 'Active TCP listeners will appear here as soon as a service binds a port.'
                  : 'Try another port number, process name, or clear the active filter.'}
              </p>
              {(search || filter !== 'all') && (
                <button type="button" className="ops-btn" onClick={clearFilters}>
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Desktop sentence-case sortable header */}
              <div className="ops-ports-hdr">
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'port' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('port')}
                >
                  Port {renderSortIcon('port')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'process' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('process')}
                >
                  Process {renderSortIcon('process')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'registry' || sortKey === 'default' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('registry')}
                >
                  Registry {renderSortIcon('registry')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'pid' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('pid')}
                >
                  PID {renderSortIcon('pid')}
                </button>
              </div>

              {/* Scrollable rows */}
              <div className="ops-proc-scroll">
                {pageRows.map(row => {
                  const proc = displayProcess(row);
                  const conflictText = plainConflictDetail(row);
                  const isSelected = selectedPort === row.port;
                  const regText = registryLabel(row);

                  return (
                    <React.Fragment key={row.port}>
                      {/* Desktop single-line 44px row */}
                      <div
                        role="button"
                        tabIndex={0}
                        className={`mg-row ops-ports-row${isSelected ? ' ops-ow-row--selected' : ''}`}
                        title={conflictText || undefined}
                        onClick={() => setSelectedPort(isSelected ? null : row.port)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedPort(isSelected ? null : row.port);
                          }
                        }}
                      >
                        <span className="ops-ports-port">{row.port}</span>
                        <span className={`ops-ports-proc${proc.isUnknown ? ' ops-ports-proc--muted' : ''}`}>
                          {proc.label}
                        </span>
                        <span className="ops-ports-reg">
                          {row.conflict ? (
                            <span className="ops-ports-conflict-pill" title={conflictText}>
                              Conflict
                            </span>
                          ) : (
                            <>
                              <span
                                className={`ops-svc-dot ${row.registered ? 'ops-svc-dot--ok' : 'ops-svc-dot--off'}`}
                                aria-hidden="true"
                              />
                              <span className={row.registered ? 'ops-ports-reg__ok' : 'ops-ports-reg__muted'}>
                                {regText}
                              </span>
                            </>
                          )}
                        </span>
                        <span className="ops-ports-pid">{row.pid ? row.pid : ''}</span>
                      </div>

                      {/* Mobile two-line row */}
                      <button
                        type="button"
                        className={`ops-ports-mobile-row${isSelected ? ' ops-ow-row--selected' : ''}`}
                        onClick={() => setSelectedPort(row.port)}
                      >
                        <span className="ops-ports-mobile-row__top">
                          <span className="ops-ports-port">{row.port}</span>
                          <span className={`ops-ports-proc${proc.isUnknown ? ' ops-ports-proc--muted' : ''}`}>
                            {proc.label}
                          </span>
                          {row.conflict && (
                            <span className="ops-ports-conflict-pill">Conflict</span>
                          )}
                        </span>
                        <span className="ops-ports-mobile-row__meta">
                          {row.conflict ? (
                            row.pid ? <span>PID {row.pid}</span> : null
                          ) : (
                            <>
                              <span
                                className={`ops-svc-dot ${row.registered ? 'ops-svc-dot--ok' : 'ops-svc-dot--off'}`}
                                aria-hidden="true"
                              />
                              <span>{regText}</span>
                              {row.pid ? <span>· PID {row.pid}</span> : null}
                            </>
                          )}
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>

              {/* Shared pagination footer */}
              <div className="ops-proc-footer">
                <span>
                  {totalPages === 1
                    ? `Showing ${sorted.length} of ${sorted.length}`
                    : `Showing ${pageStart + 1}–${pageEnd} of ${sorted.length}`}
                </span>
                {totalPages > 1 && (
                  <div className="ops-proc-footer__nav">
                    <button
                      type="button"
                      className="mg-act"
                      disabled={safePage <= 1}
                      onClick={() => setPage(p => Math.max(1, p - 1))}
                      aria-label="Previous page"
                      title="Previous page"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <span className="ops-ports-page-label">
                      Page {safePage} of {totalPages}
                    </span>
                    <button
                      type="button"
                      className="mg-act"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                      aria-label="Next page"
                      title="Next page"
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Desktop right inspector */}
        {selectedRow && (
          <aside className="ops-ow-inspector" aria-label={`Port ${selectedRow.port} details`}>
            <div className="ops-ow-inspector__hdr">
              <span className="ops-ds-tag">Port {selectedRow.port}</span>
              <button
                type="button"
                className="mg-act"
                onClick={() => setSelectedPort(null)}
                aria-label="Close details"
                title="Close"
              >
                <X size={14} />
              </button>
            </div>
            <div className="ops-ow-inspector__body">
              <h3 className="ops-ow-inspector__title">{displayProcess(selectedRow).label}</h3>
              <div className="ops-ow-inspector__time">
                {registryLabel(selectedRow)} · {selectedRow.status === 'listening' ? 'Listening' : 'Established'}
              </div>

              {selectedRow.conflict && (
                <div className="ops-ports-conflict-note">
                  {plainConflictDetail(selectedRow)}
                </div>
              )}

              <div className="ops-sched-sheet-card">
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Port</span>
                  <span className="ops-sched-sheet-v ops-ports-tabular">{selectedRow.port}</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Process</span>
                  <span className="ops-sched-sheet-v">
                    {isUnknownProcess(selectedRow.process) ? 'Unknown process' : selectedRow.process}
                  </span>
                </div>
                {selectedRow.registeredName && selectedRow.registeredName !== selectedRow.process && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Registered owner</span>
                    <span className="ops-sched-sheet-v">{selectedRow.registeredName}</span>
                  </div>
                )}
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">PID</span>
                  <span className="ops-sched-sheet-v ops-ports-tabular">
                    {selectedRow.pid ? selectedRow.pid : 'Not reported'}
                  </span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Registry</span>
                  <span className="ops-sched-sheet-v">{registryLabel(selectedRow)}</span>
                </div>
                {selectedRow.registeredCategory && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Category</span>
                    <span className="ops-sched-sheet-v">{selectedRow.registeredCategory}</span>
                  </div>
                )}
              </div>
            </div>
          </aside>
        )}
      </div>

      {/* Mobile full-screen detail sheet */}
      {selectedRow && (
        <div
          className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open"
          role="dialog"
          aria-label={`Port ${selectedRow.port} details`}
        >
          <div className="ops-sched-sheet-hdr">
            <button
              type="button"
              className="mg-act ops-sched-sheet-back"
              onClick={() => setSelectedPort(null)}
              aria-label="Back to ports"
            >
              <ArrowLeft size={16} />
            </button>
            <div className="ops-sched-sheet-titles">
              <div className="ops-sched-sheet-title-row">
                <h3 className="ops-sched-sheet-name">Port {selectedRow.port}</h3>
                {selectedRow.conflict && (
                  <span className="ops-ports-conflict-pill">Conflict</span>
                )}
              </div>
              <div className="ops-sched-sheet-sub" style={{ paddingLeft: 0 }}>
                {displayProcess(selectedRow).label}
              </div>
            </div>
          </div>

          <div className="ops-ow-inspector__body">
            {selectedRow.conflict && (
              <div className="ops-ports-conflict-note">
                {plainConflictDetail(selectedRow)}
              </div>
            )}

            <div className="ops-sched-sheet-card">
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Port</span>
                <span className="ops-sched-sheet-v ops-ports-tabular">{selectedRow.port}</span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Process</span>
                <span className="ops-sched-sheet-v">
                  {isUnknownProcess(selectedRow.process) ? 'Unknown process' : selectedRow.process}
                </span>
              </div>
              {selectedRow.registeredName && selectedRow.registeredName !== selectedRow.process && (
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Registered owner</span>
                  <span className="ops-sched-sheet-v">{selectedRow.registeredName}</span>
                </div>
              )}
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">PID</span>
                <span className="ops-sched-sheet-v ops-ports-tabular">
                  {selectedRow.pid ? selectedRow.pid : 'Not reported'}
                </span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Registry</span>
                <span className="ops-sched-sheet-v">{registryLabel(selectedRow)}</span>
              </div>
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Status</span>
                <span className="ops-sched-sheet-v">
                  {selectedRow.status === 'listening' ? 'Listening' : 'Established'}
                </span>
              </div>
              {selectedRow.registeredCategory && (
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Category</span>
                  <span className="ops-sched-sheet-v">{selectedRow.registeredCategory}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
