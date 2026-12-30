'use client';

import { AlertTriangle, ArrowRightLeft, CheckCircle2, Clock, Cloud, Cpu, PauseCircle, ShieldAlert, XCircle } from 'lucide-react';
import { DECISION_META, GATE_LABELS } from './api';
import styles from './LocalRouter.module.css';
import type { CheckStatus, RoutingDecision, RoutingReceipt } from './types';

const DECISION_ICONS: Record<RoutingDecision, typeof Cpu> = {
  local: Cpu, hold_then_local: PauseCircle, wait_local: Clock, cloud: Cloud, refuse: ShieldAlert,
};
const CHECKS: Record<CheckStatus, { Icon: typeof Cpu; label: string; className: string }> = {
  pass: { Icon: CheckCircle2, label: 'Passed', className: styles.checkIconPass },
  warn: { Icon: AlertTriangle, label: 'Warning', className: styles.checkIconWarn },
  fail: { Icon: XCircle, label: 'Failed', className: styles.checkIconFail },
};

interface Props { receipt: RoutingReceipt | null; busy: boolean; error: string | null; simulated: boolean }

export function VerdictPanel({ receipt, busy, error, simulated }: Props) {
  const meta = receipt && DECISION_META[receipt.decision];
  const Icon = receipt ? DECISION_ICONS[receipt.decision] : Cpu;
  return (
    <div className={`${styles.panel} ${styles.verdictSticky}`} data-testid="verdict-panel" aria-busy={busy}>
      <div className={`${styles.verdictBody} ${busy ? styles.verdictBusy : ''}`}>
        {error && (
          <div className={styles.alertBanner} role="alert">
            <div className={styles.alertBody}>
              <AlertTriangle size={18} aria-hidden="true" />
              <div><p className={styles.alertTitle}>The router did not check this job</p><p className={styles.alertText}>{error}</p></div>
            </div>
          </div>
        )}
        {!receipt && !error && <p className={styles.emptyVerdict}>Checking the job…</p>}
        {receipt && meta && !error && <>
          <div key={receipt.decision} className={`${styles.verdictBanner} ${styles[`tone_${meta.tone}`]}`} role="status">
            <div className={styles.verdictTopRow}>
              <span className={styles.decisionBadge} data-testid="verdict-badge"><Icon size={17} aria-hidden="true" />{meta.badge}</span>
              {receipt.chosen && <span className={styles.costLabel}>{receipt.chosen.costLabel}</span>}
            </div>
            <h3 className={styles.verdictHeadline}>{receipt.headline}</h3>
            {receipt.chosen && (
              <div className={styles.chosenRow}><strong>{receipt.chosen.label}</strong><span className={styles.monoId}>{receipt.chosen.modelId}</span></div>
            )}
            <p className={styles.suggestNote}>
              {simulated ? '' : 'Based on the live state of your models. '}No model was loaded.
            </p>
          </div>

          {receipt.warnings.length > 0 && (
            <ul className={styles.warningList} aria-label="Warnings">
              {receipt.warnings.map((text) => <li key={text} className={styles.warningItem}><AlertTriangle size={16} aria-hidden="true" /><span>{text}</span></li>)}
            </ul>
          )}

          <div className={styles.subBlock}>
            <h4 className={styles.subTitle}>Checks, in order</h4>
            <ol className={styles.checkList} data-testid="verdict-checks">
              {receipt.checks.map((check, i) => {
                const c = CHECKS[check.status];
                return (
                  <li key={`${check.gate}-${i}`} className={styles.checkItem}>
                    <c.Icon size={17} className={c.className} role="img" aria-label={c.label} />
                    <div><div className={styles.checkGate}>{GATE_LABELS[check.gate] ?? check.gate}</div><p className={styles.checkDetail}>{check.message}</p></div>
                  </li>
                );
              })}
            </ol>
          </div>

          {receipt.whatWouldFlip.length > 0 && (
            <div className={styles.subBlock} data-testid="verdict-flip">
              <h4 className={styles.subTitle}>What would flip this choice?</h4>
              <ul className={styles.flipList}>
                {receipt.whatWouldFlip.map((text) => <li key={text} className={styles.flipItem}><ArrowRightLeft size={15} className={styles.flipIcon} aria-hidden="true" /><span>{text}</span></li>)}
              </ul>
            </div>
          )}

          {receipt.rejected.length > 0 && (
            <details className={styles.subBlock} data-testid="verdict-rejected" open={receipt.decision === 'refuse'} key={`rejected-${receipt.decision}`}>
              <summary className={styles.summary}>Models not used ({receipt.rejected.length})</summary>
              <div className={styles.rejectedList}>
                {receipt.rejected.map((model) => (
                  <div key={model.modelId} className={styles.rejectedItem}>
                    <span className={styles.rejectedName}>{model.label}</span>
                    <ul className={styles.rejectedReasons}>{model.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
                    {model.privacyFixes.length > 0 && (
                      <div className={styles.remediationBox}>
                        <span className={styles.remediationWhat}>How to fix it</span>
                        <ul className={styles.rejectedReasons}>{model.privacyFixes.map((f) => <li key={f}>{f}</li>)}</ul>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}
        </>}
      </div>
    </div>
  );
}
