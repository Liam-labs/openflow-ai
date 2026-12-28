'use client';

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState,
  type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowLeft, Expand, GripVertical, Maximize2, Minimize2, Shrink, X } from 'lucide-react';
import { dockAt, dockLabels, dockPositionLabels, dockSides, dockStorageKey, measureDock, readDockPreferences,
  type DockArrangement, type DockDivider, type DockId, type DockPreferences, type DockRect, type DockSide, type DockTarget } from './dock-geometry';
import styles from './DockPanel.module.css';

export { dockLabels, type DockId };
const EMPTY_RECT = { x: 0, y: 0, width: 0, height: 0 };

type DockContextValue = {
  panels: Partial<Record<DockId, DockRect>>;
  sides: Partial<Record<DockId, DockSide>>;
  targets: DockSide[];
  arrangement: (side: DockSide) => DockArrangement;
  move: (id: DockId, target: DockTarget) => void;
  fullscreen: DockId | null;
  toggleFullscreen: (id: DockId) => void;
  exitFullscreen: () => void;
  drag: {
    start: (event: ReactPointerEvent<HTMLElement>, id: DockId, restore?: () => void) => void;
    update: (event: ReactPointerEvent<HTMLElement>) => void;
    finish: (event: ReactPointerEvent<HTMLElement>) => void;
    cancel: () => void;
  };
};

const DockContext = createContext<DockContextValue | null>(null);

function position(rect: DockRect) {
  return { left: rect.x, top: rect.y, width: rect.width, height: rect.height };
}

function dropTarget(x: number, y: number, workspace: DOMRect, scrollTop: number, layout: ReturnType<typeof measureDock>,
  moving: DockId, targets: DockSide[]): DockTarget | null {
  const localX = x - workspace.left;
  const localY = y - workspace.top;
  if (localX < 0 || localX > workspace.width || localY < 0 || localY > workspace.height) return null;

  const edge = Math.min(84, workspace.height / 5, workspace.width / 5);
  const distances = { left: localX, right: workspace.width - localX, top: localY, bottom: workspace.height - localY };
  const closest = targets.reduce((best, side) => distances[side] < distances[best] ? side : best);
  const nearWorkspaceEdge = distances[closest] < edge;
  if (nearWorkspaceEdge && (closest === 'top' || closest === 'bottom' || distances[closest] < 14)) {
    return { side: closest };
  }

  const stageY = localY + scrollTop;
  for (const [id, rect] of Object.entries(layout.panels) as Array<[DockId, DockRect]>) {
    if (id === moving || localX < rect.x || localX > rect.x + rect.width || stageY < rect.y || stageY > rect.y + rect.height) continue;
    const side = layout.sides[id]!;
    const across = (localX - rect.x) / rect.width - 0.5;
    const down = (stageY - rect.y) / rect.height - 0.5;
    if (side === 'left' || side === 'right') {
      const columns = Math.abs(across) > Math.abs(down);
      return { side, near: id, after: columns ? across > 0 : down > 0, arrangement: columns ? 'columns' : 'stack' };
    }
    return { side, near: id, after: layout.vertical[side] ? down > 0 : across > 0 };
  }
  return nearWorkspaceEdge ? { side: closest } : null;
}

