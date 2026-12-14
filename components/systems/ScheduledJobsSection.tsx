'use client';

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Play, Pause, Trash2, Zap, RefreshCw, Plus, Search, MoreHorizontal,
  ChevronLeft, ChevronRight, ChevronDown, ArrowLeft, ArrowUp, ArrowDown,
  Clock, Pencil, Check,
} from 'lucide-react';
import type { CronJob } from '@/lib/types';
import type { SystemsNavState } from './systems-types';
import { useEventStream } from '@/lib/contexts/EventStreamContext';

interface CronStatusSSE {
  jobs: CronJob[];
  enabledCount: number;
  timestamp: string;
}

interface ScheduledJobsSectionProps {
  onNavigate?: (state: Partial<SystemsNavState>) => void;
  onSummaryChange?: (summary: { active: number; total: number }) => void;
}

type StatusFilter = 'all' | 'active' | 'paused' | 'failed';
type SortKey = 'default' | 'name' | 'schedule' | 'lastRun' | 'nextRun';

const PAGE_SIZE = 25;

const JOB_TYPE_LABELS: Record<string, string> = {
  shell: 'Shell',
  'agent-reminder': 'Agent reminder',
  'api-call': 'API',
  'tmux-send': 'Tmux',
};

const TYPE_ORDER = ['shell', 'agent-reminder', 'api-call', 'tmux-send'] as const;

