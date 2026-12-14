'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  FolderSync, RefreshCw, Plus, Play, Eye, Pencil, Pause, Trash2,
  Loader2, Search, MoreHorizontal, ArrowLeft, ArrowUp, ArrowDown,
} from 'lucide-react';

// ─── Types ───────────────────────────────────────────────────────

interface SyncStats {
  filesCopied: number;
  bytesTransferred: number;
  durationMs: number;
}

interface SyncEvent {
  type: string;
  syncId: string;
  timestamp: string;
  payload: Record<string, unknown>;
  sequence: number;
}

interface DirectorySyncPair {
  id: string;
  name: string;
  sourcePath: string;
  destPath: string;
  mode: 'watch' | 'periodic';
  intervalMinutes: number;
  enabled: boolean;
  exclusions: string[];
  status: 'idle' | 'syncing' | 'error';
  lastSync: string | null;
  lastError: string | null;
  stats: SyncStats;
}

interface DirectorySyncSectionProps {
  onSummaryChange?: (summary: { total: number; active: number }) => void;
}

type PathKind = 'windows' | 'wsl-mounted' | 'wsl-linux' | 'wsl-unc' | 'unknown';
type StatusFilter = 'all' | 'syncing' | 'errors' | 'paused';
type SortKey = 'name' | 'direction' | 'mode' | 'lastSync';

// ─── Helpers ─────────────────────────────────────────────────────

