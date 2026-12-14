'use client';

import React, { useEffect, useState, useCallback, useMemo } from 'react';
import {
  Shield, RefreshCw, RotateCcw, Info, ArrowLeft, ArrowUp, ArrowDown, Clock,
} from 'lucide-react';

// ─── Types ────────────────────────────────────────────────────────────────────

interface MemoryEvent {
  id: string;
  timestamp: string;
  type: 'earlyoom_kill' | 'ollama_idle_unload';
  severity: 'critical' | 'warning' | 'info';
  killedPid?: string;
  killedProcess?: string;
  memAvailPercent?: string;
  swapFreePercent?: string;
  model?: string;
  message: string;
}

interface MemoryInfo {
  totalMB: number;
  availableMB: number;
  freeMB: number;
  swapTotalMB: number;
  swapFreeMB: number;
}

interface ProcInfo {
  pid: number;
  comm: string;
  cmdline: string;
  rssKb: number;
  oomScoreAdj: number | null;
  oomScore: number | null;
  uid: string | null;
  pm2Name: string | null;
}

interface LiveState {
  generatedAt: string;
  memory: { totalMB: number; availableMB: number; usedMB: number; swapTotalMB: number; swapFreeMB: number };
  topProcesses: ProcInfo[];
  embeddingServer: {
    pid: number | null;
    rssKb: number | null;
    rssMb: number | null;
    ceilingMb: number;
    pctOfCeiling: number | null;
    uptimeSeconds: number | null;
    healthy: boolean;
  };
  defenseStatus: {
    embeddingCeiling: { active: boolean; detail: string };
    earlyoom: { active: boolean; args: string | null };
    oomScoreManager: { active: boolean; lastTickAgo: number | null; agentsTagged: number | null };
  };
}

interface MemoryProtectionSectionProps {
  onSummaryChange?: (summary: { ramPct: number; swapPct: number | null }) => void;
}

type ProcSortKey = 'name' | 'rss' | 'band' | 'score';
type EventSortKey = 'timestamp' | 'severity' | 'process' | 'mem';

const RESTART_DENYLIST = new Set(['devflow', 'next-server', 'qdrant', 'postgrest', 'ollama']);
const INITIAL_EVENTS = 10;

// ─── Helpers ──────────────────────────────────────────────────────────────────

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
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

