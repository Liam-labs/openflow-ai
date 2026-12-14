/**
 * "This agent's transcript just changed", sent by the session manager for a seat it owns, so the Live Feed reads the new lines at once instead of
 * looking at the file every 500 ms. A plain in-process emitter on globalThis (like the event bus), NOT the SSE event bus: these fire for every
 * transcript line and must not fill its replay buffer or reach every browser.
 */
import { EventEmitter } from 'events';

const g = globalThis as typeof globalThis & { __agentStreamNotify?: EventEmitter };
const emitter = g.__agentStreamNotify ?? (g.__agentStreamNotify = new EventEmitter().setMaxListeners(0));

const key = (agentName: string) => agentName.trim().toLowerCase();

/** Tell every Live Feed stream watching this agent name to read now. Returns how many were watching. */
export function notifyTranscriptChanged(agentName: string): number {
  const k = key(agentName);
  const watching = emitter.listenerCount(k);
  if (watching) emitter.emit(k);
  return watching;
}

/** Run `fn` each time the agent's transcript is reported changed. Returns the function that stops listening. */
export function onTranscriptChanged(agentName: string, fn: () => void): () => void {
  const k = key(agentName);
  emitter.on(k, fn);
  return () => { emitter.off(k, fn); };
}
