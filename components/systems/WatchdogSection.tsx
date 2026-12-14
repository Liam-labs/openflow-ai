'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Shield, RotateCw, RefreshCw, Clock, Plus, Search, MoreHorizontal,
  Trash2, ArrowLeft, ArrowUp, ArrowDown, ChevronLeft, ChevronRight,
} from 'lucide-react';
import { useEventStream } from '@/lib/contexts/EventStreamContext';
import type { WatchdogState, WatchdogEvent, WatchdogEventType, Project } from '@/lib/types';

// ─── Types ────────────────────────────────────────────────────────────────────

interface WatchdogSSEData {
  event?: WatchdogEvent;
  states?: WatchdogState[];
  timestamp?: string;
}

interface WatchdogSectionProps {
  onSummaryChange?: (summary: { monitored: number }) => void;
}

type WatchdogView = 'services' | 'events';
type ServiceStatusKey = 'healthy' | 'restarting' | 'circuit';
type ServiceStatusFilter = 'all' | ServiceStatusKey;
type ServiceSortKey = 'default' | 'service' | 'status' | 'restarts' | 'lastRestart';
type EventSortKey = 'timestamp' | 'eventType' | 'projectId';

const PAGE_SIZE = 25;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function isInCooldown(state: WatchdogState): boolean {
  return Boolean(state.cooldownUntil && new Date(state.cooldownUntil).getTime() > Date.now());
}

function getServiceStatus(state: WatchdogState): ServiceStatusKey {
  if (state.circuitBroken || state.lastCheckStatus === 'offline') return 'circuit';
  if (isInCooldown(state)) return 'restarting';
  return 'healthy';
}

function getServiceDotClass(status: ServiceStatusKey): string {
  if (status === 'circuit') return 'ops-svc-dot ops-svc-dot--errored';
  if (status === 'restarting') return 'ops-svc-dot ops-wd-dot--warn';
  return 'ops-svc-dot ops-svc-dot--online';
}

function getServiceStatusLabel(status: ServiceStatusKey): string {
  if (status === 'circuit') return 'Circuit open';
  if (status === 'restarting') return 'Restarting';
  return 'Healthy';
}

function formatServiceName(projectId: string): string {
  return projectId.replace(/-service$/, '');
}

function formatRestartsSummary(restarts: number, failedCycles: number): string {
  const parts: string[] = [];
  if (restarts > 0) parts.push(`${restarts} ${restarts === 1 ? 'restart' : 'restarts'}`);
  if (failedCycles > 0) parts.push(`${failedCycles} ${failedCycles === 1 ? 'failed cycle' : 'failed cycles'}`);
  return parts.join(' · ');
}

function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

function formatClock(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

function formatFullTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return iso;
  }
}

const EVENT_META: Record<WatchdogEventType, { label: string; tone: 'accent' | 'ok' | 'danger' | 'warn' }> = {
  restart_attempt:  { label: 'Restart',      tone: 'accent' },
  restart_success:  { label: 'Recovered',    tone: 'ok' },
  restart_failed:   { label: 'Failed',       tone: 'danger' },
  cooldown_started: { label: 'Cooldown',     tone: 'warn' },
  cooldown_ended:   { label: 'Recovered',    tone: 'ok' },
  port_conflict:    { label: 'Port conflict', tone: 'warn' },
  circuit_broken:   { label: 'Circuit open', tone: 'danger' },
};

// ─── Component ────────────────────────────────────────────────────────────────

