// The shortcut that opens the jump-to-project search: Ctrl+F (Cmd+F on a Mac). It replaced Ctrl+K on 14 Nov.
// Ctrl+F is the browser's own find, so the handler must stop the default. Message search keeps Ctrl+S (ColabPanel).
export function isJumpShortcut(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean {
  return (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && typeof e.key === 'string' && e.key.toLowerCase() === 'f';
}

export const isMacPlatform = (platform: string = typeof navigator === 'undefined' ? '' : navigator.platform || ''): boolean => /mac|iphone|ipad|ipod/i.test(platform);

/** The words shown beside the search box and in its tooltips. */
export const jumpShortcutLabel = (platform?: string): string => (isMacPlatform(platform) ? '⌘F' : 'Ctrl F');

/** Listen on the document. Calls `open` and cancels the browser's find. Returns the remover. */
export function listenForJumpShortcut(open: () => void, doc: Pick<Document, 'addEventListener' | 'removeEventListener'> = document): () => void {
  const onKey = (e: KeyboardEvent) => { if (isJumpShortcut(e)) { e.preventDefault(); open(); } };
  doc.addEventListener('keydown', onKey);
  return () => doc.removeEventListener('keydown', onKey);
}
