'use client';

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import styles from './ArtifactPanel.module.css';

export function ArtifactPicker({
  label, icon, children, triggerAttribute,
}: {
  label: string;
  icon?: ReactNode;
  children: (dismiss: () => void) => ReactNode;
  triggerAttribute?: string;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  const dismiss = useCallback(() => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    // Close the disclosure before the parallel chat and phone-panel Escape shortcuts.
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dismiss();
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onEscape, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onEscape, true);
    };
  }, [open, dismiss]);

  return (
    <div
      className={styles.picker}
      ref={root}
      data-artifact-picker-open={open || undefined}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button ref={trigger} type="button" className={styles.pickerTrigger} aria-expanded={open}
        aria-controls={open ? id : undefined} onClick={() => setOpen(value => !value)} data-a={triggerAttribute}>
        {icon}<span>{label}</span><ChevronDown size={13} aria-hidden="true" />
      </button>
      {open && <div className={styles.pickerPopover} id={id}>{children(dismiss)}</div>}
    </div>
  );
}