function Divider({ divider, onResize, onCommit, onPullChange }: {
  divider: DockDivider;
  onResize: (preferences: DockPreferences) => void;
  onCommit: () => void;
  onPullChange?: (pulling: boolean) => void;
}) {
  const dragging = useRef<{ coordinate: number; divider: DockDivider; pointerId: number } | null>(null);
  const boundsRef = useRef<{ origin: number; span: number } | null>(null);
  const rafRef = useRef<number | null>(null);
  const pendingSizeRef = useRef<number | null>(null);
  const trailTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onPullChangeRef = useRef(onPullChange);
  onPullChangeRef.current = onPullChange;
  const [pulling, setPulling] = useState(false);
  const [trailing, setTrailing] = useState(false);
  const horizontal = divider.axis === 'y';
  const resize = (start: DockDivider, size: number) => onResize(start.resize(Math.max(start.min, Math.min(start.max, size))));
  const coordinate = (event: ReactPointerEvent) => horizontal ? event.clientY : event.clientX;
  const cacheBounds = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    boundsRef.current = {
      origin: horizontal ? rect.left : rect.top,
      span: horizontal ? rect.width : rect.height,
    };
  };
  const updateHotspot = (el: HTMLElement, event: ReactPointerEvent) => {
    if (!boundsRef.current) cacheBounds(el);
    const bounds = boundsRef.current;
    if (!bounds || bounds.span <= 0) return;
    const raw = (horizontal ? event.clientX : event.clientY) - bounds.origin;
    const px = Math.max(24, Math.min(bounds.span - 24, raw));
    const offset = px - bounds.span / 2;
    el.style.setProperty('--pull-offset', `${offset.toFixed(0)}px`);
  };
  const flushResize = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const start = dragging.current;
    const nextSize = pendingSizeRef.current;
    pendingSizeRef.current = null;
    if (start && nextSize !== null) {
      resize(start.divider, nextSize);
    }
  };
  const triggerTrail = () => {
    if (trailTimer.current) clearTimeout(trailTimer.current);
    setTrailing(true);
    trailTimer.current = setTimeout(() => {
      trailTimer.current = null;
      setTrailing(false);
    }, 460);
  };
  useEffect(() => () => {
    if (trailTimer.current) clearTimeout(trailTimer.current);
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    if (dragging.current) onPullChangeRef.current?.(false);
  }, []);
  return (
    <div className={styles.separator} data-axis={divider.axis}
      data-pulling={pulling ? 'true' : undefined}
      data-trail={trailing ? 'true' : undefined}
      role="separator" aria-label={divider.label} aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-valuemin={Math.round(divider.min)} aria-valuemax={Math.round(divider.max)} aria-valuenow={Math.round(divider.size)}
      tabIndex={0} style={position(divider.rect)}
      onPointerEnter={event => {
        cacheBounds(event.currentTarget);
        updateHotspot(event.currentTarget, event);
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        cacheBounds(event.currentTarget);
        if (trailTimer.current) { clearTimeout(trailTimer.current); trailTimer.current = null; }
        setTrailing(false);
        setPulling(true);
        onPullChange?.(true);
        updateHotspot(event.currentTarget, event);
        dragging.current = { coordinate: coordinate(event), divider, pointerId: event.pointerId };
      }}
      onPointerMove={event => {
        updateHotspot(event.currentTarget, event);
        const start = dragging.current;
        if (start?.pointerId !== event.pointerId) return;
        pendingSizeRef.current = start.divider.size + (coordinate(event) - start.coordinate) * start.divider.direction;
        if (rafRef.current === null) {
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            const active = dragging.current;
            const nextSize = pendingSizeRef.current;
            pendingSizeRef.current = null;
            if (active && nextSize !== null) {
              resize(active.divider, nextSize);
            }
          });
        }
      }}
      onLostPointerCapture={event => {
        if (dragging.current?.pointerId !== event.pointerId) return;
        flushResize();
        dragging.current = null;
        boundsRef.current = null;
        setPulling(false);
        onPullChange?.(false);
        triggerTrail();
        onCommit();
      }}
      onKeyDown={event => {
        const backward = horizontal ? 'ArrowUp' : 'ArrowLeft';
        const forward = horizontal ? 'ArrowDown' : 'ArrowRight';
        if (![backward, forward, 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? divider.min : event.key === 'End' ? divider.max
          : divider.size + (event.key === forward ? 32 : -32) * divider.direction;
        resize(divider, next);
        triggerTrail();
        onCommit();
      }}
    />
  );
}

