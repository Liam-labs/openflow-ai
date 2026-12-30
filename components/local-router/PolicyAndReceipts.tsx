'use client';

import { useState } from 'react';
import { DECISION_META, POLICY_MODES, formatTime, savePolicy } from './api';
import styles from './LocalRouter.module.css';
import { JOB_KIND_LABELS } from '@/lib/local-router/types';
import type { JobProfile, RouterPolicy, RoutingReceipt } from './types';

/** Mount with a key that changes with the saved policy, so the draft always starts from what is stored. */
export function PolicyForm({ policy, onSaved }: { policy: RouterPolicy; onSaved: (policy: RouterPolicy) => void }) {
  const [mode, setMode] = useState(policy.mode);
  const [check, setCheck] = useState(policy.allowCheckRatingLocal);
  const [untried, setUntried] = useState(policy.allowNotTriedLocal);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = mode !== policy.mode || check !== policy.allowCheckRatingLocal || untried !== policy.allowNotTriedLocal;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true); setError(null);
    try { onSaved(await savePolicy({ mode, allowCheckRatingLocal: check, allowNotTriedLocal: untried })); }
    catch (e) { setError(e instanceof Error ? e.message : 'The policy was not saved.'); }
    finally { setSaving(false); }
  }

  return (
    <form className={`${styles.panel} ${styles.policyPane}`} onSubmit={submit} data-testid="policy-form">
      <fieldset className={styles.policyOptionList}>
        <legend className={styles.groupLabel}>Mode</legend>
        {POLICY_MODES.map((option) => (
          <label key={option.value} className={`${styles.policyOption} ${mode === option.value ? styles.policyOptionActive : ''}`}>
            <input type="radio" name="router-mode" value={option.value} checked={mode === option.value} onChange={() => setMode(option.value)} />
            <span><span className={styles.policyOptionTitle}>{option.label}</span><span className={styles.policyOptionDesc}>{option.summary}</span></span>
          </label>
        ))}
      </fieldset>
      <p className={styles.privacyFoot}>This version never switches a model, whichever mode you pick. Your choice is saved and recorded on each receipt.</p>
      <fieldset className={styles.policyOptionList}>
        <legend className={styles.groupLabel}>Local models the router may choose</legend>
        <label className={styles.checkToggle}><input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} /><span>Rated Check, with a reminder to review the output</span></label>
        <label className={styles.checkToggle}><input type="checkbox" checked={untried} onChange={(e) => setUntried(e.target.checked)} /><span>Not tried on this kind of job</span></label>
      </fieldset>
      <div className={styles.policyFooter}>
        <button type="submit" className={styles.primaryBtn} disabled={saving || !dirty}>{saving ? 'Saving…' : 'Save policy'}</button>
        {error ? <span className={styles.inlineError} role="alert">{error}</span> : !dirty && policy.updatedAt && <span className={styles.privacyFoot} role="status">Saved {formatTime(policy.updatedAt)}</span>}
      </div>
    </form>
  );
}

export function ReceiptList({ receipts, onReplay }: { receipts: readonly RoutingReceipt[]; onReplay: (job: JobProfile) => void }) {
  return (
    <div className={`${styles.panel} ${styles.receiptsPane}`} data-testid="receipts-panel">
      <p className={styles.privacyFoot}>A receipt holds the job type, the checks and the choice. It never holds your prompt or your files.</p>
      {receipts.length === 0 ? <p className={styles.emptyVerdict}>No receipts yet. Test a job on the live state, then select Save receipt.</p> : (
        <ul className={styles.receiptList}>
          {receipts.map((r) => (
            <li key={r.receiptId} className={styles.receiptRow}>
              <div className={styles.receiptMeta}>
                <div className={styles.receiptTop}>
                  <span className={`${styles.statusPill} ${styles[`tone_${DECISION_META[r.decision].tone}`]}`}>{DECISION_META[r.decision].badge}</span>
                  <time className={styles.receiptTags} dateTime={r.timestamp}>{formatTime(r.timestamp)}</time>
                </div>
                <p className={styles.receiptHeadline}>{r.headline}</p>
                <span className={styles.receiptTags}>{JOB_KIND_LABELS[r.job.jobKind]} · {r.job.privacy === 'local_only' ? 'Local only' : 'Standard'} · {r.job.executionMode === 'seat' ? 'Agent seat' : 'Direct call'}</span>
              </div>
              <button type="button" className={styles.replayBtn} onClick={() => onReplay(r.job)}>Test again</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
