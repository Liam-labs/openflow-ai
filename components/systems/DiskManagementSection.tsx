'use client';

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  RefreshCw, ChevronRight, ChevronLeft, Folder, FolderOpen, File,
  Info, ArrowUp, ArrowDown, Loader2,
} from 'lucide-react';
import type { DiskEntry } from '@/app/api/disk/scan/route';

interface ScanResponse {
  entries: DiskEntry[];
  path: string;
  totalBytes: number;
  totalHuman: string;
  scanMs: number;
  partial?: boolean;
  warning?: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: DiskEntry;
}

interface DiskManagementSectionProps {
  onSummaryChange?: (summary: { folders: number; measured: string }) => void;
}

type SortKey = 'name' | 'size' | 'type';

function isMeasuredEntry(entry: DiskEntry): boolean {
  return entry.sizeBytes !== null && entry.sizeBytes !== undefined && entry.sizeHuman !== 'Not measured';
}

function formatScanSeconds(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

export function DiskManagementSection({ onSummaryChange }: DiskManagementSectionProps) {
  const [path, setPath] = useState('/');
  const [history, setHistory] = useState<string[]>(['/']);
  const [data, setData] = useState<ScanResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanningPath, setScanningPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sortKey, setSortKey] = useState<SortKey>('size');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [showUnmeasured, setShowUnmeasured] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [openingPath, setOpeningPath] = useState<string | null>(null);

  const crumbRef = useRef<HTMLElement>(null);

  const scan = useCallback(async (targetPath: string, rowTriggerPath?: string) => {
    setLoading(true);
    setScanningPath(rowTriggerPath ?? null);
    setError(null);
    setContextMenu(null);
    try {
      const res = await fetch('/api/disk/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: targetPath }),
      });
      const json = await res.json().catch(() => {
        throw new Error(`Disk scan returned an unreadable response (HTTP ${res.status}). Please retry.`);
      });
      if (!res.ok) throw new Error(json.error ?? 'Scan failed');
      if (!Array.isArray(json.entries)) throw new Error('Disk scan returned an invalid response. Please retry.');
      setData(json as ScanResponse);
      setPath(targetPath);
      setShowUnmeasured(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setLoading(false);
      setScanningPath(null);
    }
  }, []);

  useEffect(() => { void scan('/'); }, [scan]);

  useEffect(() => {
    if (!data) return;
    const dirCount = data.entries.filter(e => e.type === 'dir').length;
    onSummaryChange?.({
      folders: dirCount > 0 ? dirCount : data.entries.length,
      measured: data.totalHuman,
    });
  }, [data, onSummaryChange]);

  // Keep mobile breadcrumb scrolled to the rightmost (current) segment
  useEffect(() => {
    if (crumbRef.current) {
      crumbRef.current.scrollLeft = crumbRef.current.scrollWidth;
    }
  }, [path]);

  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setContextMenu(null); };
    window.addEventListener('click', onDown, { capture: true });
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', onDown, { capture: true });
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  const navigateTo = useCallback((targetPath: string, fromRow?: boolean) => {
    setHistory(prev => (prev[prev.length - 1] === targetPath ? prev : [...prev, targetPath]));
    void scan(targetPath, fromRow ? targetPath : undefined);
  }, [scan]);

  const navigateBack = useCallback(() => {
    if (history.length <= 1) return;
    const nextHistory = history.slice(0, -1);
    setHistory(nextHistory);
    void scan(nextHistory[nextHistory.length - 1]);
  }, [history, scan]);

  const openInExplorer = useCallback(async (entryPath: string) => {
    setOpeningPath(entryPath);
    try {
      await fetch('/api/disk/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: entryPath }),
      });
    } finally {
      setOpeningPath(null);
    }
  }, []);

  const breadcrumbs = useMemo(() => {
    const parts = path.split('/').filter(Boolean);
    const segments: { label: string; path: string }[] = [{ label: '/', path: '/' }];
    for (let i = 0; i < parts.length; i++) {
      segments.push({
        label: parts[i],
        path: '/' + parts.slice(0, i + 1).join('/'),
      });
    }
    return segments;
  }, [path]);

  const { measured, unmeasured, maxBytes } = useMemo(() => {
    const entries = data?.entries ?? [];
    const meas: DiskEntry[] = [];
    const unmeas: DiskEntry[] = [];
    for (const entry of entries) {
      if (isMeasuredEntry(entry)) meas.push(entry);
      else unmeas.push(entry);
    }

    const cmpEntry = (a: DiskEntry, b: DiskEntry) => {
      let cmp = 0;
      if (sortKey === 'name') cmp = a.name.localeCompare(b.name);
      else if (sortKey === 'size') cmp = (a.sizeBytes ?? -1) - (b.sizeBytes ?? -1);
      else if (sortKey === 'type') cmp = a.type.localeCompare(b.type) || a.name.localeCompare(b.name);
      return sortDir === 'asc' ? cmp : -cmp;
    };

    meas.sort(cmpEntry);
    unmeas.sort((a, b) => a.name.localeCompare(b.name));
    const maxB = Math.max(...meas.map(e => e.sizeBytes ?? 0), 1);
    return { measured: meas, unmeasured: unmeas, maxBytes: maxB };
  }, [data?.entries, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'));
    else {
      setSortKey(key);
      setSortDir(key === 'size' ? 'desc' : 'asc');
    }
  };

  const SortIcon = ({ col }: { col: SortKey }) => {
    if (sortKey !== col) return null;
    return sortDir === 'asc' ? <ArrowUp size={11} strokeWidth={1.75} /> : <ArrowDown size={11} strokeWidth={1.75} />;
  };

  const allUnmeasuredDirs = unmeasured.every(e => e.type === 'dir');
  const hasFiles = useMemo(() => (data?.entries ?? []).some(e => e.type !== 'dir'), [data?.entries]);
  const unmeasuredNoun = allUnmeasuredDirs
    ? (unmeasured.length === 1 ? 'folder' : 'folders')
    : (unmeasured.length === 1 ? 'item' : 'items');
  const showIncompleteNotice = Boolean(data?.partial || data?.warning);

  const renderRow = (entry: DiskEntry, isMeasured: boolean) => {
    const isDir = entry.type === 'dir';
    const isRowScanning = scanningPath === entry.path;
    const pct = isMeasured ? Math.max(3, Math.min(100, Math.round(((entry.sizeBytes ?? 0) / maxBytes) * 100))) : 0;

    return (
      <React.Fragment key={entry.path}>
        {/* Desktop 48px row */}
        <div
          role={isDir ? 'button' : 'row'}
          tabIndex={isDir ? 0 : -1}
          className={`mg-row ops-disk-row${isDir ? ' ops-disk-row--dir' : ''}${!isMeasured ? ' ops-disk-row--unmeasured' : ''}`}
          onClick={() => { if (isDir && !loading) navigateTo(entry.path, true); }}
          onKeyDown={e => {
            if (isDir && !loading && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              navigateTo(entry.path, true);
            }
          }}
          onContextMenu={e => {
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY, entry });
          }}
        >
          <div className="ops-disk-name-cell">
            {isDir
              ? <Folder size={15} strokeWidth={1.6} className="ops-disk-icon ops-disk-icon--dir" aria-hidden="true" />
              : <File size={14} strokeWidth={1.6} className="ops-disk-icon ops-disk-icon--file" aria-hidden="true" />}
            <span className="ops-disk-name" title={entry.path}>{entry.name}</span>
            {isDir && (
              isRowScanning
                ? <Loader2 size={13} className="ops-disk-chev ops-disk-chev--spin sjs-spin" aria-hidden="true" />
                : <ChevronRight size={14} strokeWidth={1.6} className="ops-disk-chev" aria-hidden="true" />
            )}
          </div>

          <div className="ops-disk-size-cell">
            {isMeasured ? (
              <>
                <span className="ops-disk-bar-track" aria-hidden="true">
                  <i style={{ width: `${pct}%` }} />
                </span>
                <span className="ops-disk-size-val">{entry.sizeHuman}</span>
              </>
            ) : (
              <span className="ops-disk-unmeasured-text">Not measured</span>
            )}
          </div>

          {hasFiles && (
            <div className="ops-disk-col-type">
              {!isDir && <span className="ops-disk-file-tag">file</span>}
            </div>
          )}
        </div>

        {/* Mobile 2-line 56px row */}
        <button
          type="button"
          className="ops-disk-mobile-row"
          disabled={!isDir || loading}
          onClick={() => { if (isDir && !loading) navigateTo(entry.path, true); }}
        >
          <div className="ops-disk-mobile-row__top">
            {isDir
              ? <Folder size={15} strokeWidth={1.6} className="ops-disk-icon ops-disk-icon--dir" aria-hidden="true" />
              : <File size={14} strokeWidth={1.6} className="ops-disk-icon ops-disk-icon--file" aria-hidden="true" />}
            <span className="ops-proc-mobile-row__name">{entry.name}</span>
            {isMeasured ? (
              <span className="ops-mem-mobile-val">{entry.sizeHuman}</span>
            ) : (
              <span className="ops-disk-unmeasured-text">Not measured</span>
            )}
          </div>
          {isMeasured && (
            <div className="ops-disk-mobile-bar" aria-hidden="true">
              <i style={{ width: `${pct}%` }} />
            </div>
          )}
        </button>
      </React.Fragment>
    );
  };

  return (
    <div className="mg-panel ops-svc-shell" onClick={() => setContextMenu(null)}>
      {/* Path breadcrumb bar + Refresh */}
      <div className="ops-disk-pathbar">
        {history.length > 1 && (
          <button
            type="button"
            className="mg-iconbtn ops-disk-back"
            onClick={navigateBack}
            disabled={loading}
            aria-label="Go back"
            title="Go back"
          >
            <ChevronLeft size={15} strokeWidth={1.6} />
          </button>
        )}

        <nav className="ops-disk-crumbs" ref={crumbRef} aria-label="Folder path">
          {breadcrumbs.map((seg, i) => {
            const isCurrent = i === breadcrumbs.length - 1;
            return (
              <React.Fragment key={seg.path}>
                {i > 0 && <ChevronRight size={12} strokeWidth={1.6} className="ops-disk-crumb-sep" aria-hidden="true" />}
                <button
                  type="button"
                  className={`ops-disk-crumb${isCurrent ? ' ops-disk-crumb--current' : ''}`}
                  onClick={!isCurrent ? () => navigateTo(seg.path) : undefined}
                  disabled={isCurrent || loading}
                  aria-current={isCurrent ? 'location' : undefined}
                >
                  {seg.label}
                </button>
              </React.Fragment>
            );
          })}
        </nav>

        <button
          type="button"
          className="mg-iconbtn"
          onClick={() => void scan(path)}
          disabled={loading}
          aria-label="Refresh disk scan"
          title="Refresh"
        >
          <RefreshCw size={15} strokeWidth={1.5} className={loading ? 'sjs-spin' : undefined} />
        </button>
      </div>

      {/* Soft amber notice strip — only when scan is incomplete */}
      {showIncompleteNotice && data && (
        <div className="ops-disk-notice" role="status">
          <div className="ops-disk-notice__left">
            <Info size={14} strokeWidth={1.6} className="ops-disk-notice__icon" aria-hidden="true" />
            <span>Some folder sizes were not measured. Open a folder to scan it separately.</span>
          </div>
          <span className="ops-disk-notice__time">Scanned in {formatScanSeconds(data.scanMs)}</span>
        </div>
      )}

      {/* Body */}
      {loading && !data ? (
        <div className="ops-proc-scroll">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="ops-mem-skeleton__card" style={{ height: 44, borderRadius: 10, marginBottom: 6 }} />
          ))}
        </div>
      ) : error && !data ? (
        <div className="ops-wd-empty" role="alert">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <FolderOpen size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">Could not scan this folder</h2>
          <p className="ops-wd-empty__desc">{error}</p>
        </div>
      ) : data && data.entries.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon" aria-hidden="true">
            <FolderOpen size={24} strokeWidth={1.6} />
          </div>
          <h2 className="ops-wd-empty__title">This folder is empty</h2>
          <p className="ops-wd-empty__desc">No files or subfolders were found at this path.</p>
        </div>
      ) : (
        <div key={path} className="ops-disk-wrap">
          <div className="ops-disk-hdr" role="row">
            <button
              type="button"
              className={`ops-proc-col-btn${sortKey === 'name' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('name')}
            >
              Name <SortIcon col="name" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn ops-proc-col-btn--right${sortKey === 'size' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('size')}
            >
              Size <SortIcon col="size" />
            </button>
            <button
              type="button"
              className={`ops-proc-col-btn ops-disk-col-type${sortKey === 'type' ? ' ops-proc-col-btn--active' : ''}`}
              onClick={() => toggleSort('type')}
            >
              Type <SortIcon col="type" />
            </button>
          </div>

          <div className="ops-proc-scroll">
            {error && (
              <div className="ops-empty-line" role="alert">
                <Info size={15} strokeWidth={1.5} className="ops-empty-line__icon" />
                <span>{error}</span>
              </div>
            )}

            {measured.map(entry => renderRow(entry, true))}

            {unmeasured.length > 0 && (
              <>
                <div className="ops-disk-group-row">
                  <span className="ops-disk-group-row__label">
                    {unmeasured.length} more {unmeasuredNoun} not measured
                  </span>
                  <button
                    type="button"
                    className="ops-btn ops-disk-group-row__btn"
                    onClick={() => setShowUnmeasured(v => !v)}
                    aria-expanded={showUnmeasured}
                  >
                    {showUnmeasured ? 'Hide' : 'Show'}
                  </button>
                </div>

                {showUnmeasured && unmeasured.map(entry => renderRow(entry, false))}
              </>
            )}
          </div>
        </div>
      )}

      {/* Right-click context menu */}
      {contextMenu && (
        <div
          className="mg-menu ops-disk-ctx"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={e => e.stopPropagation()}
          role="menu"
        >
          <button
            type="button"
            className="ops-menu__item"
            onClick={() => { void openInExplorer(contextMenu.entry.path); setContextMenu(null); }}
            disabled={openingPath !== null}
            role="menuitem"
          >
            <FolderOpen size={13} strokeWidth={1.5} />
            <span>Open in Windows Explorer</span>
          </button>
        </div>
      )}
    </div>
  );
}
