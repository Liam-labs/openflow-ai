'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  ArrowLeft, Check, CheckCircle, Copy, Database, Edit2, ExternalLink,
  Loader2, MoreHorizontal, Plus, RefreshCw, Search, Trash2, Wifi, X, XCircle,
} from 'lucide-react';
import type { SupabaseInstance, SupabaseInstanceStatus, SupabaseInstanceType } from '@/lib/supabase-types';
import { DatabaseBrowserPanel } from './DatabaseBrowserPanel';
import { BackupManagementPanel } from './BackupManagementPanel';
import { SqlEditorPanel } from './SqlEditorPanel';
import { TableDataBrowser } from './TableDataBrowser';
import { SupabaseOverviewPanel } from './SupabaseOverviewPanel';
import { SupabaseAuthPanel } from './SupabaseAuthPanel';
import { getSupabaseStudioUrl } from '@/lib/supabase-instance-links';
import { PRODUCT_NAME } from '@/lib/brand';

// ─── Types ────────────────────────────────────────────────────────────────────

type TabKey = 'overview' | 'data' | 'sql' | 'schema' | 'backups' | 'auth';
type TypeFilter = 'all' | 'local' | 'hosted';

interface InstanceFormData {
  name: string;
  type: SupabaseInstanceType;
  url: string;
  projectId: string;
  serviceRoleKeyEnvVar: string;
  anonKeyEnvVar: string;
  notes: string;
}

type ModalState =
  | null
  | { mode: 'add' }
  | { mode: 'edit'; instance: SupabaseInstance };

interface TestResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

const TAB_LABELS: Record<TabKey, string> = {
  overview: 'Overview',
  data: 'Data',
  sql: 'SQL',
  schema: 'Schema',
  backups: 'Backups',
  auth: 'Auth',
};

const ALL_TABS: TabKey[] = ['overview', 'data', 'sql', 'schema', 'backups', 'auth'];

// ─── Helpers ──────────────────────────────────────────────────────────────────

function statusDotClass(status: SupabaseInstanceStatus): string {
  if (status === 'online') return 'ops-svc-dot--ok';
  if (status === 'offline' || status === 'error') return 'ops-svc-dot--bad';
  return 'ops-svc-dot--off';
}

