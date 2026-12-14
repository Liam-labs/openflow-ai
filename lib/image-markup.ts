/**
 * Image markup model: every mark is an object with an id, so it can be selected, moved, resized, edited and deleted after it is placed.
 * Pure code (no canvas, no DOM). The editor draws these marks and sends the result as one flattened PNG.
 * Sizes are in image pixels. Text is measured by a function the caller gives, because only a canvas can measure it.
 */

export type Point = { x: number; y: number };
export type Box = { x: number; y: number; w: number; h: number };

interface Common { id: string; color: string; opacity: number }
export type PenMark = Common & { kind: 'pen'; points: Point[]; width: number; highlighter: boolean };
export type RectMark = Common & { kind: 'rect'; from: Point; to: Point; width: number; fill: boolean };
export type EllipseMark = Common & { kind: 'ellipse'; from: Point; to: Point; width: number; fill: boolean };
export type LineMark = Common & { kind: 'line' | 'arrow'; from: Point; to: Point; width: number };
export type TextMark = Common & { kind: 'text'; at: Point; text: string; size: number; bold: boolean; background: boolean };
export type Mark = PenMark | RectMark | EllipseMark | LineMark | TextMark;
export type MarkKind = Mark['kind'];

export type MeasureText = (text: string, size: number, bold: boolean) => { w: number; h: number };

/** Anything a person can change on a mark. Fields that do not apply to the mark's kind are ignored. */
export interface StylePatch {
  color?: string; opacity?: number; width?: number; fill?: boolean; size?: number; bold?: boolean; background?: boolean; text?: string;
}

export const MIN_WIDTH = 1;
export const MAX_WIDTH = 60;
export const MIN_TEXT = 8;
export const MAX_TEXT = 400;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const HEX = /^#[0-9a-fA-F]{6}$/;

let counter = 0;
/** A new id that is unique in this session. */
export function newMarkId(): string {
  counter += 1;
  return `m${Date.now().toString(36)}${counter.toString(36)}`;
}

export function textPad(size: number): number { return size * 0.35; }

/** The box a text mark fills: its lines plus padding, the same box the label background is drawn on. */
export function textBox(m: TextMark, measure: MeasureText): Box {
  const lines = m.text.split('\n');
  const lineH = m.size * 1.25;
  const pad = textPad(m.size);
  const w = Math.max(...lines.map(l => measure(l, m.size, m.bold).w)) + pad * 2;
  const h = lines.length * lineH + pad * 2 - (lineH - m.size);
  return { x: m.at.x, y: m.at.y, w, h };
}

