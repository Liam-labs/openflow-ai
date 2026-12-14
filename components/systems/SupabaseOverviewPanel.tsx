'use client';

import React, { useState, useEffect, useCallback, useId } from 'react';
import { Activity, AlertTriangle, BarChart3, RefreshCw } from 'lucide-react';
import type { SupabaseInstanceStatus } from '@/lib/supabase-types';

// ─── Types ─────────────────────────────────────────────────────────────────────

interface ServiceHealth {
  name: string;
  status: 'up' | 'degraded' | 'down' | 'unknown';
  latencyMs?: number;
}

interface OverviewData {
  dbSizeMb: number;
  apiRequestsToday: number;
  usersTotal: number;
  errorsToday: number;
  apiRequestsHistory: number[];
  services: ServiceHealth[];
}

interface ActivityItem {
  id: string;
  type: 'query' | 'auth' | 'error' | 'system' | 'storage';
  message: string;
  source?: string;
  timestamp: string;
}

interface Props {
  instanceId: string;
  instanceName?: string;
  instanceStatus?: SupabaseInstanceStatus;
  statusDetail?: string | null;
  onRetryInstance?: () => void;
}

interface SchemaStats {
  tableCount: number | null;
  applied: number | null;
  pending: number | null;
  lastAppliedAt: string | null;
  loading: boolean;
  error: string | null;
}

// ─── Format helpers ────────────────────────────────────────────────────────────

function fmtNum(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000) return (n / 1_000).toFixed(1) + 'K';
  return String(n);
}

function fmtSize(mb: number): string {
  if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
  return mb.toFixed(0) + ' MB';
}

function formatRelative(iso: string | null): string {
  if (!iso) return 'never';
  try {
    const diff = Date.now() - new Date(iso).getTime();
    const abs = Math.abs(diff);
    if (abs < 60_000) return '<1m ago';
    if (abs < 3_600_000) return `${Math.round(abs / 60_000)}m ago`;
    if (abs < 86_400_000) return `${Math.round(abs / 3_600_000)}h ago`;
    return `${Math.round(abs / 86_400_000)}d ago`;
  } catch {
    return '';
  }
}

function buildSmoothPath(pts: Array<{ x: number; y: number }>): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x} ${pts[0].y}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

// ─── API Request Line Chart ───────────────────────────────────────────────────

function ApiRequestsCard({ data }: { data: number[] }) {
  const gradId = useId();
  const max = data.length > 0 ? Math.max(...data) : 0;
  const hasTraffic = data.length > 1 && max > 0;
  const now = new Date().getHours();

  const width = 560;
  const height = 148;
  const padL = 12;
  const padR = 12;
  const padT = 16;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const points = hasTraffic
    ? data.map((v, i) => ({
        x: padL + (i / (data.length - 1)) * plotW,
        y: padT + plotH - (v / max) * plotH,
      }))
    : [];

  const linePath = hasTraffic ? buildSmoothPath(points) : '';
  const areaPath = hasTraffic
    ? `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${(padT + plotH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : '';

  const tickIndices = [0, 6, 12, 18, 23].filter(i => i < data.length);

  return (
    <div className="ops-sb-card">
      <div className="ops-sb-card__hdr">
        <span className="ops-sb-card__title">API requests · 24h</span>
        {hasTraffic && (
          <span className="ops-sb-card__meta">Peak {fmtNum(max)}/hr</span>
        )}
      </div>

      {!hasTraffic ? (
        <div className="ops-sb-card-empty">
          <BarChart3 size={18} strokeWidth={1.5} aria-hidden="true" />
          <span>No API requests in the last 24 hours</span>
        </div>
      ) : (
        <svg
          className="ops-sb-chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`API requests over the last 24 hours, peak ${fmtNum(max)}`}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          <line
            x1={padL}
            y1={padT + plotH}
            x2={width - padR}
            y2={padT + plotH}
            stroke="var(--line)"
            strokeWidth="1"
          />
          <path d={areaPath} fill={`url(#${gradId})`} />
          <path
            d={linePath}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {tickIndices.map(i => {
            const hour = (now - (data.length - 1 - i) + 24) % 24;
            const x = padL + (i / (data.length - 1)) * plotW;
            const anchor = i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle';
            return (
              <text
                key={i}
                x={x}
                y={height - 6}
                textAnchor={anchor}
                fill="var(--muted)"
                fontSize="12"
                fontFamily="var(--font-sans)"
              >
                {String(hour).padStart(2, '0')}:00
              </text>
            );
          })}
        </svg>
      )}
    </div>
  );
}

// ─── Service Health Card ──────────────────────────────────────────────────────

