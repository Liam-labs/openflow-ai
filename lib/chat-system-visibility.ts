import type { CollabMessage } from './types';

export interface SystemMessagePreferences { messageIds: string[]; senderIds: string[] }
export const EMPTY_SYSTEM_PREFERENCES: SystemMessagePreferences = { messageIds: [], senderIds: [] };
const EVENT = 'devflow-system-message-preferences';
const memory = new Map<string, string>();
export const systemMessagePreferenceKey = (channelId: string) => `devflow-system-messages:v1:${channelId}`;

/** Real provider agents and humans are never affected by automation preferences. */
export function isAutomationMessage(message: Pick<CollabMessage, 'from' | 'metadata'>): boolean {
  if (message.metadata?.crossChannel) return false;
  if (message.from.id === 'system') return true;
  return ['service', 'system', 'bot', 'agent'].includes(String(message.from.type));
}
export function parseSystemMessagePreferences(raw: string): SystemMessagePreferences {
  try {
    const value = JSON.parse(raw);
    const ids = (v: unknown) => Array.isArray(v) ? [...new Set(v.filter((id): id is string => typeof id === 'string' && id.length > 0))] : [];
    return { messageIds: ids(value?.messageIds), senderIds: ids(value?.senderIds) };
  } catch { return { messageIds: [], senderIds: [] }; }
}
export function isManuallyHiddenSystemMessage(message: Pick<CollabMessage, 'id' | 'from' | 'metadata'>, prefs: SystemMessagePreferences): boolean {
  return isAutomationMessage(message) && (prefs.messageIds.includes(message.id) || prefs.senderIds.includes(message.from.id));
}
export function readSystemMessageSnapshot(channelId: string): string {
  if (typeof window === 'undefined') return '{}';
  const key = systemMessagePreferenceKey(channelId);
  try { return memory.get(key) ?? localStorage.getItem(key) ?? '{}'; }
  catch { return memory.get(key) ?? '{}'; }
}
export function subscribeSystemMessagePreferences(listener: () => void): () => void {
  window.addEventListener('storage', listener);
  window.addEventListener(EVENT, listener);
  return () => { window.removeEventListener('storage', listener); window.removeEventListener(EVENT, listener); };
}
export function setSystemMessagePreference(channelId: string, kind: keyof SystemMessagePreferences, id: string, hidden: boolean): void {
  if (!channelId || !id) return;
  const prefs = parseSystemMessagePreferences(readSystemMessageSnapshot(channelId));
  const values = new Set(prefs[kind]);
  if (hidden) values.add(id); else values.delete(id);
  prefs[kind] = [...values];
  const key = systemMessagePreferenceKey(channelId), raw = JSON.stringify(prefs);
  try { localStorage.setItem(key, raw); memory.delete(key); }
  catch { memory.set(key, raw); }
  window.dispatchEvent(new Event(EVENT));
}
