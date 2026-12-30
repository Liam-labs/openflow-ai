'use client';

import { RUNTIME_META } from './api';
import styles from './LocalRouter.module.css';
import { PRESETS, egressFor } from './presets';
import { JOB_KINDS, JOB_KIND_LABELS, RUNTIME_STATUSES } from '@/lib/local-router/types';
import type { JobProfile, LocalRuntimeSnapshot, ModelProfile, RuntimeStatus, SimulatorPreset } from './types';

interface Props {
  models: readonly ModelProfile[];
  job: JobProfile;
  /** Null means the live state. */
  pretend: LocalRuntimeSnapshot | null;
  presetId: string | null;
  onPreset: (preset: SimulatorPreset) => void;
  onJob: (patch: Partial<JobProfile>) => void;
  onPretend: (snapshot: LocalRuntimeSnapshot | null) => void;
  liveSnapshot: LocalRuntimeSnapshot;
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<[T, string]>; onChange: (v: T) => void }) {
  return (
    <fieldset className={styles.field}>
      <legend className={styles.groupLabel}>{label}</legend>
      <div className={styles.segmented}>
        {options.map(([id, text]) => (
          <button key={id} type="button" aria-pressed={value === id} className={`${styles.segBtn} ${value === id ? styles.segBtnActive : ''}`} onClick={() => onChange(id)}>{text}</button>
        ))}
      </div>
    </fieldset>
  );
}

export function JobControls({ models, job, pretend, presetId, onPreset, onJob, onPretend, liveSnapshot }: Props) {
  const localModels = models.filter((m) => m.local);
  const egress = egressFor(models, job.executionMode);
  const wantsImages = job.requiredInputModes.includes('image');

  function setPretendStatus(modelId: string, status: RuntimeStatus) {
    if (!pretend) return;
    const seats = localModels.find((m) => m.modelId === modelId)?.maxConcurrentSeats ?? 1;
    onPretend({ ...pretend, models: { ...pretend.models, [modelId]: { status, activeSeats: status === 'busy' ? seats : 0 } } });
  }

  return (
    <div className={`${styles.panel} ${styles.controlsPane}`}>
      <fieldset className={styles.field}>
        <legend className={styles.groupLabel}>Start from an example</legend>
        <div className={styles.presetGrid}>
          {PRESETS.map((preset) => (
            <button key={preset.id} type="button" data-testid={`preset-${preset.id}`} aria-pressed={presetId === preset.id}
              className={`${styles.presetBtn} ${presetId === preset.id ? styles.presetBtnActive : ''}`} onClick={() => onPreset(preset)}>
              <span className={styles.presetLabel}>{preset.label}</span><span className={styles.presetHint}>{preset.description}</span>
            </button>
          ))}
        </div>
      </fieldset>

      <fieldset className={styles.field}>
        <legend className={styles.groupLabel}>Kind of job</legend>
        <div className={styles.jobKindGrid}>
          {JOB_KINDS.map((kind) => (
            <button key={kind} type="button" aria-pressed={job.jobKind === kind} className={`${styles.choiceBtn} ${job.jobKind === kind ? styles.choiceBtnActive : ''}`} onClick={() => onJob({ jobKind: kind })}>{JOB_KIND_LABELS[kind]}</button>
          ))}
        </div>
      </fieldset>

      <div className={styles.segmentedRow}>
        <Choice label="Privacy" value={job.privacy} options={[['standard', 'Standard'], ['local_only', 'Local only']]} onChange={(privacy) => onJob({ privacy })} />
        <Choice label="How it runs" value={job.executionMode} options={[['direct', 'Direct call'], ['seat', 'Agent seat']]} onChange={(executionMode) => onJob({ executionMode })} />
      </div>

      {job.privacy === 'local_only' && egress.length > 0 && (
        <fieldset className={styles.field} data-testid="egress">
          <legend className={styles.groupLabel}>Tick what you have already switched off</legend>
          <div className={styles.egressList}>
            {egress.map((item) => (
              <label key={item.id} className={`${styles.egressOption} ${item.canStop ? '' : styles.egressOptionLocked}`}>
                <input type="checkbox" disabled={!item.canStop} checked={item.canStop && job.mitigatedEgressIds.includes(item.id)}
                  onChange={(e) => onJob({ mitigatedEgressIds: e.target.checked ? [...job.mitigatedEgressIds, item.id] : job.mitigatedEgressIds.filter((id) => id !== item.id) })} />
                <span className={styles.egressContent}>
                  <span className={styles.egressWhat}>{item.what}</span>
                  <span className={styles.egressStoppedBy}>{item.canStop ? '' : 'Cannot be switched off. '}{item.stoppedBy}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <fieldset className={styles.field}>
        <legend className={styles.groupLabel}>What the job needs</legend>
        <div className={styles.toggleRow}>
          <label className={styles.checkToggle}>
            <span>Input tokens</span>
            <input type="number" className={styles.numberInput} min={0} step={1000} value={job.estimatedInputTokens} onChange={(e) => onJob({ estimatedInputTokens: Math.max(0, Number(e.target.value) || 0) })} />
          </label>
          <label className={styles.checkToggle}><input type="checkbox" checked={job.requiresToolUse} onChange={(e) => onJob({ requiresToolUse: e.target.checked })} /><span>Tools</span></label>
          <label className={styles.checkToggle}><input type="checkbox" checked={wantsImages} onChange={(e) => onJob({ requiredInputModes: e.target.checked ? ['text', 'image'] : ['text'] })} /><span>Images</span></label>
        </div>
      </fieldset>

      <Choice label="State of your local models" value={pretend ? 'pretend' : 'live'} options={[['live', 'Live'], ['pretend', 'Pretend']]}
        onChange={(v) => onPretend(v === 'live' ? null : pretend ?? {
          probedAt: new Date().toISOString(),
          models: Object.fromEntries(localModels.map((m) => [m.modelId, { status: liveSnapshot.models[m.modelId]?.status ?? 'offline', activeSeats: liveSnapshot.models[m.modelId]?.activeSeats ?? 0 }])),
        })} />
      {pretend && (
        <div className={styles.overrideList}>
          {localModels.map((m) => (
            <label key={m.modelId} className={styles.overrideRow}>
              <span className={styles.overrideName}>{m.label}</span>
              <select className={styles.selectInput} value={pretend.models[m.modelId]?.status ?? 'offline'} onChange={(e) => setPretendStatus(m.modelId, e.target.value as RuntimeStatus)}>
                {RUNTIME_STATUSES.map((s) => <option key={s} value={s}>{RUNTIME_META[s].label}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
