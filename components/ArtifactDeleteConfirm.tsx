'use client';

import { useEffect, useId, useRef } from 'react';
import styles from './ArtifactManage.module.css';

export function ArtifactDeleteConfirm({ title, detail, onCancel, onDelete }: {
  title: string;
  detail: string;
  onCancel: () => void;
  onDelete: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const description = useId();
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => el?.close();
  }, []);

  return (
    <dialog ref={dialog} className={styles.nativeDialog} aria-labelledby={label} aria-describedby={description} data-a="artifact-delete-confirm"
      onCancel={event => { event.preventDefault(); onCancel(); }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
      <h3 id={label}>{title}</h3>
      <p id={description}>{detail}</p>
      <div className={styles.dlgBtns}>
        <button type="button" autoFocus className={styles.btn} onClick={onCancel}>Cancel</button>
        <button type="button" className={`${styles.btn} ${styles.danger}`} onClick={onDelete} data-a="artifact-delete-confirm-ok">Delete</button>
      </div>
    </dialog>
  );
}
