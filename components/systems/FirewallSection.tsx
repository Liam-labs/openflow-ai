'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, Check, CheckCircle2,
  ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Copy, Info,
  RefreshCw, Search, ShieldCheck, X, XCircle,
} from 'lucide-react';
import {
  parseFirewall, countByExposure, sortPorts, describeBind, ruleSummary,
  firewallHeadline, needsAttention, defaultFilter, isTailnetOnly,
  EXPOSURE_LABEL, EXPOSURE_HELP, EXPOSURE_ORDER, INTENDED_LABEL,
} from '@/lib/firewall';
import type {
  ControlState, Exposure, FirewallControl, FirewallMachine, FirewallPort, FirewallResponse,
} from '@/lib/firewall';

// ─── Types ────────────────────────────────────────────────────────────────────

interface FirewallSectionProps {
  onSummaryChange?: (summary: { machine: string; attention: number } | null) => void;
}

type FirewallFilter = 'all' | 'attention' | 'tailnet' | Exposure;
type SortKey = 'default' | 'service' | 'port' | 'exposure' | 'allowedFrom';
type SortDir = 'asc' | 'desc';

const PAGE_SIZE = 30;

const CONTROL_META: Record<ControlState, { label: string; tone: 'ok' | 'warn' | 'bad' | 'muted' }> = {
  ok: { label: 'OK', tone: 'ok' },
  warn: { label: 'Needs a look', tone: 'warn' },
  off: { label: 'Off', tone: 'bad' },
  unknown: { label: 'Not checked', tone: 'muted' },
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

function rowKey(machineId: string, r: FirewallPort): string {
  return `${machineId}-${r.proto}-${r.port}-${r.bind}`;
}

function exposureRank(r: FirewallPort): number {
  if (isTailnetOnly(r)) return 1.5;
  return EXPOSURE_ORDER.indexOf(r.exposure);
}

function formatAllowedSummary(allowedFrom?: string[]): string {
  if (!allowedFrom || allowedFrom.length === 0) return '—';
  if (allowedFrom.length <= 2) return allowedFrom.join(', ');
  return `${allowedFrom.slice(0, 2).join(', ')} +${allowedFrom.length - 2}`;
}

function ControlStateIcon({ state }: { state: ControlState }) {
  if (state === 'ok') return <CheckCircle2 size={14} className="ops-fw-ctl-icon--ok" />;
  if (state === 'warn') return <AlertTriangle size={14} className="ops-fw-ctl-icon--warn" />;
  if (state === 'off') return <XCircle size={14} className="ops-fw-ctl-icon--bad" />;
  return <CircleHelp size={14} className="ops-fw-ctl-icon--muted" />;
}

function ExposureCell({ row }: { row: FirewallPort }) {
  const tailnet = isTailnetOnly(row);
  const label = tailnet ? 'Open to the tailnet' : EXPOSURE_LABEL[row.exposure];
  const help = tailnet
    ? 'Every device on your Tailscale network can connect. The internet cannot.'
    : EXPOSURE_HELP[row.exposure];
  const title = [help, row.how].filter(Boolean).join(' ');

  if (tailnet || row.exposure === 'unknown') {
    return (
      <span className="ops-fw-pill ops-fw-pill--warn" title={title}>
        {label}
      </span>
    );
  }
  if (row.exposure === 'open') {
    return (
      <span className="ops-ports-conflict-pill" title={title}>
        {label}
      </span>
    );
  }
  if (row.exposure === 'allowed') {
    return (
      <span className="ops-ds-tag" title={title}>
        {label}
      </span>
    );
  }
  if (row.exposure === 'blocked') {
    return (
      <span className="ops-ports-reg" title={title}>
        <span className="ops-svc-dot ops-svc-dot--ok" aria-hidden="true" />
        <span className="ops-ports-reg__muted">{label}</span>
      </span>
    );
  }
  return (
    <span className="ops-ports-reg" title={title}>
      <span className="ops-svc-dot ops-svc-dot--off" aria-hidden="true" />
      <span className="ops-ports-reg__muted">{label}</span>
    </span>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────

export function FirewallSection({ onSummaryChange }: FirewallSectionProps) {
  const [data, setData] = useState<FirewallResponse | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [machineId, setMachineId] = useState<string>('');
  const [machineMenuOpen, setMachineMenuOpen] = useState(false);
  const [controlsPopOpen, setControlsPopOpen] = useState(false);
  const [notesPopOpen, setNotesPopOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FirewallFilter | null>(null);
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [page, setPage] = useState(1);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showRules, setShowRules] = useState(false);

  const machineMenuRef = useRef<HTMLDivElement | null>(null);
  const controlsPopRef = useRef<HTMLDivElement | null>(null);
  const notesPopRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (manual = false) => {
    if (manual) setIsRefreshing(true);
    try {
      const res = await fetch('/api/system/firewall', { cache: 'no-store' });
      const parsed = res.ok ? parseFirewall(await res.json()) : null;
      if (parsed) {
        setData(parsed);
        setLoadState('ready');
      } else {
        setLoadState(prev => (prev === 'ready' ? prev : 'unavailable'));
      }
    } catch {
      setLoadState(prev => (prev === 'ready' ? prev : 'unavailable'));
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        load();
      }
    }, 30_000);
    return () => clearInterval(id);
  }, [load]);

  useEffect(() => {
    if (!machineMenuOpen && !controlsPopOpen && !notesPopOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (machineMenuOpen && machineMenuRef.current && !machineMenuRef.current.contains(target)) {
        setMachineMenuOpen(false);
      }
      if (controlsPopOpen && controlsPopRef.current && !controlsPopRef.current.contains(target)) {
        setControlsPopOpen(false);
      }
      if (notesPopOpen && notesPopRef.current && !notesPopRef.current.contains(target)) {
        setNotesPopOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMachineMenuOpen(false);
        setControlsPopOpen(false);
        setNotesPopOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [machineMenuOpen, controlsPopOpen, notesPopOpen]);

  const machines = data?.machines ?? [];
  const machine: FirewallMachine | undefined = useMemo(
    () => machines.find(m => m.id === machineId) ?? machines[0],
    [machines, machineId],
  );

  const allPorts = machine?.ports ?? [];
  const counts = useMemo(() => countByExposure(allPorts), [allPorts]);
  const headline = useMemo(() => (machine ? firewallHeadline(machine) : null), [machine]);
  const activeFilter: FirewallFilter = filter ?? defaultFilter(allPorts);
  const attentionCount = useMemo(() => allPorts.filter(needsAttention).length, [allPorts]);

  useEffect(() => {
    if (loadState === 'ready' && machine) {
      onSummaryChange?.({ machine: machine.label, attention: attentionCount });
    } else {
      onSummaryChange?.(null);
    }
  }, [loadState, machine, attentionCount, onSummaryChange]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortPorts(allPorts).filter(p => {
      const matchesFilter = activeFilter === 'all'
        || (activeFilter === 'attention' ? needsAttention(p)
          : activeFilter === 'tailnet' ? isTailnetOnly(p)
          : activeFilter === 'open' ? p.exposure === 'open' && !isTailnetOnly(p)
          : p.exposure === activeFilter);
      if (!matchesFilter) return false;
      if (!q) return true;
      return (
        p.service.toLowerCase().includes(q)
        || (p.process || '').toLowerCase().includes(q)
        || String(p.port).includes(q)
        || `${p.port}/${p.proto}`.toLowerCase().includes(q)
        || (p.allowedFrom ?? []).some(a => a.toLowerCase().includes(q))
        || (p.note || '').toLowerCase().includes(q)
      );
    });
  }, [allPorts, activeFilter, search]);

  const sorted = useMemo(() => {
    if (sortKey === 'default') return filtered;
    const list = [...filtered];
    list.sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'service') {
        cmp = a.service.localeCompare(b.service);
      } else if (sortKey === 'port') {
        cmp = a.port - b.port;
      } else if (sortKey === 'exposure') {
        cmp = exposureRank(a) - exposureRank(b);
      } else if (sortKey === 'allowedFrom') {
        cmp = formatAllowedSummary(a.allowedFrom).localeCompare(formatAllowedSummary(b.allowedFrom));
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
  }, [machine?.id, activeFilter, search, sortKey, sortDir]);

  const selectedRow = useMemo(() => {
    if (!selectedKey || !machine) return null;
    return allPorts.find(p => rowKey(machine.id, p) === selectedKey) ?? null;
  }, [allPorts, machine, selectedKey]);

  useEffect(() => {
    if (!selectedKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelectedKey(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedKey]);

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

  const copyCommand = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedId(id);
      setTimeout(() => setCopiedId(prev => (prev === id ? null : prev)), 1500);
    } catch { /* clipboard unavailable */ }
  };

  const controls = machine?.controls ?? [];
  const okControls = controls.filter(c => c.state === 'ok').length;
  const flaggedControls = controls.filter(c => c.state === 'warn' || c.state === 'off');

  const mergedNotes = useMemo(() => {
    const items: string[] = [];
    if (machine?.omitted && machine.omitted.count > 0) {
      items.push(`${machine.omitted.count} more sockets left out. ${machine.omitted.note}`);
    }
    if (machine?.notes?.length) {
      items.push(...machine.notes);
    }
    return items;
  }, [machine]);

  const clearFilters = () => {
    setSearch('');
    setFilter('all');
  };

  return (
    <div className="mg-panel ops-svc-shell ops-fade-in">
      {/* Services-style toolbar */}
      <div className="ops-svc-toolbar ops-fw-toolbar">
        <div className="ops-svc-toolbar__top">
          <div className="ops-svc-search">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search service or port"
              aria-label="Search service or port"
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

          {machines.length > 0 && machine && (
            <div className="ops-sched-type-wrap" ref={machineMenuRef}>
              <button
                type="button"
                className="ops-filter-pill"
                aria-expanded={machineMenuOpen}
                aria-haspopup="menu"
                onClick={() => setMachineMenuOpen(v => !v)}
              >
                <span>{machine.label}</span>
                <ChevronDown size={13} />
              </button>
              {machineMenuOpen && (
                <div className="mg-menu ops-sched-type-menu" role="menu">
                  {machines.map(m => {
                    const active = m.id === machine.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className="mg-menu-item"
                        onClick={() => {
                          setMachineId(m.id);
                          setFilter(null);
                          setSelectedKey(null);
                          setShowRules(false);
                          setMachineMenuOpen(false);
                        }}
                      >
                        <span className="ops-sched-menu-check">
                          {active ? <Check size={12} /> : null}
                        </span>
                        <span>{m.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh-mobile"
            onClick={() => load(true)}
            title="Refresh firewall"
            aria-label="Refresh firewall"
          >
            <RefreshCw size={14} className={isRefreshing ? 'ops-spin' : undefined} />
          </button>
        </div>

        {/* Status pills — scroll horizontally on mobile */}
        {loadState === 'loading' ? (
          <div className="ops-fw-pills" aria-hidden="true">
            {[58, 120, 128, 108].map((w, i) => (
              <span key={i} className="ops-skel" style={{ width: w, height: 30, borderRadius: 999, flex: 'none' }} />
            ))}
          </div>
        ) : machine?.reachable && (
          <div className="ops-fw-pills" role="tablist" aria-label="Filter ports by firewall exposure">
            <button
              type="button"
              role="tab"
              aria-selected={activeFilter === 'all'}
              className={`ops-filter-pill${activeFilter === 'all' ? ' ops-filter-pill--active' : ''}`}
              onClick={() => setFilter('all')}
            >
              All <span className="ops-filter-pill__count">{allPorts.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeFilter === 'attention'}
              className={`ops-filter-pill${attentionCount > 0 ? ' ops-ports-pill--danger' : ''}${activeFilter === 'attention' ? ' ops-filter-pill--active' : ''}`}
              onClick={() => setFilter('attention')}
            >
              Needs attention <span className="ops-filter-pill__count">{attentionCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeFilter === 'tailnet'}
              className={`ops-filter-pill${activeFilter === 'tailnet' ? ' ops-filter-pill--active' : ''}`}
              onClick={() => setFilter('tailnet')}
              title="Open only because Tailscale lets every device on your tailnet in"
            >
              Open to the tailnet <span className="ops-filter-pill__count">{counts.tailnet}</span>
            </button>
            {EXPOSURE_ORDER.filter(e => e !== 'unknown' || counts.unknown > 0).map(e => (
              <button
                key={e}
                type="button"
                role="tab"
                aria-selected={activeFilter === e}
                className={`ops-filter-pill${activeFilter === e ? ' ops-filter-pill--active' : ''}`}
                onClick={() => setFilter(e)}
              >
                {EXPOSURE_LABEL[e]} <span className="ops-filter-pill__count">{counts[e]}</span>
              </button>
            ))}
          </div>
        )}

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh"
            onClick={() => load(true)}
            title="Refresh firewall"
            aria-label="Refresh firewall"
          >
            <RefreshCw size={14} className={isRefreshing ? 'ops-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Compact single-line status & protections summary strip */}
      {loadState === 'loading' ? (
        <div className="ops-fw-summary" aria-hidden="true">
          <div className="ops-fw-summary__left">
            <span className="ops-skel" style={{ width: 8, height: 8, borderRadius: 999 }} />
            <span className="ops-skel" style={{ width: 240, height: 13 }} />
          </div>
          <span className="ops-skel" style={{ width: 140, height: 13 }} />
        </div>
      ) : loadState === 'ready' && machine && (
        <div className="ops-fw-summary">
          <div className="ops-fw-summary__left">
            <span
              className={`ops-svc-dot ${headline?.ok ? 'ops-svc-dot--ok' : 'ops-svc-dot--warn'}`}
              aria-hidden="true"
            />
            <span className="ops-fw-summary__text">
              <strong>{machine.label}</strong>
              {headline?.text ? ` · ${headline.text}` : ''}
            </span>
          </div>

          {machine.reachable && controls.length > 0 && (
            <div className="ops-fw-summary__right" ref={controlsPopRef}>
              <button
                type="button"
                className="ops-fw-protections-btn"
                aria-expanded={controlsPopOpen}
                onClick={() => setControlsPopOpen(v => !v)}
              >
                <span>{okControls} of {controls.length} protections in place</span>
                {flaggedControls.slice(0, 2).map(c => (
                  <span key={c.id} className="ops-fw-pill ops-fw-pill--warn">
                    {c.title}
                  </span>
                ))}
              </button>

              {controlsPopOpen && (
                <div className="mg-menu ops-fw-controls-pop" role="dialog" aria-label="Machine protections">
                  <div className="ops-fw-controls-pop__hdr">
                    <span>Protections on {machine.label}</span>
                    <button
                      type="button"
                      className="mg-act"
                      onClick={() => setControlsPopOpen(false)}
                      aria-label="Close protections"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="ops-fw-controls-pop__list">
                    {controls.map(c => {
                      const meta = CONTROL_META[c.state] ?? CONTROL_META.unknown;
                      return (
                        <div key={c.id} className="ops-fw-ctl-item">
                          <div className="ops-fw-ctl-item__top">
                            <ControlStateIcon state={c.state} />
                            <span className="ops-fw-ctl-item__title">{c.title}</span>
                            <span className={`ops-fw-ctl-item__state ops-fw-ctl-icon--${meta.tone}`}>
                              {meta.label}
                            </span>
                          </div>
                          {c.summary && <p className="ops-fw-ctl-item__desc">{c.summary}</p>}
                          {c.how && <p className="ops-fw-ctl-item__how">{c.how}</p>}
                          {c.check && (
                            <div className="ops-fw-ctl-item__cmd">
                              <code>{c.check}</code>
                              <button
                                type="button"
                                className="mg-act"
                                onClick={() => copyCommand(c.id, c.check!)}
                                title="Copy check command"
                                aria-label={`Copy command for ${c.title}`}
                              >
                                {copiedId === c.id ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Main split: list + optional desktop right inspector */}
      <div className={`ops-ow-split${selectedRow ? ' ops-ow-split--with-inspector' : ''}`}>
        <div className="ops-ow-list-pane">
          {loadState === 'loading' ? (
            <div className="ops-proc-scroll" aria-busy="true">
              {Array.from({ length: 8 }).map((_, idx) => (
                <div key={idx} className="ops-ports-skel" style={{ height: 56 }}>
                  <span className="ops-skel" style={{ width: '28%', height: 14 }} />
                  <span className="ops-skel" style={{ width: 68, height: 14 }} />
                  <span className="ops-skel" style={{ width: 112, height: 18, borderRadius: 999 }} />
                  <span className="ops-skel" style={{ width: '24%', height: 14 }} />
                </div>
              ))}
            </div>
          ) : loadState === 'unavailable' || !machine ? (
            <div className="ops-wd-empty">
              <div className="ops-wd-empty__icon">
                <ShieldCheck size={22} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">Firewall report unavailable</h2>
              <p className="ops-wd-empty__body">
                The firewall report isn&apos;t available yet. It will appear here as soon as the server provides it.
              </p>
              <button type="button" className="ops-btn" onClick={() => load(true)}>
                Try again
              </button>
            </div>
          ) : !machine.reachable ? (
            <div className="ops-wd-empty">
              <div className="ops-wd-empty__icon">
                <ShieldCheck size={22} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">{machine.label} is unreachable</h2>
              <p className="ops-wd-empty__body">
                {headline?.text || 'Could not read firewall status from this machine right now.'}
              </p>
            </div>
          ) : sorted.length === 0 ? (
            <div className="ops-wd-empty">
              <div className="ops-wd-empty__icon">
                <ShieldCheck size={22} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">Nothing matches this filter</h2>
              <p className="ops-wd-empty__body">
                Try another search term, switch filters, or view all {allPorts.length} ports on {machine.label}.
              </p>
              {(search || activeFilter !== 'all') && (
                <button type="button" className="ops-btn" onClick={clearFilters}>
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            <>
              {/* Desktop sentence-case sortable header */}
              <div className="ops-fw-hdr">
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'service' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('service')}
                >
                  Service {renderSortIcon('service')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'port' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('port')}
                >
                  Port {renderSortIcon('port')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'exposure' || sortKey === 'default' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('exposure')}
                >
                  Who can connect {renderSortIcon('exposure')}
                </button>
                <button
                  type="button"
                  className={`ops-proc-col-btn${sortKey === 'allowedFrom' ? ' ops-proc-col-btn--active' : ''}`}
                  onClick={() => toggleSort('allowedFrom')}
                >
                  Allowed from {renderSortIcon('allowedFrom')}
                </button>
              </div>

              {/* Scrollable rows */}
              <div className="ops-proc-scroll">
                {pageRows.map(row => {
                  const key = rowKey(machine.id, row);
                  const isSelected = selectedKey === key;
                  const allowedSummary = formatAllowedSummary(row.allowedFrom);
                  const allowedTitle = row.allowedFrom?.length ? row.allowedFrom.join('\n') : undefined;

                  return (
                    <React.Fragment key={key}>
                      {/* Desktop 56px row */}
                      <div
                        role="button"
                        tabIndex={0}
                        className={`mg-row ops-fw-row${isSelected ? ' ops-ow-row--selected' : ''}`}
                        onClick={() => setSelectedKey(isSelected ? null : key)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSelectedKey(isSelected ? null : key);
                          }
                        }}
                      >
                        <div className="ops-fw-svc">
                          <span className="ops-fw-svc-name">{row.service}</span>
                          {row.process && row.process !== row.service && (
                            <span className="ops-fw-svc-proc">{row.process}</span>
                          )}
                        </div>
                        <span className="ops-fw-port">
                          {row.port}<span className="ops-fw-proto">/{row.proto}</span>
                        </span>
                        <div className="ops-fw-exp-cell">
                          <ExposureCell row={row} />
                        </div>
                        <span className="ops-fw-allowed" title={allowedTitle}>
                          {allowedSummary}
                        </span>
                      </div>

                      {/* Mobile two-line 64px row */}
                      <button
                        type="button"
                        className={`ops-fw-mobile-row${isSelected ? ' ops-ow-row--selected' : ''}`}
                        onClick={() => setSelectedKey(key)}
                      >
                        <span className="ops-fw-mobile-row__top">
                          <span className="ops-fw-svc-name">{row.service}</span>
                          <ExposureCell row={row} />
                        </span>
                        <span className="ops-fw-mobile-row__meta">
                          <span className="ops-ports-tabular">{row.port}/{row.proto}</span>
                          <span>·</span>
                          <span className="ops-fw-mobile-row__allowed">
                            {row.allowedFrom?.length ? allowedSummary : describeBind(row.bind)}
                          </span>
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>

              {/* Pagination bar when multiple pages */}
              {totalPages > 1 && (
                <div className="ops-proc-footer">
                  <span>Showing {pageStart + 1}–{pageEnd} of {sorted.length}</span>
                  <div className="ops-proc-footer__nav">
                    <button
                      type="button"
                      className="mg-act"
                      disabled={safePage <= 1}
                      onClick={() => setPage(p => Math.max(1, p - 1))}
                      aria-label="Previous page"
                    >
                      <ChevronLeft size={14} />
                    </button>
                    <span className="ops-ports-page-label">Page {safePage} of {totalPages}</span>
                    <button
                      type="button"
                      className="mg-act"
                      disabled={safePage >= totalPages}
                      onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                      aria-label="Next page"
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {/* Footer: merged single caveat line + quiet Firewall rules disclosure */}
          {loadState === 'ready' && machine?.reachable && (
            <div className="ops-fw-footer">
              {mergedNotes.length > 0 && (
                <div className="ops-fw-caveat" ref={notesPopRef}>
                  <Info size={13} className="ops-fw-caveat__icon" aria-hidden="true" />
                  <span className="ops-fw-caveat__text">{mergedNotes[0]}</span>
                  {mergedNotes.length > 1 && (
                    <button
                      type="button"
                      className="ops-fw-learn-btn"
                      aria-expanded={notesPopOpen}
                      onClick={() => setNotesPopOpen(v => !v)}
                    >
                      Learn more
                    </button>
                  )}
                  {notesPopOpen && (
                    <div className="mg-menu ops-fw-notes-pop" role="dialog" aria-label="Firewall notes">
                      <div className="ops-fw-controls-pop__hdr">
                        <span>Notes</span>
                        <button
                          type="button"
                          className="mg-act"
                          onClick={() => setNotesPopOpen(false)}
                          aria-label="Close notes"
                        >
                          <X size={13} />
                        </button>
                      </div>
                      <ul className="ops-fw-notes-pop__list">
                        {mergedNotes.map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              <div className="ops-fw-rules-bar">
                <button
                  type="button"
                  className="ops-fw-rules-toggle"
                  aria-expanded={showRules}
                  onClick={() => setShowRules(v => !v)}
                >
                  {showRules ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>Firewall rules</span>
                  <span className="ops-filter-pill__count">{machine.rules.length}</span>
                </button>
                {showRules && (
                  <ul className="ops-fw-rules-list">
                    {machine.rules.length === 0 ? (
                      <li className="ops-fw-rules-empty">No rules. Everything follows the default.</li>
                    ) : (
                      machine.rules.map((r, i) => (
                        <li key={i} className="ops-fw-rule-item">
                          <code>{ruleSummary(r)}</code>
                          {r.comment && <span className="ops-fw-rule-comment"> — {r.comment}</span>}
                        </li>
                      ))
                    )}
                  </ul>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Desktop right inspector */}
        {selectedRow && (
          <aside className="ops-ow-inspector" aria-label={`${selectedRow.service} firewall details`}>
            <div className="ops-ow-inspector__hdr">
              <span className="ops-ds-tag">
                {selectedRow.port}/{selectedRow.proto}
              </span>
              <button
                type="button"
                className="mg-act"
                onClick={() => setSelectedKey(null)}
                aria-label="Close details"
                title="Close"
              >
                <X size={14} />
              </button>
            </div>
            <div className="ops-ow-inspector__body">
              <h3 className="ops-ow-inspector__title">{selectedRow.service}</h3>
              <div className="ops-ow-inspector__time">
                {selectedRow.process && selectedRow.process !== selectedRow.service
                  ? `${selectedRow.process} · ${describeBind(selectedRow.bind)}`
                  : describeBind(selectedRow.bind)}
              </div>

              <div className="ops-fw-insp-exp">
                <ExposureCell row={selectedRow} />
              </div>

              {selectedRow.drift && (
                <div className="ops-ports-conflict-note">
                  Allows more than intended. The firewall lets in more than this port is meant for.
                </div>
              )}

              <div className="ops-sched-sheet-card">
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Port</span>
                  <span className="ops-sched-sheet-v ops-ports-tabular">
                    {selectedRow.port}/{selectedRow.proto}
                  </span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Listening on</span>
                  <span className="ops-sched-sheet-v">{describeBind(selectedRow.bind)}</span>
                </div>
                {selectedRow.runsIn && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Environment</span>
                    <span className="ops-sched-sheet-v">
                      {selectedRow.runsIn === 'wsl' ? 'WSL' : 'Windows'}
                    </span>
                  </div>
                )}
                {selectedRow.intended && INTENDED_LABEL[selectedRow.intended] && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Meant for</span>
                    <span className="ops-sched-sheet-v">{INTENDED_LABEL[selectedRow.intended]}</span>
                  </div>
                )}
                {selectedRow.registered === false && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Registry</span>
                    <span className="ops-sched-sheet-v">Unregistered</span>
                  </div>
                )}
                <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                  <span className="ops-sched-sheet-k">Allowed from</span>
                  {selectedRow.allowedFrom?.length ? (
                    <ul className="ops-fw-insp-list">
                      {selectedRow.allowedFrom.map((a, i) => (
                        <li key={i}>{a}</li>
                      ))}
                    </ul>
                  ) : (
                    <span className="ops-sched-sheet-v">Not listed</span>
                  )}
                </div>
              </div>

              {(selectedRow.note || selectedRow.how) && (
                <div className="ops-sched-sheet-card">
                  {selectedRow.how && (
                    <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                      <span className="ops-sched-sheet-k">How it is exposed</span>
                      <span className="ops-fw-insp-note">{selectedRow.how}</span>
                    </div>
                  )}
                  {selectedRow.note && (
                    <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                      <span className="ops-sched-sheet-k">Note</span>
                      <span className="ops-fw-insp-note">{selectedRow.note}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Mobile full-screen detail sheet */}
      {selectedRow && (
        <div
          className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open"
          role="dialog"
          aria-label={`${selectedRow.service} firewall details`}
        >
          <div className="ops-sched-sheet-hdr">
            <button
              type="button"
              className="mg-act ops-sched-sheet-back"
              onClick={() => setSelectedKey(null)}
              aria-label="Back to firewall"
            >
              <ArrowLeft size={16} />
            </button>
            <div className="ops-sched-sheet-titles">
              <div className="ops-sched-sheet-title-row">
                <h3 className="ops-sched-sheet-name">{selectedRow.service}</h3>
                <ExposureCell row={selectedRow} />
              </div>
              <div className="ops-sched-sheet-sub" style={{ paddingLeft: 0 }}>
                {selectedRow.port}/{selectedRow.proto} · {describeBind(selectedRow.bind)}
              </div>
            </div>
          </div>

          <div className="ops-ow-inspector__body">
            {selectedRow.drift && (
              <div className="ops-ports-conflict-note">
                Allows more than intended. The firewall lets in more than this port is meant for.
              </div>
            )}

            <div className="ops-sched-sheet-card">
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Port</span>
                <span className="ops-sched-sheet-v ops-ports-tabular">
                  {selectedRow.port}/{selectedRow.proto}
                </span>
              </div>
              {selectedRow.process && selectedRow.process !== selectedRow.service && (
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Process</span>
                  <span className="ops-sched-sheet-v">{selectedRow.process}</span>
                </div>
              )}
              <div className="ops-sched-sheet-row">
                <span className="ops-sched-sheet-k">Listening on</span>
                <span className="ops-sched-sheet-v">{describeBind(selectedRow.bind)}</span>
              </div>
              {selectedRow.intended && INTENDED_LABEL[selectedRow.intended] && (
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Meant for</span>
                  <span className="ops-sched-sheet-v">{INTENDED_LABEL[selectedRow.intended]}</span>
                </div>
              )}
              <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                <span className="ops-sched-sheet-k">Allowed from</span>
                {selectedRow.allowedFrom?.length ? (
                  <ul className="ops-fw-insp-list">
                    {selectedRow.allowedFrom.map((a, i) => (
                      <li key={i}>{a}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="ops-sched-sheet-v">Not listed</span>
                )}
              </div>
            </div>

            {(selectedRow.note || selectedRow.how) && (
              <div className="ops-sched-sheet-card">
                {selectedRow.how && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">How it is exposed</span>
                    <span className="ops-fw-insp-note">{selectedRow.how}</span>
                  </div>
                )}
                {selectedRow.note && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Note</span>
                    <span className="ops-fw-insp-note">{selectedRow.note}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="ops-sd__mobile-bar">
            <button type="button" className="ops-btn" onClick={() => setSelectedKey(null)}>
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