function detectPathKind(path: string): PathKind {
  if (/^[A-Z]:\\/i.test(path)) return 'windows';
  if (/^\\\\wsl(\.localhost|\$)\\/i.test(path)) return 'wsl-unc';
  if (/^\/mnt\/[a-z]\//i.test(path)) return 'wsl-mounted';
  if (/^\//.test(path)) return 'wsl-linux';
  return 'unknown';
}

const PATH_KIND_LABEL: Record<PathKind, string> = {
  windows: 'Windows',
  'wsl-unc': 'Win → WSL',
  'wsl-mounted': 'WSL → Win',
  'wsl-linux': 'WSL/Linux',
  unknown: 'Local',
};

function getDirectionLabel(pair: DirectorySyncPair): string {
  const src = detectPathKind(pair.sourcePath);
  const dst = detectPathKind(pair.destPath);
  if ((src === 'wsl-linux') && (dst === 'wsl-mounted' || dst === 'windows')) return 'WSL → Win';
  if ((src === 'wsl-mounted' || src === 'windows') && (dst === 'wsl-linux' || dst === 'wsl-unc')) return 'Win → WSL';
  if (dst === 'wsl-mounted') return 'WSL → Win';
  if (dst === 'wsl-unc') return 'Win → WSL';
  return PATH_KIND_LABEL[dst] ?? 'Local';
}

function prettifyPath(raw: string): string {
  // Convert /home/<user>/... -> ~/...
  const homeMatch = raw.match(/^\/home\/[^/]+\/(.+)$/);
  if (homeMatch) return `~/${homeMatch[1]}`;
  // Convert /mnt/<drive>/... -> <DRIVE>:\...
  const mntMatch = raw.match(/^\/mnt\/([a-z])\/(.+)$/i);
  if (mntMatch) return `${mntMatch[1].toUpperCase()}:\\${mntMatch[2].replace(/\//g, '\\')}`;
  return raw;
}

function shortenPathMiddle(raw: string, maxLen = 28): string {
  const pretty = prettifyPath(raw);
  if (pretty.length <= maxLen) return pretty;
  const sep = pretty.includes('\\') ? '\\' : '/';
  const parts = pretty.split(sep).filter(Boolean);
  if (parts.length >= 3) {
    const head = pretty.startsWith('~/') ? '~' : parts[0];
    const tail = parts[parts.length - 1];
    const candidate = `${head}${sep}…${sep}${tail}`;
    if (candidate.length <= maxLen + 6) return candidate;
  }
  const keep = Math.max(6, Math.floor((maxLen - 1) / 2));
  return `${pretty.slice(0, keep)}…${pretty.slice(pretty.length - keep)}`;
}

function formatRelative(ts: string | null): string {
  if (!ts) return 'Never';
  const diffMs = Date.now() - new Date(ts).getTime();
  if (diffMs < 60_000) return 'Just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function formatFullUK(ts: string | null): string {
  if (!ts) return 'Never synced';
  try {
    return new Date(ts).toLocaleString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return ts;
  }
}

function formatBytes(n: number): string {
  if (!n) return '-';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${(n / 1e3).toFixed(0)} KB`;
}

function formatDuration(ms: number): string {
  if (!ms) return '-';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  return `${m}m ${s}s`;
}

function getPairDotClass(pair: DirectorySyncPair): string {
  if (!pair.enabled) return 'ops-svc-dot ops-svc-dot--stopped';
  if (pair.status === 'error') return 'ops-svc-dot ops-svc-dot--errored';
  if (pair.status === 'syncing') return 'ops-svc-dot ops-ai-dot--running';
  return 'ops-svc-dot ops-drops-dot--idle';
}

function getPairStatusText(pair: DirectorySyncPair): string {
  if (!pair.enabled) return 'Paused';
  if (pair.status === 'error') return 'Error';
  if (pair.status === 'syncing') return 'Syncing';
  return 'Idle';
}

// ─── Component ───────────────────────────────────────────────────

export function DirectorySyncSection({ onSummaryChange }: DirectorySyncSectionProps) {
  const [pairs, setPairs] = useState<DirectorySyncPair[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [editPair, setEditPair] = useState<DirectorySyncPair | null>(null);
  const [showDelete, setShowDelete] = useState<string | null>(null);
  const [events, setEvents] = useState<Record<string, SyncEvent[]>>({});

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [mobilePair, setMobilePair] = useState<DirectorySyncPair | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);

  // Create/Edit form state
  const [fName, setFName] = useState('');
  const [fSource, setFSource] = useState('');
  const [fDest, setFDest] = useState('');
  const [fMode, setFMode] = useState<'watch' | 'periodic'>('watch');
  const [fInterval, setFInterval] = useState(5);
  const [fExcl, setFExcl] = useState('');
  const [fBusy, setFBusy] = useState(false);
  const [fError, setFError] = useState<string | null>(null);

  const rowMenuRef = useRef<HTMLDivElement>(null);
  const mobileMoreRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/directory-sync', { cache: 'no-store' });
      const j = await r.json();
      if (j.success) {
        setPairs((j.pairs ?? []) as DirectorySyncPair[]);
        setError(null);
      } else {
        setError(j.error ?? 'Failed to load');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const id = setInterval(() => { void refresh(); }, 8000);
    return () => clearInterval(id);
  }, [refresh]);

  const fetchEvents = useCallback(async (id: string) => {
    try {
      const r = await fetch(`/api/directory-sync?since=${encodeURIComponent(new Date(Date.now() - 3600000).toISOString())}`, { cache: 'no-store' });
      const j = await r.json();
      if (j.success && j.events) {
        const relevant = (j.events as SyncEvent[]).filter(e => e.syncId === id);
        setEvents(prev => ({ ...prev, [id]: relevant }));
      }
    } catch { /* silent */ }
  }, []);

  useEffect(() => {
    const syncingIds = pairs.filter(p => p.status === 'syncing').map(p => p.id);
    if (syncingIds.length === 0) return;
    const id = setInterval(() => {
      syncingIds.forEach(sid => { void fetchEvents(sid); });
    }, 1500);
    return () => clearInterval(id);
  }, [pairs, fetchEvents]);

  // Keep open mobile sheet synced
  useEffect(() => {
    if (!mobilePair) return;
    const fresh = pairs.find(p => p.id === mobilePair.id);
    if (fresh) setMobilePair(fresh);
    else setMobilePair(null);
  }, [pairs, mobilePair?.id]);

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

  async function apiCall(action: string, body: Record<string, unknown> = {}) {
    const r = await fetch('/api/directory-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...body }),
    });
    return r.json();
  }

  async function togglePair(id: string, enabled: boolean) {
    setBusyTarget(id);
    setMenuOpenId(null);
    setMobileMoreOpen(false);
    try {
      const j = await apiCall('toggle', { id, enabled });
      if (!j.success) setError(j.error ?? 'Toggle failed');
      await refresh();
    } finally {
      setBusyTarget(null);
    }
  }

  async function runNow(id: string) {
    setBusyTarget(`run-${id}`);
    setMenuOpenId(null);
    try {
      await apiCall('run-now', { id });
      await refresh();
    } finally {
      setBusyTarget(null);
    }
  }

  async function dryRun(id: string) {
    setBusyTarget(`dry-${id}`);
    setMenuOpenId(null);
    try {
      const j = await apiCall('dry-run', { id });
      if (j.success && j.report) {
        alert(`Dry run for "${j.pairName ?? id}":\n${j.report}`);
      } else {
        setError(j.error ?? 'Dry run failed');
      }
      await refresh();
    } finally {
      setBusyTarget(null);
    }
  }

  function openCreateModal() {
    setEditPair(null);
    setFName('');
    setFSource('');
    setFDest('');
    setFMode('watch');
    setFInterval(5);
    setFExcl('');
    setFError(null);
    setShowCreate(true);
  }

  function openEditModal(pair: DirectorySyncPair) {
    setMenuOpenId(null);
    setMobileMoreOpen(false);
    setEditPair(pair);
    setFName(pair.name);
    setFSource(pair.sourcePath);
    setFDest(pair.destPath);
    setFMode(pair.mode);
    setFInterval(pair.intervalMinutes);
    setFExcl(pair.exclusions.join(', '));
    setFError(null);
    setShowCreate(true);
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!fName.trim() || !fSource.trim() || !fDest.trim()) {
      setFError('Name, source path, and destination path are required.');
      return;
    }
    setFBusy(true);
    setFError(null);
    try {
      const payload = {
        name: fName.trim(),
        sourcePath: fSource.trim(),
        destPath: fDest.trim(),
        mode: fMode,
        intervalMinutes: fInterval,
        exclusions: fExcl.split(',').map(s => s.trim()).filter(Boolean),
      };
      const j = editPair
        ? await apiCall('update', { id: editPair.id, ...payload })
        : await apiCall('create', payload);
      if (j.success) {
        setShowCreate(false);
        setEditPair(null);
        await refresh();
      } else {
        setFError(j.error ?? 'Save failed');
      }
    } catch {
      setFError('Network error');
    } finally {
      setFBusy(false);
    }
  }

  async function handleDelete(id: string) {
    setBusyTarget(`delete-${id}`);
    try {
      const j = await apiCall('delete', { id });
      if (!j.success) {
        setError(j.error ?? 'Delete failed');
        return;
      }
      setShowDelete(null);
      if (mobilePair?.id === id) setMobilePair(null);
      if (expanded === id) setExpanded(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    } finally {
      setBusyTarget(null);
    }
  }

  const activeCount = useMemo(() => pairs.filter(p => p.enabled).length, [pairs]);
  const syncingCount = useMemo(() => pairs.filter(p => p.status === 'syncing').length, [pairs]);
  const errorCount = useMemo(() => pairs.filter(p => p.status === 'error').length, [pairs]);
  const pausedCount = useMemo(() => pairs.filter(p => !p.enabled).length, [pairs]);

  useEffect(() => {
    onSummaryChange?.({ total: pairs.length, active: activeCount });
  }, [pairs.length, activeCount, onSummaryChange]);

  const sorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = pairs.filter(p => {
      if (statusFilter === 'syncing' && p.status !== 'syncing') return false;
      if (statusFilter === 'errors' && p.status !== 'error') return false;
      if (statusFilter === 'paused' && p.enabled) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.sourcePath.toLowerCase().includes(q) ||
        p.destPath.toLowerCase().includes(q) ||
        getDirectionLabel(p).toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name);
      else if (sortKey === 'direction') cmp = getDirectionLabel(a).localeCompare(getDirectionLabel(b));
      else if (sortKey === 'mode') cmp = a.mode.localeCompare(b.mode);
      else if (sortKey === 'lastSync') {
        const ta = a.lastSync ? new Date(a.lastSync).getTime() : 0;
        const tb = b.lastSync ? new Date(b.lastSync).getTime() : 0;
        cmp = ta - tb;
      }
      return sortDir === 'asc' ? cmp : -cmp;
    });
  }, [pairs, statusFilter, query, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir(key === 'lastSync' ? 'desc' : 'asc');
    }
  };

  const SortIcon = ({ col }: { col: SortKey }) => {
    if (sortKey !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const handleRowSelect = (pair: DirectorySyncPair) => {
    if (typeof window !== 'undefined' && window.innerWidth <= 768) {
      setMobileMoreOpen(false);
      setMobilePair(pair);
      void fetchEvents(pair.id);
      return;
    }
    if (expanded === pair.id) {
      setExpanded(null);
    } else {
      setExpanded(pair.id);
      void fetchEvents(pair.id);
    }
  };

  const statusPills: { value: StatusFilter; label: string; count: number; danger?: boolean }[] = [
    { value: 'all', label: 'All', count: pairs.length },
    { value: 'syncing', label: 'Syncing', count: syncingCount },
    { value: 'errors', label: 'Errors', count: errorCount, danger: errorCount > 0 },
    { value: 'paused', label: 'Paused', count: pausedCount },
  ];

  if (loading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading directory sync pairs">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 240, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-proc-scroll">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 56, borderRadius: 10, marginBottom: 6 }} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mg-panel ops-svc-shell">
      {/* Services-pattern toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <label className="ops-svc-search">
            <Search size={14} strokeWidth={1.5} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search pairs"
              aria-label="Search pairs"
            />
          </label>
          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
            onClick={() => void refresh()}
            aria-label="Refresh sync pairs"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-mobile"
            onClick={openCreateModal}
            aria-label="New pair"
            title="New pair"
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>New</span>
          </button>
        </div>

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
                <span className={`ops-filter-pill__count${sp.danger ? ' ops-ds-count--danger' : ''}`}>
                  {sp.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-iconbtn"
            onClick={() => void refresh()}
            aria-label="Refresh sync pairs"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-btn"
            onClick={openCreateModal}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>New pair</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="ops-empty-line" role="alert" style={{ padding: '8px 18px' }}>
          <FolderSync size={14} className="ops-empty-line__icon" />
          <span>{error}</span>
        </div>
      )}

      {/* Body */}
      {pairs.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <FolderSync size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">No sync pairs yet</h2>
          <p className="ops-wd-empty__desc">
            Keep folders synchronised between WSL, Windows, and project directories.
          </p>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-wd-empty__btn"
            onClick={openCreateModal}
          >
            New pair
          </button>
        </div>
      ) : sorted.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <FolderSync size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">No sync pairs match this filter</h2>
          <p className="ops-wd-empty__desc">
            Try clearing your search or switching back to All pairs.
          </p>
          <button
            type="button"
            className="ops-btn ops-wd-empty__btn"
            onClick={() => { setQuery(''); setStatusFilter('all'); }}
          >
            Clear filters
          </button>
        </div>
      ) : (
        <div className="ops-ds-wrap">
          <div className="ops-ds-hdr" role="row">
            <button type="button" className={`ops-proc-col-btn${sortKey === 'name' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleSort('name')}>
              Pair <SortIcon col="name" />
            </button>
            <button type="button" className={`ops-proc-col-btn${sortKey === 'direction' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleSort('direction')}>
              Direction <SortIcon col="direction" />
            </button>
            <button type="button" className={`ops-proc-col-btn${sortKey === 'mode' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleSort('mode')}>
              Mode <SortIcon col="mode" />
            </button>
            <button type="button" className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'lastSync' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleSort('lastSync')}>
              Last sync <SortIcon col="lastSync" />
            </button>
            <span aria-hidden="true" />
          </div>

          <div className="ops-proc-scroll">
            {sorted.map(pair => {
              const dirLabel = getDirectionLabel(pair);
              const modeLabel = pair.mode === 'watch' ? 'Watch' : `Every ${pair.intervalMinutes}m`;
              const shortPathLine = `${shortenPathMiddle(pair.sourcePath, 26)} → ${shortenPathMiddle(pair.destPath, 26)}`;
              const fullPathTooltip = `${pair.sourcePath} → ${pair.destPath}`;
              const lastSyncRel = formatRelative(pair.lastSync);
              const lastSyncFull = formatFullUK(pair.lastSync);
              const isSyncing = pair.status === 'syncing';
              const menuOpen = menuOpenId === pair.id;
              const isExpanded = expanded === pair.id;

              return (
                <React.Fragment key={pair.id}>
                  {/* Desktop 56px row */}
                  <div
                    role="button"
                    tabIndex={0}
                    className={`mg-row ops-ds-row${!pair.enabled ? ' ops-sched-row--paused' : ''}${menuOpen ? ' ops-sched-row--menu-open' : ''}`}
                    onClick={() => handleRowSelect(pair)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleRowSelect(pair);
                      }
                    }}
                  >
                    <div className="ops-sched-name-cell">
                      {isSyncing ? (
                        <Loader2 size={13} className="sjs-spin" style={{ color: 'var(--accent)', flex: 'none' }} aria-label="Syncing" />
                      ) : (
                        <span
                          className={getPairDotClass(pair)}
                          title={getPairStatusText(pair)}
                          aria-label={getPairStatusText(pair)}
                        />
                      )}
                      <div className="ops-sched-name-stack">
                        <div className="ops-ds-name-line">
                          <span className="ops-sched-name" title={pair.name}>{pair.name}</span>
                          {pair.status === 'syncing' && <span className="ops-pill ops-ai-status-pill">Syncing</span>}
                          {pair.status === 'error' && <span className="ops-pill ops-pill--danger ops-ai-status-pill">Error</span>}
                        </div>
                        <span className="ops-sched-desc" title={fullPathTooltip}>
                          {shortPathLine}
                        </span>
                      </div>
                    </div>

                    <div>
                      <span className="ops-ds-tag">{dirLabel}</span>
                    </div>

                    <div>
                      <span className="ops-ds-tag">{modeLabel}</span>
                    </div>

                    <span className="ops-proc-num" title={lastSyncFull}>
                      {lastSyncRel}
                    </span>

                    <div className="ops-sched-acts" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className="mg-act"
                        disabled={!pair.enabled || busyTarget === `run-${pair.id}`}
                        onClick={() => void runNow(pair.id)}
                        title="Run now"
                        aria-label={`Run ${pair.name} now`}
                      >
                        <Play size={13} strokeWidth={1.6} />
                      </button>
                      <button
                        type="button"
                        className="mg-act"
                        disabled={busyTarget === `dry-${pair.id}`}
                        onClick={() => void dryRun(pair.id)}
                        title="Preview"
                        aria-label={`Preview ${pair.name}`}
                      >
                        <Eye size={13} strokeWidth={1.6} />
                      </button>
                      <div className="ops-sd__more" ref={menuOpen ? rowMenuRef : undefined}>
                        <button
                          type="button"
                          className="mg-act"
                          onClick={() => setMenuOpenId(menuOpen ? null : pair.id)}
                          title="More actions"
                          aria-label={`More actions for ${pair.name}`}
                          aria-expanded={menuOpen}
                        >
                          <MoreHorizontal size={14} strokeWidth={1.6} />
                        </button>
                        {menuOpen && (
                          <div className="mg-menu ops-sd__menu" role="menu">
                            <button type="button" className="ops-menu__item" role="menuitem" onClick={() => openEditModal(pair)}>
                              <Pencil size={13} strokeWidth={1.5} />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              className="ops-menu__item"
                              role="menuitem"
                              disabled={busyTarget === pair.id}
                              onClick={() => void togglePair(pair.id, !pair.enabled)}
                            >
                              {pair.enabled ? <Pause size={13} strokeWidth={1.5} /> : <Play size={13} strokeWidth={1.5} />}
                              <span>{pair.enabled ? 'Pause' : 'Resume'}</span>
                            </button>
                            <button
                              type="button"
                              className="ops-menu__item ops-menu__item--danger"
                              role="menuitem"
                              onClick={() => { setMenuOpenId(null); setShowDelete(pair.id); }}
                            >
                              <Trash2 size={13} strokeWidth={1.5} />
                              <span>Delete</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Desktop inline detail disclosure */}
                  {isExpanded && (
                    <div className="ops-ds-detail">
                      <div className="ops-ds-detail__grid">
                        <div>
                          <div className="ops-ds-detail__k">Source</div>
                          <div className="ops-ds-detail__v">{pair.sourcePath}</div>
                        </div>
                        <div>
                          <div className="ops-ds-detail__k">Destination</div>
                          <div className="ops-ds-detail__v">{pair.destPath}</div>
                        </div>
                        <div>
                          <div className="ops-ds-detail__k">Files copied</div>
                          <div className="ops-ds-detail__v">{(pair.stats?.filesCopied ?? 0).toLocaleString()}</div>
                        </div>
                        <div>
                          <div className="ops-ds-detail__k">Transferred / Duration</div>
                          <div className="ops-ds-detail__v">
                            {formatBytes(pair.stats?.bytesTransferred ?? 0)} · {formatDuration(pair.stats?.durationMs ?? 0)}
                          </div>
                        </div>
                        {pair.exclusions.length > 0 && (
                          <div style={{ gridColumn: 'span 2' }}>
                            <div className="ops-ds-detail__k">Exclusions</div>
                            <div className="ops-ds-detail__v">{pair.exclusions.join(', ')}</div>
                          </div>
                        )}
                        {pair.lastError && (
                          <div style={{ gridColumn: 'span 2' }}>
                            <div className="ops-ds-detail__k">Last error</div>
                            <div className="ops-ds-detail__v" style={{ color: 'var(--danger)' }}>{pair.lastError}</div>
                          </div>
                        )}
                      </div>
                      {(events[pair.id] ?? []).length > 0 && (
                        <div className="ops-ds-detail__events">
                          {(events[pair.id] ?? []).slice(-5).reverse().map((ev, i) => (
                            <div key={i} className="ops-ds-detail__ev">
                              <span>{formatRelative(ev.timestamp)}</span>
                              <span>{ev.type}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Mobile 2-line 64px row (no icon buttons in row) */}
                  <button
                    type="button"
                    className={`ops-ds-mobile-row${!pair.enabled ? ' ops-sched-mobile-row--paused' : ''}`}
                    onClick={() => handleRowSelect(pair)}
                  >
                    <div className="ops-proc-mobile-row__top">
                      {isSyncing ? (
                        <Loader2 size={13} className="sjs-spin" style={{ color: 'var(--accent)', flex: 'none' }} aria-hidden="true" />
                      ) : (
                        <span className={getPairDotClass(pair)} aria-hidden="true" />
                      )}
                      <span className="ops-proc-mobile-row__name">{pair.name}</span>
                      {pair.status === 'syncing' && <span className="ops-pill ops-ai-status-pill">Syncing</span>}
                      {pair.status === 'error' && <span className="ops-pill ops-pill--danger ops-ai-status-pill">Error</span>}
                    </div>
                    <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                      {shortenPathMiddle(pair.sourcePath, 18)} → {shortenPathMiddle(pair.destPath, 18)} · {lastSyncRel}
                    </div>
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        </div>
      )}

      {/* Mobile full-screen detail sheet with sticky action bar */}
      {mobilePair && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={mobilePair.name}>
          <div className="ops-sd">
            <div className="ops-sched-sheet-hdr">
              <button
                type="button"
                className="mg-iconbtn ops-sched-sheet-back"
                onClick={() => { setMobileMoreOpen(false); setMobilePair(null); }}
                aria-label="Back to directory sync"
              >
                <ArrowLeft size={16} strokeWidth={1.6} />
              </button>
              <div className="ops-sched-sheet-titles">
                <div className="ops-sched-sheet-title-row">
                  <span className={getPairDotClass(mobilePair)} aria-hidden="true" />
                  <h2 className="ops-sched-sheet-name">{mobilePair.name}</h2>
                </div>
                <span className="ops-sched-sheet-sub">
                  {getPairStatusText(mobilePair)} · {getDirectionLabel(mobilePair)}
                </span>
              </div>
            </div>

            <div className="ops-sd__body">
              <div className="ops-sd__metrics ops-sched-sheet-metrics">
                <div className="ops-tile">
                  <div className="ops-tile__label">Mode</div>
                  <div className="ops-tile__value">
                    {mobilePair.mode === 'watch' ? 'Watch' : `Every ${mobilePair.intervalMinutes}m`}
                  </div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Last sync</div>
                  <div className="ops-tile__value">{formatRelative(mobilePair.lastSync)}</div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Files copied</div>
                  <div className="ops-tile__value">{(mobilePair.stats?.filesCopied ?? 0).toLocaleString()}</div>
                </div>
                <div className="ops-tile">
                  <div className="ops-tile__label">Transferred</div>
                  <div className="ops-tile__value">{formatBytes(mobilePair.stats?.bytesTransferred ?? 0)}</div>
                </div>
              </div>

              <div className="ops-sched-sheet-card">
                <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                  <span className="ops-sched-sheet-k">Source path</span>
                  <span className="ops-sched-sheet-v" style={{ textAlign: 'left', wordBreak: 'break-all' }}>
                    {mobilePair.sourcePath}
                  </span>
                </div>
                <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                  <span className="ops-sched-sheet-k">Destination path</span>
                  <span className="ops-sched-sheet-v" style={{ textAlign: 'left', wordBreak: 'break-all' }}>
                    {mobilePair.destPath}
                  </span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Exact last sync</span>
                  <span className="ops-sched-sheet-v">{formatFullUK(mobilePair.lastSync)}</span>
                </div>
                {mobilePair.exclusions.length > 0 && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Exclusions</span>
                    <span className="ops-sched-sheet-v" style={{ textAlign: 'left', fontWeight: 400, color: 'var(--muted)' }}>
                      {mobilePair.exclusions.join(', ')}
                    </span>
                  </div>
                )}
                {mobilePair.lastError && (
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Last error</span>
                    <span className="ops-sched-sheet-v" style={{ textAlign: 'left', color: 'var(--danger)' }}>
                      {mobilePair.lastError}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="ops-sd__mobile-bar">
              <button
                type="button"
                className="ops-btn ops-btn--primary"
                disabled={!mobilePair.enabled || busyTarget === `run-${mobilePair.id}`}
                onClick={() => void runNow(mobilePair.id)}
              >
                <Play size={14} strokeWidth={1.6} />
                <span>Run now</span>
              </button>
              <button
                type="button"
                className="ops-btn"
                disabled={busyTarget === `dry-${mobilePair.id}`}
                onClick={() => void dryRun(mobilePair.id)}
              >
                <Eye size={14} strokeWidth={1.6} />
                <span>Preview</span>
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
                    <button type="button" className="ops-menu__item" role="menuitem" onClick={() => openEditModal(mobilePair)}>
                      <Pencil size={13} strokeWidth={1.5} />
                      <span>Edit</span>
                    </button>
                    <button
                      type="button"
                      className="ops-menu__item"
                      role="menuitem"
                      onClick={() => void togglePair(mobilePair.id, !mobilePair.enabled)}
                    >
                      {mobilePair.enabled ? <Pause size={13} strokeWidth={1.5} /> : <Play size={13} strokeWidth={1.5} />}
                      <span>{mobilePair.enabled ? 'Pause' : 'Resume'}</span>
                    </button>
                    <button
                      type="button"
                      className="ops-menu__item ops-menu__item--danger"
                      role="menuitem"
                      onClick={() => { setMobileMoreOpen(false); setShowDelete(mobilePair.id); }}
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

      {/* Create / Edit Pair Modal */}
      {showCreate && (
        <div className="systems-modal-overlay" onClick={() => { if (!fBusy) setShowCreate(false); }}>
          <div className="systems-modal" onClick={e => e.stopPropagation()}>
            <div className="systems-modal__header">
              <h3>{editPair ? `Edit ${editPair.name}` : 'New Sync Pair'}</h3>
              <button type="button" className="systems-modal__close" onClick={() => setShowCreate(false)} disabled={fBusy}>✕</button>
            </div>
            <form className="systems-modal__form" onSubmit={handleFormSubmit}>
              <label className="systems-modal__label">
                Name
                <input className="glass-input" value={fName} onChange={e => setFName(e.target.value)} placeholder="e.g. Project backups" />
              </label>
              <label className="systems-modal__label">
                Source path
                <input className="glass-input" value={fSource} onChange={e => setFSource(e.target.value)} placeholder="/home/you/… or C:\Users\…" spellCheck={false} />
              </label>
              <label className="systems-modal__label">
                Destination path
                <input className="glass-input" value={fDest} onChange={e => setFDest(e.target.value)} placeholder="/mnt/c/Users/… or /home/you/…" spellCheck={false} />
              </label>
              <div className="systems-modal__row">
                <label className="systems-modal__label">
                  Mode
                  <select className="glass-input" value={fMode} onChange={e => setFMode(e.target.value as 'watch' | 'periodic')}>
                    <option value="watch">Watch (real-time)</option>
                    <option value="periodic">Periodic</option>
                  </select>
                </label>
                {fMode === 'periodic' && (
                  <label className="systems-modal__label">
                    Interval (minutes)
                    <input className="glass-input" type="number" min={1} max={1440} value={fInterval} onChange={e => setFInterval(Number(e.target.value) || 5)} />
                  </label>
                )}
              </div>
              <label className="systems-modal__label">
                Exclusion patterns (comma-separated)
                <input className="glass-input" value={fExcl} onChange={e => setFExcl(e.target.value)} placeholder="*.tmp, node_modules/**" />
              </label>
              {fError && <p className="systems-modal__error">{fError}</p>}
              <div className="systems-modal__footer">
                <button type="button" className="glass-button secondary" onClick={() => setShowCreate(false)} disabled={fBusy}>Cancel</button>
                <button type="submit" className="glass-button primary" disabled={fBusy}>
                  {fBusy ? 'Saving…' : editPair ? 'Save changes' : 'Create pair'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Confirm Modal */}
      {showDelete && (
        <div className="systems-modal-overlay" onClick={() => setShowDelete(null)}>
          <div className="systems-modal" onClick={e => e.stopPropagation()}>
            <div className="systems-modal__header">
              <h3>Delete sync pair?</h3>
              <button type="button" className="systems-modal__close" onClick={() => setShowDelete(null)}>✕</button>
            </div>
            <div className="systems-modal__form">
              <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
                This will permanently delete <strong style={{ color: 'var(--text)' }}>{pairs.find(p => p.id === showDelete)?.name ?? showDelete}</strong>.
                No files will be deleted — only the sync configuration is removed.
              </p>
              <div className="systems-modal__footer">
                <button type="button" className="glass-button secondary" onClick={() => setShowDelete(null)} disabled={busyTarget === `delete-${showDelete}`}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="ops-btn ops-ds-delete-btn"
                  onClick={() => void handleDelete(showDelete)}
                  disabled={busyTarget === `delete-${showDelete}`}
                >
                  {busyTarget === `delete-${showDelete}` ? 'Deleting…' : 'Delete'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
