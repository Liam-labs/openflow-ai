// The Drive switch on a sprint (task G4). The server side is G1, `sprints.drive`, built by Dixon.
// Contract the front end uses: POST /api/sprints/drive { channelId, sprintId, on } with the signed-in session.
// It answers { ok, driving, sentence, reason? }. The sprint record carries drive: { on, since }.
export interface SprintDriveState { on?: boolean; since?: string }
export interface DriveAnswer { ok: boolean; driving?: boolean; sentence?: string; reason?: string }

export function isDriving(sprint: unknown): boolean {
  const d = (sprint as { drive?: SprintDriveState } | null)?.drive;
  return !!d && d.on === true;
}

/** True when this DevFlow has the route. A missing route answers with an HTML 404 page, a present one answers JSON. */
let probe: Promise<boolean> | null = null;
export function driveReady(): Promise<boolean> {
  probe ??= fetch('/api/sprints/drive', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    .then(res => (res.headers.get('content-type') || '').includes('json')).catch(() => false);
  return probe;
}

export async function setSprintDrive(channelId: string, sprintId: string, on: boolean): Promise<DriveAnswer> {
  try {
    const res = await fetch('/api/sprints/drive', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channelId, sprintId, on }) });
    const body = await res.json().catch(() => ({} as Record<string, unknown>)) as Record<string, unknown>;
    const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
    const reason = typeof data.reason === 'string' ? data.reason : typeof body.error === 'string' ? body.error : undefined;
    if (res.status === 401 || res.status === 403) return { ok: false, reason: reason || 'Sign in to DevFlow in this browser to switch this on.' };
    if (!res.ok || data.ok === false || body.success === false) return { ok: false, reason: reason || 'Drive could not be changed.' };
    return { ok: true, driving: typeof data.on === 'boolean' ? data.on : typeof data.driving === 'boolean' ? data.driving : on, sentence: typeof data.sentence === 'string' ? data.sentence : undefined };
  } catch {
    return { ok: false, reason: 'Drive could not be reached. Try again.' };
  }
}
