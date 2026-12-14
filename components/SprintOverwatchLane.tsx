'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, Eye, Loader2, Undo2, X } from 'lucide-react';

// The Overwatch lane at the top of the Sprints tab: what sprint overwatch suggested, and what it changed on the board by itself.
// Reads /api/sprint-overwatch/{config,log,auto} and the channel's tasks. Undo posts to /auto. Accept and Dismiss appear only on rows
// the server marks `suggestion: 'open'`; only those rows are listed, so no button is ever shown that does nothing.

interface LogRow {
  ts: string; messageId: string; kind: 'feature' | 'delivery'; from: string; decision: string; to?: string; snippet: string | null;
  scores: Record<string, number | undefined>; picked: { sprint?: string | null; task?: string | null; taskId?: string };
  auto?: { mode: string; action: string; reason?: string; title?: string; taskId?: string; applied?: boolean };
  suggestion?: 'open' | 'accepted' | 'dismissed';
}
interface AutoRow {
  id: string; ts: string; messageId: string; question: 'feature' | 'delivery' | 'cleanup'; action: 'create_draft' | 'append_note' | 'start_task' | 'cancel_stale';
  taskId: string; scores: Record<string, number>; undone: boolean; undoneBy?: string; undoneAt?: string;
}
interface ConfigView { project?: { mode?: 'off' | 'shadow' | 'on'; autoWrite?: 'off' | 'shadow' | 'on' } }

const ACTION_TEXT: Record<AutoRow['action'], string> = {
  create_draft: 'Drafted a task',
  append_note: 'Added a progress line',
  start_task: 'Moved a task to in progress',
  cancel_stale: 'Cancelled an untouched draft',
};
const WOULD_TEXT: Record<string, string> = {
  create_draft: 'Would draft a task',
  append_note: 'Would add a progress line',
  start_task: 'Would move a task to in progress',
};
const UNDO_REFUSED: Record<string, string> = {
  task_changed: 'Someone has changed that task since, so nothing was touched.',
  already_undone: 'That change was already undone.',
  task_missing: 'That task is gone.',
};
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const scoreText = (s: Record<string, number | undefined>) => Object.entries(s).filter(([, v]) => typeof v === 'number').slice(0, 3).map(([k, v]) => `${k} ${(v as number).toFixed(2)}`).join(' · ');

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    return res.ok && body?.success !== false ? (body as T) : null;
  } catch { return null; }
}