export function DockLayout({ channelId, chat, children, open, maximized }: {
  channelId?: string;
  chat: ReactNode;
  children: ReactNode;
  open: Partial<Record<DockId, boolean>>;
  maximized: DockId | null;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const layout = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState({ width: 0, height: 0 });
  const [preferences, setPreferences] = useState(() => readDockPreferences(channelId));
  const current = useRef(preferences);
  const key = dockStorageKey(channelId);
  const [preview, setPreview] = useState<{ id: DockId; target: DockTarget | null } | null>(null);
  const [fullscreen, setFullscreen] = useState<DockId | null>(null);
  const [resizing, setResizing] = useState(false);
  const gesture = useRef<{ id: DockId; pointerId: number; x: number; y: number; moved: boolean; restore?: () => void } | null>(null);

  useEffect(() => {
    setFullscreen(null);
  }, [channelId]);

  useEffect(() => {
    if (fullscreen && !open[fullscreen]) {
      setFullscreen(null);
    }
  }, [fullscreen, open]);

  useEffect(() => {
    if (!fullscreen) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[data-dock-detail], [role=dialog], select')) return;
      event.preventDefault();
      event.stopPropagation();
      setFullscreen(null);
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [fullscreen]);

  const toggleFullscreen = (id: DockId) => setFullscreen(prev => prev === id ? null : id);
  const exitFullscreen = () => setFullscreen(null);

  const setLayout = (next: DockPreferences) => {
    current.current = next;
    setPreferences(next);
  };
  const persist = () => {
    try { localStorage.setItem(key, JSON.stringify(current.current)); } catch { /* Moving works without storage. */ }
  };
  const cancel = () => {
    gesture.current = null;
    setPreview(null);
  };

  useLayoutEffect(() => {
    setLayout(readDockPreferences(channelId));
    cancel();
    if (viewport.current) viewport.current.scrollTop = 0;
    // Panels that are already open when the page loads or the channel changes appear in place. Only opening and closing animate.
    const element = layout.current;
    if (!element) return;
    element.dataset.settling = '';
    const timer = window.setTimeout(() => delete element.dataset.settling, 250);
    return () => window.clearTimeout(timer);
  }, [channelId]);

  useEffect(() => {
    const active = (Object.keys(open) as DockId[]).filter(id => open[id]);
    const order = [...new Set([...current.current.order, ...active])];
    if (order.length === current.current.order.length) return;
    setLayout({ ...current.current, order });
    persist();
  }, [key, open]);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setAvailable(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const place = (next: DockPreferences, expanded: DockId | null) =>
    measureDock(available.width, available.height, open, next, expanded);
  const geometry = place(preferences, maximized);
  const targets = geometry.narrow ? (['top', 'bottom'] as const).slice() : dockSides;
  const move = (id: DockId, target: DockTarget) => {
    setLayout(dockAt(current.current, id, target, open));
    persist();
  };
  const findTarget = (event: ReactPointerEvent<HTMLElement>, id: DockId) => {
    const element = viewport.current;
    if (!element) return null;
    const target = dropTarget(event.clientX, event.clientY, element.getBoundingClientRect(), element.scrollTop, geometry, id, targets);
    if (target?.arrangement === 'columns' && place(dockAt(preferences, id, target, open), null).vertical[target.side]) {
      return null;
    }
    return target;
  };

  const drag: DockContextValue['drag'] = {
    start(event, id, restore) {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      if (event.target.closest('button, a, input, select, textarea, [role=button], [role=menu], [data-dock-controls]')) return;
      gesture.current = { id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, moved: false, restore };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    update(event) {
      const active = gesture.current;
      if (active?.pointerId !== event.pointerId) return;
      if (!active.moved && Math.hypot(event.clientX - active.x, event.clientY - active.y) < 7) return;
      active.moved = true;
      setPreview({ id: active.id, target: findTarget(event, active.id) });
    },
    finish(event) {
      const active = gesture.current;
      if (active?.pointerId !== event.pointerId) return;
      const target = active.moved ? findTarget(event, active.id) : null;
      if (target) {
        move(active.id, target);
        active.restore?.();
      }
      cancel();
    },
    cancel,
  };

  const dragging = !!preview;
  useEffect(() => {
    if (!dragging) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [dragging]);

  const outline = preview?.target ? place(dockAt(preferences, preview.id, preview.target, open), null).panels[preview.id] : null;
  const near = preview?.target?.near;
  const previewDirection = preview?.target?.arrangement === 'columns' ? ['Left of', 'Right of'] : ['Above', 'Below'];
  const arrangement = (side: DockSide) => preferences.arrangements[side] ?? (geometry.vertical[side] ? 'stack' : 'columns');
  return (
    <DockContext.Provider value={{ panels: geometry.panels, sides: geometry.sides, targets, arrangement, move, fullscreen, toggleFullscreen, exitFullscreen, drag }}>
      <div ref={layout} className={styles.layout} data-dock-layout data-stacked={geometry.narrow || undefined}
        data-expanded={!!maximized || undefined} data-fullscreen={!!fullscreen || undefined}
        data-dragging={dragging || undefined} data-resizing={resizing || undefined}>
        <div ref={viewport} className={styles.viewport} data-overflow={geometry.height > available.height || undefined}>
          <div className={styles.stage} style={{ height: available.height ? geometry.height : '100%' }}>
            <div className={styles.chat} style={available.height ? position(geometry.chat) : undefined} hidden={!!maximized}>{chat}</div>
            {children}
            {geometry.dividers.map(divider => <Divider key={divider.id} divider={divider} onResize={setLayout} onCommit={persist} onPullChange={setResizing} />)}
            {outline && <div className={styles.preview} style={position(outline)} data-dock-preview={preview?.target?.side} aria-hidden="true">
              {near && preview?.target?.arrangement && <span className={styles.previewLabel}>
                {previewDirection[preview.target.after ? 1 : 0]} {dockLabels[near]}
              </span>}
            </div>}
          </div>
        </div>
        {preview && <div className={styles.targets} aria-hidden="true">
          {targets.map(side => <span key={side} className={styles.target} data-side={side} data-active={preview.target?.side === side || undefined}>
            {dockPositionLabels[side]}
          </span>)}
        </div>}
      </div>
    </DockContext.Provider>
  );
}

export function DockPanel({ id, name, visible, maximized, onMaximize, onClose, onBack, controls, icon, children }: {
  id: string;
  name: DockId;
  visible: boolean;
  maximized: boolean;
  onMaximize: () => void;
  onClose: () => void;
  /** Shows a "Back to chat" button in place of the title, for a panel that covers the chat. */
  onBack?: () => void;
  controls?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
}) {
  const dock = useContext(DockContext);
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = dock ? dock.fullscreen === name : localFullscreen;
  const toggleFullscreen = () => {
    if (dock) dock.toggleFullscreen(name);
    else setLocalFullscreen(prev => !prev);
  };
  const exitFullscreen = () => {
    if (dock) dock.exitFullscreen();
    else setLocalFullscreen(false);
  };
  const scroll = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const title = dockLabels[name];
  const side = dock?.sides[name];
  // A closing panel has no slot in the new layout. Keep its last slot so it can fade out where it was instead of collapsing.
  const lastRect = useRef<DockRect>(EMPTY_RECT);
  const lastSide = useRef<DockSide | undefined>(undefined);
  const rect = dock?.panels[name];
  if (rect) lastRect.current = rect;
  if (side) lastSide.current = side;

  useLayoutEffect(() => {
    if (visible && scroll.current) scroll.current.scrollTop = scrollTop.current;
  }, [visible]);

  // Opening runs in two steps. The first frame lays out and paints the panel while it is still invisible, and it also
  // absorbs the chat resize. The next frame starts the slide, which then moves only opacity and position on the compositor.
  // Without this, a slow first frame eats the start of the slide and the panel appears to jump.
  const section = useRef<HTMLElement>(null);
  // Closing keeps the panel shown for its fade and hides it afterwards. Hiding through a display transition instead would push
  // the fade onto the main thread, where it stutters while the chat re-lays itself out to the new width.
  const [present, setPresent] = useState(visible);
  if (visible && !present) setPresent(true);
  const closing = present && !visible;
  useEffect(() => {
    const element = section.current;
    if (!closing || !element) return;
    const done = () => setPresent(false);
    if (element.closest('[data-settling]')) { done(); return; }
    const ended = (event: TransitionEvent) => { if (event.target === element && event.propertyName === 'opacity') done(); };
    element.addEventListener('transitionend', ended);
    const fallback = window.setTimeout(done, 250);
    return () => {
      element.removeEventListener('transitionend', ended);
      window.clearTimeout(fallback);
    };
  }, [closing]);

  useLayoutEffect(() => {
    const element = section.current;
    if (!visible || !element || element.closest('[data-settling]')) return;
    element.dataset.entering = '';
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => delete element.dataset.entering); });
    return () => {
      cancelAnimationFrame(frame);
      delete element.dataset.entering;
    };
  }, [visible]);

  return (
    <section ref={section} id={id} className={styles.panel} data-dock-panel={name} data-dock-side={side ?? lastSide.current}
      style={dock && !isFullscreen ? position(rect ?? lastRect.current) : undefined} hidden={!present}
      data-closing={closing || undefined} inert={closing || undefined}
      data-maximized={maximized || undefined} data-fullscreen={isFullscreen || undefined}
      aria-labelledby={`${id}-title`} tabIndex={-1}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || (event.target instanceof Element && event.target.closest('[data-dock-detail], [role=dialog], select'))) return;
        event.preventDefault();
        event.stopPropagation();
        if (isFullscreen) exitFullscreen();
        else if (maximized) onMaximize();
        else onClose();
      }}
    >
      <header className={styles.header} data-dock-handle={dock && !isFullscreen ? name : undefined}
        onPointerDown={dock && !isFullscreen ? event => dock.drag.start(event, name, maximized ? onMaximize : undefined) : undefined}
        onPointerMove={dock && !isFullscreen ? dock.drag.update : undefined}
        onPointerUp={dock && !isFullscreen ? dock.drag.finish : undefined}
        onPointerCancel={dock && !isFullscreen ? dock.drag.cancel : undefined}
        onLostPointerCapture={dock && !isFullscreen ? dock.drag.cancel : undefined}>
        {onBack && (
          <button type="button" className={styles.back} data-dock-back="" onClick={() => { if (isFullscreen) exitFullscreen(); onBack(); }}>
            <ArrowLeft size={17} aria-hidden="true" />Back to chat
          </button>
        )}
        <h2 id={`${id}-title`} title={title} className={onBack ? 'sr-only' : undefined}>
          {dock && !isFullscreen && <GripVertical size={15} className={styles.grip} aria-hidden="true" />}
          {icon}<span>{title}</span>
        </h2>
        {controls && <div className={styles.controls} data-dock-controls>{controls}</div>}
        <div className={styles.actions}>
          <button
            type="button"
            title={isFullscreen ? `Exit full screen (${title})` : `Full screen ${title}`}
            aria-label={isFullscreen ? `Exit full screen for ${title}` : `Full screen ${title}`}
            aria-pressed={isFullscreen}
            data-dock-fullscreen-toggle=""
            onClick={toggleFullscreen}
          >
            {isFullscreen ? <Shrink size={17} aria-hidden="true" /> : <Expand size={17} aria-hidden="true" />}
          </button>
          <button type="button" aria-label={maximized ? `Restore ${title} size` : `Maximize ${title}`}
            aria-pressed={maximized} onClick={() => { if (isFullscreen) exitFullscreen(); onMaximize(); }}>
            {maximized ? <Minimize2 size={17} aria-hidden="true" /> : <Maximize2 size={17} aria-hidden="true" />}
          </button>
          {!onBack && <button type="button" aria-label={`Close ${title} panel`} onClick={() => { if (isFullscreen) exitFullscreen(); onClose(); }}><X size={18} aria-hidden="true" /></button>}
        </div>
      </header>
      <div className={styles.body}>
        <div ref={scroll} className={styles.scroll} data-dock-scroll tabIndex={0} role="region"
          aria-label={`${title} content`} onScroll={event => { if (visible) scrollTop.current = event.currentTarget.scrollTop; }}>
          {children}
        </div>
      </div>
    </section>
  );
}
