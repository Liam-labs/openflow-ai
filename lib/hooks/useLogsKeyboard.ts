'use client';

import { useEffect, useRef, type RefObject } from 'react';

const TYPING = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';

/**
 * Single-key shortcuts for the Logs page (j, k, g, d, w and so on).
 *
 * They work only while the focus is inside the Operations area, never while someone is typing, and never with
 * Ctrl, Alt or Cmd held. Do not listen on `window` instead: Operations also sits beside the chat, and closing that
 * tab only hides it, so a window listener keeps taking letters from the message box (SG-1-PSS7M-1172).
 *
 * @param inside  any element inside the Operations area
 * @param onKey   returns true when it used the key, which stops the browser's own action
 */
export function useLogsKeyboard(inside: RefObject<HTMLElement | null>, onKey: (e: KeyboardEvent) => boolean): void {
  const latest = useRef(onKey);
  useEffect(() => { latest.current = onKey; });

  useEffect(() => {
    const shell = inside.current?.closest<HTMLElement>('.ops-shell');
    if (!shell) return;

    const handle = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as Element;
      if (target.closest(TYPING)) return;
      // The side menu uses the arrow keys itself.
      if (e.key.startsWith('Arrow') && target.closest('.ops-sidebar')) return;
      if (latest.current(e)) e.preventDefault();
    };
    // On its own page nothing else wants these keys, so they also work before anything has the focus.
    const fromPage = (e: KeyboardEvent) => { if (e.target === document.body) handle(e); };
    const ownPage = !shell.classList.contains('ops-shell--docked');

    shell.addEventListener('keydown', handle);
    if (ownPage) document.addEventListener('keydown', fromPage);
    return () => {
      shell.removeEventListener('keydown', handle);
      if (ownPage) document.removeEventListener('keydown', fromPage);
    };
  }, [inside]);
}
