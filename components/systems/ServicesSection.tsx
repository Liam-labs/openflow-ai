'use client';

import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  Server, RefreshCw, Search, ChevronDown, GripVertical, HardDrive,
  Globe, Wrench, Brain, Activity, Network, Bot, Code2, Zap, Film,
} from 'lucide-react';
import { ServiceDetail } from './ServiceDetail';
import {
  DndContext, DragOverlay, useSensor, useSensors, PointerSensor,
  useDraggable, useDroppable,
} from '@dnd-kit/core';
import type { DragStartEvent, DragEndEvent } from '@dnd-kit/core';
import { useEventStream } from '@/lib/contexts/EventStreamContext';
import { useToast } from '@/lib/contexts/ToastContext';
import type { Project, PM2Process, PM2Response, ProjectCategory } from '@/lib/types';
import type { SystemsNavState, ContextPanelEntity, ServiceTab } from './systems-types';

interface ServiceRow {
  id: string;
  name: string;
  status: string;
  category: string;
  port: number | null;
  pid: number | null;
  uptime: string;
  cpu: number | null;
  memory: string;
  memoryBytes: number | null;
  restarts: number | null;
  pm2Name: string | null;
  project: Project;
  pm2: PM2Process | null;
}

function fmtMem(bytes: number | null): string {
  if (bytes === null) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function mergeRows(projects: Project[], processes: PM2Process[]): ServiceRow[] {
  const pm2Map = new Map<string, PM2Process>(processes.map(p => [p.name, p]));
  return projects
    .filter(p => p.server)
    .map(project => {
      const pm2Name = project.server?.pm2Name ?? null;
      const proc = pm2Name ? pm2Map.get(pm2Name) ?? null : null;
      const status = proc?.status ?? 'stopped';
      return {
        id: project.id,
        name: project.name,
        status,
        category: project.category,
        port: proc?.port ?? project.server?.port ?? null,
        pid: proc?.pid ?? null,
        uptime: proc?.uptimeFormatted ?? '—',
        cpu: proc?.cpu ?? null,
        memory: fmtMem(proc?.memory ?? null),
        memoryBytes: proc?.memory ?? null,
        restarts: proc?.restarts ?? null,
        pm2Name,
        project,
        pm2: proc,
      };
    });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type LucideIcon = React.ComponentType<any>;

const CATEGORY_ICONS: Record<string, LucideIcon> = {
  development: Code2,
  automation: Zap,
  media: Film,
  ai: Brain,
  monitoring: Activity,
  infrastructure: Network,
  agent: Bot,
  service: Server,
  server: HardDrive,
  tool: Wrench,
  site: Globe,
  api: Code2,
  default: Server,
};

function catIcon(cat: string): LucideIcon {
  return CATEGORY_ICONS[cat.toLowerCase()] ?? CATEGORY_ICONS.default;
}

function ServiceStatusPill({ status }: { status: string }) {
  if (status === 'online') {
    return (
      <span className="ops-pill ops-pill--online">
        <span className="ops-pill__dot" />
        Online
      </span>
    );
  }
  if (status === 'errored') {
    return (
      <span className="ops-pill ops-pill--danger">
        <span className="ops-pill__dot" />
        Errored
      </span>
    );
  }
  if (status === 'launching' || status === 'starting') {
    return (
      <span className="ops-pill">
        <span className="ops-pill__dot" />
        Starting
      </span>
    );
  }
  // Stopped rows do NOT show a pill (removes wall of 29 identical grey pills)
  return null;
}

function SvcRowItem({
  row, selected, onClick, onRename, dragHandleProps,
}: {
  row: ServiceRow;
  selected: boolean;
  onClick: () => void;
  onRename: (row: ServiceRow, newName: string) => Promise<void>;
  dragHandleProps?: React.HTMLAttributes<HTMLSpanElement>;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [editValue, setEditValue] = useState(row.name);
  const [isSaving, setIsSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const isOnline = row.status === 'online';
  const isErrored = row.status === 'errored';
  const isStopped = row.status === 'stopped';

  const dotClass = isOnline
    ? 'ops-svc-dot--online'
    : isErrored
    ? 'ops-svc-dot--errored'
    : isStopped
    ? 'ops-svc-dot--hollow'
    : 'ops-svc-dot--launching';

  const startEdit = (e: React.MouseEvent) => {
    e.stopPropagation();
    setEditValue(row.name);
    setIsEditing(true);
    setTimeout(() => { inputRef.current?.select(); }, 10);
  };

  const cancelEdit = () => {
    setIsEditing(false);
    setEditValue(row.name);
  };

  const commitEdit = async () => {
    const trimmed = editValue.trim();
    if (!trimmed || trimmed === row.name) { cancelEdit(); return; }
    setIsSaving(true);
    try {
      await onRename(row, trimmed);
    } finally {
      setIsSaving(false);
      setIsEditing(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); void commitEdit(); }
    if (e.key === 'Escape') { cancelEdit(); }
  };

  return (
    <div
      className={`ops-svc-item${selected ? ' mg-row--selected' : ''}${isStopped ? ' ops-svc-item--stopped' : ''}`}
      onClick={isEditing ? undefined : onClick}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onKeyDown={isEditing ? undefined : e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick(); }
      }}
    >
      {dragHandleProps && (
        <span
          className="ops-svc-drag"
          {...dragHandleProps}
          aria-label="Drag to reorder"
          onClick={e => e.stopPropagation()}
        >
          <GripVertical size={12} strokeWidth={1.5} />
        </span>
      )}

      <span className={`ops-svc-dot ${dotClass}`} aria-hidden="true" />

      {isEditing ? (
        <input
          ref={inputRef}
          className="ops-svc-item__input"
          value={editValue}
          onChange={e => setEditValue(e.target.value)}
          onBlur={() => void commitEdit()}
          onKeyDown={handleKeyDown}
          disabled={isSaving}
          aria-label="Rename service"
          onClick={e => e.stopPropagation()}
        />
      ) : (
        <span
          className="ops-svc-item__name"
          title={row.name}
          onDoubleClick={startEdit}
        >
          {row.name}
        </span>
      )}

      {!isEditing && row.port !== null && (
        <span className="ops-svc-item__port">:{row.port}</span>
      )}

      {!isEditing && <ServiceStatusPill status={row.status} />}
    </div>
  );
}

function DraggableSvcRow({
  row, selected, onClick, onRename,
}: {
  row: ServiceRow;
  selected: boolean;
  onClick: () => void;
  onRename: (row: ServiceRow, newName: string) => Promise<void>;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: row.id,
    data: { row },
  });

  return (
    <div ref={setNodeRef} style={isDragging ? { opacity: 0.25 } : undefined}>
      <SvcRowItem
        row={row}
        selected={selected}
        onClick={onClick}
        onRename={onRename}
        dragHandleProps={{ ...attributes, ...listeners }}
      />
    </div>
  );
}

function DroppableGroupBody({
  category, children, activeDragCategory,
}: {
  category: string;
  children: React.ReactNode;
  activeDragCategory: string | null;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `group:${category}` });
  const isDifferentGroup = activeDragCategory !== null && activeDragCategory !== category;

  return (
    <div
      ref={setNodeRef}
      className={`ops-svc-cat-body${isOver && isDifferentGroup ? ' ops-svc-cat-body--drop' : ''}`}
    >
      {children}
    </div>
  );
}