export function WatchdogSection({ onSummaryChange }: WatchdogSectionProps) {
  const [states, setStates] = useState<WatchdogState[]>([]);
  const [events, setEvents] = useState<WatchdogEvent[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [view, setView] = useState<WatchdogView>('services');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<ServiceStatusFilter>('all');
  const [svcSortKey, setSvcSortKey] = useState<ServiceSortKey>('default');
  const [svcSortDir, setSvcSortDir] = useState<'asc' | 'desc'>('asc');
  const [evtSortKey, setEvtSortKey] = useState<EventSortKey>('timestamp');
  const [evtSortDir, setEvtSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(0);
  const [resetting, setResetting] = useState<Set<string>>(new Set());
  const [removing, setRemoving] = useState<string | null>(null);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [mobileSvc, setMobileSvc] = useState<WatchdogState | null>(null);
  const [mobileEvt, setMobileEvt] = useState<WatchdogEvent | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);

  const rowMenuRef = useRef<HTMLDivElement>(null);
  const mobileMoreRef = useRef<HTMLDivElement>(null);

  const { data: sseData } = useEventStream<WatchdogSSEData>('watchdog:event', {
    fallbackUrl: undefined,
    fallbackInterval: 0,
  });

  useEffect(() => {
    if (!sseData) return;
    if (sseData.states) setStates(sseData.states);
    if (sseData.event) setEvents(prev => [...prev, sseData.event!].slice(-100));
  }, [sseData]);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'watchdog.status' }),
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.success && data.data) {
        setStates(data.data.services || []);
        setEvents(data.data.recentEvents || []);
      }
    } catch {
      // SSE keeps us live
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { void fetchStatus(); }, [fetchStatus]);

  // Keep open mobile service sheet synced
  useEffect(() => {
    if (!mobileSvc) return;
    const fresh = states.find(s => s.projectId === mobileSvc.projectId);
    if (fresh) setMobileSvc(fresh);
    else setMobileSvc(null);
  }, [states, mobileSvc?.projectId]);

  // Close menus on outside click or Escape
  useEffect(() => {
    if (!menuOpenId && !mobileMoreOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuOpenId && rowMenuRef.current && !rowMenuRef.current.contains(t)) setMenuOpenId(null);
      if (mobileMoreOpen && mobileMoreRef.current && !mobileMoreRef.current.contains(t)) setMobileMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpenId(null);
        setMobileMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [menuOpenId, mobileMoreOpen]);

  const handleReset = useCallback(async (projectId: string) => {
    setResetting(prev => new Set(prev).add(projectId));
    setMenuOpenId(null);
    try {
      await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'watchdog.reset', projectId }),
      });
      setStates(prev => prev.map(s =>
        s.projectId === projectId
          ? { ...s, circuitBroken: false, cooldownUntil: undefined, restartCount: 0, failedCycles: 0 }
          : s
      ));
      setTimeout(() => { void fetchStatus(); }, 500);
    } catch {
      // SSE will correct state
    } finally {
      setResetting(prev => { const s = new Set(prev); s.delete(projectId); return s; });
    }
  }, [fetchStatus]);

  const handleRemove = useCallback(async (projectId: string) => {
    setMenuOpenId(null);
    setMobileMoreOpen(false);
    if (!confirm(`Remove ${formatServiceName(projectId)} from Watchdog monitoring?`)) return;
    setRemoving(projectId);
    try {
      await fetch('/api/projects', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, watchdog: { enabled: false } }),
      });
      if (mobileSvc?.projectId === projectId) setMobileSvc(null);
      await fetchStatus();
    } finally {
      setRemoving(null);
    }
  }, [fetchStatus, mobileSvc?.projectId]);

  const enabledCount = useMemo(() => states.filter(s => s.enabled).length, [states]);
  const healthyCount = useMemo(() => states.filter(s => getServiceStatus(s) === 'healthy').length, [states]);
  const restartingCount = useMemo(() => states.filter(s => getServiceStatus(s) === 'restarting').length, [states]);
  const circuitCount = useMemo(() => states.filter(s => getServiceStatus(s) === 'circuit').length, [states]);

  useEffect(() => {
    onSummaryChange?.({ monitored: enabledCount });
  }, [enabledCount, onSummaryChange]);

  const statusPills = useMemo(() => {
    if (states.length === 0) return [];
    const list: { value: ServiceStatusFilter; label: string; count: number }[] = [
      { value: 'all', label: 'All', count: states.length },
    ];
    if (healthyCount > 0) list.push({ value: 'healthy', label: 'Healthy', count: healthyCount });
    if (restartingCount > 0) list.push({ value: 'restarting', label: 'Restarting', count: restartingCount });
    if (circuitCount > 0) list.push({ value: 'circuit', label: 'Circuit open', count: circuitCount });
    return list;
  }, [states.length, healthyCount, restartingCount, circuitCount]);

  const filteredServices = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = states.filter(s => {
      if (statusFilter !== 'all' && getServiceStatus(s) !== statusFilter) return false;
      if (!q) return true;
      return formatServiceName(s.projectId).toLowerCase().includes(q) || s.projectId.toLowerCase().includes(q);
    });

    const rank = (s: WatchdogState) => {
      const st = getServiceStatus(s);
      if (st === 'circuit') return 0;
      if (st === 'restarting') return 1;
      return 2;
    };

    return [...list].sort((a, b) => {
      if (svcSortKey === 'default') {
        return rank(a) - rank(b) || formatServiceName(a.projectId).localeCompare(formatServiceName(b.projectId));
      }
      let cmp = 0;
      if (svcSortKey === 'service') {
        cmp = formatServiceName(a.projectId).localeCompare(formatServiceName(b.projectId));
      } else if (svcSortKey === 'status') {
        cmp = rank(a) - rank(b);
      } else if (svcSortKey === 'restarts') {
        cmp = (a.restartCount + a.failedCycles) - (b.restartCount + b.failedCycles);
      } else if (svcSortKey === 'lastRestart') {
        const ta = a.lastRestartAt ? new Date(a.lastRestartAt).getTime() : 0;
        const tb = b.lastRestartAt ? new Date(b.lastRestartAt).getTime() : 0;
        cmp = ta - tb;
      }
      return svcSortDir === 'asc' ? cmp : -cmp;
    });
  }, [states, statusFilter, query, svcSortKey, svcSortDir]);

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = events.filter(e => {
      if (!q) return true;
      const meta = EVENT_META[e.eventType];
      return (
        formatServiceName(e.projectId).toLowerCase().includes(q) ||
        e.message.toLowerCase().includes(q) ||
        (meta?.label ?? e.eventType).toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (evtSortKey === 'timestamp') {
        cmp = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      } else if (evtSortKey === 'eventType') {
        cmp = (EVENT_META[a.eventType]?.label ?? a.eventType).localeCompare(EVENT_META[b.eventType]?.label ?? b.eventType);
      } else if (evtSortKey === 'projectId') {
        cmp = formatServiceName(a.projectId).localeCompare(formatServiceName(b.projectId));
      }
      return evtSortDir === 'asc' ? cmp : -cmp;
    });
  }, [events, query, evtSortKey, evtSortDir]);

  useEffect(() => { setPage(0); }, [view, statusFilter, query]);

  const activeListLen = view === 'services' ? filteredServices.length : filteredEvents.length;
  const totalPages = Math.max(1, Math.ceil(activeListLen / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageServices = filteredServices.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const pageEvents = filteredEvents.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const rangeStart = activeListLen === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min(activeListLen, (safePage + 1) * PAGE_SIZE);

  const toggleSvcSort = (key: Exclude<ServiceSortKey, 'default'>) => {
    if (svcSortKey === key) setSvcSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSvcSortKey(key);
      setSvcSortDir(key === 'service' || key === 'status' ? 'asc' : 'desc');
    }
  };

  const toggleEvtSort = (key: EventSortKey) => {
    if (evtSortKey === key) setEvtSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setEvtSortKey(key);
      setEvtSortDir(key === 'timestamp' ? 'desc' : 'asc');
    }
  };

  const SvcSortIcon = ({ col }: { col: Exclude<ServiceSortKey, 'default'> }) => {
    if (svcSortKey !== col) return null;
    return svcSortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const EvtSortIcon = ({ col }: { col: EventSortKey }) => {
    if (evtSortKey !== col) return null;
    return evtSortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  if (isLoading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading watchdog status">
        <div className="ops-ai-tabbar">
          <div className="ops-mem-skeleton__card" style={{ width: 180, height: 34, margin: '8px 0', borderRadius: 8 }} />
        </div>
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 240, height: 36, borderRadius: 10 }} />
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
      {/* Integrated .mg-tabs header */}
      <div className="ops-ai-tabbar">
        <div className="mg-tabs ops-sd__tabs" role="tablist" aria-label="Watchdog views">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'services'}
            className={`ops-sd__tab${view === 'services' ? ' ops-sd__tab--active' : ''}`}
            onClick={() => setView('services')}
          >
            Services
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'events'}
            className={`ops-sd__tab${view === 'events' ? ' ops-sd__tab--active' : ''}`}
            onClick={() => setView('events')}
          >
            Events{events.length > 0 ? ` (${events.length})` : ''}
          </button>
        </div>
      </div>

      {/* Shared Services toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <label className="ops-svc-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={view === 'services' ? 'Filter services' : 'Filter events'}
              aria-label={view === 'services' ? 'Filter services' : 'Filter events'}
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void fetchStatus()}
            aria-label="Refresh watchdog"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-mobile"
            onClick={() => setShowAddModal(true)}
            aria-label="Add service"
            title="Add service"
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Add</span>
          </button>
        </div>

        {view === 'services' && statusPills.length > 0 && (
          <div className="ops-svc-filters" role="group" aria-label="Filter by status">
            {statusPills.map(sp => {
              const active = statusFilter === sp.value;
              return (
                <button
                  key={sp.value}
                  type="button"
                  className={`ops-filter-pill${active ? ' ops-filter-pill--active' : ''}`}
                  onClick={() => setStatusFilter(sp.value)}
                  aria-pressed={active}
                >
                  <span>{sp.label}</span>
                  <span className="ops-filter-pill__count">{sp.count}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-iconbtn"
            onClick={() => void fetchStatus()}
            aria-label="Refresh watchdog"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-btn"
            onClick={() => setShowAddModal(true)}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>Add service</span>
          </button>
        </div>
      </div>

      {/* Content */}
      {view === 'services' ? (
        states.length === 0 ? (
          <div className="ops-wd-empty">
            <div className="ops-wd-empty__icon" aria-hidden="true">
              <Shield size={24} strokeWidth={1.6} />
            </div>
            <h2 className="ops-wd-empty__title">No services are being monitored</h2>
            <p className="ops-wd-empty__desc">
              Add a service and the watchdog checks its port, restarts it if it crashes and stops after repeated failures.
            </p>
            <button
              type="button"
              className="ops-btn ops-wd-empty__btn"
              onClick={() => setShowAddModal(true)}
            >
              Add service
            </button>
          </div>
        ) : (
          <div className="ops-wd-wrap">
            <div className="ops-wd-svc-hdr" role="row">
              <button
                type="button"
                className={`ops-proc-col-btn${svcSortKey === 'service' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleSvcSort('service')}
              >
                Service <SvcSortIcon col="service" />
              </button>
              <button
                type="button"
                className={`ops-proc-col-btn${svcSortKey === 'status' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleSvcSort('status')}
              >
                Status <SvcSortIcon col="status" />
              </button>
              <button
                type="button"
                className={`ops-proc-col-btn${svcSortKey === 'restarts' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleSvcSort('restarts')}
              >
                Restarts <SvcSortIcon col="restarts" />
              </button>
              <button
                type="button"
                className={`ops-proc-col-btn ops-proc-col-btn--right${svcSortKey === 'lastRestart' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleSvcSort('lastRestart')}
              >
                Last restart <SvcSortIcon col="lastRestart" />
              </button>
              <span aria-hidden="true" />
            </div>

            <div className="ops-proc-scroll">
              {pageServices.length === 0 ? (
                <div className="ops-empty-line">
                  <Shield size={15} strokeWidth={1.5} className="ops-empty-line__icon" />
                  <span>No monitored services match this filter</span>
                </div>
              ) : (
                pageServices.map(svc => {
                  const status = getServiceStatus(svc);
                  const name = formatServiceName(svc.projectId);
                  const restartsText = formatRestartsSummary(svc.restartCount, svc.failedCycles);
                  const lastRestart = svc.lastRestartAt ? formatRelative(svc.lastRestartAt) : '-';
                  const needsReset = svc.circuitBroken || isInCooldown(svc);
                  const isResetting = resetting.has(svc.projectId);
                  const isRemoving = removing === svc.projectId;
                  const menuOpen = menuOpenId === svc.projectId;
                  const circuitNote = svc.circuitBroken
                    ? (svc.cooldownUntil ? `Circuit open until ${formatClock(svc.cooldownUntil)}` : 'Circuit open')
                    : null;

                  const mobileMetaParts: string[] = [];
                  if (restartsText) mobileMetaParts.push(restartsText);
                  if (svc.lastRestartAt) mobileMetaParts.push(lastRestart);
                  if (mobileMetaParts.length === 0) mobileMetaParts.push(getServiceStatusLabel(status));

                  return (
                    <React.Fragment key={svc.projectId}>
                      {/* Desktop 56px row */}
                      <div
                        role="button"
                        tabIndex={0}
                        className={`mg-row ops-wd-svc-row${menuOpen ? ' ops-sched-row--menu-open' : ''}`}
                        onClick={() => {
                          if (typeof window !== 'undefined' && window.innerWidth <= 768) {
                            setMobileMoreOpen(false);
                            setMobileSvc(svc);
                          }
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setMobileMoreOpen(false);
                            setMobileSvc(svc);
                          }
                        }}
                      >
                        <div className="ops-sched-name-cell">
                          <span
                            className={getServiceDotClass(status)}
                            title={getServiceStatusLabel(status)}
                            aria-label={getServiceStatusLabel(status)}
                          />
                          <div className="ops-sched-name-stack">
                            <span className="ops-sched-name" title={name}>{name}</span>
                            {circuitNote && (
                              <span className="ops-wd-circuit-sub">{circuitNote}</span>
                            )}
                          </div>
                        </div>

                        <div className="ops-wd-status-cell">
                          {status === 'circuit' ? (
                            <span className="ops-pill ops-pill--danger">Circuit open</span>
                          ) : status === 'restarting' ? (
                            <span className="ops-pill ops-pill--warn">Restarting</span>
                          ) : (
                            <span className="ops-wd-healthy-text">Healthy</span>
                          )}
                        </div>

                        <span className="ops-wd-restarts" title={restartsText || undefined}>
                          {restartsText}
                        </span>

                        <span
                          className="ops-proc-num"
                          title={svc.lastRestartAt ? formatFullTimestamp(svc.lastRestartAt) : undefined}
                        >
                          {lastRestart}
                        </span>

                        <div className="ops-sched-acts" onClick={e => e.stopPropagation()}>
                          {needsReset && (
                            <button
                              type="button"
                              className="mg-act"
                              disabled={isResetting || isRemoving}
                              onClick={() => void handleReset(svc.projectId)}
                              title="Reset circuit"
                              aria-label={`Reset circuit for ${name}`}
                            >
                              <RotateCw size={13} strokeWidth={1.6} className={isResetting ? 'sjs-spin' : undefined} />
                            </button>
                          )}
                          <div className="ops-sd__more" ref={menuOpen ? rowMenuRef : undefined}>
                            <button
                              type="button"
                              className="mg-act"
                              disabled={isResetting || isRemoving}
                              onClick={() => setMenuOpenId(menuOpen ? null : svc.projectId)}
                              title="More actions"
                              aria-label={`More actions for ${name}`}
                              aria-expanded={menuOpen}
                            >
                              <MoreHorizontal size={14} strokeWidth={1.6} />
                            </button>
                            {menuOpen && (
                              <div className="mg-menu ops-sd__menu" role="menu">
                                <button
                                  type="button"
                                  className="ops-menu__item ops-menu__item--danger"
                                  role="menuitem"
                                  onClick={() => void handleRemove(svc.projectId)}
                                >
                                  <Trash2 size={13} strokeWidth={1.5} />
                                  <span>Remove</span>
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Mobile 2-line 56px row */}
                      <button
                        type="button"
                        className="ops-sched-mobile-row"
                        onClick={() => { setMobileMoreOpen(false); setMobileSvc(svc); }}
                      >
                        <div className="ops-proc-mobile-row__top">
                          <span className={getServiceDotClass(status)} aria-hidden="true" />
                          <span className="ops-proc-mobile-row__name">{name}</span>
                          {status === 'circuit' && <span className="ops-pill ops-pill--danger ops-ai-status-pill">Circuit open</span>}
                          {status === 'restarting' && <span className="ops-pill ops-pill--warn ops-ai-status-pill">Restarting</span>}
                        </div>
                        <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                          {mobileMetaParts.join(' · ')}
                        </div>
                      </button>
                    </React.Fragment>
                  );
                })
              )}
            </div>

            {filteredServices.length > PAGE_SIZE && (
              <div className="ops-proc-footer">
                <span>{rangeStart}–{rangeEnd} of {filteredServices.length}</span>
                <div className="ops-proc-footer__nav">
                  <button type="button" className="mg-act" disabled={safePage === 0} onClick={() => setPage(p => Math.max(0, p - 1))} aria-label="Previous page">
                    <ChevronLeft size={14} strokeWidth={1.6} />
                  </button>
                  <span style={{ padding: '0 6px' }}>{safePage + 1} / {totalPages}</span>
                  <button type="button" className="mg-act" disabled={safePage >= totalPages - 1} onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} aria-label="Next page">
                    <ChevronRight size={14} strokeWidth={1.6} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      ) : (
        events.length === 0 ? (
          <div className="ops-wd-empty">
            <div className="ops-wd-empty__icon" aria-hidden="true">
              <Clock size={24} strokeWidth={1.6} />
            </div>
            <h2 className="ops-wd-empty__title">No watchdog events yet</h2>
            <p className="ops-wd-empty__desc">
              Restarts and circuit trips will appear here.
            </p>
          </div>
        ) : (
          <div className="ops-wd-wrap">
            <div className="ops-wd-evt-hdr" role="row">
              <button
                type="button"
                className={`ops-proc-col-btn${evtSortKey === 'timestamp' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleEvtSort('timestamp')}
              >
                Time <EvtSortIcon col="timestamp" />
              </button>
              <button
                type="button"
                className={`ops-proc-col-btn${evtSortKey === 'eventType' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleEvtSort('eventType')}
              >
                Event <EvtSortIcon col="eventType" />
              </button>
              <button
                type="button"
                className={`ops-proc-col-btn${evtSortKey === 'projectId' ? ' ops-proc-col-btn--active' : ''}`}
                onClick={() => toggleEvtSort('projectId')}
              >
                Service <EvtSortIcon col="projectId" />
              </button>
              <span className="ops-proc-col-btn" style={{ cursor: 'default' }}>Message</span>
            </div>

            <div className="ops-proc-scroll">
              {pageEvents.length === 0 ? (
                <div className="ops-empty-line">
                  <Clock size={15} strokeWidth={1.5} className="ops-empty-line__icon" />
                  <span>No watchdog events match this filter</span>
                </div>
              ) : (
                pageEvents.map(evt => {
                  const meta = EVENT_META[evt.eventType] ?? { label: evt.eventType, tone: 'accent' as const };
                  const svcName = formatServiceName(evt.projectId);
                  const rel = formatRelative(evt.timestamp);
                  const fullTs = formatFullTimestamp(evt.timestamp);

                  return (
                    <React.Fragment key={evt.id}>
                      {/* Desktop 48px event row */}
                      <div
                        role="button"
                        tabIndex={0}
                        className="mg-row ops-wd-evt-row"
                        onClick={() => {
                          if (typeof window !== 'undefined' && window.innerWidth <= 768) {
                            setMobileEvt(evt);
                          }
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setMobileEvt(evt);
                          }
                        }}
                      >
                        <span className="ops-ai-created" title={fullTs}>{rel}</span>
                        <div>
                          <span className={`ops-wd-etag ops-wd-etag--${meta.tone}`}>{meta.label}</span>
                        </div>
                        <span className="ops-wd-evt-svc" title={svcName}>{svcName}</span>
                        <span className="ops-wd-evt-msg" title={evt.message}>{evt.message}</span>
                      </div>

                      {/* Mobile 2-line 56px event row */}
                      <button
                        type="button"
                        className="ops-sched-mobile-row"
                        onClick={() => setMobileEvt(evt)}
                      >
                        <div className="ops-proc-mobile-row__top">
                          <span className={`ops-wd-etag ops-wd-etag--${meta.tone}`}>{meta.label}</span>
                          <span className="ops-proc-mobile-row__name">{svcName}</span>
                          <span className="ops-wd-evt-rel-mobile">{rel}</span>
                        </div>
                        <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta" style={{ paddingLeft: 0 }}>
                          {evt.message}
                        </div>
                      </button>
                    </React.Fragment>
                  );
                })
              )}
            </div>

            {filteredEvents.length > PAGE_SIZE && (
              <div className="ops-proc-footer">
                <span>{rangeStart}–{rangeEnd} of {filteredEvents.length}</span>
                <div className="ops-proc-footer__nav">
                  <button type="button" className="mg-act" disabled={safePage === 0} onClick={() => setPage(p => Math.max(0, p - 1))} aria-label="Previous page">
                    <ChevronLeft size={14} strokeWidth={1.6} />
                  </button>
                  <span style={{ padding: '0 6px' }}>{safePage + 1} / {totalPages}</span>
                  <button type="button" className="mg-act" disabled={safePage >= totalPages - 1} onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} aria-label="Next page">
                    <ChevronRight size={14} strokeWidth={1.6} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      )}

      {/* Mobile detail sheet — Service */}
      {mobileSvc && (() => {
        const status = getServiceStatus(mobileSvc);
        const name = formatServiceName(mobileSvc.projectId);
        const needsReset = mobileSvc.circuitBroken || isInCooldown(mobileSvc);
        const isResetting = resetting.has(mobileSvc.projectId);

        return (
          <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={name}>
            <div className="ops-sd">
              <div className="ops-sched-sheet-hdr">
                <button
                  type="button"
                  className="mg-iconbtn ops-sched-sheet-back"
                  onClick={() => { setMobileMoreOpen(false); setMobileSvc(null); }}
                  aria-label="Back to watchdog"
                >
                  <ArrowLeft size={16} strokeWidth={1.6} />
                </button>
                <div className="ops-sched-sheet-titles">
                  <div className="ops-sched-sheet-title-row">
                    <span className={getServiceDotClass(status)} aria-hidden="true" />
                    <h2 className="ops-sched-sheet-name">{name}</h2>
                  </div>
                  <span className="ops-sched-sheet-sub">{getServiceStatusLabel(status)}</span>
                </div>
              </div>

              <div className="ops-sd__body">
                <div className="ops-sd__metrics ops-sched-sheet-metrics">
                  <div className="ops-tile">
                    <div className="ops-tile__label">Status</div>
                    <div className="ops-tile__value">{getServiceStatusLabel(status)}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">Restarts</div>
                    <div className="ops-tile__value">{mobileSvc.restartCount}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">Failed cycles</div>
                    <div className="ops-tile__value">{mobileSvc.failedCycles}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">Last restart</div>
                    <div className="ops-tile__value">
                      {mobileSvc.lastRestartAt ? formatRelative(mobileSvc.lastRestartAt) : '-'}
                    </div>
                  </div>
                </div>

                <div className="ops-sched-sheet-card">
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Service</span>
                    <span className="ops-sched-sheet-v">{mobileSvc.projectId}</span>
                  </div>
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Circuit</span>
                    <span className="ops-sched-sheet-v" style={mobileSvc.circuitBroken ? { color: 'var(--danger)' } : undefined}>
                      {mobileSvc.circuitBroken ? 'Open' : 'Closed'}
                    </span>
                  </div>
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Cooldown</span>
                    <span className="ops-sched-sheet-v">
                      {isInCooldown(mobileSvc) && mobileSvc.cooldownUntil
                        ? `Until ${formatClock(mobileSvc.cooldownUntil)}`
                        : '-'}
                    </span>
                  </div>
                  {mobileSvc.lastRestartAt && (
                    <div className="ops-sched-sheet-row">
                      <span className="ops-sched-sheet-k">Last restart time</span>
                      <span className="ops-sched-sheet-v">{formatFullTimestamp(mobileSvc.lastRestartAt)}</span>
                    </div>
                  )}
                </div>
              </div>

              <div className="ops-sd__mobile-bar">
                {needsReset && (
                  <button
                    type="button"
                    className="ops-btn ops-btn--primary"
                    disabled={isResetting}
                    onClick={() => void handleReset(mobileSvc.projectId)}
                  >
                    <RotateCw size={14} strokeWidth={1.6} className={isResetting ? 'sjs-spin' : undefined} />
                    <span>Reset circuit</span>
                  </button>
                )}
                <div className="ops-sched-sheet-more" ref={mobileMoreRef} style={!needsReset ? { flex: 1 } : undefined}>
                  <button
                    type="button"
                    className="ops-btn"
                    style={!needsReset ? { width: '100%' } : undefined}
                    onClick={() => setMobileMoreOpen(v => !v)}
                    aria-label="More actions"
                    aria-expanded={mobileMoreOpen}
                  >
                    <MoreHorizontal size={15} strokeWidth={1.6} />
                    {!needsReset && <span>More</span>}
                  </button>
                  {mobileMoreOpen && (
                    <div className="mg-menu ops-sched-sheet-menu" role="menu">
                      <button
                        type="button"
                        className="ops-menu__item ops-menu__item--danger"
                        role="menuitem"
                        onClick={() => void handleRemove(mobileSvc.projectId)}
                      >
                        <Trash2 size={13} strokeWidth={1.5} />
                        <span>Remove</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Mobile detail sheet — Event */}
      {mobileEvt && (() => {
        const meta = EVENT_META[mobileEvt.eventType] ?? { label: mobileEvt.eventType, tone: 'accent' as const };
        const svcName = formatServiceName(mobileEvt.projectId);

        return (
          <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={meta.label}>
            <div className="ops-sd">
              <div className="ops-sched-sheet-hdr">
                <button
                  type="button"
                  className="mg-iconbtn ops-sched-sheet-back"
                  onClick={() => setMobileEvt(null)}
                  aria-label="Back to watchdog events"
                >
                  <ArrowLeft size={16} strokeWidth={1.6} />
                </button>
                <div className="ops-sched-sheet-titles">
                  <div className="ops-sched-sheet-title-row">
                    <span className={`ops-wd-etag ops-wd-etag--${meta.tone}`}>{meta.label}</span>
                    <h2 className="ops-sched-sheet-name">{svcName}</h2>
                  </div>
                  <span className="ops-sched-sheet-sub" style={{ paddingLeft: 0 }}>
                    {formatFullTimestamp(mobileEvt.timestamp)}
                  </span>
                </div>
              </div>

              <div className="ops-sd__body">
                <p className="ops-sched-sheet-desc">{mobileEvt.message}</p>
                <div className="ops-sched-sheet-card">
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Event</span>
                    <span className="ops-sched-sheet-v">{meta.label}</span>
                  </div>
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Service</span>
                    <span className="ops-sched-sheet-v">{svcName}</span>
                  </div>
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Time</span>
                    <span className="ops-sched-sheet-v">{formatRelative(mobileEvt.timestamp)}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {showAddModal && (
        <AddServiceModal
          monitored={new Set(states.map(s => s.projectId))}
          onClose={() => setShowAddModal(false)}
          onAdded={() => { setShowAddModal(false); void fetchStatus(); }}
        />
      )}
    </div>
  );
}

// ─── Add Service Modal ────────────────────────────────────────────────────────

interface AddServiceModalProps {
  monitored: Set<string>;
  onClose: () => void;
  onAdded: () => void;
}

function AddServiceModal({ monitored, onClose, onAdded }: AddServiceModalProps) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/projects');
        if (res.ok) {
          const data = await res.json();
          const all: Project[] = data.projects ?? [];
          const eligible = all.filter(p => p.server?.pm2Name && !monitored.has(p.id));
          setProjects(eligible);
          if (eligible.length > 0) setSelected(eligible[0].id);
        }
      } finally {
        setLoading(false);
      }
    })();
  }, [monitored]);

  const handleAdd = async () => {
    if (!selected) return;
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/projects', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: selected, watchdog: { enabled: true } }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error ?? 'Failed to enable watchdog'); return; }
      onAdded();
    } catch {
      setError('Failed to enable watchdog');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="systems-modal-overlay" onClick={onClose}>
      <div className="systems-modal" onClick={e => e.stopPropagation()}>
        <div className="systems-modal__header">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Shield size={14} style={{ color: 'var(--online)' }} />
            Add Service to Watchdog
          </h3>
          <button className="systems-modal__close" onClick={onClose}>✕</button>
        </div>
        <div className="systems-modal__form">
          {loading ? (
            <p style={{ color: 'var(--muted)', fontSize: 13 }}>Loading services…</p>
          ) : projects.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontSize: 13 }}>All eligible services are already monitored.</p>
          ) : (
            <label className="systems-modal__label">
              Service
              <select
                className="glass-input"
                value={selected}
                onChange={e => setSelected(e.target.value)}
              >
                {projects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          )}
          {error && <p className="systems-modal__error">{error}</p>}
          <div className="systems-modal__footer">
            <button type="button" className="glass-button secondary" onClick={onClose}>Cancel</button>
            <button
              type="button"
              className="glass-button primary"
              disabled={saving || loading || projects.length === 0}
              onClick={handleAdd}
            >
              {saving ? 'Enabling…' : 'Enable Watchdog'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