function ServiceHealthCard({ services }: { services: ServiceHealth[] }) {
  return (
    <div className="ops-sb-card">
      <div className="ops-sb-card__hdr">
        <span className="ops-sb-card__title">Service health</span>
        <span className="ops-sb-card__meta">{services.length} services</span>
      </div>
      {services.length === 0 ? (
        <div className="ops-sb-card-empty">
          <span>No service health data reported</span>
        </div>
      ) : (
        <div className="ops-sb-health-list">
          {services.map(s => {
            const isSlow = s.latencyMs !== undefined && s.latencyMs > 100;
            const dotClass = s.status === 'down'
              ? 'ops-svc-dot--bad'
              : isSlow
                ? 'ops-svc-dot--warn'
                : s.status === 'unknown'
                  ? 'ops-svc-dot--off'
                  : 'ops-svc-dot--ok';
            return (
              <div key={s.name} className="ops-sb-health-row">
                <span className={`ops-svc-dot ${dotClass}`} aria-hidden="true" />
                <span className="ops-sb-health-name">{s.name}</span>
                {s.latencyMs !== undefined && (
                  <span className={`ops-sb-health-lat${isSlow ? ' ops-sb-health-lat--warn' : ''}`}>
                    {s.latencyMs}ms
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Live Activity Card ───────────────────────────────────────────────────────

function LiveActivityCard({ items }: { items: ActivityItem[] }) {
  return (
    <div className="ops-sb-card">
      <div className="ops-sb-card__hdr">
        <span className="ops-sb-card__title">Live activity</span>
        {items.length > 0 && (
          <span className="ops-sb-live-pill">
            <span className="ops-svc-dot ops-svc-dot--ok" aria-hidden="true" />
            Live
          </span>
        )}
      </div>

      {items.length === 0 ? (
        <div className="ops-sb-card-empty">
          <Activity size={18} strokeWidth={1.5} aria-hidden="true" />
          <span>Waiting for activity</span>
        </div>
      ) : (
        <div className="ops-sb-feed" role="log" aria-live="polite" aria-label="Activity feed">
          {items.map(item => (
            <div key={item.id} className="ops-sb-feed-row">
              <span
                className={`ops-svc-dot ${item.type === 'error' ? 'ops-svc-dot--bad' : 'ops-svc-dot--ok'}`}
                aria-hidden="true"
              />
              <span className="ops-sb-feed-msg" title={item.message}>
                {item.message}
              </span>
              {item.source && <span className="ops-sb-feed-src">{item.source}</span>}
              <time className="ops-sb-feed-time" dateTime={item.timestamp}>
                {item.timestamp.slice(11, 19)}
              </time>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Main Component ───────────────────────────────────────────────────────────

export function SupabaseOverviewPanel({
  instanceId,
  instanceName,
  instanceStatus,
  statusDetail,
  onRetryInstance,
}: Props) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [schema, setSchema] = useState<SchemaStats>({
    tableCount: null, applied: null, pending: null, lastAppliedAt: null, loading: true, error: null,
  });

  const isOffline = instanceStatus === 'offline' || instanceStatus === 'error';

  const fetchData = useCallback(async () => {
    if (isOffline) {
      setLoading(false);
      setData(null);
      setError(statusDetail || `The ${instanceName ?? 'instance'} stack is not running.`);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/supabase/overview?instanceId=${encodeURIComponent(instanceId)}`, {
        cache: 'no-store',
      });
      const d = await res.json().catch(() => null);
      if (!res.ok || !d?.success) {
        throw new Error(d?.error ?? (res.ok ? 'Failed to load overview' : `HTTP ${res.status}`));
      }
      setData(d.data as OverviewData);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load instance stats');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [instanceId, instanceName, isOffline, statusDetail]);

  const fetchSchema = useCallback(async () => {
    if (isOffline) {
      setSchema({ tableCount: null, applied: null, pending: null, lastAppliedAt: null, loading: false, error: null });
      return;
    }
    setSchema(prev => ({ ...prev, loading: true, error: null }));
    try {
      const [tablesRes, migrationsRes] = await Promise.allSettled([
        fetch(`/api/supabase/introspect?instanceId=${encodeURIComponent(instanceId)}&type=tables`),
        fetch(`/api/supabase/migrations?instanceId=${encodeURIComponent(instanceId)}`),
      ]);
      let tableCount: number | null = null;
      let applied: number | null = null;
      let pending: number | null = null;
      let lastAppliedAt: string | null = null;
      let schemaError: string | null = null;

      if (tablesRes.status === 'fulfilled' && tablesRes.value.ok) {
        const d = await tablesRes.value.json();
        if (d.tables) tableCount = (d.tables as unknown[]).length;
      } else {
        schemaError = 'Could not load table stats';
      }
      if (migrationsRes.status === 'fulfilled' && migrationsRes.value.ok) {
        const d = await migrationsRes.value.json();
        applied = d.applied ?? null;
        pending = d.pending ?? null;
        lastAppliedAt = d.lastAppliedAt ?? null;
      }
      setSchema({ tableCount, applied, pending, lastAppliedAt, loading: false, error: schemaError });
    } catch (err) {
      setSchema({
        tableCount: null, applied: null, pending: null, lastAppliedAt: null, loading: false,
        error: err instanceof Error ? err.message : 'Failed to load schema stats',
      });
    }
  }, [instanceId, isOffline]);

  useEffect(() => {
    fetchData();
    fetchSchema();
  }, [fetchData, fetchSchema]);

  useEffect(() => {
    if (isOffline) {
      setActivity([]);
      return;
    }
    const poll = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetch('/api/logs?sources=supabase&limit=20')
        .then(r => r.json())
        .then(d => {
          if (Array.isArray(d.events) && d.events.length > 0) {
            setActivity(
              d.events.map((e: Record<string, unknown>) => ({
                id: String(e.id ?? crypto.randomUUID()),
                type: String(e.source) === 'auth'
                  ? 'auth'
                  : String(e.severity) === 'error'
                    ? 'error'
                    : 'query',
                message: String(e.message ?? ''),
                source: e.data ? String((e.data as Record<string, unknown>).user ?? '') : undefined,
                timestamp: String(e.timestamp ?? ''),
              } as ActivityItem)),
            );
          }
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, 5000);
    return () => clearInterval(id);
  }, [instanceId, isOffline]);

  if (isOffline || (!loading && error)) {
    const plainMessage = error || statusDetail || `The ${instanceName ?? 'instance'} stack is not running.`;
    return (
      <div className="ops-sb-overview">
        <div className="ops-sb-error-box" role="alert">
          <AlertTriangle size={16} className="ops-sb-error-box__icon" aria-hidden="true" />
          <div className="ops-sb-error-box__body">
            <div className="ops-sb-error-box__title">Instance offline</div>
            <p className="ops-sb-error-box__msg">{plainMessage}</p>
          </div>
          <button
            type="button"
            className="ops-btn"
            onClick={() => {
              if (onRetryInstance) onRetryInstance();
              else fetchData();
            }}
          >
            <RefreshCw size={12} />
            Retry
          </button>
        </div>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="ops-sb-overview" aria-busy="true">
        <div className="ops-sb-tiles">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="ops-tile ops-sb-tile-skel">
              <span className="ops-skel" style={{ width: '48%', height: 12 }} />
              <span className="ops-skel" style={{ width: '60%', height: 24, marginTop: 8 }} />
            </div>
          ))}
        </div>
        <div className="ops-sb-mid-grid">
          <div className="ops-sb-card">
            <span className="ops-skel" style={{ width: 130, height: 14 }} />
            <span className="ops-skel" style={{ width: '100%', height: 120, marginTop: 14 }} />
          </div>
          <div className="ops-sb-card">
            <span className="ops-skel" style={{ width: 110, height: 14 }} />
            <span className="ops-skel" style={{ width: '100%', height: 120, marginTop: 14 }} />
          </div>
        </div>
      </div>
    );
  }

  const migrationSubParts: string[] = [];
  if (schema.pending !== null && schema.pending > 0) {
    migrationSubParts.push(`${schema.pending} pending`);
  }
  if (schema.lastAppliedAt) {
    migrationSubParts.push(formatRelative(schema.lastAppliedAt));
  }
  const migrationSub = migrationSubParts.join(' · ');

  const tiles: Array<{ label: string; value: string; sub?: string; tone?: 'warn' | 'bad' }> = [
    {
      label: 'Tables',
      value: schema.tableCount !== null ? fmtNum(schema.tableCount) : '—',
    },
    {
      label: 'Migrations',
      value: schema.applied !== null ? fmtNum(schema.applied) : '—',
      sub: migrationSub || undefined,
      tone: (schema.pending ?? 0) > 0 ? 'warn' : undefined,
    },
    {
      label: 'Database size',
      value: data ? fmtSize(data.dbSizeMb) : '—',
    },
  ];

  // Fold non-zero stats into the tile row; never dedicate a whole tile to "0"
  if (data) {
    if (data.usersTotal > 0) {
      tiles.push({ label: 'Users', value: fmtNum(data.usersTotal) });
    }
    if (data.apiRequestsToday > 0 && tiles.length < 4) {
      tiles.push({ label: 'API requests', value: fmtNum(data.apiRequestsToday) });
    }
    if (data.errorsToday > 0) {
      if (tiles.length < 4) {
        tiles.push({ label: 'Errors today', value: fmtNum(data.errorsToday), tone: 'bad' });
      } else {
        tiles[3] = { label: 'Errors today', value: fmtNum(data.errorsToday), tone: 'bad' };
      }
    }
  }

  return (
    <div className="ops-sb-overview">
      <div
        className={`ops-sb-tiles${tiles.length === 3 ? ' ops-sb-tiles--3' : ''}`}
        role="region"
        aria-label="Database summary"
      >
        {tiles.map(t => (
          <div key={t.label} className="ops-tile ops-sb-tile">
            <span className="ops-tile__label">{t.label}</span>
            <span
              className={`ops-tile__value ops-ports-tabular${
                t.tone === 'bad'
                  ? ' ops-sb-val--bad'
                  : t.tone === 'warn'
                    ? ' ops-sb-val--warn'
                    : ''
              }`}
            >
              {t.value}
            </span>
            {t.sub && <span className="ops-sb-tile__sub">{t.sub}</span>}
          </div>
        ))}
      </div>

      {data && (
        <>
          <div className="ops-sb-mid-grid">
            <ApiRequestsCard data={data.apiRequestsHistory} />
            <ServiceHealthCard services={data.services} />
          </div>
          <LiveActivityCard items={activity} />
        </>
      )}
    </div>
  );
}
