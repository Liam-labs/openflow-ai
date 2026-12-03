'use client';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Minus, Plus, Maximize2 } from 'lucide-react';
import { ZOOM_MAX, ZOOM_MIN, ZOOM_STEP, clampZoom, limitPan, wheelFactor, zoomAt, zoomText, type Pan } from '@/lib/artifact-zoom';
import styles from './ArtifactPanel.module.css';

/** The −, level and + controls. The level button resets to fit. */
export function ZoomControls({ value, onIn, onOut, onReset, min = ZOOM_MIN }: { value: number; onIn: () => void; onOut: () => void; onReset: () => void; min?: number }) {
  return <div className={styles.zoomBar} data-a="artifact-zoom" role="group" aria-label="Zoom">
    <button type="button" aria-label="Zoom out" title="Zoom out (Ctrl + scroll down)" disabled={value <= min} onClick={onOut}><Minus size={15} /></button>
    <button type="button" className={styles.zoomLevel} aria-label={`Zoom ${zoomText(value)}. Reset to fit`} title="Reset to fit" disabled={value === 1} onClick={onReset}>{value === 1 ? <Maximize2 size={14} /> : zoomText(value)}</button>
    <button type="button" aria-label="Zoom in" title="Zoom in (Ctrl + scroll up)" disabled={value >= ZOOM_MAX} onClick={onIn}><Plus size={15} /></button>
  </div>;
}

/** Fit the image to its stage, with Ctrl + wheel zoom and wheel or drag panning when enlarged. */
export function ZoomImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  const stage = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const [pan, setPan] = useState<Pan>({ k: 1, x: 0, y: 0 });
  const panRef = useRef(pan); panRef.current = pan;
  const drag = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; k: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const apply = useCallback((next: Pan) => {
    const s = stage.current, i = img.current;
    const fitted = s && i ? limitPan(next, s.clientWidth, s.clientHeight, i.clientWidth, i.clientHeight) : next;
    panRef.current = fitted;
    setPan(fitted);
  }, []);
  const at = useCallback((cx: number, cy: number, factor: number) => {
    const s = stage.current; if (!s) return;
    const r = s.getBoundingClientRect();
    apply(zoomAt(panRef.current, panRef.current.k * factor, cx - (r.left + r.width / 2), cy - (r.top + r.height / 2)));
  }, [apply]);
  useEffect(() => {
    const s = stage.current, i = img.current;
    if (!s || !i) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        at(e.clientX, e.clientY, wheelFactor(e.deltaY, e.deltaMode));
        return;
      }
      const current = panRef.current;
      if (current.k <= ZOOM_MIN) return;
      const canPanX = e.deltaX !== 0 && i.clientWidth * current.k > s.clientWidth;
      const canPanY = e.deltaY !== 0 && i.clientHeight * current.k > s.clientHeight;
      if (!canPanX && !canPanY) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : 1;
      const dx = e.deltaX * (e.deltaMode === 2 ? s.clientWidth : unit);
      const dy = e.deltaY * (e.deltaMode === 2 ? s.clientHeight : unit);
      apply({ k: current.k, x: current.x - (canPanX ? dx : 0), y: current.y - (canPanY ? dy : 0) });
    };
    s.addEventListener('wheel', wheel, { passive: false });
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => apply(panRef.current));
    resize?.observe(s);
    resize?.observe(i);
    return () => {
      s.removeEventListener('wheel', wheel);
      resize?.disconnect();
    };
  }, [apply, at]);
  useEffect(() => { setPan({ k: 1, x: 0, y: 0 }); }, [src]);
  const onBar = (e: React.SyntheticEvent) => !!(e.target as HTMLElement).closest?.('[data-a=artifact-zoom]');
  const down = (e: React.PointerEvent) => {
    if (onBar(e)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { const [a, b] = [...pointers.current.values()]; pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), k: panRef.current.k }; drag.current = null; return; }
    if (panRef.current.k > ZOOM_MIN) { drag.current = { x: e.clientX, y: e.clientY, px: panRef.current.x, py: panRef.current.y }; setDragging(true); (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }
  };
  const move = (e: React.PointerEvent) => {
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y); if (pinch.current.d > 0) at((a.x + b.x) / 2, (a.y + b.y) / 2, (pinch.current.k * d / pinch.current.d) / panRef.current.k);
      return;
    }
    const g = drag.current; if (g) apply({ k: panRef.current.k, x: g.px + e.clientX - g.x, y: g.py + e.clientY - g.y });
  };
  const up = (e: React.PointerEvent) => { pointers.current.delete(e.pointerId); if (pointers.current.size < 2) pinch.current = null; if (!pointers.current.size) { drag.current = null; setDragging(false); } };
  const centre = (f: number) => { const s = stage.current; if (!s) return; const r = s.getBoundingClientRect(); at(r.left + r.width / 2, r.top + r.height / 2, f); };
  return <div ref={stage} className={styles.zoomStage} data-a="artifact-zoom-stage" data-zoom={pan.k} data-dragging={dragging || undefined}
    onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
    onDoubleClick={e => { if (onBar(e)) return; if (pan.k > ZOOM_MIN) setPan({ k: 1, x: 0, y: 0 }); else at(e.clientX, e.clientY, 2.5); }}>
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img ref={img} src={src} alt={alt} draggable={false} className={className} style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${pan.k})`, cursor: pan.k > ZOOM_MIN ? (dragging ? 'grabbing' : 'grab') : 'zoom-in' }} />
    <ZoomControls value={pan.k} onIn={() => centre(ZOOM_STEP)} onOut={() => centre(1 / ZOOM_STEP)} onReset={() => setPan({ k: 1, x: 0, y: 0 })} />
  </div>;
}

/** Text, code and other documents: Ctrl + wheel changes the size of the content and the box scrolls as usual. */
export function ZoomDoc({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [k, setK] = useState(1);
  const kRef = useRef(k); kRef.current = k;
  useEffect(() => {
    const el = box.current; if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return; e.preventDefault();
      setK(clampZoom(kRef.current * wheelFactor(e.deltaY, e.deltaMode), 0.5, ZOOM_MAX));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  return <div className={styles.zoomDoc} data-a="artifact-zoom-doc" data-zoom={k}>
    <div ref={box} className={styles.zoomScroll}><div style={{ zoom: k }}>{children}</div></div>
    <ZoomControls min={0.5} value={k} onIn={() => setK(v => clampZoom(v * ZOOM_STEP, 0.5))} onOut={() => setK(v => clampZoom(v / ZOOM_STEP, 0.5))} onReset={() => setK(1)} />
  </div>;
}