function formatMB(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatKB(kb: number): string {
  return formatMB(kb / 1024);
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '-';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function shortName(p: ProcInfo): string {
  const m = p.cmdline.match(/--name\s+(\S+)/);
  if (m) return `${p.comm} (${m[1]})`;
  if (p.comm.startsWith('next-server')) return p.comm;
  return p.comm || '(unnamed)';
}

function getProtectionBand(adj: number | null): { label: string; dotClass: string; rank: number } {
  if (adj === null) return { label: 'Default', dotClass: 'ops-drops-dot--idle', rank: 1 };
  if (adj <= -200) return { label: 'Protected', dotClass: 'ops-svc-dot--online', rank: 0 };
  if (adj <= 0) return { label: 'Default', dotClass: 'ops-drops-dot--idle', rank: 1 };
  if (adj <= 300) return { label: 'Idle agent', dotClass: 'ops-wd-dot--warn', rank: 2 };
  return { label: 'Stale', dotClass: 'ops-svc-dot--errored', rank: 3 };
}

function formatAdjRaw(adj: number | null): string {
  if (adj === null) return 'oom_score_adj: unknown';
  return `oom_score_adj: ${adj >= 0 ? `+${adj}` : adj}`;
}

function thresholdTone(pct: number): 'normal' | 'warn' | 'danger' {
  if (pct >= 95) return 'danger';
  if (pct >= 80) return 'warn';
  return 'normal';
}

function formatMemPct(val?: string): string {
  if (!val) return '';
  const cleaned = val.trim().toLowerCase();
  if (!cleaned || cleaned === 'unknown' || cleaned === 'n/a') return '';
  return cleaned.endsWith('%') ? val.trim() : `${val.trim()}%`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function MemoryProtectionSection({ onSummaryChange }: MemoryProtectionSectionProps) {
  const [events, setEvents] = useState<MemoryEvent[]>([]);
  const [memoryInfo, setMemoryInfo] = useState<MemoryInfo | null>(null);
  const [liveState, setLiveState] = useState<LiveState | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const [procSortKey, setProcSortKey] = useState<ProcSortKey>('rss');
  const [procSortDir, setProcSortDir] = useState<'asc' | 'desc'>('desc');
  const [evtSortKey, setEvtSortKey] = useState<EventSortKey>('timestamp');
  const [evtSortDir, setEvtSortDir] = useState<'asc' | 'desc'>('desc');
  const [showAllEvents, setShowAllEvents] = useState(false);
  const [mobileProc, setMobileProc] = useState<ProcInfo | null>(null);
  const [mobileEvt, setMobileEvt] = useState<MemoryEvent | null>(null);

  const fetchEvents = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/events');
      const data = await res.json();
      setEvents(data.events || []);
      setMemoryInfo(data.memoryInfo || null);
    } catch {
      // silently fail
    } finally {
      setIsLoading(false);
    }
  }, []);

  const fetchLive = useCallback(async () => {
    try {
      const res = await fetch('/api/memory/live-state');
      if (res.ok) {
        const data = (await res.json()) as LiveState;
        setLiveState(data);
      }
    } catch {
      // optional endpoint
    }
  }, []);

  const refreshAll = useCallback(() => {
    void fetchEvents();
    void fetchLive();
  }, [fetchEvents, fetchLive]);

  useEffect(() => {
    refreshAll();
    const id = setInterval(refreshAll, 30_000);
    return () => clearInterval(id);
  }, [refreshAll]);

  const restartProcess = useCallback(async (p: ProcInfo) => {
    if (!p.pm2Name) return;
    if (RESTART_DENYLIST.has(p.pm2Name)) {
      alert(`${p.pm2Name} is in the critical service list — restart it from the Services panel.`);
      return;
    }
    const ok = confirm(
      `Restart "${p.pm2Name}" (PID ${p.pid}, RSS ${formatKB(p.rssKb)}) via PM2?\n\nThis will briefly take the process offline.`
    );
    if (!ok) return;
    try {
      const res = await fetch('/api/pm2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restart', target: p.pm2Name }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) {
        alert(`Restart failed: ${body?.error ?? res.statusText}`);
      } else {
        setTimeout(() => { void fetchLive(); }, 1500);
      }
    } catch (err) {
      alert(`Restart failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [fetchLive]);

  const restartEmbedding = useCallback(async () => {
    const ok = confirm('Restart the embedding server (rag-qdrant-memory)?\n\nWill take ~10s while models reload. RAG queries will fail during that window.');
    if (!ok) return;
    try {
      const res = await fetch('/api/pm2', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'restart', target: 'rag-qdrant-memory' }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) {
        alert(`Restart failed: ${body?.error ?? res.statusText}`);
      } else {
        setTimeout(() => { void fetchLive(); }, 2500);
      }
    } catch (err) {
      alert(`Restart failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [fetchLive]);

  const memUsedPct = memoryInfo
    ? Math.round(((memoryInfo.totalMB - memoryInfo.availableMB) / memoryInfo.totalMB) * 100)
    : null;

  const swapUsedPct = memoryInfo && memoryInfo.swapTotalMB > 0
    ? Math.round(((memoryInfo.swapTotalMB - memoryInfo.swapFreeMB) / memoryInfo.swapTotalMB) * 100)
    : null;

  useEffect(() => {
    if (memUsedPct !== null) {
      onSummaryChange?.({ ramPct: memUsedPct, swapPct: swapUsedPct });
    }
  }, [memUsedPct, swapUsedPct, onSummaryChange]);

  const oomKills = useMemo(() => events.filter(e => e.type === 'earlyoom_kill').length, [events]);
  const recentKills24h = useMemo(() => {
    const cutoff = Date.now() - 86_400_000;
    return events.filter(e => e.type === 'earlyoom_kill' && new Date(e.timestamp).getTime() >= cutoff).length;
  }, [events]);

  const sortedProcs = useMemo(() => {
    const list = liveState?.topProcesses ?? [];
    return [...list].sort((a, b) => {
      let cmp = 0;
      if (procSortKey === 'name') cmp = shortName(a).localeCompare(shortName(b));
      else if (procSortKey === 'rss') cmp = a.rssKb - b.rssKb;
      else if (procSortKey === 'band') cmp = getProtectionBand(a.oomScoreAdj).rank - getProtectionBand(b.oomScoreAdj).rank;
      else if (procSortKey === 'score') cmp = (a.oomScore ?? 0) - (b.oomScore ?? 0);
      return procSortDir === 'asc' ? cmp : -cmp;
    });
  }, [liveState?.topProcesses, procSortKey, procSortDir]);

  const maxRssKb = useMemo(
    () => Math.max(...(liveState?.topProcesses ?? []).map(p => p.rssKb), 1),
    [liveState?.topProcesses]
  );

  const sortedEvents = useMemo(() => {
    const sevRank = (s: MemoryEvent['severity']) => (s === 'critical' ? 0 : s === 'warning' ? 1 : 2);
    return [...events].sort((a, b) => {
      let cmp = 0;
      if (evtSortKey === 'timestamp') cmp = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
      else if (evtSortKey === 'severity') cmp = sevRank(a.severity) - sevRank(b.severity);
      else if (evtSortKey === 'process') cmp = (a.killedProcess || a.model || '').localeCompare(b.killedProcess || b.model || '');
      else if (evtSortKey === 'mem') cmp = (parseFloat(a.memAvailPercent || '999') || 999) - (parseFloat(b.memAvailPercent || '999') || 999);
      return evtSortDir === 'asc' ? cmp : -cmp;
    });
  }, [events, evtSortKey, evtSortDir]);

  const visibleEvents = showAllEvents ? sortedEvents : sortedEvents.slice(0, INITIAL_EVENTS);

  const toggleProcSort = (key: ProcSortKey) => {
    if (procSortKey === key) setProcSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setProcSortKey(key);
      setProcSortDir(key === 'name' || key === 'band' ? 'asc' : 'desc');
    }
  };

  const toggleEvtSort = (key: EventSortKey) => {
    if (evtSortKey === key) setEvtSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setEvtSortKey(key);
      setEvtSortDir(key === 'timestamp' ? 'desc' : 'asc');
    }
  };

  const ProcSortIcon = ({ col }: { col: ProcSortKey }) => {
    if (procSortKey !== col) return null;
    return procSortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const EvtSortIcon = ({ col }: { col: EventSortKey }) => {
    if (evtSortKey !== col) return null;
    return evtSortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  if (isLoading) {
    return (
      <div className="mg-panel ops-mem-shell" aria-busy="true" aria-label="Loading memory data">
        <div className="ops-mem-tiles">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 92, borderRadius: 12 }} />
          ))}
        </div>
        <div className="ops-mem-skeleton__card" style={{ height: 180, borderRadius: 12, marginTop: 16 }} />
        <div className="ops-mem-skeleton__card" style={{ height: 260, borderRadius: 12, marginTop: 16 }} />
      </div>
    );
  }

  const ramTone = memUsedPct !== null ? thresholdTone(memUsedPct) : 'normal';
  const swapTone = swapUsedPct !== null ? thresholdTone(swapUsedPct) : 'normal';
  const emb = liveState?.embeddingServer;
  const embPct = emb?.pctOfCeiling ?? 0;

  return (
    <div className="mg-panel ops-mem-shell">
      <div className="ops-mem-scroll">
        {/* Top bar inside frame: four soft glass tiles + Refresh icon */}
        <div className="ops-mem-top-row">
          <div className="ops-mem-sec-hdr__left">
            <h2 className="ops-mem-sec-title">Memory overview</h2>
          </div>
          <button
            type="button"
            className="mg-iconbtn"
            onClick={refreshAll}
            aria-label="Refresh memory data"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
        </div>

        {memoryInfo && (
          <div className="ops-mem-tiles">
            <div className={`ops-tile ops-mem-tile ops-mem-tile--${ramTone}`}>
              <div className="ops-tile__label">RAM used</div>
              <div className="ops-mem-tile__val">{memUsedPct}%</div>
              <div className="ops-mem-tile__sub">
                {formatMB(memoryInfo.totalMB - memoryInfo.availableMB)} / {formatMB(memoryInfo.totalMB)}
              </div>
              <div className="ops-mem-tile__bar">
                <i style={{ width: `${Math.min(100, memUsedPct ?? 0)}%` }} />
              </div>
            </div>

            <div className="ops-tile ops-mem-tile">
              <div className="ops-tile__label">RAM available</div>
              <div className="ops-mem-tile__val">{formatMB(memoryInfo.availableMB)}</div>
              <div className="ops-mem-tile__sub">available now</div>
            </div>

            <div className={`ops-tile ops-mem-tile ops-mem-tile--${swapTone}`}>
              <div className="ops-tile__label">Swap used</div>
              <div className="ops-mem-tile__val">{swapUsedPct !== null ? `${swapUsedPct}%` : '0%'}</div>
              <div className="ops-mem-tile__sub">
                {memoryInfo.swapTotalMB > 0
                  ? `${formatMB(memoryInfo.swapTotalMB - memoryInfo.swapFreeMB)} / ${formatMB(memoryInfo.swapTotalMB)}`
                  : 'no swap configured'}
              </div>
              {memoryInfo.swapTotalMB > 0 && (
                <div className="ops-mem-tile__bar">
                  <i style={{ width: `${Math.min(100, swapUsedPct ?? 0)}%` }} />
                </div>
              )}
            </div>

            <div className={`ops-tile ops-mem-tile${recentKills24h > 0 ? ' ops-mem-tile--danger' : ''}`}>
              <div className="ops-tile__label">OOM kills</div>
              <div className="ops-mem-tile__val">{oomKills}</div>
              <div className="ops-mem-tile__sub">
                {recentKills24h > 0 ? `${recentKills24h} in last 24h` : 'earlyoom kills'}
              </div>
            </div>
          </div>
        )}

        {/* Protection — one compact list card */}
        {liveState && (
          <section className="ops-mem-section">
            <div className="ops-mem-sec-hdr">
              <div className="ops-mem-sec-hdr__left">
                <h2 className="ops-mem-sec-title">Protection</h2>
              </div>
            </div>

            <div className="ops-mem-prot-card">
              {/* Row 1: Embedding ceiling + integrated Embedding Server sub-row */}
              <div className="ops-mem-prot-group">
                <div className="ops-mem-prot-row">
                  <span
                    className={`ops-svc-dot ${liveState.defenseStatus.embeddingCeiling.active ? 'ops-svc-dot--online' : 'ops-svc-dot--errored'}`}
                    aria-hidden="true"
                  />
                  <span className="ops-mem-prot-name">Embedding ceiling</span>
                  <span className="ops-mem-prot-detail" title={liveState.defenseStatus.embeddingCeiling.detail}>
                    {liveState.defenseStatus.embeddingCeiling.detail}
                  </span>
                  <span className={`ops-mem-prot-state${liveState.defenseStatus.embeddingCeiling.active ? '' : ' ops-mem-prot-state--danger'}`}>
                    {liveState.defenseStatus.embeddingCeiling.active ? 'Running' : 'Not running'}
                  </span>
                </div>

                {emb && (
                  <div className="ops-mem-emb-sub">
                    <div className="ops-mem-emb-sub__info">
                      <span className="ops-mem-emb-sub__name">Embedding Server</span>
                      <span className="ops-mem-emb-sub__meta">
                        {emb.rssMb !== null ? `${emb.rssMb} MB` : '-'} / {emb.ceilingMb} MB
                      </span>
                      {embPct >= 1 && (
                        <div className="ops-mem-emb-sub__bar" title={`${embPct}% of ceiling`}>
                          <i style={{ width: `${Math.min(100, embPct)}%` }} />
                        </div>
                      )}
                      <span className="ops-mem-emb-sub__meta">
                        uptime {formatDuration(emb.uptimeSeconds)}
                        {emb.pid !== null ? ` · pid ${emb.pid}` : ''}
                      </span>
                    </div>
                    <div className="ops-mem-emb-sub__acts">
                      <span
                        className="ops-mem-info-icon"
                        title="Wrapper polls every 30s. Force-restart triggers above 4 GB ceiling to prevent memory leaks."
                        aria-label="Wrapper details"
                      >
                        <Info size={13} strokeWidth={1.6} />
                      </span>
                      <button
                        type="button"
                        className="mg-act"
                        disabled={emb.pid === null}
                        onClick={() => void restartEmbedding()}
                        title={emb.pid === null ? 'Wrapper not running' : 'Restart'}
                        aria-label="Restart Embedding Server"
                      >
                        <RotateCcw size={13} strokeWidth={1.6} />
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Row 2: earlyoom */}
              <div className="ops-mem-prot-row">
                <span
                  className={`ops-svc-dot ${liveState.defenseStatus.earlyoom.active ? 'ops-svc-dot--online' : 'ops-svc-dot--errored'}`}
                  aria-hidden="true"
                />
                <span className="ops-mem-prot-name">earlyoom</span>
                <span className="ops-mem-prot-detail">
                  {liveState.defenseStatus.earlyoom.args
                    ? liveState.defenseStatus.earlyoom.args.replace(/^\S*earlyoom\s+/, '')
                    : 'Process killer inactive'}
                </span>
                <span className={`ops-mem-prot-state${liveState.defenseStatus.earlyoom.active ? '' : ' ops-mem-prot-state--danger'}`}>
                  {liveState.defenseStatus.earlyoom.active ? 'Running' : 'Not running'}
                </span>
              </div>

              {/* Row 3: oom-score-manager */}
              <div className="ops-mem-prot-row">
                <span
                  className={`ops-svc-dot ${liveState.defenseStatus.oomScoreManager.active ? 'ops-svc-dot--online' : 'ops-wd-dot--warn'}`}
                  aria-hidden="true"
                />
                <span className="ops-mem-prot-name">oom-score-manager</span>
                <span className="ops-mem-prot-detail">
                  {liveState.defenseStatus.oomScoreManager.active
                    ? `${liveState.defenseStatus.oomScoreManager.agentsTagged ?? '?'} agents tagged · last tick ${formatDuration(liveState.defenseStatus.oomScoreManager.lastTickAgo)} ago`
                    : 'Waiting for next score tick'}
                </span>
                <span className={`ops-mem-prot-state${liveState.defenseStatus.oomScoreManager.active ? '' : ' ops-mem-prot-state--warn'}`}>
                  {liveState.defenseStatus.oomScoreManager.active ? 'Running' : 'No recent ticks'}
                </span>
              </div>
            </div>
          </section>
        )}

        {/* Top memory consumers */}
        {liveState && (
          <section className="ops-mem-section">
            <div className="ops-mem-sec-hdr">
              <div className="ops-mem-sec-hdr__left">
                <span className="ops-svc-dot ops-svc-dot--online" aria-hidden="true" />
                <h2 className="ops-mem-sec-title">Top memory consumers</h2>
                <span className="ops-mem-sec-sub">Sorted by memory use</span>
              </div>
              <div className="ops-mem-legend" aria-label="Protection band legend">
                <span><i className="ops-svc-dot ops-svc-dot--online" /> Protected</span>
                <span><i className="ops-svc-dot ops-wd-dot--warn" /> Idle agent</span>
                <span><i className="ops-svc-dot ops-svc-dot--errored" /> Stale</span>
              </div>
            </div>

            {sortedProcs.length === 0 ? (
              <div className="ops-wd-empty ops-mem-empty-sm">
                <div className="ops-wd-empty__icon" aria-hidden="true">
                  <Shield size={22} strokeWidth={1.6} />
                </div>
                <h3 className="ops-wd-empty__title">No process data</h3>
                <p className="ops-wd-empty__desc">Live memory consumer readings are not available right now.</p>
              </div>
            ) : (
              <div className="ops-mem-table-card">
                <div className="ops-mem-proc-hdr" role="row">
                  <button type="button" className={`ops-proc-col-btn${procSortKey === 'name' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleProcSort('name')}>
                    Process <ProcSortIcon col="name" />
                  </button>
                  <button type="button" className={`ops-proc-col-btn ops-proc-col-btn--right${procSortKey === 'rss' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleProcSort('rss')}>
                    Memory <ProcSortIcon col="rss" />
                  </button>
                  <button type="button" className={`ops-proc-col-btn${procSortKey === 'band' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleProcSort('band')}>
                    Protection <ProcSortIcon col="band" />
                  </button>
                  <button type="button" className={`ops-proc-col-btn ops-proc-col-btn--right${procSortKey === 'score' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleProcSort('score')}>
                    Score <ProcSortIcon col="score" />
                  </button>
                </div>

                {sortedProcs.slice(0, 15).map(p => {
                  const name = shortName(p);
                  const band = getProtectionBand(p.oomScoreAdj);
                  const memPct = Math.max(4, Math.round((p.rssKb / maxRssKb) * 100));
                  const canRestart = Boolean(p.pm2Name && !RESTART_DENYLIST.has(p.pm2Name));

                  return (
                    <React.Fragment key={p.pid}>
                      <div
                        role="button"
                        tabIndex={0}
                        className="mg-row ops-mem-proc-row"
                        onClick={() => {
                          if (typeof window !== 'undefined' && window.innerWidth <= 768) setMobileProc(p);
                        }}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setMobileProc(p);
                          }
                        }}
                      >
                        <div className="ops-mem-proc-name-cell">
                          <span className="ops-proc-name" title={`${name} (PID ${p.pid})`}>{name}</span>
                          <span className="ops-proc-pid-chip">PID {p.pid}</span>
                          {canRestart && (
                            <button
                              type="button"
                              className="mg-act ops-mem-proc-restart"
                              onClick={e => { e.stopPropagation(); void restartProcess(p); }}
                              title={`Restart ${p.pm2Name} via PM2`}
                              aria-label={`Restart ${p.pm2Name}`}
                            >
                              <RotateCcw size={12} strokeWidth={1.6} />
                            </button>
                          )}
                        </div>

                        <div className="ops-mem-rss-cell">
                          <span className="ops-mem-rss-val">{formatKB(p.rssKb)}</span>
                          <div className="ops-mem-rss-bar">
                            <i style={{ width: `${memPct}%` }} />
                          </div>
                        </div>

                        <div className="ops-mem-band-cell" title={formatAdjRaw(p.oomScoreAdj)}>
                          <span className={`ops-svc-dot ${band.dotClass}`} aria-hidden="true" />
                          <span>{band.label}</span>
                        </div>

                        <span className="ops-proc-num" title="Kernel OOM kill priority (higher = more likely victim)">
                          {p.oomScore ?? '-'}
                        </span>
                      </div>

                      {/* Mobile 2-line row */}
                      <button
                        type="button"
                        className="ops-sched-mobile-row"
                        onClick={() => setMobileProc(p)}
                      >
                        <div className="ops-proc-mobile-row__top">
                          <span className={`ops-svc-dot ${band.dotClass}`} aria-hidden="true" />
                          <span className="ops-proc-mobile-row__name">{name}</span>
                          <span className="ops-mem-mobile-val">{formatKB(p.rssKb)}</span>
                        </div>
                        <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                          {band.label} · score {p.oomScore ?? '-'}
                        </div>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Recent OOM events */}
        <section className="ops-mem-section">
          <div className="ops-mem-sec-hdr">
            <div className="ops-mem-sec-hdr__left">
              <h2 className="ops-mem-sec-title">Recent OOM events</h2>
              <span className="ops-mem-count-tag">{events.length}</span>
            </div>
          </div>

          {events.length === 0 ? (
            <div className="ops-wd-empty ops-mem-empty-sm">
              <div className="ops-wd-empty__icon" aria-hidden="true">
                <Clock size={22} strokeWidth={1.6} />
              </div>
              <h3 className="ops-wd-empty__title">No OOM events recorded</h3>
              <p className="ops-wd-empty__desc">Earlyoom kills and Ollama idle unloads will appear here.</p>
            </div>
          ) : (
            <div className="ops-mem-table-card">
              <div className="ops-mem-evt-hdr" role="row">
                <button type="button" className={`ops-proc-col-btn${evtSortKey === 'timestamp' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleEvtSort('timestamp')}>
                  Time <EvtSortIcon col="timestamp" />
                </button>
                <button type="button" className={`ops-proc-col-btn${evtSortKey === 'severity' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleEvtSort('severity')}>
                  Severity <EvtSortIcon col="severity" />
                </button>
                <button type="button" className={`ops-proc-col-btn${evtSortKey === 'process' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleEvtSort('process')}>
                  Process <EvtSortIcon col="process" />
                </button>
                <button type="button" className={`ops-proc-col-btn ops-proc-col-btn--right${evtSortKey === 'mem' ? ' ops-proc-col-btn--active' : ''}`} onClick={() => toggleEvtSort('mem')}>
                  Mem % <EvtSortIcon col="mem" />
                </button>
                <span className="ops-proc-col-btn" style={{ cursor: 'default' }}>Message</span>
              </div>

              {visibleEvents.map(evt => {
                const rel = formatRelative(evt.timestamp);
                const fullTs = formatFullUK(evt.timestamp);
                const procName = evt.killedProcess || evt.model || '-';
                const memStr = formatMemPct(evt.memAvailPercent);
                const isOldEvent = Date.now() - new Date(evt.timestamp).getTime() > 30 * 86_400_000;
                const sevDot = isOldEvent
                  ? 'ops-drops-dot--idle'
                  : evt.severity === 'critical'
                    ? 'ops-svc-dot--errored'
                    : evt.severity === 'warning'
                      ? 'ops-wd-dot--warn'
                      : 'ops-drops-dot--idle';

                return (
                  <React.Fragment key={evt.id}>
                    <div
                      role="button"
                      tabIndex={0}
                      className="mg-row ops-mem-evt-row"
                      onClick={() => {
                        if (typeof window !== 'undefined' && window.innerWidth <= 768) setMobileEvt(evt);
                      }}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setMobileEvt(evt);
                        }
                      }}
                    >
                      <span className="ops-ai-created" title={fullTs}>{rel}</span>
                      <div className="ops-mem-sev-cell">
                        <span className={`ops-svc-dot ${sevDot}`} aria-hidden="true" />
                        {evt.severity === 'critical' && !isOldEvent ? (
                          <span className="ops-pill ops-pill--danger">Critical</span>
                        ) : (
                          <span className="ops-wd-healthy-text">
                            {evt.severity === 'critical' ? 'Critical' : evt.severity === 'warning' ? 'Warning' : 'Info'}
                          </span>
                        )}
                      </div>
                      <span className="ops-wd-evt-svc" title={procName}>{procName}</span>
                      <span className="ops-proc-num">{memStr}</span>
                      <span className="ops-wd-evt-msg" title={evt.message}>{evt.message}</span>
                    </div>

                    {/* Mobile 2-line row */}
                    <button
                      type="button"
                      className="ops-sched-mobile-row"
                      onClick={() => setMobileEvt(evt)}
                    >
                      <div className="ops-proc-mobile-row__top">
                        <span className={`ops-svc-dot ${sevDot}`} aria-hidden="true" />
                        <span className="ops-proc-mobile-row__name">{procName}</span>
                        <span className="ops-wd-evt-rel-mobile">{rel}</span>
                      </div>
                      <div className="ops-proc-mobile-row__meta ops-sched-mobile-meta">
                        {evt.message}
                      </div>
                    </button>
                  </React.Fragment>
                );
              })}

              {sortedEvents.length > INITIAL_EVENTS && (
                <div className="ops-mem-show-more">
                  <button
                    type="button"
                    className="ops-btn"
                    onClick={() => setShowAllEvents(v => !v)}
                  >
                    {showAllEvents ? `Show latest ${INITIAL_EVENTS}` : `Show all ${sortedEvents.length}`}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Mobile detail sheet — Process */}
      {mobileProc && (() => {
        const name = shortName(mobileProc);
        const band = getProtectionBand(mobileProc.oomScoreAdj);
        const canRestart = Boolean(mobileProc.pm2Name && !RESTART_DENYLIST.has(mobileProc.pm2Name));

        return (
          <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={name}>
            <div className="ops-sd">
              <div className="ops-sched-sheet-hdr">
                <button
                  type="button"
                  className="mg-iconbtn ops-sched-sheet-back"
                  onClick={() => setMobileProc(null)}
                  aria-label="Back to memory"
                >
                  <ArrowLeft size={16} strokeWidth={1.6} />
                </button>
                <div className="ops-sched-sheet-titles">
                  <div className="ops-sched-sheet-title-row">
                    <span className={`ops-svc-dot ${band.dotClass}`} aria-hidden="true" />
                    <h2 className="ops-sched-sheet-name">{name}</h2>
                  </div>
                  <span className="ops-sched-sheet-sub">{band.label} · PID {mobileProc.pid}</span>
                </div>
              </div>

              <div className="ops-sd__body">
                <div className="ops-sd__metrics ops-sched-sheet-metrics">
                  <div className="ops-tile">
                    <div className="ops-tile__label">Memory</div>
                    <div className="ops-tile__value">{formatKB(mobileProc.rssKb)}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">Protection</div>
                    <div className="ops-tile__value">{band.label}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">Score</div>
                    <div className="ops-tile__value">{mobileProc.oomScore ?? '-'}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="ops-tile__label">PID</div>
                    <div className="ops-tile__value">{mobileProc.pid}</div>
                  </div>
                </div>

                <div className="ops-sched-sheet-card">
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">oom_score_adj</span>
                    <span className="ops-sched-sheet-v">
                      {mobileProc.oomScoreAdj === null ? '-' : (mobileProc.oomScoreAdj >= 0 ? `+${mobileProc.oomScoreAdj}` : mobileProc.oomScoreAdj)}
                    </span>
                  </div>
                  {mobileProc.pm2Name && (
                    <div className="ops-sched-sheet-row">
                      <span className="ops-sched-sheet-k">PM2 service</span>
                      <span className="ops-sched-sheet-v">{mobileProc.pm2Name}</span>
                    </div>
                  )}
                  <div className="ops-sched-sheet-row ops-sched-sheet-row--stack">
                    <span className="ops-sched-sheet-k">Command</span>
                    <code className="ops-sched-sheet-code">{mobileProc.cmdline || mobileProc.comm}</code>
                  </div>
                </div>
              </div>

              {canRestart && (
                <div className="ops-sd__mobile-bar">
                  <button
                    type="button"
                    className="ops-btn ops-btn--primary"
                    onClick={() => void restartProcess(mobileProc)}
                  >
                    <RotateCcw size={14} strokeWidth={1.6} />
                    <span>Restart {mobileProc.pm2Name}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Mobile detail sheet — OOM Event */}
      {mobileEvt && (
        <div className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open" role="dialog" aria-label={mobileEvt.killedProcess || 'OOM event'}>
          <div className="ops-sd">
            <div className="ops-sched-sheet-hdr">
              <button
                type="button"
                className="mg-iconbtn ops-sched-sheet-back"
                onClick={() => setMobileEvt(null)}
                aria-label="Back to memory"
              >
                <ArrowLeft size={16} strokeWidth={1.6} />
              </button>
              <div className="ops-sched-sheet-titles">
                <div className="ops-sched-sheet-title-row">
                  <span
                    className={`ops-svc-dot ${mobileEvt.severity === 'critical' ? 'ops-svc-dot--errored' : 'ops-wd-dot--warn'}`}
                    aria-hidden="true"
                  />
                  <h2 className="ops-sched-sheet-name">{mobileEvt.killedProcess || mobileEvt.model || 'OOM event'}</h2>
                </div>
                <span className="ops-sched-sheet-sub">{formatFullUK(mobileEvt.timestamp)}</span>
              </div>
            </div>

            <div className="ops-sd__body">
              <p className="ops-sched-sheet-desc">{mobileEvt.message}</p>
              <div className="ops-sched-sheet-card">
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Severity</span>
                  <span className="ops-sched-sheet-v">{mobileEvt.severity}</span>
                </div>
                <div className="ops-sched-sheet-row">
                  <span className="ops-sched-sheet-k">Type</span>
                  <span className="ops-sched-sheet-v">
                    {mobileEvt.type === 'earlyoom_kill' ? 'OOM kill' : 'Ollama unload'}
                  </span>
                </div>
                {formatMemPct(mobileEvt.memAvailPercent) && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Mem available</span>
                    <span className="ops-sched-sheet-v">{formatMemPct(mobileEvt.memAvailPercent)}</span>
                  </div>
                )}
                {mobileEvt.killedPid && (
                  <div className="ops-sched-sheet-row">
                    <span className="ops-sched-sheet-k">Killed PID</span>
                    <span className="ops-sched-sheet-v">{mobileEvt.killedPid}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