export function SprintOverwatchLane({ channelId, undoBy, defaultOpen = true, showWhenOff = false }: { channelId: string; undoBy: string; defaultOpen?: boolean; showWhenOff?: boolean }) {
  const [config, setConfig] = useState<ConfigView | null>(null);
  const [log, setLog] = useState<LogRow[]>([]);
  const [auto, setAuto] = useState<AutoRow[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(defaultOpen);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  const [more, setMore] = useState(false);

  const load = useCallback(async () => {
    const id = encodeURIComponent(channelId);
    const [c, l, a, t] = await Promise.all([
      getJson<ConfigView>(`/api/sprint-overwatch/config?channelId=${id}`),
      getJson<{ rows: LogRow[] }>(`/api/sprint-overwatch/log?channelId=${id}&filter=all&limit=100`),
      getJson<{ rows: AutoRow[] }>(`/api/sprint-overwatch/auto?channelId=${id}&limit=30`),
      getJson<{ tasks: Array<{ id: string; title: string }> }>(`/api/collab/tasks?channelId=${id}`),
    ]);
    setConfig(c); setLog(l?.rows ?? []); setAuto(a?.rows ?? []);
    setTitles(Object.fromEntries((t?.tasks ?? []).map((x) => [x.id, x.title])));
  }, [channelId]);

  // No timer: load when the tab opens, when the window comes back into view, and after an Undo.
  useEffect(() => {
    setConfig(null); setLog([]); setAuto([]); setProblem(null);
    void load();
    const refresh = () => { if (document.visibilityState === 'visible') void load(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => { window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); };
  }, [load]);

  const snippets = useMemo(() => new Map(log.map((r) => [r.messageId, r.snippet])), [log]);
  const suggested = useMemo(() => log.filter((r) => r.suggestion === 'open'), [log]);
  const wouldDo = useMemo(() => log.filter((r) => r.auto && r.auto.mode === 'shadow' && r.auto.applied === false && !!WOULD_TEXT[r.auto.action]), [log]);

  const undo = async (row: AutoRow) => {
    setBusyId(row.id); setProblem(null);
    try {
      const res = await fetch('/api/sprint-overwatch/auto', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'undo', id: row.id, by: undoBy }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) setProblem({ id: row.id, text: UNDO_REFUSED[body?.reason] ?? body?.error ?? 'That did not work. Nothing was changed.' });
      await load();
    } catch { setProblem({ id: row.id, text: 'That did not reach the server. Try again.' }); } finally { setBusyId(null); }
  };

  const decide = async (row: LogRow, action: 'accept' | 'dismiss') => {
    setBusyId(row.messageId); setProblem(null);
    try {
      const res = await fetch('/api/sprint-overwatch/suggestions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, channelId, messageId: row.messageId, question: row.kind, by: undoBy }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.success === false) setProblem({ id: row.messageId, text: typeof body?.error === 'string' ? body.error : 'That did not work. Nothing was changed.' });
      await load();
    } catch { setProblem({ id: row.messageId, text: 'That did not reach the server. Try again.' }); } finally { setBusyId(null); }
  };

  const mode = config?.project?.mode ?? 'off';
  const autoWrite = config?.project?.autoWrite ?? 'off';
  const live = auto.filter((r) => !r.undone);
  if (!config) return null;
  if (mode === 'off' || (suggested.length === 0 && auto.length === 0 && wouldDo.length === 0 && autoWrite === 'off')) {
    return showWhenOff ? <p className="mg-scope" style={{ color: 'var(--muted)', fontSize: 13.5, padding: '4px 0' }}>Overwatch is off for this channel, or has nothing to show yet.</p> : null;
  }

  const shownAuto = more ? auto : auto.slice(0, 5);
  const shownSuggested = more ? suggested : suggested.slice(0, 5);
  const shownWould = more ? wouldDo : wouldDo.slice(0, 5);
  const hiddenCount = (auto.length - shownAuto.length) + (suggested.length - shownSuggested.length) + (wouldDo.length - shownWould.length);

  return (
    <section className="mg-scope mg-ow" aria-label="Overwatch">
      <button type="button" className="mg-ow__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Eye size={16} strokeWidth={1.5} aria-hidden />
        <span className="mg-ow__title">Overwatch</span>
        <span className="mg-ow__chip">{autoWrite === 'on' ? 'Automatic' : autoWrite === 'shadow' ? 'Shadow' : 'Suggestions only'}</span>
        {live.length > 0 && <span className="mg-ow__chip mg-ow__chip--on">{live.length} automatic</span>}
        {suggested.length > 0 && <span className="mg-ow__chip">{suggested.length} suggested</span>}
        <ChevronDown size={16} strokeWidth={1.5} aria-hidden className={`mg-ow__caret${open ? ' is-open' : ''}`} />
      </button>
      {open && (
        <div className="mg-ow__body">
          {autoWrite === 'shadow' && <p className="mg-ow__note">Shadow mode. It shows what it would have done. Nothing on the board changes.</p>}

          {(auto.length > 0 || autoWrite === 'on') && (
            <div className="mg-ow__group">
              <h3>Automatic changes</h3>
              {auto.length === 0 && <p className="mg-ow__empty">Nothing yet. Each automatic change will appear here with an Undo.</p>}
              {shownAuto.map((r) => (
                <article key={r.id} className={`mg-ow__row${r.undone ? ' is-undone' : ''}`}>
                  <div className="mg-ow__main">
                    <span className="mg-ow__what">{ACTION_TEXT[r.action]}{titles[r.taskId] ? `: ${titles[r.taskId]}` : ''}</span>
                    {snippets.get(r.messageId) && <span className="mg-ow__src">From: {snippets.get(r.messageId)}</span>}
                    <span className="mg-ow__meta">{when(r.ts)}{scoreText(r.scores) ? ` · ${scoreText(r.scores)}` : ''}</span>
                    {problem?.id === r.id && <span role="alert" className="mg-ow__err">{problem.text}</span>}
                  </div>
                  {r.undone
                    ? <span className="mg-ow__state">Undone{r.undoneBy ? ` by ${r.undoneBy}` : ''}</span>
                    : <button type="button" className="mg-ow__btn" disabled={busyId === r.id} onClick={() => void undo(r)}>
                        {busyId === r.id ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Undo2 size={14} strokeWidth={1.5} aria-hidden />}Undo
                      </button>}
                </article>
              ))}
            </div>
          )}

          {suggested.length > 0 && (
            <div className="mg-ow__group">
              <h3>Suggested</h3>
              {shownSuggested.map((r) => (
                <article key={`${r.kind}-${r.messageId}`} className="mg-ow__row">
                  <div className="mg-ow__main">
                    <span className="mg-ow__what">{r.kind === 'feature' ? 'Looks like new work no sprint covers' : `Looks like an update${r.picked.task ? `: ${r.picked.task}` : ''}`}</span>
                    <span className="mg-ow__src">From {r.from}: {r.snippet ?? 'message not available'}</span>
                    <span className="mg-ow__meta">{when(r.ts)}{scoreText(r.scores) ? ` · ${scoreText(r.scores)}` : ''}</span>
                    {problem?.id === r.messageId && <span role="alert" className="mg-ow__err">{problem.text}</span>}
                  </div>
                  {(
                    <span className="mg-ow__acts">
                      <button type="button" className="mg-ow__btn mg-ow__btn--primary" disabled={busyId === r.messageId} onClick={() => void decide(r, 'accept')}><Check size={14} strokeWidth={1.5} aria-hidden />Accept</button>
                      <button type="button" className="mg-ow__btn" disabled={busyId === r.messageId} onClick={() => void decide(r, 'dismiss')}><X size={14} strokeWidth={1.5} aria-hidden />Dismiss</button>
                    </span>
                  )}
                </article>
              ))}
            </div>
          )}

          {wouldDo.length > 0 && (
            <div className="mg-ow__group">
              <h3>Would have done (shadow)</h3>
              {shownWould.map((r) => (
                <article key={`w-${r.messageId}-${r.kind}`} className="mg-ow__row">
                  <div className="mg-ow__main">
                    <span className="mg-ow__what">{WOULD_TEXT[r.auto!.action]}{r.auto!.title ? `: ${r.auto!.title}` : r.picked.task ? `: ${r.picked.task}` : ''}</span>
                    <span className="mg-ow__src">From {r.from}: {r.snippet ?? 'message not available'}</span>
                    <span className="mg-ow__meta">{when(r.ts)}{scoreText(r.scores) ? ` · ${scoreText(r.scores)}` : ''}</span>
                  </div>
                </article>
              ))}
            </div>
          )}
          {hiddenCount > 0 && <button type="button" className="mg-ow__more" onClick={() => setMore(true)}>Show {hiddenCount} more</button>}
          {more && <button type="button" className="mg-ow__more" onClick={() => setMore(false)}>Show fewer</button>}
        </div>
      )}
    </section>
  );
}
