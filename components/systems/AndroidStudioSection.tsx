'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  AlertTriangle, Check, Copy, Edit2, Loader2, MoreHorizontal,
  Play, Plus, RefreshCw, SatelliteDish, Search, Smartphone,
  Square, Terminal, Trash2, X,
} from 'lucide-react';

// ─── Types ────────────────────────────────────────────────────────────────────

interface AndroidProject {
  id: string;
  name: string;
  projectPath: string;
  androidProjectPath: string;
  emulatorName: string;
  enabled: boolean;
  liveReloadActive: boolean;
  liveReloadPid: number | null;
  devServerPid: number | null;
  lastBuild: string | null;
  lastSync: string | null;
  lastOutput: string | null;
  lastCommand: string | null;
  createdAt: string;
  updatedAt: string;
}

type AndroidCommand =
  | 'build-web'
  | 'cap-sync'
  | 'build-apk'
  | 'start-emulator'
  | 'start-live-reload'
  | 'stop-live-reload';

interface AndroidStudioSectionProps {
  onSummaryChange?: (summary: { total: number; live: number } | null) => void;
}

type StatusFilter = 'all' | 'live';
type SideMode = null | { kind: 'inspect'; id: string } | { kind: 'create' } | { kind: 'edit'; id: string };

const PIPELINE_STEPS: Array<{ num: number; command: AndroidCommand; title: string; cmdText: string }> = [
  { num: 1, command: 'build-web', title: 'Build web', cmdText: 'npm run build' },
  { num: 2, command: 'cap-sync', title: 'Cap sync', cmdText: 'npx cap sync' },
  { num: 3, command: 'build-apk', title: 'Build APK', cmdText: 'gradlew assembleDebug' },
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRelative(ts: string | null): string {
  if (!ts) return 'Never';
  const d = new Date(ts);
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60_000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.floor(diffMin / 60);
  if (diffH < 24) return `${diffH} ${diffH === 1 ? 'hour' : 'hours'} ago`;
  const diffD = Math.floor(diffH / 24);
  if (diffD < 30) return `${diffD} ${diffD === 1 ? 'day' : 'days'} ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatUKDate(ts: string | null): string | undefined {
  if (!ts) return undefined;
  try {
    return new Date(ts).toLocaleString('en-GB', {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  } catch {
    return undefined;
  }
}

function shortenMiddle(p: string, maxLen = 28): string {
  if (p.length <= maxLen) return p;
  const keep = Math.floor((maxLen - 1) / 2);
  return `${p.slice(0, keep)}…${p.slice(p.length - keep)}`;
}

function folderTail(p: string): string {
  const parts = p.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

function pathSummary(webPath: string, androidPath: string): string {
  return `${shortenMiddle(webPath, 28)} → ${folderTail(androidPath)}`;
}

// ─── Component ────────────────────────────────────────────────────────────────

export function AndroidStudioSection({ onSummaryChange }: AndroidStudioSectionProps = {}) {
  const [projects, setProjects] = useState<AndroidProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyCmd, setBusyCmd] = useState<string | null>(null);
  const [sideMode, setSideMode] = useState<SideMode>(null);
  const [showDelete, setShowDelete] = useState<string | null>(null);
  const [outputs, setOutputs] = useState<Record<string, string>>({});

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Create/edit form fields
  const [fName, setFName] = useState('');
  const [fProjectPath, setFProjectPath] = useState('');
  const [fAndroidPath, setFAndroidPath] = useState('');
  const [fEmulatorName, setFEmulatorName] = useState('');
  const [fBusy, setFBusy] = useState(false);
  const [fError, setFError] = useState<string | null>(null);

  const menuRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const r = await fetch('/api/android-studio', { cache: 'no-store' });
      const j = await r.json();
      if (j.success) {
        setProjects((j.projects ?? []) as AndroidProject[]);
        setError(null);
      } else {
        setError(j.error ?? 'Failed to load');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        refresh();
      }
    }, 5_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenuId(null);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [openMenuId]);

  useEffect(() => {
    if (!sideMode && !showDelete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showDelete) setShowDelete(null);
        else setSideMode(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sideMode, showDelete]);

  const liveCount = useMemo(() => projects.filter(p => p.liveReloadActive).length, [projects]);

  useEffect(() => {
    if (!loading) {
      onSummaryChange?.({ total: projects.length, live: liveCount });
    } else {
      onSummaryChange?.(null);
    }
  }, [loading, projects.length, liveCount, onSummaryChange]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter(p => {
      if (filter === 'live' && !p.liveReloadActive) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q)
        || p.projectPath.toLowerCase().includes(q)
        || p.androidProjectPath.toLowerCase().includes(q)
        || (p.emulatorName || '').toLowerCase().includes(q)
      );
    });
  }, [projects, filter, search]);

  async function apiCall(body: Record<string, unknown>) {
    const r = await fetch('/api/android-studio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return r.json();
  }

  async function runCommand(id: string, command: AndroidCommand) {
    const key = `${id}:${command}`;
    setBusyCmd(key);
    try {
      const j = await apiCall({ action: 'execute', id, command });
      if (j.success && j.output) {
        setOutputs(prev => ({ ...prev, [id]: j.output as string }));
      } else if (!j.success) {
        setError(j.error ?? 'Command failed');
      }
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Command error');
    } finally {
      setBusyCmd(null);
    }
  }

  function resetForm() {
    setFName('');
    setFProjectPath('');
    setFAndroidPath('');
    setFEmulatorName('');
    setFError(null);
  }

  function openCreate() {
    resetForm();
    setSideMode({ kind: 'create' });
  }

  function openEdit(proj: AndroidProject) {
    setOpenMenuId(null);
    setFName(proj.name);
    setFProjectPath(proj.projectPath);
    setFAndroidPath(proj.androidProjectPath);
    setFEmulatorName(proj.emulatorName);
    setFError(null);
    setSideMode({ kind: 'edit', id: proj.id });
  }

  async function handleCreate() {
    setFBusy(true);
    setFError(null);
    try {
      const j = await apiCall({
        action: 'create',
        name: fName,
        projectPath: fProjectPath,
        androidProjectPath: fAndroidPath,
        emulatorName: fEmulatorName,
      });
      if (j.success) {
        setSideMode(null);
        resetForm();
        refresh();
      } else {
        setFError(j.error ?? 'Create failed');
      }
    } catch {
      setFError('Network error');
    } finally {
      setFBusy(false);
    }
  }

  async function handleEditSave(id: string) {
    setFBusy(true);
    setFError(null);
    try {
      const j = await apiCall({
        action: 'update',
        id,
        name: fName,
        projectPath: fProjectPath,
        androidProjectPath: fAndroidPath,
        emulatorName: fEmulatorName,
      });
      if (j.success) {
        setSideMode({ kind: 'inspect', id });
        resetForm();
        refresh();
      } else {
        setFError(j.error ?? 'Update failed');
      }
    } catch {
      setFError('Network error');
    } finally {
      setFBusy(false);
    }
  }

  async function handleDelete(id: string) {
    setBusyCmd(`delete:${id}`);
    try {
      const j = await apiCall({ action: 'delete', id });
      if (!j.success) setError(j.error ?? 'Delete failed');
      setShowDelete(null);
      if (sideMode && 'id' in sideMode && sideMode.id === id) {
        setSideMode(null);
      }
      await refresh();
    } finally {
      setBusyCmd(null);
    }
  }

  async function handleCopy(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1600);
    } catch { /* silent */ }
  }

  const inspectedProject = useMemo(() => {
    if (!sideMode || sideMode.kind !== 'inspect') return null;
    return projects.find(p => p.id === sideMode.id) ?? null;
  }, [projects, sideMode]);

  const editingProject = useMemo(() => {
    if (!sideMode || sideMode.kind !== 'edit') return null;
    return projects.find(p => p.id === sideMode.id) ?? null;
  }, [projects, sideMode]);

  const deleteTarget = useMemo(
    () => (showDelete ? projects.find(p => p.id === showDelete) ?? null : null),
    [projects, showDelete],
  );

  const hasSideOpen = sideMode !== null && (sideMode.kind === 'create' || !!inspectedProject || !!editingProject);
  const hasProjects = projects.length > 0;

  const renderFormFields = (isEdit: boolean, onSubmit: () => void) => (
    <div className="ops-as-form">
      {fError && (
        <div className="ops-ports-conflict-note" role="alert">{fError}</div>
      )}
      <div className="ops-as-field">
        <label className="ops-as-label" htmlFor="as-f-name">Project name</label>
        <input
          id="as-f-name"
          className="ops-lai-pull-input"
          value={fName}
          onChange={e => setFName(e.target.value)}
          placeholder="e.g. NeuroStride"
          autoFocus
        />
      </div>
      <div className="ops-as-field">
        <label className="ops-as-label" htmlFor="as-f-avd">Emulator AVD name</label>
        <input
          id="as-f-avd"
          className="ops-lai-pull-input"
          value={fEmulatorName}
          onChange={e => setFEmulatorName(e.target.value)}
          placeholder="e.g. Pixel_6_API_34"
        />
        <span className="ops-as-hint">Used to launch the emulator and attach live reload.</span>
      </div>
      <div className="ops-as-field">
        <label className="ops-as-label" htmlFor="as-f-web">Web project path (WSL)</label>
        <input
          id="as-f-web"
          className="ops-lai-pull-input ops-as-mono"
          value={fProjectPath}
          onChange={e => setFProjectPath(e.target.value)}
          placeholder="/home/you/my-project"
          spellCheck={false}
        />
        <span className="ops-as-hint">Directory containing package.json and your Capacitor config.</span>
      </div>
      <div className="ops-as-field">
        <label className="ops-as-label" htmlFor="as-f-android">Android project path</label>
        <input
          id="as-f-android"
          className="ops-lai-pull-input ops-as-mono"
          value={fAndroidPath}
          onChange={e => setFAndroidPath(e.target.value)}
          placeholder="/home/you/my-project/android"
          spellCheck={false}
        />
        <span className="ops-as-hint">Directory containing gradlew for APK builds.</span>
      </div>
      <div className="ops-as-form-acts">
        <button
          type="button"
          className="ops-btn"
          disabled={fBusy}
          onClick={() => {
            setSideMode(isEdit && editingProject ? { kind: 'inspect', id: editingProject.id } : null);
            resetForm();
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className="ops-btn ops-btn--primary"
          disabled={fBusy || !fName.trim() || !fProjectPath.trim()}
          onClick={onSubmit}
        >
          {fBusy ? <><Loader2 size={13} className="ops-spin" /> Saving…</> : isEdit ? 'Save' : 'Create'}
        </button>
      </div>
    </div>
  );

  const renderInspectorBody = (proj: AndroidProject) => {
    const output = outputs[proj.id] ?? proj.lastOutput;
    return (
      <>
        {/* Copyable full paths */}
        <div className="ops-as-paths-card">
          <div className="ops-as-path-row">
            <span className="ops-as-path-k">Web</span>
            <code className="ops-as-path-v" title={proj.projectPath}>{proj.projectPath}</code>
            <button
              type="button"
              className="mg-act"
              onClick={() => handleCopy(`web-${proj.id}`, proj.projectPath)}
              title="Copy web path"
              aria-label="Copy web path"
            >
              {copiedKey === `web-${proj.id}` ? <Check size={12} /> : <Copy size={12} />}
            </button>
          </div>
          <div className="ops-as-path-row">
            <span className="ops-as-path-k">Android</span>
            <code className="ops-as-path-v" title={proj.androidProjectPath}>{proj.androidProjectPath}</code>
            <button
              type="button"
              className="mg-act"
              onClick={() => handleCopy(`and-${proj.id}`, proj.androidProjectPath)}
              title="Copy Android path"
              aria-label="Copy Android path"
            >
              {copiedKey === `and-${proj.id}` ? <Check size={12} /> : <Copy size={12} />}
            </button>
          </div>
        </div>

        {/* Vertical 3-step Build pipeline */}
        <div className="ops-as-group">
          <div className="ops-as-group__title">Build pipeline</div>
          <div className="ops-as-pipeline">
            {PIPELINE_STEPS.map(step => {
              const isThisBusy = busyCmd === `${proj.id}:${step.command}`;
              const lastResult = step.command === 'build-web'
                ? (proj.lastBuild ? formatRelative(proj.lastBuild) : null)
                : step.command === 'cap-sync'
                  ? (proj.lastSync ? formatRelative(proj.lastSync) : null)
                  : null;
              return (
                <div key={step.command} className="ops-as-step">
                  <span className="ops-as-step__num">{step.num}</span>
                  <div className="ops-as-step__text">
                    <span className="ops-as-step__title">{step.title}</span>
                    <span className="ops-as-step__cmd">
                      <code>{step.cmdText}</code>
                      {lastResult && <span className="ops-as-step__res"> · {lastResult}</span>}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="ops-btn ops-as-run-btn"
                    disabled={!!busyCmd}
                    onClick={() => runCommand(proj.id, step.command)}
                  >
                    {isThisBusy ? <Loader2 size={12} className="ops-spin" /> : <Play size={11} />}
                    Run
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* Emulator & Live reload group */}
        <div className="ops-as-group">
          <div className="ops-as-group__title">Emulator</div>
          <div className="ops-as-emu-acts">
            <button
              type="button"
              className="ops-btn"
              disabled={!!busyCmd}
              onClick={() => runCommand(proj.id, 'start-emulator')}
            >
              {busyCmd === `${proj.id}:start-emulator` ? <Loader2 size={13} className="ops-spin" /> : <Play size={12} />}
              Start emulator{proj.emulatorName ? ` (${proj.emulatorName})` : ''}
            </button>

            {proj.liveReloadActive ? (
              <button
                type="button"
                className="ops-btn ops-ds-delete-btn"
                disabled={!!busyCmd}
                onClick={() => runCommand(proj.id, 'stop-live-reload')}
              >
                {busyCmd === `${proj.id}:stop-live-reload` ? <Loader2 size={13} className="ops-spin" /> : <Square size={12} />}
                Stop live reload
              </button>
            ) : (
              <button
                type="button"
                className="ops-btn ops-btn--primary"
                disabled={!!busyCmd || !proj.emulatorName}
                onClick={() => runCommand(proj.id, 'start-live-reload')}
              >
                {busyCmd === `${proj.id}:start-live-reload` ? <Loader2 size={13} className="ops-spin" /> : <SatelliteDish size={13} />}
                Start live reload
              </button>
            )}
          </div>
        </div>

        {/* Framed Last output console */}
        {output && (
          <div className="ops-as-console">
            <div className="ops-as-console__hdr">
              <div className="ops-as-console__meta">
                <Terminal size={12} aria-hidden="true" />
                <span>Last output</span>
                {proj.lastCommand && <span className="ops-as-console__cmd">· {proj.lastCommand}</span>}
                {proj.updatedAt && <span className="ops-as-console__cmd">· {formatRelative(proj.updatedAt)}</span>}
              </div>
              <button
                type="button"
                className="mg-act"
                onClick={() => handleCopy(`out-${proj.id}`, output)}
                title="Copy output"
                aria-label="Copy output"
              >
                {copiedKey === `out-${proj.id}` ? <Check size={12} /> : <Copy size={12} />}
              </button>
            </div>
            <pre className="ops-as-console__pre">{output}</pre>
          </div>
        )}
      </>
    );
  };

  return (
    <div className={`mg-panel ops-svc-shell ops-as-shell ops-fade-in${!hasProjects && !loading ? ' ops-as-shell--empty' : ''}${hasSideOpen ? ' ops-as-shell--sheet-open' : ''}`}>
      {/* Services-style toolbar */}
      <div className="ops-svc-toolbar">
        {hasProjects && (
          <>
            <div className="ops-svc-toolbar__top">
              <div className="ops-svc-search">
                <Search size={14} strokeWidth={1.6} aria-hidden="true" />
                <input
                  type="text"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Search projects"
                  aria-label="Search projects"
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
                onClick={() => refresh(true)}
                disabled={refreshing}
                title="Refresh projects"
                aria-label="Refresh projects"
              >
                <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
              </button>
            </div>

            <div className="ops-svc-filters" role="tablist" aria-label="Filter projects">
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'all'}
                className={`ops-filter-pill${filter === 'all' ? ' ops-filter-pill--active' : ''}`}
                onClick={() => setFilter('all')}
              >
                All <span className="ops-filter-pill__count">{projects.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filter === 'live'}
                className={`ops-filter-pill${filter === 'live' ? ' ops-filter-pill--active' : ''}`}
                onClick={() => setFilter('live')}
              >
                Live <span className="ops-filter-pill__count">{liveCount}</span>
              </button>
            </div>
          </>
        )}

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh"
            onClick={() => refresh(true)}
            disabled={refreshing}
            title="Refresh projects"
            aria-label="Refresh projects"
          >
            <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
          </button>
          {!hasProjects && (
            <button
              type="button"
              className="mg-act ops-svc-toolbar__refresh-mobile"
              onClick={() => refresh(true)}
              disabled={refreshing}
              title="Refresh projects"
              aria-label="Refresh projects"
            >
              <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
            </button>
          )}
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-btn ops-as-add-desktop"
            onClick={openCreate}
          >
            <Plus size={13} /> Add project
          </button>
        </div>
      </div>

      {error && (
        <div className="ops-lai-err-wrap">
          <div className="ops-sb-error-box" role="alert">
            <AlertTriangle size={16} className="ops-sb-error-box__icon" aria-hidden="true" />
            <div className="ops-sb-error-box__body">
              <div className="ops-sb-error-box__title">Android Studio error</div>
              <p className="ops-sb-error-box__msg">{error}</p>
            </div>
            <button type="button" className="mg-act" onClick={() => setError(null)} aria-label="Dismiss error">
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      {/* Main split: list/empty + optional desktop right inspector/form */}
      <div className={`ops-ow-split${hasSideOpen ? ' ops-ow-split--with-inspector' : ''}`}>
        <div className="ops-ow-list-pane">
          {loading ? (
            <div className="ops-proc-scroll" aria-busy="true">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="ops-sb-row-skel">
                  <span className="ops-skel" style={{ width: 8, height: 8, borderRadius: 999 }} />
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="ops-skel" style={{ width: '40%', height: 13 }} />
                    <span className="ops-skel" style={{ width: '58%', height: 11 }} />
                  </div>
                  <span className="ops-skel" style={{ width: 78, height: 12 }} />
                  <span className="ops-skel" style={{ width: 78, height: 12 }} />
                </div>
              ))}
            </div>
          ) : !hasProjects ? (
            <div className="ops-as-empty">
              <div className="ops-wd-empty__icon">
                <Smartphone size={22} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">No Android projects yet</h2>
              <p className="ops-wd-empty__body">
                Add an Android or Capacitor project to manage builds, live reload and emulators from one place.
              </p>
              <button type="button" className="ops-btn" onClick={openCreate}>
                <Plus size={13} /> Add your first project
              </button>
            </div>
          ) : filtered.length === 0 ? (
            <div className="ops-as-empty">
              <div className="ops-wd-empty__icon">
                <Smartphone size={20} strokeWidth={1.5} />
              </div>
              <h2 className="ops-wd-empty__title">No projects match</h2>
              <p className="ops-wd-empty__body">
                Try another search term or switch back to All.
              </p>
              <button type="button" className="ops-btn" onClick={() => { setSearch(''); setFilter('all'); }}>
                Clear filters
              </button>
            </div>
          ) : (
            <>
              {/* Desktop sentence-case header */}
              <div className="ops-as-hdr">
                <span className="ops-proc-col-btn">Project</span>
                <span className="ops-proc-col-btn ops-proc-col-btn--right">Last build</span>
                <span className="ops-proc-col-btn ops-proc-col-btn--right">Last sync</span>
              </div>

              <div className="ops-proc-scroll">
                {filtered.map(proj => {
                  const isSelected = sideMode !== null && 'id' in sideMode && sideMode.id === proj.id;
                  const isMenuOpen = openMenuId === proj.id;
                  const buildRel = formatRelative(proj.lastBuild);
                  const syncRel = formatRelative(proj.lastSync);

                  return (
                    <React.Fragment key={proj.id}>
                      {/* Desktop 56px row */}
                      <div
                        role="button"
                        tabIndex={0}
                        className={`mg-row ops-as-row${isSelected ? ' ops-lai-row--selected' : ''}${isMenuOpen ? ' ops-as-row--menu-open' : ''}${!proj.enabled ? ' ops-lai-row--dim' : ''}`}
                        onClick={() => setSideMode(isSelected ? null : { kind: 'inspect', id: proj.id })}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setSideMode(isSelected ? null : { kind: 'inspect', id: proj.id });
                          }
                        }}
                      >
                        <div className="ops-as-row__left">
                          <span
                            className={`ops-svc-dot ${proj.liveReloadActive ? 'ops-svc-dot--launching' : 'ops-svc-dot--hollow'}`}
                            aria-hidden="true"
                          />
                          <div className="ops-lai-row__text">
                            <div className="ops-as-row__title-line">
                              <span className="ops-lai-row__name">{proj.name}</span>
                              {proj.liveReloadActive && (
                                <span className="ops-as-live-pill">Live reload</span>
                              )}
                            </div>
                            <span
                              className="ops-lai-row__meta"
                              title={`${proj.projectPath} → ${proj.androidProjectPath}`}
                            >
                              {pathSummary(proj.projectPath, proj.androidProjectPath)}
                            </span>
                          </div>
                        </div>

                        <span className="ops-as-col-time" title={formatUKDate(proj.lastBuild)}>
                          {buildRel}
                        </span>
                        <span className="ops-as-col-time" title={formatUKDate(proj.lastSync)}>
                          {syncRel}
                        </span>

                        {/* Hover/focus More menu */}
                        <div
                          className="ops-as-row__acts"
                          ref={isMenuOpen ? menuRef : undefined}
                          onClick={e => e.stopPropagation()}
                        >
                          <div className="ops-lai-more-wrap">
                            <button
                              type="button"
                              className="mg-act"
                              aria-label={`More actions for ${proj.name}`}
                              aria-expanded={isMenuOpen}
                              onClick={() => setOpenMenuId(isMenuOpen ? null : proj.id)}
                            >
                              <MoreHorizontal size={14} />
                            </button>
                            {isMenuOpen && (
                              <div className="mg-menu ops-sb-row-menu" role="menu">
                                <button type="button" className="mg-menu-item" role="menuitem" onClick={() => openEdit(proj)}>
                                  <Edit2 size={12} /> Edit
                                </button>
                                <button
                                  type="button"
                                  className="mg-menu-item ops-sb-menu-danger"
                                  role="menuitem"
                                  onClick={() => { setOpenMenuId(null); setShowDelete(proj.id); }}
                                >
                                  <Trash2 size={12} /> Delete
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Mobile 56px two-line row */}
                      <button
                        type="button"
                        className={`ops-lai-mobile-row${isSelected ? ' ops-lai-row--selected' : ''}`}
                        onClick={() => setSideMode({ kind: 'inspect', id: proj.id })}
                      >
                        <span className="ops-lai-mobile-row__top">
                          <span
                            className={`ops-svc-dot ${proj.liveReloadActive ? 'ops-svc-dot--launching' : 'ops-svc-dot--hollow'}`}
                            aria-hidden="true"
                          />
                          <span className="ops-lai-row__name">{proj.name}</span>
                          {proj.liveReloadActive && <span className="ops-as-live-pill">Live reload</span>}
                        </span>
                        <span className="ops-lai-mobile-row__meta">
                          {proj.liveReloadActive ? buildRel : `${buildRel} · Idle`}
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Desktop right inspector OR create/edit side panel */}
        {hasSideOpen && (
          <aside className="ops-ow-inspector ops-as-inspector" aria-label="Android project details">
            {sideMode.kind === 'inspect' && inspectedProject && (
              <>
                <div className="ops-ow-inspector__hdr">
                  <div className="ops-as-insp-title-row">
                    <span className="ops-as-insp-name">{inspectedProject.name}</span>
                    {inspectedProject.liveReloadActive && (
                      <span className="ops-as-live-pill">Live reload</span>
                    )}
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <button
                      type="button"
                      className="mg-act"
                      onClick={() => openEdit(inspectedProject)}
                      title="Edit project"
                      aria-label="Edit project"
                    >
                      <Edit2 size={13} />
                    </button>
                    <button
                      type="button"
                      className="mg-act"
                      onClick={() => setSideMode(null)}
                      title="Close"
                      aria-label="Close"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>
                <div className="ops-ow-inspector__body">
                  {renderInspectorBody(inspectedProject)}
                </div>
              </>
            )}

            {sideMode.kind === 'create' && (
              <>
                <div className="ops-ow-inspector__hdr">
                  <span className="ops-as-insp-name">New Android project</span>
                  <button type="button" className="mg-act" onClick={() => { setSideMode(null); resetForm(); }} aria-label="Close">
                    <X size={14} />
                  </button>
                </div>
                <div className="ops-ow-inspector__body">
                  {renderFormFields(false, handleCreate)}
                </div>
              </>
            )}

            {sideMode.kind === 'edit' && editingProject && (
              <>
                <div className="ops-ow-inspector__hdr">
                  <span className="ops-as-insp-name">Edit {editingProject.name}</span>
                  <button
                    type="button"
                    className="mg-act"
                    onClick={() => { setSideMode({ kind: 'inspect', id: editingProject.id }); resetForm(); }}
                    aria-label="Close"
                  >
                    <X size={14} />
                  </button>
                </div>
                <div className="ops-ow-inspector__body">
                  {renderFormFields(true, () => handleEditSave(editingProject.id))}
                </div>
              </>
            )}
          </aside>
        )}
      </div>

      {/* Mobile sticky Add project bar */}
      {!hasSideOpen && (
        <div className="ops-lai-mobile-bar">
          <button type="button" className="ops-btn ops-btn--primary" onClick={openCreate}>
            <Plus size={14} /> Add project
          </button>
        </div>
      )}

      {/* Mobile bottom sheet (inspect) */}
      {sideMode?.kind === 'inspect' && inspectedProject && (
        <div
          className="ops-lai-sheet-overlay ops-as-mobile-only"
          role="presentation"
          onClick={e => { if (e.target === e.currentTarget) setSideMode(null); }}
        >
          <div className="ops-lai-sheet" role="dialog" aria-label={inspectedProject.name}>
            <div className="ops-lai-sheet__hdr">
              <div className="ops-lai-sheet__title-row">
                <h3 className="ops-lai-sheet__name">{inspectedProject.name}</h3>
                {inspectedProject.liveReloadActive && <span className="ops-as-live-pill">Live reload</span>}
              </div>
              <div style={{ display: 'flex', gap: 4 }}>
                <button type="button" className="mg-act" onClick={() => openEdit(inspectedProject)} aria-label="Edit project">
                  <Edit2 size={14} />
                </button>
                <button type="button" className="mg-act" onClick={() => setShowDelete(inspectedProject.id)} aria-label="Delete project">
                  <Trash2 size={14} />
                </button>
                <button type="button" className="mg-act" onClick={() => setSideMode(null)} aria-label="Close">
                  <X size={15} />
                </button>
              </div>
            </div>
            {renderInspectorBody(inspectedProject)}
          </div>
        </div>
      )}

      {/* Mobile full-height sheet (create / edit form) */}
      {sideMode && (sideMode.kind === 'create' || (sideMode.kind === 'edit' && editingProject)) && (
        <div
          className="ops-svc-detail-pane ops-svc-detail-pane--mobile-open"
          role="dialog"
          aria-label={sideMode.kind === 'create' ? 'New Android project' : `Edit ${editingProject?.name}`}
        >
          <div className="ops-sched-sheet-hdr">
            <div className="ops-sched-sheet-titles">
              <h3 className="ops-sched-sheet-name">
                {sideMode.kind === 'create' ? 'New Android project' : `Edit ${editingProject?.name}`}
              </h3>
            </div>
            <button type="button" className="mg-act" onClick={() => { setSideMode(null); resetForm(); }} aria-label="Close">
              <X size={15} />
            </button>
          </div>
          <div className="ops-ow-inspector__body">
            {sideMode.kind === 'create'
              ? renderFormFields(false, handleCreate)
              : renderFormFields(true, () => handleEditSave(editingProject!.id))}
          </div>
        </div>
      )}

      {/* Shared delete confirm dialog */}
      {showDelete && (
        <div className="ops-as-modal-overlay" role="presentation" onClick={() => setShowDelete(null)}>
          <div className="ops-as-modal" role="dialog" aria-modal="true" aria-label="Delete project" onClick={e => e.stopPropagation()}>
            <h3 className="ops-as-modal__title">Delete project?</h3>
            <p className="ops-as-modal__body">
              Remove <strong>{deleteTarget?.name ?? showDelete}</strong> from Android Studio management. No project files are deleted.
            </p>
            <div className="ops-as-modal__acts">
              <button type="button" className="ops-btn" onClick={() => setShowDelete(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="ops-btn ops-ds-delete-btn"
                disabled={busyCmd === `delete:${showDelete}`}
                onClick={() => handleDelete(showDelete)}
              >
                {busyCmd === `delete:${showDelete}`
                  ? <><Loader2 size={12} className="ops-spin" /> Deleting…</>
                  : <><Trash2 size={12} /> Delete</>}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