const DAY_NAMES_FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function formatClockList(min: number, hours: number[]): string {
  const list = hours.map(h => `${pad2(h)}:${pad2(min)}`);
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list[0]}–${list[list.length - 1]} (${list.length}×)`;
}

function formatScheduleHuman(raw: string): string {
  const s = (raw || '').trim();
  if (!s) return 'Unscheduled';

  // ISO one-shot timestamp (e.g. 2027-03-01T09:00:00Z)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      const day = d.getUTCDate();
      const mon = MONTH_NAMES[d.getUTCMonth()];
      const yr = d.getUTCFullYear();
      const hh = pad2(d.getUTCHours());
      const mm = pad2(d.getUTCMinutes());
      return `${day} ${mon} ${yr}, ${hh}:${mm}`;
    }
  }

  const parts = s.split(/\s+/);

  // 6-field cron with leading seconds (e.g. "10 * * * * *")
  if (parts.length === 6) {
    const [sec, min, hour, dom, mon, dow] = parts;
    if (/^\d+$/.test(sec) && min === '*' && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
      return `Every minute at :${pad2(Number(sec))}`;
    }
    return s;
  }

  if (parts.length !== 5) return s;
  const [min, hour, dom, mon, dow] = parts;

  // Every minute / every N minutes / hourly
  if (hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    if (min === '*' || min === '*/1') return 'Every minute';
    const mStep = min.match(/^\*\/(\d+)$/);
    if (mStep) return `Every ${mStep[1]} min`;
    if (/^\d+$/.test(min)) return min === '0' ? 'Hourly' : `Hourly at :${pad2(Number(min))}`;
  }

  // Every N hours (e.g. "0 */2 * * *" or "17 */3 * * *")
  if (/^\d+$/.test(min) && dom === '*' && mon === '*' && dow === '*') {
    const hStep = hour.match(/^\*\/(\d+)$/);
    if (hStep) {
      const n = Number(hStep[1]);
      const base = n === 1 ? 'Hourly' : `Every ${n} hours`;
      return min === '0' ? base : `${base} at :${pad2(Number(min))}`;
    }
  }

  // Single or comma-separated hours with a numeric minute (e.g. "0 10,17 * * *")
  const hasMin = /^\d+$/.test(min);
  const hourList = hasMin && /^\d+(,\d+)*$/.test(hour) ? hour.split(',').map(Number) : null;
  const clock = hourList ? formatClockList(Number(min), hourList) : '';

  if (hourList && mon === '*' && dow === '*') {
    if (dom === '*') return `Daily ${clock}`;
    const dStep = dom.match(/^\*\/(\d+)$/);
    if (dStep) return `Every ${dStep[1]} days, ${clock}`;
    if (/^\d+$/.test(dom)) return `Monthly on ${ordinal(Number(dom))}, ${clock}`;
  }

  // Specific day(s) + month (e.g. "0 13,16 9 6 *", "0 8,11,14,17 10,11 6 *", "0 3 1 */2 *")
  if (hourList && dow === '*') {
    const monStep = mon.match(/^\*\/(\d+)$/);
    if (monStep && /^\d+$/.test(dom)) return `Day ${dom} every ${monStep[1]} mo, ${clock}`;
    if (/^\d+$/.test(mon)) {
      const mIdx = Number(mon) - 1;
      if (mIdx >= 0 && mIdx < 12) {
        if (/^\d+$/.test(dom)) return `${Number(dom)} ${MONTH_NAMES[mIdx]}, ${clock}`;
        if (/^\d+(,\d+)+$/.test(dom)) {
          const days = dom.split(',').map(Number);
          const dayRange = days.length === 2 && days[1] === days[0] + 1
            ? `${days[0]}–${days[1]}`
            : days.join(', ');
          return `${dayRange} ${MONTH_NAMES[mIdx]}, ${clock}`;
        }
      }
    }
  }

  // Day-of-week schedules
  if (hourList && dom === '*' && mon === '*' && dow !== '*') {
    if (dow === '1-5') return `Weekdays ${clock}`;
    if (dow === '0,6' || dow === '6,0') return `Weekends ${clock}`;
    if (/^[0-7]$/.test(dow)) {
      const idx = Number(dow) % 7;
      return `Every ${DAY_NAMES_FULL[idx]} ${clock}`;
    }
    if (/^[0-7](,[0-7])+$/.test(dow)) {
      const labels = dow.split(',').map(d => DAY_NAMES_SHORT[Number(d) % 7]);
      return `${labels.join(', ')} ${clock}`;
    }
  }

  return s;
}

function getFutureNextRunMs(job: CronJob, nowMs: number): number | null {
  if (!job.enabled || !job.nextRun) return null;
  const t = new Date(job.nextRun).getTime();
  if (Number.isNaN(t) || t <= nowMs) return null;
  return t;
}

function formatRelative(iso: string): string {
  try {
    const diff = Date.now() - new Date(iso).getTime();
    const abs = Math.abs(diff);
    const future = diff < 0;
    if (abs < 60_000) return future ? 'in <1m' : '<1m ago';
    if (abs < 3_600_000) return `${future ? 'in ' : ''}${Math.round(abs / 60_000)}m${future ? '' : ' ago'}`;
    if (abs < 86_400_000) return `${future ? 'in ' : ''}${Math.round(abs / 3_600_000)}h${future ? '' : ' ago'}`;
    return `${future ? 'in ' : ''}${Math.round(abs / 86_400_000)}d${future ? '' : ' ago'}`;
  } catch {
    return iso;
  }
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

function getJobDotClass(job: CronJob): string {
  if (!job.enabled) return 'ops-svc-dot ops-svc-dot--stopped';
  if (job.status === 'error') return 'ops-svc-dot ops-svc-dot--errored';
  return 'ops-svc-dot ops-svc-dot--online';
}

function getJobStatusText(job: CronJob): string {
  if (!job.enabled) return 'Paused';
  if (job.status === 'error') return 'Failed';
  return 'Active';
}

export function ScheduledJobsSection({ onNavigate, onSummaryChange }: ScheduledJobsSectionProps) {
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [typeFilter, setTypeFilter] = useState<string>('all');
  const [typeMenuOpen, setTypeMenuOpen] = useState(false);
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(0);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [mobileJob, setMobileJob] = useState<CronJob | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  const typeMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  const mobileMoreRef = useRef<HTMLDivElement>(null);

  const { data: sseData } = useEventStream<CronStatusSSE>('cron:status', {
    fallbackUrl: '/api/cron',
    fallbackInterval: 15000,
    fallbackTransform: (res) => res as CronStatusSSE,
  });

  useEffect(() => {
    if (!sseData?.jobs) return;
    setJobs(sseData.jobs);
    setLoading(false);
  }, [sseData]);

  const fetchJobs = useCallback(async () => {
    try {
      const res = await fetch('/api/cron');
      const data = await res.json();
      setJobs(data.jobs ?? []);
      setError(null);
    } catch {
      setError('Failed to load scheduled jobs');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void fetchJobs(); }, [fetchJobs]);

  // Keep open mobile sheet synced with latest SSE/fetch data
  useEffect(() => {
    if (!mobileJob) return;
    const fresh = jobs.find(j => j.id === mobileJob.id);
    if (fresh) setMobileJob(fresh);
    else setMobileJob(null);
  }, [jobs, mobileJob?.id]);

  // Close menus on outside click or Escape
  useEffect(() => {
    if (!typeMenuOpen && !menuOpenId && !mobileMoreOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (typeMenuOpen && typeMenuRef.current && !typeMenuRef.current.contains(t)) setTypeMenuOpen(false);
      if (menuOpenId && rowMenuRef.current && !rowMenuRef.current.contains(t)) setMenuOpenId(null);
      if (mobileMoreOpen && mobileMoreRef.current && !mobileMoreRef.current.contains(t)) setMobileMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setTypeMenuOpen(false);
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
  }, [typeMenuOpen, menuOpenId, mobileMoreOpen]);

  const triggerJob = async (id: string) => {
    setActionLoading(id);
    setMenuOpenId(null);
    try {
      await fetch('/api/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'trigger', jobId: id }),
      });
      await fetchJobs();
    } finally {
      setActionLoading(null);
    }
  };

  const toggleJob = async (id: string, enabled: boolean) => {
    setActionLoading(id);
    setMenuOpenId(null);
    try {
      await fetch('/api/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: enabled ? 'disable' : 'enable', jobId: id }),
      });
      await fetchJobs();
    } finally {
      setActionLoading(null);
    }
  };

  const deleteJob = async (id: string) => {
    setMenuOpenId(null);
    setMobileMoreOpen(false);
    if (!confirm('Delete this scheduled job?')) return;
    setActionLoading(id);
    try {
      await fetch('/api/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'delete', jobId: id }),
      });
      if (mobileJob?.id === id) setMobileJob(null);
      await fetchJobs();
    } finally {
      setActionLoading(null);
    }
  };

  const openJobDetail = useCallback((job: CronJob) => {
    setMenuOpenId(null);
    setMobileMoreOpen(false);
    onNavigate?.({
      section: 'scheduled-jobs',
      entityId: job.id,
      entityType: 'scheduled-job',
      tab: 'overview',
    });
  }, [onNavigate]);

  const activeCount = useMemo(() => jobs.filter(j => j.enabled).length, [jobs]);
  const pausedCount = useMemo(() => jobs.filter(j => !j.enabled).length, [jobs]);
  const failedCount = useMemo(() => jobs.filter(j => j.enabled && j.status === 'error').length, [jobs]);

  useEffect(() => {
    onSummaryChange?.({ active: activeCount, total: jobs.length });
  }, [activeCount, jobs.length, onSummaryChange]);

  const typeCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const j of jobs) map[j.jobType] = (map[j.jobType] ?? 0) + 1;
    return map;
  }, [jobs]);

  const availableTypes = useMemo(() => {
    const seen = new Set<string>(Object.keys(typeCounts));
    const ordered: string[] = [];
    for (const t of TYPE_ORDER) {
      if (seen.has(t)) {
        ordered.push(t);
        seen.delete(t);
      }
    }
    for (const extra of seen) ordered.push(extra);
    return ordered;
  }, [typeCounts]);

  const statusPills = useMemo(() => {
    const list: { value: StatusFilter; label: string; count: number }[] = [
      { value: 'all', label: 'All', count: jobs.length },
      { value: 'active', label: 'Active', count: activeCount },
      { value: 'paused', label: 'Paused', count: pausedCount },
    ];
    if (failedCount > 0) {
      list.push({ value: 'failed', label: 'Failed', count: failedCount });
    }
    return list;
  }, [jobs.length, activeCount, pausedCount, failedCount]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = jobs.filter(j => {
      if (statusFilter === 'active' && !j.enabled) return false;
      if (statusFilter === 'paused' && j.enabled) return false;
      if (statusFilter === 'failed' && !(j.enabled && j.status === 'error')) return false;
      if (typeFilter !== 'all' && j.jobType !== typeFilter) return false;
      if (!q) return true;
      const human = formatScheduleHuman(j.schedule).toLowerCase();
      return (
        j.name.toLowerCase().includes(q) ||
        (j.description?.toLowerCase().includes(q) ?? false) ||
        j.schedule.toLowerCase().includes(q) ||
        human.includes(q) ||
        (JOB_TYPE_LABELS[j.jobType] ?? j.jobType).toLowerCase().includes(q)
      );
    });

    const nowMs = Date.now();

    return [...list].sort((a, b) => {
      if (sortKey === 'default') {
        const fa = getFutureNextRunMs(a, nowMs);
        const fb = getFutureNextRunMs(b, nowMs);
        const rank = (j: CronJob, f: number | null) => {
          if (j.enabled && f !== null) return 0;
          if (j.enabled) return 1;
          return 2;
        };
        const ra = rank(a, fa);
        const rb = rank(b, fb);
        if (ra !== rb) return ra - rb;
        if (ra === 0 && fa !== null && fb !== null && fa !== fb) return fa - fb;
        return a.name.localeCompare(b.name);
      }

      let cmp = 0;
      if (sortKey === 'name') {
        cmp = a.name.localeCompare(b.name);
      } else if (sortKey === 'schedule') {
        cmp = formatScheduleHuman(a.schedule).localeCompare(formatScheduleHuman(b.schedule));
      } else if (sortKey === 'lastRun') {
        const ta = a.lastRun ? new Date(a.lastRun).getTime() : 0;
        const tb = b.lastRun ? new Date(b.lastRun).getTime() : 0;
        cmp = ta - tb;
      } else if (sortKey === 'nextRun') {
        const ta = getFutureNextRunMs(a, nowMs) ?? Number.POSITIVE_INFINITY;
        const tb = getFutureNextRunMs(b, nowMs) ?? Number.POSITIVE_INFINITY;
        cmp = ta - tb;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [jobs, statusFilter, typeFilter, query, sortKey, sortDir]);

  const totalPages = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = sorted.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);
  const rangeStart = sorted.length === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const rangeEnd = Math.min(sorted.length, (safePage + 1) * PAGE_SIZE);

  useEffect(() => { setPage(0); }, [statusFilter, typeFilter, query]);

  const toggleSort = (key: Exclude<SortKey, 'default'>) => {
    if (sortKey === key) {
      setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'lastRun' ? 'desc' : 'asc');
    }
  };

  const SortIcon = ({ col }: { col: Exclude<SortKey, 'default'> }) => {
    if (sortKey !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const handleRowClick = (job: CronJob) => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setMobileMoreOpen(false);
      setMobileJob(job);
      return;
    }
    openJobDetail(job);
  };

  const typeFilterLabel = typeFilter === 'all' ? 'All types' : (JOB_TYPE_LABELS[typeFilter] ?? typeFilter);

  if (loading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading scheduled jobs">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 240, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-proc-scroll">
          {Array.from({ length: 9 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 52, borderRadius: 10, marginBottom: 6 }} />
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
              placeholder="Filter jobs"
              aria-label="Filter jobs"
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void fetchJobs()}
            aria-label="Refresh scheduled jobs"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-mobile"
            onClick={() => setShowCreate(true)}
            aria-label="New job"
            title="New job"
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>New</span>
          </button>
        </div>

        <div className="ops-sched-toolbar__filters">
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

          <div className="ops-sched-type-wrap" ref={typeMenuRef}>
            <button
              type="button"
              className={`ops-filter-pill${typeFilter !== 'all' ? ' ops-filter-pill--active' : ''}`}
              onClick={() => setTypeMenuOpen(v => !v)}
              aria-haspopup="menu"
              aria-expanded={typeMenuOpen}
            >
              <span>{typeFilterLabel}</span>
              <ChevronDown size={13} strokeWidth={1.6} aria-hidden="true" />
            </button>
            {typeMenuOpen && (
              <div className="mg-menu ops-sched-type-menu" role="menu">
                <button
                  type="button"
                  className="ops-menu__item"
                  role="menuitemradio"
                  aria-checked={typeFilter === 'all'}
                  onClick={() => { setTypeFilter('all'); setTypeMenuOpen(false); }}
                >
                  <span className="ops-sched-menu-check">{typeFilter === 'all' ? <Check size={12} /> : null}</span>
                  <span>All types</span>
                  <span className="ops-sched-menu-count">{jobs.length}</span>
                </button>
                {availableTypes.map(t => (
                  <button
                    key={t}
                    type="button"
                    className="ops-menu__item"
                    role="menuitemradio"
                    aria-checked={typeFilter === t}
                    onClick={() => { setTypeFilter(t); setTypeMenuOpen(false); }}
                  >
                    <span className="ops-sched-menu-check">{typeFilter === t ? <Check size={12} /> : null}</span>
                    <span>{JOB_TYPE_LABELS[t] ?? t}</span>
                    <span className="ops-sched-menu-count">{typeCounts[t] ?? 0}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-iconbtn"
            onClick={() => void fetchJobs()}
            aria-label="Refresh scheduled jobs"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-btn"
            onClick={() => setShowCreate(true)}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>New job</span>
          </button>
        </div>
      </div>

      {/* List container */}
      <div className="ops-sched-wrap">
        <div className="ops-sched-hdr" role="row">
          <button
            type="button"
            className={`ops-proc-col-btn${sortKey === 'name' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('name')}
          >
            Name <SortIcon col="name" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn${sortKey === 'schedule' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('schedule')}
          >
            Schedule <SortIcon col="schedule" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'lastRun' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('lastRun')}
          >
            Last run <SortIcon col="lastRun" />
          </button>
          <button
            type="button"
            className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'nextRun' ? ' ops-proc-col-btn--active' : ''}`}
            onClick={() => toggleSort('nextRun')}
          >
            Next run <SortIcon col="nextRun" />
          </button>
          <span aria-hidden="true" />
        </div>

        <div className="ops-proc-scroll">
          {error && (
            <div className="ops-empty-line" role="alert">
              <Clock size={15} strokeWidth={1.5} className="ops-empty-line__icon" />
              <span>{error}</span>
            </div>
          )}

          {!error && pageItems.length === 0 ? (
            <div className="ops-empty-line">
              <Clock size={15} strokeWidth={1.5} className="ops-empty-line__icon" />
              <span>No scheduled jobs match this filter</span>
            </div>
          ) : (
            pageItems.map(job => {
              const busy = actionLoading === job.id;
              const menuOpen = menuOpenId === job.id;
              const humanSchedule = formatScheduleHuman(job.schedule);
              const typeLabel = JOB_TYPE_LABELS[job.jobType] ?? job.jobType;
              const lastRunStr = job.lastRun ? formatRelative(job.lastRun) : '-';
              const hasFutureNext = getFutureNextRunMs(job, Date.now()) !== null;
              const nextRunStr = hasFutureNext && job.nextRun ? formatRelative(job.nextRun) : '-';

              return (
                <React.Fragment key={job.id}>
                  {/* Desktop 56px uniform row */}
                  <div
                    role="button"
                    tabIndex={0}
                    className={`mg-row ops-sched-row${!job.enabled ? ' ops-sched-row--paused' : ''}${menuOpen ? ' ops-sched-row--menu-open' : ''}`}
                    onClick={() => handleRowClick(job)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRowClick(job);
                      }
                    }}
                  >
                    <div className="ops-sched-name-cell">
                      <span
                        className={getJobDotClass(job)}
                        title={getJobStatusText(job)}
                        aria-label={getJobStatusText(job)}
                      />
                      <div className="ops-sched-name-stack">
                        <span className="ops-sched-name" title={job.name}>{job.name}</span>
                        {job.description && (
                          <span className="ops-sched-desc" title={job.description}>
                            {job.description}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="ops-sched-schedule-cell">
                      <span className="ops-sched-phrase" title={job.schedule}>
                        {humanSchedule}
                      </span>
                      <span
                        className={`ops-sched-type-tag${job.jobType === 'shell' ? ' ops-sched-type-tag--shell' : ''}`}
                      >
                        {typeLabel}
                      </span>
                    </div>

                    <span className="ops-proc-num" title={job.lastRun || undefined}>
                      {lastRunStr}
                    </span>

                    <span
                      className={`ops-proc-num${!hasFutureNext ? ' ops-sched-num--muted' : ''}`}
                      title={hasFutureNext && job.nextRun ? job.nextRun : undefined}
                    >
                      {nextRunStr}
                    </span>

                    <div className="ops-sched-acts" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className="mg-act"
                        disabled={busy}
                        onClick={() => void triggerJob(job.id)}
                        title="Run now"
                        aria-label={`Run ${job.name} now`}
                      >
                        {busy ? <RefreshCw size={13} className="sjs-spin" /> : <Zap size={13} strokeWidth={1.6} />}
                      </button>
                      <button
                        type="button"
                        className="mg-act"
                        disabled={busy}
                        onClick={() => void toggleJob(job.id, job.enabled)}
                        title={job.enabled ? 'Pause' : 'Resume'}
                        aria-label={`${job.enabled ? 'Pause' : 'Resume'} ${job.name}`}
                      >
                        {job.enabled ? <Pause size={13} strokeWidth={1.6} /> : <Play size={13} strokeWidth={1.6} />}
                      </button>
                      <div className="ops-sd__more" ref={menuOpen ? rowMenuRef : undefined}>
                        <button
                          type="button"
                          className="mg-act"
                          disabled={busy}
                          onClick={() => setMenuOpenId(menuOpen ? null : job.id)}
                          title="More actions"
                          aria-label={`More actions for ${job.name}`}
                          aria-expanded={menuOpen}
                        >
                          <MoreHorizontal size={14} strokeWidth={1.6} />
                        </button>
                        {menuOpen && (
                          <div className="mg-menu ops-sd__menu" role="menu">
                            <button
                              type="button"
                              className="ops-menu__item"
                              role="menuitem"
                              onClick={() => openJobDetail(job)}
                            >
                              <Pencil size={13} strokeWidth={1.5} />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              className="ops-menu__item ops-menu__item--danger"
                              role="menuitem"
                              onClick={() => void deleteJob(job.id)}
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                              <span>Delete</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Mobile 2-line 56px row */}
                  <button
                    type="button"
                    className={`ops-sched-mobile-row${!job.enabled ? ' ops-sched-mobile-row--paused' : ''}`}
                    onClick={() => handleRowClick(job)}
                  >
                    <div className="ops-proc-mobile-row__top">
                      <span className={getJobDotClass(job)} aria-hidden="true" />
                      <span className="ops-proc-mobile-row__name">{job.name}</span>
                    </div>
                    <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                      {humanSchedule} · {nextRunStr}
                    </div>
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        {/* Quiet internal pagination footer */}
        <div className="ops-proc-footer">
          <span>
            {sorted.length === 0 ? '0 jobs' : `${rangeStart}–${rangeEnd} of ${sorted.length}`}
          </span>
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

      {/* Mobile full-screen detail sheet */}
      {mobileJob && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={mobileJob.name}>
          <div className="ops-sd">
            <div className="ops-sched-sheet-hdr">
              <button
                type="button"
                className="mg-iconbtn ops-sched-sheet-back"
                onClick={() => { setMobileMoreOpen(false); setMobileJob(null); }}
                aria-label="Back to scheduled jobs"
              >
                <ArrowLeft size={16} strokeWidth={1.6} />
              </button>
              <div className="ops-sched-sheet-titles">
                <div className="ops-sched-sheet-title-row">
                  <span className={getJobDotClass(mobileJob)} aria-hidden="true" />
                  <h2 className="ops-sched-sheet-name">{mobileJob.name}</h2>
                </div>
                <span className="ops-sched-sheet-sub">
                  {getJobStatusText(mobileJob)} · {JOB_TYPE_LABELS[mobileJob.jobType] ?? mobileJob.jobType}
                </span>
              </div>
            </div>

            <div className="ops-sd__body">
              {mobileJob.description && (
                <p className="ops-sched-sheet-desc">{mobileJob.description}</p>
              )}

              <div className="ops-sd__metrics ops-sched-sheet-metrics">
                <div className="ops-tile">
                  <div className="ops-tile__label">Type</div>
                  <div className="ops-tile__value">{JOB_TYPE_LABELS[mobileJob.jobType] ?? mobileJob.jobType}</div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Last run</div>
                  <div className="ops-tile__value">{mobileJob.lastRun ? formatRelative(mobileJob.lastRun) : '-'}</div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Next run</div>
                  <div className="ops-tile__value">
                    {getFutureNextRunMs(mobileJob, Date.now()) !== null && mobileJob.nextRun
                      ? formatRelative(mobileJob.nextRun)
                      : '-'}
                  </div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Duration</div>
                  <div className="ops-tile__value">{formatDuration(mobileJob.lastRunDurationMs)}</div>
                </div>
              </div>

              <div className="ops-sched-sheet-card">
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Schedule</span>
                  <span className="ops-sched-sheet-v">{formatScheduleHuman(mobileJob.schedule)}</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Expression</span>
                  <code className="ops-sched-sheet-code">{mobileJob.schedule}</code>
                </div>
                {mobileJob.timezone && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Timezone</span>
                    <span className="ops-sched-sheet-v">{mobileJob.timezone}</span>
                  </div>
                )}
                {mobileJob.command && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Command</span>
                    <code className="ops-sched-sheet-code">{mobileJob.command}</code>
                  </div>
                )}
                {mobileJob.apiUrl && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Endpoint</span>
                    <code className="ops-sched-sheet-code">{mobileJob.apiMethod ?? 'GET'} {mobileJob.apiUrl}</code>
                  </div>
                )}
              </div>
            </div>

            <div className="ops-sd__mobile-bar">
              <button
                type="button"
                className="ops-btn ops-btn--primary"
                disabled={actionLoading === mobileJob.id}
                onClick={() => void triggerJob(mobileJob.id)}
              >
                <Zap size={14} strokeWidth={1.6} />
                <span>Run now</span>
              </button>
              <button
                type="button"
                className="ops-btn"
                disabled={actionLoading === mobileJob.id}
                onClick={() => void toggleJob(mobileJob.id, mobileJob.enabled)}
              >
                {mobileJob.enabled ? <Pause size={14} strokeWidth={1.6} /> : <Play size={14} strokeWidth={1.6} />}
                <span>{mobileJob.enabled ? 'Pause' : 'Resume'}</span>
              </button>
              <div className="ops-sched-sheet-more" ref={mobileMoreRef}>
                <button
                  type="button"
                  className="ops-btn"
                  onClick={() => setMobileMoreOpen(v => !v)}
                  aria-label="More actions"
                  aria-expanded={mobileMoreOpen}
                >
                  <MoreHorizontal size={15} strokeWidth={1.6} />
                </button>
                {mobileMoreOpen && (
                  <div className="mg-menu ops-sched-sheet-menu" role="menu">
                    <button
                      type="button"
                      className="ops-menu__item"
                      role="menuitem"
                      onClick={() => openJobDetail(mobileJob)}
                    >
                      <Pencil size={13} strokeWidth={1.5} />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      className="ops-menu__item ops-menu__item--danger"
                      role="menuitem"
                      onClick={() => void deleteJob(mobileJob.id)}
                    >
                      <Trash2 size={13} strokeWidth={1.5} />
                      <span>Delete</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {showCreate && (
        <CreateJobModal
          onClose={() => setShowCreate(false)}
          onCreated={() => { setShowCreate(false); void fetchJobs(); }}
        />
      )}
    </div>
  );
}

// ─── Create Job Modal ────────────────────────────────────────────────────────

interface CreateJobModalProps {
  onClose: () => void;
  onCreated: () => void;
}

function CreateJobModal({ onClose, onCreated }: CreateJobModalProps) {
  const [name, setName] = useState('');
  const [schedule, setSchedule] = useState('0 4 * * *');
  const [jobType, setJobType] = useState<'shell' | 'tmux-send' | 'api-call'>('shell');
  const [command, setCommand] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !command.trim()) { setErr('Name and command are required.'); return; }
    setSaving(true);
    try {
      const res = await fetch('/api/cron', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'create', name, schedule, jobType, command }),
      });
      const data = await res.json();
      if (!data.success) { setErr(data.error ?? 'Failed to create job'); return; }
      onCreated();
    } catch {
      setErr('Failed to create job');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="systems-modal-overlay" onClick={onClose}>
      <div className="systems-modal" onClick={(e) => e.stopPropagation()}>
        <div className="systems-modal__header">
          <h3>New Scheduled Job</h3>
          <button className="systems-modal__close" onClick={onClose}>✕</button>
        </div>
        <form className="systems-modal__form" onSubmit={submit}>
          <label className="systems-modal__label">
            Name
            <input className="glass-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Nightly cleanup" />
          </label>
          <label className="systems-modal__label">
            Schedule (cron)
            <input className="glass-input font-mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} placeholder="0 4 * * *" />
          </label>
          <label className="systems-modal__label">
            Type
            <select className="glass-input" value={jobType} onChange={(e) => setJobType(e.target.value as 'shell' | 'tmux-send' | 'api-call')}>
              <option value="shell">Shell</option>
              <option value="tmux-send">Tmux Send</option>
              <option value="api-call">API Call</option>
            </select>
          </label>
          <label className="systems-modal__label">
            Command
            <input className="glass-input font-mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="bash /home/you/scripts/cleanup.sh" />
          </label>
          {err && <p className="systems-modal__error">{err}</p>}
          <div className="systems-modal__footer">
            <button type="button" className="glass-button secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="glass-button primary" disabled={saving}>
              {saving ? 'Creating…' : 'Create Job'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
