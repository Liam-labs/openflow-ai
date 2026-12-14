/**
 * A chat message can carry one button. Today the only kind is "sign-in": a login problem message
 * (session manager contract v0.11, seat.unavailable with action {kind: "sign-in", credential_id}) gets a button
 * that opens the existing sign-in dialog for that login on that machine.
 *
 * The sender puts it in the namespaced client metadata of the message:
 *   metadata.client = { kind: 'message.action', payload: { kind: 'sign-in', credential_id: 'claude:desktop', label?: 'Sign in' } }
 */
export interface SignInAction {
  kind: 'sign-in';
  credentialId: string;
  label: string;
}

export function signInActionOf(metadata: { client?: Record<string, unknown> } | undefined): SignInAction | null {
  const client = metadata?.client;
  if (!client || client.kind !== 'message.action') return null;
  const payload = client.payload as Record<string, unknown> | undefined;
  if (!payload || payload.kind !== 'sign-in') return null;
  const id = typeof payload.credential_id === 'string' ? payload.credential_id.trim()
    : typeof payload.credentialId === 'string' ? payload.credentialId.trim() : '';
  // Credential ids are short plain names. Anything else is ignored rather than passed on.
  if (!/^[A-Za-z0-9._:@-]{1,80}$/.test(id)) return null;
  const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim().slice(0, 40) : 'Sign in';
  return { kind: 'sign-in', credentialId: id, label };
}

/** A chat item for one safeguard approval: metadata.client = { kind: 'message.action', payload: { kind: 'safeguard-approval', id } }. */
export function safeguardActionOf(metadata: { client?: Record<string, unknown> } | undefined): { id: string } | null {
  const client = metadata?.client;
  if (!client || client.kind !== 'message.action') return null;
  const payload = client.payload as Record<string, unknown> | undefined;
  if (!payload || payload.kind !== 'safeguard-approval') return null;
  const id = typeof payload.id === 'string' ? payload.id.trim() : '';
  return /^[A-Za-z0-9-]{1,80}$/.test(id) ? { id } : null;
}

/**
 * A connection outage message (task C3): metadata.client = { kind: 'message.action', payload: { kind: 'connection-sign-in', connection_id, label?, url } }.
 * The button opens the service's own sign-in page. `url` is the C1 report's `button.url`: an https address, or a path on this DevFlow.
 */
export interface ConnectionAction { kind: 'connection-sign-in'; connectionId: string; label: string; url: string }

export function safeLinkUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const u = url.trim();
  if (u.length === 0 || u.length > 500 || /[\s\\\u0000-\u001f]/.test(u)) return null;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.toString() : null;
  } catch { return null; }
}

export function connectionActionOf(metadata: { client?: Record<string, unknown> } | undefined): ConnectionAction | null {
  const client = metadata?.client;
  if (!client || client.kind !== 'message.action') return null;
  const payload = client.payload as Record<string, unknown> | undefined;
  if (!payload || payload.kind !== 'connection-sign-in') return null;
  const id = typeof payload.connection_id === 'string' ? payload.connection_id.trim() : typeof payload.connectionId === 'string' ? payload.connectionId.trim() : '';
  if (!/^[A-Za-z0-9._:@-]{1,80}$/.test(id)) return null;
  const url = safeLinkUrl(payload.url);
  if (!url) return null;
  const label = typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim().slice(0, 40) : 'Sign in';
  return { kind: 'connection-sign-in', connectionId: id, label, url };
}