const STATUS_FILTERS = [
  { value: 'all',     label: 'All' },
  { value: 'online',  label: 'Online' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'errored', label: 'Errored' },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]['value'];

interface ServicesSectionProps {
  onNavigate: (partial: Partial<SystemsNavState>) => void;
  onEntitySelect: (entity: ContextPanelEntity) => void;
  onSummaryChange?: (summary: { online: number; total: number }) => void;
}

export function ServicesSection({ onNavigate, onEntitySelect, onSummaryChange }: ServicesSectionProps) {
  void onNavigate;
  void onEntitySelect;

  const { toast } = useToast();

  const [projects, setProjects] = useState<Project[]>([]);
  const [processes, setProcesses] = useState<PM2Process[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedTab, setSelectedTab] = useState<ServiceTab>('overview');
  const [dragItem, setDragItem] = useState<ServiceRow | null>(null);
  const userClearedRef = useRef(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );

  const { data: sseData } = useEventStream<PM2Response>('pm2:status', {
    fallbackUrl: '/api/pm2',
    fallbackInterval: 10000,
  });

  useEffect(() => {
    if (sseData?.processes) setProcesses(sseData.processes);
  }, [sseData]);

  const fetchAll = useCallback(async () => {
    try {
      const [pm2Res, projRes] = await Promise.all([fetch('/api/pm2'), fetch('/api/projects')]);
      const pm2Data: PM2Response = await pm2Res.json();
      const projData = await projRes.json();
      setProcesses(pm2Data.processes ?? []);
      setProjects(Array.isArray(projData) ? projData : projData.projects ?? []);
    } catch {
      // SSE keeps us live
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => { void fetchAll(); }, [fetchAll]);

  const rows = useMemo(() => mergeRows(projects, processes), [projects, processes]);

  const onlineCount = rows.filter(r => r.status === 'online').length;
  const stoppedCount = rows.filter(r => r.status === 'stopped').length;
  const erroredCount = rows.filter(r => r.status === 'errored').length;

  useEffect(() => {
    onSummaryChange?.({ online: onlineCount, total: rows.length });
  }, [onlineCount, rows.length, onSummaryChange]);

  // Desktop: auto-select first Online service (or first service) so inspector is never blank on load
  useEffect(() => {
    if (isLoading || rows.length === 0 || selectedId !== null || userClearedRef.current) return;
    if (typeof window !== 'undefined' && window.innerWidth <= 768) return;
    const firstOnline = rows.find(r => r.status === 'online') ?? rows.find(r => r.status === 'errored') ?? rows[0];
    if (firstOnline) setSelectedId(firstOnline.id);
  }, [isLoading, rows, selectedId]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = rows.filter(r => {
      if (statusFilter !== 'all' && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.name.toLowerCase().includes(q) ||
        r.category.toLowerCase().includes(q) ||
        (r.port !== null && String(r.port).includes(q))
      );
    });

    const map = new Map<string, ServiceRow[]>();
    for (const row of filtered) {
      if (!map.has(row.category)) map.set(row.category, []);
      map.get(row.category)!.push(row);
    }

    // Order: groups holding an Online or Errored service first, then alphabetically
    return Array.from(map.entries())
      .map(([cat, items]) => {
        const sorted = [...items].sort((a, b) => {
          const rank = (s: string) => (s === 'errored' ? 0 : s === 'online' ? 1 : 2);
          return rank(a.status) - rank(b.status) || a.name.localeCompare(b.name);
        });
        const hasActive = sorted.some(r => r.status === 'online' || r.status === 'errored');
        return { cat, rows: sorted, hasActive };
      })
      .sort((a, b) => Number(b.hasActive) - Number(a.hasActive) || a.cat.localeCompare(b.cat));
  }, [rows, statusFilter, query]);

  const toggleGroup = useCallback((cat: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      return next;
    });
  }, []);

  const handleProjectUpdate = useCallback(async (
    projectId: string,
    updates: { name?: string; category?: string; description?: string }
  ) => {
    const prev = projects.find(p => p.id === projectId);
    if (!prev) return;

    setProjects(ps => ps.map(p => {
      if (p.id !== projectId) return p;
      return {
        ...p,
        ...(updates.name !== undefined && { name: updates.name }),
        ...(updates.description !== undefined && { description: updates.description }),
        ...(updates.category !== undefined && { category: updates.category as ProjectCategory }),
      };
    }));

    try {
      const res = await fetch('/api/projects', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, ...updates }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as { error?: string }).error ?? 'Update failed');
      }
      if (updates.name) toast.success(`Renamed to "${updates.name}"`);
      else if (updates.category) toast.success(`Moved to ${updates.category}`);
      else toast.success('Updated');
    } catch (err) {
      setProjects(ps => ps.map(p => (p.id === projectId ? prev : p)));
      toast.error(err instanceof Error ? err.message : 'Update failed');
    }
  }, [projects, toast]);

  const handleDragStart = useCallback((event: DragStartEvent) => {
    const row = rows.find(r => r.id === event.active.id);
    setDragItem(row ?? null);
  }, [rows]);

  const handleDragEnd = useCallback(async (event: DragEndEvent) => {
    const { active, over } = event;
    setDragItem(null);
    if (!over) return;
    const overId = String(over.id);
    if (!overId.startsWith('group:')) return;
    const newCategory = overId.replace('group:', '');
    const row = rows.find(r => r.id === String(active.id));
    if (!row || row.category === newCategory) return;
    await handleProjectUpdate(row.id, { category: newCategory });
  }, [rows, handleProjectUpdate]);

  if (isLoading) {
    return (
      <div className="mg-panel ops-svc-shell" aria-busy="true" aria-label="Loading services">
        <div className="ops-svc-toolbar">
          <div className="ops-mem-skeleton__card" style={{ width: 260, height: 36, borderRadius: 10 }} />
          <div className="ops-mem-skeleton__card" style={{ width: 280, height: 30, borderRadius: 999 }} />
        </div>
        <div className="ops-svc-split">
          <div className="ops-svc-master">
            {Array.from({ length: 8 }).map((_, i) => (
              <div key={i} className="ops-mem-skeleton__card" style={{ height: 40, borderRadius: 10, marginBottom: 6 }} />
            ))}
          </div>
          <div className="ops-svc-detail-pane" style={{ padding: 22 }}>
            <div className="ops-mem-skeleton__card" style={{ height: 140, borderRadius: 14 }} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
      <div className="mg-panel ops-svc-shell">
        {/* Single toolbar row on desktop; compact 2-row (~92px) on mobile */}
        <div className="ops-svc-toolbar">
          <div className="ops-svc-toolbar__top">
            <label className="ops-svc-search">
              <Search size={14} strokeWidth={1.5} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="Filter services"
                aria-label="Filter services"
              />
            </label>
            <button
              type="button"
              className="mg-iconbtn ops-svc-toolbar__refresh-mobile"
              onClick={() => void fetchAll()}
              aria-label="Refresh services"
              title="Refresh"
            >
              <RefreshCw size={15} strokeWidth={1.5} />
            </button>
          </div>

          <div className="ops-svc-filters" role="group" aria-label="Filter by status">
            {STATUS_FILTERS.map(sf => {
              const count =
                sf.value === 'all' ? rows.length :
                sf.value === 'online' ? onlineCount :
                sf.value === 'stopped' ? stoppedCount :
                erroredCount;
              const active = statusFilter === sf.value;
              return (
                <button
                  key={sf.value}
                  type="button"
                  className={`ops-filter-pill${active ? ' ops-filter-pill--active' : ''}`}
                  onClick={() => setStatusFilter(sf.value)}
                  aria-pressed={active}
                >
                  <span>{sf.label}</span>
                  <span className="ops-filter-pill__count">{count}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="mg-iconbtn ops-svc-toolbar__refresh"
            onClick={() => void fetchAll()}
            aria-label="Refresh services"
            title="Refresh"
          >
            <RefreshCw size={15} strokeWidth={1.5} />
          </button>
        </div>

        {/* 2-column master-detail split */}
        <div className="ops-svc-split">
          {/* Left: master list (380px at 1440, internal scroll) */}
          <div className="ops-svc-master">
            {grouped.length === 0 ? (
              <div className="ops-empty-line">
                <Server className="ops-empty-line__icon" strokeWidth={1.5} aria-hidden="true" />
                <span>No services match the current filter</span>
              </div>
            ) : (
              grouped.map(({ cat, rows: catRows, hasActive }) => {
                const isOpen = !collapsedGroups.has(cat);
                const CatIcon = catIcon(cat);
                return (
                  <div
                    key={cat}
                    className={`mg-sec ops-svc-cat-group${isOpen ? ' mg-sec--open' : ' mg-sec--collapsed'}`}
                    style={{ marginTop: 0 }}
                  >
                    <button
                      type="button"
                      className="ops-svc-cat-hdr"
                      onClick={() => toggleGroup(cat)}
                      aria-expanded={isOpen}
                    >
                      <ChevronDown className="ops-svc-group__chev" strokeWidth={1.5} aria-hidden="true" />
                      <CatIcon
                        size={15}
                        strokeWidth={1.5}
                        className={`ops-section__icon${hasActive ? ' ops-section__icon--active' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{cat}</span>
                      <span className="ops-svc-cat-hdr__count">{catRows.length}</span>
                    </button>
                    <div className="mg-sec__body">
                      <div>
                        <DroppableGroupBody
                          category={cat}
                          activeDragCategory={dragItem?.category ?? null}
                        >
                          {catRows.map(row => (
                            <DraggableSvcRow
                              key={row.id}
                              row={row}
                              selected={selectedId === row.id}
                              onClick={() => {
                                userClearedRef.current = false;
                                setSelectedId(row.id);
                                setSelectedTab('overview');
                              }}
                              onRename={(r, newName) => handleProjectUpdate(r.id, { name: newName })}
                            />
                          ))}
                        </DroppableGroupBody>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Right: inspector (auto-populated on desktop, full-screen sheet on mobile) */}
          <div className={`ops-svc-detail-pane${selectedId ? ' ops-svc-detail-pane--mobile-open' : ''}`}>
            {selectedId ? (
              <ServiceDetail
                serviceId={selectedId}
                tab={selectedTab}
                onTabChange={setSelectedTab}
                onBack={() => {
                  userClearedRef.current = true;
                  setSelectedId(null);
                }}
              />
            ) : (
              <div className="ops-svc-detail-empty">
                <div className="ops-empty-line">
                  <Server className="ops-empty-line__icon" strokeWidth={1.5} aria-hidden="true" />
                  <span>Select a service to inspect</span>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Drag overlay */}
      <DragOverlay dropAnimation={null}>
        {dragItem ? (
          <div
            className="ops-svc-item mg-row--selected"
            style={{
              width: 340,
              background: 'var(--menu-top)',
              border: '1px solid var(--accent-edge)',
              boxShadow: 'var(--shadow-menu)',
              pointerEvents: 'none',
            }}
          >
            <GripVertical size={12} strokeWidth={1.5} style={{ color: 'var(--muted)' }} />
            <span className="ops-svc-item__name">{dragItem.name}</span>
            <ServiceStatusPill status={dragItem.status} />
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
