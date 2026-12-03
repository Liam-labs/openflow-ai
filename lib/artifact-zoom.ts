// Zoom maths for the artifact viewer (Ctrl + mouse wheel, pinch on a trackpad, + and - buttons).
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 8;
export const ZOOM_STEP = 1.25;

export const clampZoom = (k: number, min = ZOOM_MIN, max = ZOOM_MAX) => Math.min(max, Math.max(min, k));

/** One wheel notch. A trackpad pinch sends small deltaY values with ctrlKey, so the factor follows the delta rather than a fixed step. */
export function wheelFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaMode === 1 ? deltaY * 16 : deltaMode === 2 ? deltaY * 400 : deltaY;
  return Math.exp(-Math.max(-120, Math.min(120, px)) * 0.0022);
}

export interface Pan { k: number; x: number; y: number }

/** Zoom to `next` keeping the point under the cursor still. `dx`,`dy` are the cursor offset from the centre of the stage. */
export function zoomAt(p: Pan, next: number, dx: number, dy: number): Pan {
  const k = clampZoom(next);
  if (k === p.k) return p;
  if (k <= ZOOM_MIN) return { k: ZOOM_MIN, x: 0, y: 0 };
  const r = k / p.k;
  return { k, x: dx - (dx - p.x) * r, y: dy - (dy - p.y) * r };
}

/** Keep the zoomed picture from being dragged completely out of the stage. */
export function limitPan(p: Pan, stageW: number, stageH: number, contentW: number, contentH: number): Pan {
  if (p.k <= ZOOM_MIN) return { k: ZOOM_MIN, x: 0, y: 0 };
  const mx = Math.max(0, (contentW * p.k - stageW) / 2) + stageW * 0.25;
  const my = Math.max(0, (contentH * p.k - stageH) / 2) + stageH * 0.25;
  return { k: p.k, x: Math.max(-mx, Math.min(mx, p.x)), y: Math.max(-my, Math.min(my, p.y)) };
}

export const zoomText = (k: number) => `${Math.round(k * 100)}%`;