export function boundsOf(m: Mark, measure: MeasureText): Box {
  if (m.kind === 'text') return textBox(m, measure);
  if (m.kind === 'pen') {
    const xs = m.points.map(p => p.x), ys = m.points.map(p => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  const x = Math.min(m.from.x, m.to.x), y = Math.min(m.from.y, m.to.y);
  return { x, y, w: Math.abs(m.to.x - m.from.x), h: Math.abs(m.to.y - m.from.y) };
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

const inside = (b: Box, p: Point) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;

/** Does this point touch the mark? `tol` is extra reach in image pixels, so a thin line is still easy to pick. */
export function hits(m: Mark, p: Point, tol: number, measure: MeasureText): boolean {
  const reach = (m.kind === 'text' ? 0 : m.width / 2) + tol;
  switch (m.kind) {
    case 'text': {
      const b = textBox(m, measure);
      return inside({ x: b.x - tol, y: b.y - tol, w: b.w + tol * 2, h: b.h + tol * 2 }, p);
    }
    case 'pen': {
      if (m.points.length === 1) return Math.hypot(p.x - m.points[0].x, p.y - m.points[0].y) <= reach;
      for (let i = 1; i < m.points.length; i++) if (distToSegment(p, m.points[i - 1], m.points[i]) <= reach) return true;
      return false;
    }
    case 'line':
    case 'arrow':
      return distToSegment(p, m.from, m.to) <= reach;
    case 'rect': {
      const b = boundsOf(m, measure);
      if (m.fill) return inside({ x: b.x - reach, y: b.y - reach, w: b.w + reach * 2, h: b.h + reach * 2 }, p);
      const outer = inside({ x: b.x - reach, y: b.y - reach, w: b.w + reach * 2, h: b.h + reach * 2 }, p);
      const inner = b.w > reach * 2 && b.h > reach * 2 && inside({ x: b.x + reach, y: b.y + reach, w: b.w - reach * 2, h: b.h - reach * 2 }, p);
      return outer && !inner;
    }
    case 'ellipse': {
      const b = boundsOf(m, measure);
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      const rx = b.w / 2, ry = b.h / 2;
      const norm = (ax: number, ay: number) => (ax === 0 || ay === 0 ? Infinity : ((p.x - cx) / ax) ** 2 + ((p.y - cy) / ay) ** 2);
      const outer = norm(rx + reach, ry + reach) <= 1;
      if (m.fill) return outer;
      const inner = rx > reach && ry > reach && norm(rx - reach, ry - reach) < 1;
      return outer && !inner;
    }
  }
}

/** The topmost mark under the point (the last in the list is on top), or null. */
export function pickMark(marks: readonly Mark[], p: Point, tol: number, measure: MeasureText): Mark | null {
  for (let i = marks.length - 1; i >= 0; i--) if (hits(marks[i], p, tol, measure)) return marks[i];
  return null;
}

export function moveMark<M extends Mark>(m: M, dx: number, dy: number): M {
  const mv = (p: Point): Point => ({ x: p.x + dx, y: p.y + dy });
  switch (m.kind) {
    case 'text': return { ...m, at: mv(m.at) };
    case 'pen': return { ...m, points: m.points.map(mv) };
    default: { const o = m as RectMark | EllipseMark | LineMark; return { ...o, from: mv(o.from), to: mv(o.to) } as unknown as M; }
  }
}

/** Handles the editor draws on a selected mark. Lines have two ends. Boxes, pen strokes and text have four corners. */
export type HandleId = 'nw' | 'ne' | 'sw' | 'se' | 'start' | 'end';

export function handlesOf(m: Mark, measure: MeasureText): { id: HandleId; at: Point }[] {
  if (m.kind === 'line' || m.kind === 'arrow') return [{ id: 'start', at: m.from }, { id: 'end', at: m.to }];
  const b = boundsOf(m, measure);
  if (m.kind === 'text') return [{ id: 'se', at: { x: b.x + b.w, y: b.y + b.h } }];
  return [
    { id: 'nw', at: { x: b.x, y: b.y } }, { id: 'ne', at: { x: b.x + b.w, y: b.y } },
    { id: 'sw', at: { x: b.x, y: b.y + b.h } }, { id: 'se', at: { x: b.x + b.w, y: b.y + b.h } },
  ];
}

/** Which handle of the mark is under the point, or null. */
export function pickHandle(m: Mark, p: Point, reach: number, measure: MeasureText): HandleId | null {
  for (const h of handlesOf(m, measure)) if (Math.hypot(p.x - h.at.x, p.y - h.at.y) <= reach) return h.id;
  return null;
}

/**
 * Drag one handle to `to`. A line end moves alone. A box corner moves with the opposite corner fixed. A pen stroke is scaled inside its
 * box. Text grows or shrinks with the drag (its font size follows the height of the dragged box).
 */
export function resizeMark<M extends Mark>(m: M, handle: HandleId, to: Point, measure: MeasureText): M {
  if (m.kind === 'line' || m.kind === 'arrow') {
    if (handle === 'start') return { ...m, from: to };
    if (handle === 'end') return { ...m, to };
    return m;
  }
  if (m.kind === 'text') {
    if (handle !== 'se') return m;
    const b = textBox(m, measure);
    const want = Math.max(1, to.y - b.y);
    const scale = want / b.h;
    return { ...m, size: Math.round(clamp(m.size * scale, MIN_TEXT, MAX_TEXT)) };
  }
  const b = boundsOf(m, measure);
  const fixed: Point = {
    x: handle === 'nw' || handle === 'sw' ? b.x + b.w : b.x,
    y: handle === 'nw' || handle === 'ne' ? b.y + b.h : b.y,
  };
  if (m.kind === 'pen') {
    const nx = Math.min(fixed.x, to.x), ny = Math.min(fixed.y, to.y);
    const nw = Math.abs(to.x - fixed.x), nh = Math.abs(to.y - fixed.y);
    // A flat stroke (no width or no height) stays flat: its points have no distance from the edge to scale.
    return { ...m, points: m.points.map(p => ({ x: nx + (b.w === 0 ? 0 : ((p.x - b.x) * nw) / b.w), y: ny + (b.h === 0 ? 0 : ((p.y - b.y) * nh) / b.h) })) };
  }
  return { ...m, from: fixed, to } as M;
}

/** Apply a style change. A value outside its range is clamped. A colour that is not #rrggbb is ignored. */
export function styleMark<M extends Mark>(m: M, patch: StylePatch): M {
  const out: Mark = { ...m };
  if (patch.color !== undefined && HEX.test(patch.color)) out.color = patch.color.toLowerCase();
  if (patch.opacity !== undefined && Number.isFinite(patch.opacity)) out.opacity = clamp(patch.opacity, 0.05, 1);
  if (out.kind !== 'text') {
    if (patch.width !== undefined && Number.isFinite(patch.width)) out.width = clamp(Math.round(patch.width), MIN_WIDTH, MAX_WIDTH);
    if ((out.kind === 'rect' || out.kind === 'ellipse') && patch.fill !== undefined) out.fill = !!patch.fill;
  } else {
    if (patch.size !== undefined && Number.isFinite(patch.size)) out.size = clamp(Math.round(patch.size), MIN_TEXT, MAX_TEXT);
    if (patch.bold !== undefined) out.bold = !!patch.bold;
    if (patch.background !== undefined) out.background = !!patch.background;
    if (patch.text !== undefined) out.text = patch.text;
  }
  return out as M;
}

// ─── History: every edit is one undo step ─────────────────────────────────────────────────────────────────────────────

export interface Doc { marks: Mark[]; selectedId: string | null }
export interface History { past: Doc[]; present: Doc; future: Doc[] }

export function newHistory(): History { return { past: [], present: { marks: [], selectedId: null }, future: [] }; }

const LIMIT = 200;

/** A new document state as one undo step. Selecting alone is not a step. */
export function commit(h: History, marks: Mark[], selectedId: string | null = h.present.selectedId): History {
  const sel = selectedId && marks.some(m => m.id === selectedId) ? selectedId : null;
  return { past: [...h.past, h.present].slice(-LIMIT), present: { marks, selectedId: sel }, future: [] };
}

/**
 * Change the present state without adding an undo step. For one gesture that makes many small changes (dragging a slider, nudging with
 * the arrow keys): the caller commits the first change and amends the rest, so one undo takes the whole gesture back.
 */
export function amend(h: History, marks: Mark[]): History {
  const sel = h.present.selectedId && marks.some(m => m.id === h.present.selectedId) ? h.present.selectedId : null;
  return { ...h, present: { marks, selectedId: sel } };
}

export function select(h: History, id: string | null): History {
  const sel = id && h.present.marks.some(m => m.id === id) ? id : null;
  return sel === h.present.selectedId ? h : { ...h, present: { ...h.present, selectedId: sel } };
}

export function undo(h: History): History {
  if (!h.past.length) return h;
  const prev = h.past[h.past.length - 1];
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future] };
}

export function redo(h: History): History {
  if (!h.future.length) return h;
  const next = h.future[0];
  return { past: [...h.past, h.present], present: next, future: h.future.slice(1) };
}

export const canUndo = (h: History) => h.past.length > 0;
export const canRedo = (h: History) => h.future.length > 0;

export function addMark(h: History, m: Mark): History { return commit(h, [...h.present.marks, m], m.id); }

export function replaceMark(h: History, m: Mark): History {
  return commit(h, h.present.marks.map(x => (x.id === m.id ? m : x)));
}

export function deleteMark(h: History, id: string): History {
  return commit(h, h.present.marks.filter(m => m.id !== id), null);
}

/** A copy a little to the lower right of the original, selected. */
export function duplicateMark(h: History, id: string, offset = 24): History {
  const src = h.present.marks.find(m => m.id === id);
  if (!src) return h;
  const copy = { ...moveMark(src, offset, offset), id: newMarkId() } as Mark;
  return commit(h, [...h.present.marks, copy], copy.id);
}

export function bringToFront(h: History, id: string): History {
  const m = h.present.marks.find(x => x.id === id);
  if (!m || h.present.marks[h.present.marks.length - 1].id === id) return h;
  return commit(h, [...h.present.marks.filter(x => x.id !== id), m]);
}

export function sendToBack(h: History, id: string): History {
  const m = h.present.marks.find(x => x.id === id);
  if (!m || h.present.marks[0].id === id) return h;
  return commit(h, [m, ...h.present.marks.filter(x => x.id !== id)]);
}
