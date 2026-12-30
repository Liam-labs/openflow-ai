'use client';

import { AlertTriangle, CheckCircle2, CircleSlash, HelpCircle, Lock, ShieldAlert } from 'lucide-react';
import { ACTIVATION_LABELS, COST_LABELS, EVIDENCE_LABELS, RATING_META, RUNTIME_META, SHORT_JOB_LABELS, assessmentFor, formatTokens } from './api';
import styles from './LocalRouter.module.css';
import { JOB_KINDS, JOB_KIND_LABELS } from '@/lib/local-router/types';
import type { JobRating, LocalRouterStatusData, ModelProfile } from './types';

const RATING_ICONS: Record<JobRating, typeof Lock> = { good: CheckCircle2, check: AlertTriangle, avoid: CircleSlash, not_tried: HelpCircle };

function specs(model: ModelProfile): string[] {
  const load = model.usualLoadSeconds;
  return [
    `${formatTokens(model.contextWindow)} tokens`,
    model.inputModes.includes('image') ? 'Reads images' : 'Text only',
    model.toolUse ? 'Uses tools' : 'No tools',
    ...(model.local && model.activationMode ? [ACTIVATION_LABELS[model.activationMode]] : []),
    ...(model.local && model.minFreeRamGb ? [`Needs ${model.minFreeRamGb} GB RAM`] : []),
    ...(model.local && load ? [`Loads in ${load.min === load.max ? load.min : `${load.min} to ${load.max}`} s`] : []),
  ];
}

export function ModelMatrix({ status }: { status: LocalRouterStatusData }) {
  const { catalog, runtimeSnapshot, configuredCloudProviders } = status;
  if (catalog.models.length === 0) return <div className={`${styles.panel} ${styles.emptyVerdict}`}>The profile file lists no models.</div>;
  return (
    <div className={styles.panel} data-testid="model-matrix">
      <div className={styles.matrixHead} aria-hidden="true">
        <div>Model</div><div>State now</div>{JOB_KINDS.map((k) => <div key={k}>{SHORT_JOB_LABELS[k]}</div>)}
      </div>
      <div className={styles.matrixRows}>
        {catalog.models.map((model) => {
          const live = runtimeSnapshot.models[model.modelId];
          const hasKey = configuredCloudProviders.includes(model.provider);
          const state = model.local
            ? RUNTIME_META[live?.status ?? runtimeSnapshot.defaultLocalStatus ?? 'offline']
            : hasKey ? { label: 'Key saved', tone: 'cloud' as const } : { label: 'No key', tone: 'neutral' as const };
          return (
            <article key={model.modelId} className={styles.matrixRow} data-testid={`model-${model.modelId}`} aria-label={model.label}>
              <div className={styles.matrixMainGrid}>
                <div className={styles.modelIdentity}>
                  <h3 className={styles.modelName}>{model.label}</h3>
                  <span className={styles.modelSpecs}>{model.local ? 'Local, $0' : `Cloud, ${COST_LABELS[model.costTier ?? 'medium'].toLowerCase()}`} · {specs(model).join(' · ')}</span>
                </div>
                <div className={styles.runtimeCell}>
                  <span className={`${styles.statusPill} ${styles[`tone_${state.tone}`]}`}>{state.label}</span>
                  {model.local && model.maxConcurrentSeats !== undefined && live?.activeSeats !== undefined && (
                    <span className={styles.evidenceText}>{live.activeSeats} of {model.maxConcurrentSeats} slots used</span>
                  )}
                  {typeof live?.freeRamGb === 'number' && <span className={styles.evidenceText}>{live.freeRamGb} GB RAM free</span>}
                </div>
                <dl className={styles.ratingsGroup}>
                  {JOB_KINDS.map((kind) => {
                    const a = assessmentFor(model, kind);
                    const Icon = RATING_ICONS[a.rating];
                    return (
                      <div key={kind} className={styles.ratingCell} title={a.note}>
                        <dt className={styles.ratingMobileLabel}>{JOB_KIND_LABELS[kind]}</dt>
                        <dd className={styles.ratingValue}>
                          <span className={`${styles.ratingPill} ${styles[`tone_${RATING_META[a.rating].tone}`]}`}><Icon size={13} aria-hidden="true" />{RATING_META[a.rating].label}</span>
                          {a.rating !== 'not_tried' && <span className={styles.evidenceText}>{EVIDENCE_LABELS[a.evidence]}</span>}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </div>
              {model.leavesPc.length > 0 && (
                <details className={styles.caveats}>
                  <summary className={styles.summary}>
                    <ShieldAlert size={14} aria-hidden="true" />What can still leave your PC ({model.leavesPc.length})
                  </summary>
                  <ul className={styles.caveatList}>
                    {model.leavesPc.map((item) => (
                      <li key={item.id}>
                        <strong>{item.what}</strong> ({item.scope === 'both' ? 'seats and direct calls' : item.scope === 'seat' ? 'agent seats only' : 'direct calls only'}).{' '}
                        <span className={item.canStop ? '' : styles.remediationBlocked}>{item.canStop ? 'To stop it: ' : 'You cannot switch this off. '}</span>{item.stoppedBy}.
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
