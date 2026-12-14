/** Keys are participant names (stable across roster/session IDs). Palette lives in app/themes/participant-names.css. */
export function participantNameColour(name: string): string {
  const key = name.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  let hash = 0; for (const c of key) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return `var(--chat-name-other-${hash % 8})`;
}
