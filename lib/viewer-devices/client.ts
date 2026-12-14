// The browser side of the remote terminal (task 43cfa861): which device this browser opens terminals on, and the calls that list and add devices.
export const VIEWER_DEVICE_KEY = 'devflow-viewer-device';

export function getViewerDeviceId(): string | null {
  try { return localStorage.getItem(VIEWER_DEVICE_KEY) || null; } catch { return null; }
}
export function setViewerDeviceId(id: string | null): void {
  try { if (id) localStorage.setItem(VIEWER_DEVICE_KEY, id); else localStorage.removeItem(VIEWER_DEVICE_KEY); } catch { /* the choice is just not remembered */ }
}

export interface ViewerDeviceInfo { id: string; name: string; online: boolean }
export interface ViewerDevicesState { enabled: boolean; onTailnet: boolean; devices: ViewerDeviceInfo[] }

/** enabled is false when the feature is off (the route answers 404) or the browser has no DevFlow session. */
export async function loadViewerDevices(): Promise<ViewerDevicesState> {
  try {
    const res = await fetch('/api/viewer-devices', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) return { enabled: false, onTailnet: false, devices: [] };
    const body = await res.json();
    return { enabled: true, onTailnet: !!body.onTailnet, devices: Array.isArray(body.devices) ? body.devices : [] };
  } catch { return { enabled: false, onTailnet: false, devices: [] }; }
}

export async function createEnrolCode(): Promise<{ code: string; expiresAt: string } | null> {
  try {
    const res = await fetch('/api/viewer-devices', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'code' }) });
    const body = await res.json();
    return res.ok && body.code ? { code: body.code, expiresAt: body.expiresAt } : null;
  } catch { return null; }
}

export async function removeViewerDevice(id: string): Promise<boolean> {
  try { return (await fetch(`/api/viewer-devices?id=${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' })).ok; } catch { return false; }
}
