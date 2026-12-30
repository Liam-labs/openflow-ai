'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react';
import { DECISION_META, evaluateJob, fetchStatus } from './api';
import { JobControls } from './JobControls';
import styles from './LocalRouter.module.css';
import { ModelMatrix } from './ModelMatrix';
import { PolicyForm, ReceiptList } from './PolicyAndReceipts';
import { DEFAULT_JOB, buildPreset, egressFor } from './presets';
import type { JobProfile, LocalRouterStatusData, LocalRuntimeSnapshot, RoutingReceipt } from './types';
import { VerdictPanel } from './VerdictPanel';

const message = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong.');

export function LocalRouterInspector() {
  const [status, setStatus] = useState<LocalRouterStatusData | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [job, setJob] = useState<JobProfile>(DEFAULT_JOB);
  const [pretend, setPretend] = useState<LocalRuntimeSnapshot | null>(null);
  const [presetId, setPresetId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<RoutingReceipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const latest = useRef(0);
  const simulatorRef = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    try { setStatus(await fetchStatus()); setStatusError(null); }
    // An old verdict must not stay on screen when the profiles can no longer be read.
    catch (e) { setStatusError(message(e)); setStatus(null); setReceipt(null); }
    finally { setLoading(false); }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() only sets state after the fetch
  useEffect(() => { void load(); }, [load]);

  /** Only the newest question may write its answer, so quick changes never show an older verdict. */
  const evaluate = useCallback(async (record: boolean) => {
    if (!status) return;
    const turn = ++latest.current;
    setBusy(true); setSaveNote(null);
    const scoped = new Set(egressFor(status.catalog.models, job.executionMode).filter((i) => i.canStop).map((i) => i.id));
    try {
      const next = await evaluateJob({
        job: { ...job, mitigatedEgressIds: job.mitigatedEgressIds.filter((id) => scoped.has(id)) },
        ...(pretend ? { runtimeSnapshot: pretend } : {}),
        ...(record ? { record: true } : {}),
      });
      if (record) setStatus((s) => s && { ...s, recentReceipts: [next, ...s.recentReceipts] });
      if (turn !== latest.current) return;
      setReceipt(next); setError(null);
      if (record) setSaveNote('Receipt saved.');
    } catch (e) {
      if (turn === latest.current) { setReceipt(null); setError(message(e)); }
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  }, [job, pretend, status]);

  // Saving a receipt changes `status` but not these inputs, so it does not ask again.
  const inputs = status ? JSON.stringify([job, pretend, status.policy, status.runtimeSnapshot, status.catalog.updatedAt]) : null;
  const run = useRef(evaluate);
  useEffect(() => { run.current = evaluate; }, [evaluate]);
  useEffect(() => {
    if (!inputs) return;
    const timer = setTimeout(() => void run.current(false), 150);
    return () => clearTimeout(timer);
  }, [inputs]);

  return (
    <div className={styles.shell}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <div className={styles.titleGroup}>
            <Link href="/operations" className={styles.backLink} aria-label="Back to the dashboard"><ArrowLeft size={18} aria-hidden="true" /></Link>
            <h1 className={styles.pageTitle}>Local router</h1>
          </div>
          <button type="button" className={styles.refreshBtn} disabled={loading} onClick={() => { setLoading(true); void load(); }}>
            <RefreshCw size={15} className={loading ? styles.spin : ''} aria-hidden="true" />{loading ? 'Checking…' : 'Check again'}
          </button>
        </div>
      </header>

      <main className={styles.main}>
        {statusError && (
          <div className={styles.alertBanner} role="alert">
            <div className={styles.alertBody}><AlertTriangle size={18} aria-hidden="true" /><div>
              <p className={styles.alertTitle}>The router status did not load</p><p className={styles.alertText}>{statusError}</p>
            </div></div>
          </div>
        )}
        {status?.warnings?.map((text) => <p key={text} className={styles.warningItem}><AlertTriangle size={16} aria-hidden="true" /><span>{text}</span></p>)}
        {!status && !statusError && <p className={styles.emptyVerdict} role="status">Checking your models…</p>}
        {status && <>
          <section ref={simulatorRef} className={styles.section} aria-labelledby="lr-test">
            <div><h2 id="lr-test" className={styles.sectionTitle}>Test a job</h2>
              <p className={styles.sectionDesc}>Describe a job. The router shows which model should do it, and why. Nothing is sent to a model.</p></div>
            <div className={styles.workbench}>
              <div className={styles.controlsColumn}>
              <JobControls models={status.catalog.models} job={job} pretend={pretend} presetId={presetId} liveSnapshot={status.runtimeSnapshot}
                onPreset={(p) => { const b = buildPreset(p, status.catalog.models); setJob(b.job); setPretend(b.runtimeSnapshot); setPresetId(p.id); }}
                onJob={(patch) => { setJob((j) => ({ ...j, ...patch })); setPresetId(null); }}
                onPretend={(s) => { setPretend(s); setPresetId(null); }} />
              {receipt && (
                <a href="#lr-verdict" className={styles.phoneVerdict} data-testid="phone-verdict">
                  <span className={`${styles.decisionBadge} ${styles[`tone_${DECISION_META[receipt.decision].tone}`]}`}>{DECISION_META[receipt.decision].badge}</span>See why
                </a>
              )}
              </div>
              <div id="lr-verdict" className={styles.verdictColumn}>
                <VerdictPanel receipt={receipt} busy={busy} error={error} simulated={pretend !== null} />
                <div className={styles.actionBar}>
                  <button type="button" className={styles.secondaryBtn} disabled={busy || pretend !== null || !receipt} onClick={() => void evaluate(true)}>Save receipt</button>
                  <span className={styles.privacyFoot} role="status">{saveNote ?? (pretend ? 'Receipts record the live state only.' : '')}</span>
                </div>
              </div>
            </div>
          </section>

          <section className={styles.section} aria-labelledby="lr-models">
            <div><h2 id="lr-models" className={styles.sectionTitle}>Models and ratings</h2>
              <p className={styles.sectionDesc}>{status.profileSource?.usingExamples
                ? 'These are example ratings. Add your own profile file to rate the models on this machine.'
                : 'How well each model does each kind of job, from your profile file.'}</p></div>
            <ModelMatrix status={status} />
          </section>

          <div className={styles.lowerGrid}>
            <section className={styles.section} aria-labelledby="lr-policy">
              <h2 id="lr-policy" className={styles.sectionTitle}>Policy</h2>
              <PolicyForm key={JSON.stringify(status.policy)} policy={status.policy} onSaved={(policy) => setStatus((s) => s && { ...s, policy })} />
            </section>
            <section className={styles.section} aria-labelledby="lr-receipts">
              <h2 id="lr-receipts" className={styles.sectionTitle}>Recent receipts</h2>
              <ReceiptList receipts={status.recentReceipts} onReplay={(old) => { setJob(old); setPretend(null); setPresetId(null); simulatorRef.current?.scrollIntoView({ block: 'start' }); }} />
            </section>
          </div>
        </>}
      </main>
    </div>
  );
}
