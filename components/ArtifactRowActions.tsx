'use client';

import { useId, useRef, type ReactNode } from 'react';
import { Ellipsis } from 'lucide-react';
import styles from './ArtifactRowActions.module.css';

export interface ArtifactRowAction {
  label: string;
  run: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export function ArtifactRowActions({ label, open, onOpen, actions, children }: {
  label: string;
  open: boolean;
  onOpen: (open: boolean) => void;
  actions: ArtifactRowAction[];
  children: ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const start = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const suppressClickUntil = useRef(0);

  return (
    <div className={styles.row} data-a="artifact-swipe-row"
      onPointerDown={event => {
        if (event.pointerType !== 'touch' || (event.target as Element).closest('[data-artifact-row-control]')) return;
        start.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
      }}
      onPointerUp={event => {
        const from = start.current;
        start.current = null;
        if (!from || from.pointer !== event.pointerId) return;
        const dx = event.clientX - from.x;
        const dy = event.clientY - from.y;
        if (Math.abs(dx) < 44 || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
        suppressClickUntil.current = performance.now() + 350;
        onOpen(dx < 0);
      }}
      onPointerCancel={() => { start.current = null; }}
      onClickCapture={event => {
        if (event.detail && performance.now() < suppressClickUntil.current &&
            !(event.target as Element).closest('[data-artifact-row-control]')) {
          event.preventDefault();
          event.stopPropagation();
          suppressClickUntil.current = 0;
        }
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          onOpen(false);
          trigger.current?.focus();
        }
      }}>
      <div className={styles.main}>
        {children}
        <button ref={trigger} type="button" className={styles.more} aria-label={`Actions for ${label}`} title={`Actions for ${label}`}
          aria-expanded={open} aria-controls={open ? id : undefined} data-artifact-row-control data-a="artifact-row-actions"
          onClick={() => onOpen(!open)}><Ellipsis size={19} aria-hidden="true" /></button>
      </div>
      {open && <div className={styles.actions} id={id} role="group" aria-label={`Actions for ${label}`} data-artifact-row-control>
        {actions.map(action => <button type="button" key={action.label} data-danger={action.danger || undefined} disabled={action.disabled}
          onClick={action.run}>{action.label}</button>)}
      </div>}
    </div>
  );
}