function cleanAddress(url: string): string {
  return url.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

// ─── Add/Edit Modal ───────────────────────────────────────────────────────────

function AddEditModal({ initialData, onSave, onClose }: {
  initialData?: SupabaseInstance;
  onSave: (data: InstanceFormData) => Promise<void>;
  onClose: () => void;
}) {
  const [form, setForm] = useState<InstanceFormData>({
    name: initialData?.name ?? '',
    type: initialData?.type ?? 'hosted',
    url: initialData?.connection.url ?? '',
    projectId: initialData?.connection.projectId ?? '',
    serviceRoleKeyEnvVar: initialData?.connection.serviceRoleKeyEnvVar ?? 'SUPABASE_SECRET_KEY',
    anonKeyEnvVar: initialData?.connection.anonKeyEnvVar ?? 'SUPABASE_PUBLISHABLE_KEY',
    notes: initialData?.notes ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof InstanceFormData, string>>>({});

  const prevType = useRef(form.type);
  useEffect(() => {
    if (prevType.current === form.type) return;
    prevType.current = form.type;
    const localDefault = 'http://127.0.0.1:54321';
    const isDefault = form.url === '' || form.url === localDefault || form.url === 'https://';
    if (isDefault) {
      setForm(f => ({ ...f, url: f.type === 'local' ? localDefault : 'https://' }));
    }
  }, [form.type, form.url]);

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [onClose]);

  function validate(): boolean {
    const errs: Partial<Record<keyof InstanceFormData, string>> = {};
    if (!form.name.trim()) errs.name = 'Name is required';
    if (!form.url.trim()) {
      errs.url = 'URL is required';
    } else {
      try { new URL(form.url); } catch { errs.url = 'Must be a valid URL'; }
    }
    if (!form.serviceRoleKeyEnvVar.trim()) errs.serviceRoleKeyEnvVar = 'Required';
    setErrors(errs);
    return Object.keys(errs).length === 0;
  }

  async function handleTest() {
    if (!validate()) return;
    setTesting(true);
    setTestResult(null);
    try {
      const body: Record<string, unknown> = {
        action: 'test-connection',
        url: form.url,
        serviceRoleKeyEnvVar: form.serviceRoleKeyEnvVar,
      };
      if (initialData?.id) body.id = initialData.id;
      const res = await fetch('/api/supabase/instances', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.success) {
        setTestResult({ ok: true, latencyMs: data.data?.latencyMs });
      } else {
        setTestResult({ ok: false, error: data.error?.message ?? 'Connection failed' });
      }
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : 'Network error' });
    } finally {
      setTesting(false);
    }
  }

  async function handleSave() {
    if (!validate()) return;
    setSaving(true);
    try {
      await onSave(form);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div
      className="sdb-modal-overlay"
      role="presentation"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        className="sdb-modal"
        role="dialog"
        aria-modal="true"
        aria-label={initialData ? 'Edit Instance' : 'Add Instance'}
      >
        <header className="sdb-modal__header">
          <h3 className="sdb-modal__title">
            {initialData ? 'Edit Instance' : 'Add Supabase Instance'}
          </h3>
          <button className="sdb-modal__close" onClick={onClose} aria-label="Close">✕</button>
        </header>

        <div className="sdb-modal__body">
          <label className="sdb-form-field">
            <span className="sdb-form-label">Name</span>
            <input
              className={`sdb-form-input${errors.name ? ' sdb-form-input--error' : ''}`}
              value={form.name}
              onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
              placeholder="Production"
              autoFocus
            />
            {errors.name && <span className="sdb-form-error">{errors.name}</span>}
          </label>

          <fieldset className="sdb-form-field">
            <legend className="sdb-form-label">Type</legend>
            <div className="sdb-form-radio-group">
              {(['hosted', 'local'] as SupabaseInstanceType[]).map(t => (
                <label key={t} className="sdb-form-radio">
                  <input
                    type="radio"
                    name="instance-type"
                    value={t}
                    checked={form.type === t}
                    onChange={() => setForm(f => ({ ...f, type: t }))}
                  />
                  <span>{t === 'hosted' ? 'Hosted' : 'Local'}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <label className="sdb-form-field">
            <span className="sdb-form-label">URL</span>
            <input
              className={`sdb-form-input${errors.url ? ' sdb-form-input--error' : ''}`}
              value={form.url}
              onChange={e => setForm(f => ({ ...f, url: e.target.value }))}
              placeholder={form.type === 'local' ? 'http://127.0.0.1:54321' : 'https://xxx.supabase.co'}
            />
            {errors.url && <span className="sdb-form-error">{errors.url}</span>}
          </label>

          {form.type === 'hosted' && (
            <label className="sdb-form-field">
              <span className="sdb-form-label">Project Ref</span>
              <input
                className="sdb-form-input sdb-form-input--mono"
                value={form.projectId}
                onChange={e => setForm(f => ({ ...f, projectId: e.target.value }))}
                placeholder="qqtnarwcseqrykricaug"
              />
            </label>
          )}

          <label className="sdb-form-field">
            <span className="sdb-form-label">Service Role Key Env Var</span>
            <input
              className={`sdb-form-input sdb-form-input--mono${errors.serviceRoleKeyEnvVar ? ' sdb-form-input--error' : ''}`}
              value={form.serviceRoleKeyEnvVar}
              onChange={e => setForm(f => ({ ...f, serviceRoleKeyEnvVar: e.target.value }))}
              placeholder="SUPABASE_SECRET_KEY"
            />
            <span className="sdb-form-hint">Reads from ~/.secrets at runtime</span>
            {errors.serviceRoleKeyEnvVar && <span className="sdb-form-error">{errors.serviceRoleKeyEnvVar}</span>}
          </label>
        </div>

        <footer className="sdb-modal__footer">
          <div className="sdb-modal__test-area">
            <button className="sdb-modal__test-btn" onClick={handleTest} disabled={testing}>
              {testing ? <Loader2 size={11} className="ops-spin" /> : <Wifi size={11} />}
              {testing ? 'Testing…' : 'Test Connection'}
            </button>
            {testResult && (
              <span className={`sdb-modal__test-result sdb-modal__test-result--${testResult.ok ? 'ok' : 'fail'}`}>
                {testResult.ok ? (
                  <><CheckCircle size={11} /> Connected{testResult.latencyMs != null ? ` (${testResult.latencyMs}ms)` : ''}</>
                ) : (
                  <><XCircle size={11} /> {testResult.error ?? 'Failed'}</>
                )}
              </span>
            )}
          </div>
          <div className="sdb-modal__actions">
            <button className="sdb-modal__cancel-btn" onClick={onClose}>Cancel</button>
            <button className="sdb-modal__save-btn" onClick={handleSave} disabled={saving}>
              {saving && <Loader2 size={11} className="ops-spin" />}
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

// ─── Delete Confirm Modal ─────────────────────────────────────────────────────

function DeleteConfirmModal({
  instanceName,
  onConfirm,
  onCancel,
}: {
  instanceName: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="sdb-modal-overlay"
      role="presentation"
      onClick={e => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <div className="sdb-modal sdb-modal--danger" role="dialog" aria-modal="true">
        <header className="sdb-modal__header">
          <h3 className="sdb-modal__title">Delete Instance</h3>
          <button className="sdb-modal__close" onClick={onCancel} aria-label="Close">✕</button>
        </header>
        <div className="sdb-modal__body sdb-modal__body--danger">
          <div className="sdb-delete-warning">
            <Trash2 size={28} className="sdb-delete-warning__icon" />
            <p className="sdb-delete-warning__text">
              Remove <strong>{instanceName}</strong> from {PRODUCT_NAME}?
            </p>
            <p className="sdb-delete-warning__sub">
              This only removes the registration. Your Supabase project and data are unaffected.
            </p>
          </div>
        </div>
        <footer className="sdb-modal__footer">
          <div style={{ flex: 1 }} />
          <div className="sdb-modal__actions">
            <button className="sdb-modal__cancel-btn" onClick={onCancel}>Cancel</button>
            <button className="sdb-modal__delete-btn" onClick={onConfirm}>
              <Trash2 size={11} /> Delete
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

// ─── Panel Error (exported for sub-panels) ───────────────────────────────────

export function PanelError({
  title = 'Failed to load',
  detail,
  onRetry,
}: {
  title?: string;
  detail?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="ops-sb-error-box" role="alert">
      <XCircle size={16} className="ops-sb-error-box__icon" aria-hidden="true" />
      <div className="ops-sb-error-box__body">
        <div className="ops-sb-error-box__title">{title}</div>
        {detail && <p className="ops-sb-error-box__msg">{detail}</p>}
      </div>
      {onRetry && (
        <button type="button" className="ops-btn" onClick={onRetry}>
          <RefreshCw size={12} /> Retry
        </button>
      )}
    </div>
  );
}

// ─── Slug helpers (exported for testing) ─────────────────────────────────────

export function supabaseInstanceSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/ /g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

export function resolveSupabaseInstanceToken(
  instances: { id: string; name: string }[],
  token: string,
): string | null {
  if (!token) return null;
  const byId = instances.find(i => i.id === token);
  if (byId) return byId.id;
  const bySlug = instances.find(i => supabaseInstanceSlug(i.name) === token);
  return bySlug?.id ?? null;
}

// ─── Main Component ───────────────────────────────────────────────────────────

export interface SupabaseSectionProps {
  /** Pre-select an instance on mount (accepts either the UUID or the backup-script slug). */
  initialInstanceId?: string;
  /** Pre-open a tab for the selected instance on mount. */
  initialTab?: TabKey;
  /** Report live counts to the Operations topbar. */
  onSummaryChange?: (summary: { total: number; online: number } | null) => void;
}

export function SupabaseSection({
  initialInstanceId,
  initialTab,
  onSummaryChange,
}: SupabaseSectionProps = {}) {
  const [instances, setInstances] = useState<SupabaseInstance[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [tabs, setTabs] = useState<Map<string, TabKey>>(new Map());
  const [initialNavApplied, setInitialNavApplied] = useState(false);

  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const [modalState, setModalState] = useState<ModalState>(null);
  const [deleteModal, setDeleteModal] = useState<{ id: string; name: string } | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverResult, setDiscoverResult] = useState<{ discovered: number; registered: number } | null>(null);

  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  const fetchInstances = useCallback(async (showRefresh = false) => {
    if (showRefresh) setRefreshing(true);
    try {
      const res = await fetch('/api/supabase/instances', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data.success && data.data?.instances) {
        setInstances(data.data.instances as SupabaseInstance[]);
      }
    } catch { /* silent */ }
    finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchInstances();
  }, [fetchInstances]);

  useEffect(() => {
    if (!openMenuId) return;
    const onDown = (e: MouseEvent) => {
      if (menuContainerRef.current && !menuContainerRef.current.contains(e.target as Node)) {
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
    if (initialNavApplied) return;
    if (instances.length === 0) return;
    if (!initialInstanceId) return;
    const resolvedId = resolveSupabaseInstanceToken(instances, initialInstanceId);
    if (resolvedId) {
      setSelectedId(resolvedId);
      setMobileDetailOpen(true);
      if (initialTab) {
        setTabs(prev => { const n = new Map(prev); n.set(resolvedId, initialTab); return n; });
      }
    }
    setInitialNavApplied(true);
  }, [instances, initialInstanceId, initialTab, initialNavApplied]);

  // Auto-select first online (or first) instance on desktop without opening the mobile sheet
  useEffect(() => {
    if (initialInstanceId && !initialNavApplied) return;
    if (instances.length > 0 && selectedId === null) {
      const preferred = instances.find(i => i.status === 'online') ?? instances[0];
      setSelectedId(preferred.id);
    }
  }, [instances, selectedId, initialInstanceId, initialNavApplied]);

  const onlineCount = useMemo(() => instances.filter(i => i.status === 'online').length, [instances]);
  const localCount = useMemo(() => instances.filter(i => i.type === 'local').length, [instances]);
  const hostedCount = useMemo(() => instances.filter(i => i.type === 'hosted').length, [instances]);

  useEffect(() => {
    if (!loading) {
      onSummaryChange?.({ total: instances.length, online: onlineCount });
    } else {
      onSummaryChange?.(null);
    }
  }, [loading, instances.length, onlineCount, onSummaryChange]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return instances.filter(i => {
      if (typeFilter !== 'all' && i.type !== typeFilter) return false;
      if (!q) return true;
      return (
        i.name.toLowerCase().includes(q)
        || i.connection.url.toLowerCase().includes(q)
        || (i.connection.projectId || '').toLowerCase().includes(q)
      );
    });
  }, [instances, typeFilter, search]);

  const localRows = useMemo(() => filtered.filter(i => i.type === 'local'), [filtered]);
  const hostedRows = useMemo(() => filtered.filter(i => i.type === 'hosted'), [filtered]);

  const selectedInstance = useMemo(
    () => instances.find(i => i.id === selectedId) ?? instances[0] ?? null,
    [instances, selectedId],
  );

  const handleSelect = useCallback((id: string) => {
    setSelectedId(id);
    setMobileDetailOpen(true);
    setOpenMenuId(null);
  }, []);

  const handleTabChange = useCallback((id: string, tab: TabKey) => {
    setTabs(prev => { const n = new Map(prev); n.set(id, tab); return n; });
  }, []);

  const handleEdit = useCallback((inst: SupabaseInstance) => {
    setModalState({ mode: 'edit', instance: inst });
    setOpenMenuId(null);
  }, []);

  const handleDeleteStart = useCallback((inst: SupabaseInstance) => {
    setDeleteModal({ id: inst.id, name: inst.name });
    setOpenMenuId(null);
  }, []);

  const handleDeleteConfirm = useCallback(async () => {
    if (!deleteModal) return;
    const { id } = deleteModal;
    setDeleteModal(null);
    try {
      await fetch(`/api/supabase/instances?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      setInstances(prev => prev.filter(i => i.id !== id));
      if (selectedId === id) {
        setSelectedId(null);
        setMobileDetailOpen(false);
      }
    } catch { /* silent */ }
  }, [deleteModal, selectedId]);

  const handleTestContext = useCallback(async (id: string) => {
    setOpenMenuId(null);
    try {
      await fetch('/api/supabase/instances', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'test', id }),
      });
      fetchInstances(false);
    } catch { /* silent */ }
  }, [fetchInstances]);

  const handleDiscover = useCallback(async () => {
    setDiscoverLoading(true);
    setDiscoverResult(null);
    try {
      const res = await fetch('/api/supabase/discover', { method: 'POST' });
      const data = await res.json();
      if (data.success) {
        const result = { discovered: data.data?.discovered ?? 0, registered: data.data?.registered ?? 0 };
        setDiscoverResult(result);
        if (result.registered > 0) fetchInstances(false);
      }
    } catch { /* silent */ }
    finally { setDiscoverLoading(false); }
  }, [fetchInstances]);

  const handleSaveInstance = useCallback(async (formData: InstanceFormData) => {
    const existingId = modalState?.mode === 'edit' ? modalState.instance.id : undefined;
    const body: Record<string, unknown> = {
      name: formData.name,
      type: formData.type,
      url: formData.url,
      serviceRoleKeyEnvVar: formData.serviceRoleKeyEnvVar,
      anonKeyEnvVar: formData.anonKeyEnvVar,
    };
    if (formData.projectId) body.projectId = formData.projectId;
    if (formData.notes) body.notes = formData.notes;
    if (existingId) body.id = existingId;

    try {
      const res = await fetch('/api/supabase/instances', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.success) {
        setModalState(null);
        fetchInstances(false);
      }
    } catch { /* silent */ }
  }, [modalState, fetchInstances]);

  const handleCopyUrl = useCallback(async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch { /* silent */ }
  }, []);

  const renderInstanceRow = (inst: SupabaseInstance) => {
    const isSelected = selectedInstance?.id === inst.id;
    const isMenuOpen = openMenuId === inst.id;
    const addr = cleanAddress(inst.connection.url);
    const tip = inst.statusDetail || inst.connection.url;

    return (
      <div
        key={inst.id}
        role="button"
        tabIndex={0}
        className={`mg-row ops-sb-row${isSelected ? ' ops-ow-row--selected' : ''}${isMenuOpen ? ' ops-sb-row--menu-open' : ''}`}
        title={tip}
        onClick={() => handleSelect(inst.id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelect(inst.id);
          }
        }}
      >
        <span className={`ops-svc-dot ${statusDotClass(inst.status)}`} aria-hidden="true" />
        <div className="ops-sb-row__text">
          <span className="ops-sb-row__name">{inst.name}</span>
          <span className="ops-sb-row__addr">{addr}</span>
        </div>
        <span className="ops-ds-tag">{inst.type === 'hosted' ? 'Hosted' : 'Local'}</span>
        <div className="ops-sb-row__more" ref={isMenuOpen ? menuContainerRef : undefined}>
          <button
            type="button"
            className="mg-act"
            aria-label={`Options for ${inst.name}`}
            aria-expanded={isMenuOpen}
            onClick={e => {
              e.stopPropagation();
              setOpenMenuId(isMenuOpen ? null : inst.id);
            }}
          >
            <MoreHorizontal size={14} />
          </button>
          {isMenuOpen && (
            <div className="mg-menu ops-sb-row-menu" role="menu" onClick={e => e.stopPropagation()}>
              <button type="button" className="mg-menu-item" role="menuitem" onClick={() => handleEdit(inst)}>
                <Edit2 size={12} /> Edit
              </button>
              <button type="button" className="mg-menu-item" role="menuitem" onClick={() => handleTestContext(inst.id)}>
                <Wifi size={12} /> Test connection
              </button>
              <button
                type="button"
                className="mg-menu-item ops-sb-menu-danger"
                role="menuitem"
                onClick={() => handleDeleteStart(inst)}
              >
                <Trash2 size={12} /> Delete
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  const isSelectedOffline = selectedInstance
    ? selectedInstance.status === 'offline' || selectedInstance.status === 'error'
    : false;
  const activeTab: TabKey = selectedInstance ? (tabs.get(selectedInstance.id) ?? 'overview') : 'overview';
  const launchUrl = selectedInstance ? getSupabaseStudioUrl(selectedInstance) : '';
  const modalInstance = modalState?.mode === 'edit' ? modalState.instance : undefined;

  return (
    <div className="mg-panel ops-svc-shell ops-sb-shell ops-fade-in">
      {/* Services-style toolbar */}
      <div className="ops-svc-toolbar">
        <div className="ops-svc-toolbar__top">
          <div className="ops-svc-search">
            <Search size={14} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search instances"
              aria-label="Search instances"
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
            className="ops-btn ops-btn--primary ops-sched-new-mobile"
            onClick={() => setModalState({ mode: 'add' })}
          >
            <Plus size={13} /> Add
          </button>
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh-mobile"
            onClick={() => fetchInstances(true)}
            disabled={refreshing}
            title="Refresh instances"
            aria-label="Refresh instances"
          >
            <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
          </button>
        </div>

        <div className="ops-svc-filters" role="tablist" aria-label="Filter Supabase instances">
          <button
            type="button"
            role="tab"
            aria-selected={typeFilter === 'all'}
            className={`ops-filter-pill${typeFilter === 'all' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            All <span className="ops-filter-pill__count">{instances.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={typeFilter === 'local'}
            className={`ops-filter-pill${typeFilter === 'local' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setTypeFilter('local')}
          >
            Local <span className="ops-filter-pill__count">{localCount}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={typeFilter === 'hosted'}
            className={`ops-filter-pill${typeFilter === 'hosted' ? ' ops-filter-pill--active' : ''}`}
            onClick={() => setTypeFilter('hosted')}
          >
            Hosted <span className="ops-filter-pill__count">{hostedCount}</span>
          </button>
        </div>

        <div className="ops-sched-toolbar__right">
          <button
            type="button"
            className="ops-btn ops-sb-discover-btn"
            onClick={handleDiscover}
            disabled={discoverLoading}
            title="Auto-discover Supabase projects"
          >
            {discoverLoading ? <Loader2 size={13} className="ops-spin" /> : <Search size={13} />}
            Discover
          </button>
          <button
            type="button"
            className="ops-btn ops-btn--primary ops-sched-new-btn"
            onClick={() => setModalState({ mode: 'add' })}
          >
            <Plus size={13} /> Add
          </button>
          <button
            type="button"
            className="mg-act ops-svc-toolbar__refresh"
            onClick={() => fetchInstances(true)}
            disabled={refreshing}
            title="Refresh instances"
            aria-label="Refresh instances"
          >
            <RefreshCw size={14} className={refreshing ? 'ops-spin' : undefined} />
          </button>
        </div>
      </div>

      {/* Discover toast */}
      {discoverResult && (
        <div className="ops-sb-toast" role="status">
          <CheckCircle size={13} />
          <span>
            {discoverResult.registered > 0
              ? `Registered ${discoverResult.registered} new ${discoverResult.registered === 1 ? 'instance' : 'instances'}.`
              : 'No new instances found.'}
          </span>
          <button
            type="button"
            className="mg-act"
            onClick={() => setDiscoverResult(null)}
            aria-label="Dismiss notice"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Master-detail split */}
      {loading ? (
        <div className="ops-sb-split" aria-busy="true">
          <div className="ops-sb-master">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="ops-sb-row-skel">
                <span className="ops-skel" style={{ width: 8, height: 8, borderRadius: 999 }} />
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span className="ops-skel" style={{ width: '58%', height: 13 }} />
                  <span className="ops-skel" style={{ width: '76%', height: 11 }} />
                </div>
                <span className="ops-skel" style={{ width: 48, height: 20, borderRadius: 999 }} />
              </div>
            ))}
          </div>
          <div className="ops-sb-detail">
            <div className="ops-sb-overview">
              <div className="ops-sb-tiles">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="ops-tile ops-sb-tile-skel">
                    <span className="ops-skel" style={{ width: '48%', height: 12 }} />
                    <span className="ops-skel" style={{ width: '60%', height: 24, marginTop: 8 }} />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      ) : instances.length === 0 ? (
        <div className="ops-wd-empty">
          <div className="ops-wd-empty__icon">
            <Database size={22} strokeWidth={1.5} />
          </div>
          <h2 className="ops-wd-empty__title">No instances registered</h2>
          <p className="ops-wd-empty__body">
            Discover local stacks or add a hosted Supabase project to monitor it here.
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="ops-btn" onClick={handleDiscover} disabled={discoverLoading}>
              {discoverLoading ? <Loader2 size={13} className="ops-spin" /> : <Search size={13} />}
              Discover
            </button>
            <button type="button" className="ops-btn ops-btn--primary" onClick={() => setModalState({ mode: 'add' })}>
              <Plus size={13} /> Add instance
            </button>
          </div>
        </div>
      ) : (
        <div className="ops-sb-split">
          {/* Left master list */}
          <div className="ops-sb-master" role="region" aria-label="Supabase instances">
            {filtered.length === 0 ? (
              <div className="ops-wd-empty">
                <div className="ops-wd-empty__icon">
                  <Database size={20} strokeWidth={1.5} />
                </div>
                <h2 className="ops-wd-empty__title">No instances match</h2>
                <p className="ops-wd-empty__body">
                  Try another search term or clear the active filter.
                </p>
                <button
                  type="button"
                  className="ops-btn"
                  onClick={() => { setSearch(''); setTypeFilter('all'); }}
                >
                  Clear filters
                </button>
              </div>
            ) : (
              <>
                {localRows.length > 0 && (
                  <div className="ops-sb-group">
                    <div className="ops-sb-group-hdr">Local</div>
                    {localRows.map(renderInstanceRow)}
                  </div>
                )}
                {hostedRows.length > 0 && (
                  <div className="ops-sb-group">
                    <div className="ops-sb-group-hdr">Hosted</div>
                    {hostedRows.map(renderInstanceRow)}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Right detail pane (desktop split, mobile full-height sheet when open) */}
          <div className={`ops-sb-detail${mobileDetailOpen ? ' ops-sb-detail--mobile-open' : ''}`}>
            {selectedInstance ? (
              <>
                <div className="ops-sb-detail-hdr">
                  <div className="ops-sb-detail-hdr__left">
                    <button
                      type="button"
                      className="mg-act ops-sb-back"
                      onClick={() => setMobileDetailOpen(false)}
                      aria-label="Back to instances"
                    >
                      <ArrowLeft size={16} />
                    </button>
                    <div className="ops-sb-detail-titles">
                      <div className="ops-sb-detail-title-row">
                        <span
                          className={`ops-svc-dot ${statusDotClass(selectedInstance.status)}`}
                          aria-hidden="true"
                        />
                        <h3 className="ops-sb-detail-name">{selectedInstance.name}</h3>
                        <span className="ops-ds-tag">
                          {selectedInstance.type === 'hosted' ? 'Hosted' : 'Local'}
                        </span>
                      </div>
                      <div className="ops-sb-url-row">
                        <span className="ops-sb-url" title={selectedInstance.connection.url}>
                          {cleanAddress(selectedInstance.connection.url)}
                        </span>
                        <button
                          type="button"
                          className="mg-act ops-sb-copy-btn"
                          onClick={() => handleCopyUrl(selectedInstance.connection.url)}
                          title={copiedUrl ? 'Copied URL' : 'Copy URL'}
                          aria-label="Copy URL"
                        >
                          {copiedUrl ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="ops-sb-detail-hdr__right">
                    <a
                      href={launchUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ops-btn ops-sb-launch-btn"
                    >
                      <ExternalLink size={13} />
                      <span>{selectedInstance.type === 'local' ? 'Studio' : 'Dashboard'}</span>
                    </a>
                  </div>
                </div>

                {/* Kit .ops-sd__tabs in sentence case — hidden when instance is offline */}
                {!isSelectedOffline && (
                  <div className="ops-sd__tabs ops-sb-tabs" role="tablist" aria-label={`${selectedInstance.name} sections`}>
                    {ALL_TABS.map(tab => (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        aria-selected={activeTab === tab}
                        className={`ops-sd__tab${activeTab === tab ? ' ops-sd__tab--active' : ''}`}
                        onClick={() => handleTabChange(selectedInstance.id, tab)}
                      >
                        {TAB_LABELS[tab]}
                      </button>
                    ))}
                  </div>
                )}

                {/* Tab body */}
                <div className="ops-sb-detail-body">
                  {(isSelectedOffline || activeTab === 'overview') && (
                    <SupabaseOverviewPanel
                      instanceId={selectedInstance.id}
                      instanceName={selectedInstance.name}
                      instanceStatus={selectedInstance.status}
                      statusDetail={selectedInstance.statusDetail}
                      onRetryInstance={() => handleTestContext(selectedInstance.id)}
                    />
                  )}
                  {!isSelectedOffline && activeTab === 'data' && (
                    <div className="ops-sb-tab-fill">
                      <TableDataBrowser instanceId={selectedInstance.id} />
                    </div>
                  )}
                  {!isSelectedOffline && activeTab === 'sql' && (
                    <div className="ops-sb-tab-fill">
                      <SqlEditorPanel instanceId={selectedInstance.id} />
                    </div>
                  )}
                  {!isSelectedOffline && activeTab === 'schema' && (
                    <div className="ops-sb-tab-scroll">
                      <DatabaseBrowserPanel instanceId={selectedInstance.id} />
                    </div>
                  )}
                  {!isSelectedOffline && activeTab === 'backups' && (
                    <div className="ops-sb-tab-scroll">
                      <BackupManagementPanel instanceId={selectedInstance.id} />
                    </div>
                  )}
                  {!isSelectedOffline && activeTab === 'auth' && (
                    <div className="ops-sb-tab-scroll">
                      <SupabaseAuthPanel instanceId={selectedInstance.id} />
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="ops-wd-empty">
                <div className="ops-wd-empty__icon">
                  <Database size={20} strokeWidth={1.5} />
                </div>
                <h2 className="ops-wd-empty__title">Select an instance</h2>
                <p className="ops-wd-empty__body">
                  Choose a local or hosted Supabase instance on the left to inspect its status and data.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {modalState !== null && (
        <AddEditModal
          initialData={modalInstance}
          onSave={handleSaveInstance}
          onClose={() => setModalState(null)}
        />
      )}

      {deleteModal !== null && (
        <DeleteConfirmModal
          instanceName={deleteModal.name}
          onConfirm={handleDeleteConfirm}
          onCancel={() => setDeleteModal(null)}
        />
      )}
    </div>
  );
}
