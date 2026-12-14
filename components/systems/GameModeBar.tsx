'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Gamepad2, Loader2, ChevronDown, ChevronUp } from 'lucide-react';
import './GameModeBar.css';

interface Item { label: string; kind: string; tier: string; action: string; restore: string; detail: string; rssMb: number }
interface Freed { ramMb: number | null; gpuMb: number | null; swapMb: number | null }
interface StateBrief {
  phase: string; onAt: string | null; startedAt: string | null; offAt: string | null; freed: Freed | null;
  stopped: number; line: string; items: Item[]; refused: { label: string; why: string }[];
}
interface Job { id: string; state: 'running' | 'done' | 'failed' | 'refused'; error?: string }
export interface GameModeStatus {
  phase: string; on: boolean; busy: boolean; line: string; state: StateBrief | null;
  attention: { label: string; detail: string; restore: string }[];
  memory: { totalMb: number; availableMb: number; swapUsedMb: number } | null;
  game: { running: boolean | null; mb: number } | null;
  profileError: string | null; job?: Job | null;
}
interface PreviewRow { label: string; kind: string; tierLabel: string; verdict: string; why: string; reason: string; rssMb: number }
interface Preview { plan: { items: PreviewRow[]; notes: string[] }; totals: { stop: number; ramMb: number }; neverStop: string }

const POLL_MS = 3000;

export function gb(mb: number | null | undefined): string {
  if (mb === null || mb === undefined) return 'unknown';
  const v = Math.max(0, mb);
  return v >= 1024 ? `${(v / 1024).toFixed(1)} GB` : `${Math.round(v)} MB`;
}

function plural(n: number, word: string): string { return `${n} ${word}${n === 1 ? '' : 's'}`; }

/** "On since 19:54, stopped 11 things, freed 9 GB". The time is shown in the viewer's own time zone. */
export function statusText(s: GameModeStatus | null, working: 'on' | 'off' | null): string {
  if (working === 'on') return 'Turning on: stopping idle agents and speech models. This can take a minute or two.';
  if (working === 'off') return 'Turning off: starting everything again, one batch at a time.';
  if (!s) return 'Checking the PC…';
  const st = s.state;
  if (s.phase === 'off' || !st) {
    return st?.offAt && st.freed ? `Off. Last time it stopped ${plural(st.stopped, 'thing')} and freed ${gb(st.freed.ramMb)}.` : 'Off. Nothing is stopped.';
  }
  const since = st.onAt || st.startedAt;
  const time = since ? new Date(since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  const head = s.phase === 'restore-incomplete' ? 'Partly restored' : s.phase === 'stopping' ? 'Turning on' : s.phase === 'restoring' ? 'Turning off' : 'On';
  const freed = st.freed?.ramMb != null && s.phase !== 'stopping' ? `, freed ${gb(st.freed.ramMb)}` : '';
  return `${head}${time ? ` since ${time}` : ''}, stopped ${plural(st.stopped, 'thing')}${freed}`;
}

async function call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method, cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: Record<string, unknown> = {};
  try { data = await res.json(); } catch { /* keep {} */ }
  return { ok: res.ok, status: res.status, data };
}

/** The Game Mode switch for the Systems overview. Nothing here runs on a timer: it reads once, then only while a change is under way. */
export function GameModeBar() {
  const [status, setStatus] = useState<GameModeStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<'on' | 'off' | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [showItems, setShowItems] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const load = useCallback(async (jobId?: string) => {
    const r = await call('GET', '/api/game-mode' + (jobId ? `?jobId=${encodeURIComponent(jobId)}` : ''));
    if (!alive.current) return null;
    if (!r.ok) {
      setError(String(r.data.error || 'Game Mode could not be read.'));
      return null;
    }
    setError(null);
    setStatus(r.data as unknown as GameModeStatus);
    return r.data as unknown as GameModeStatus;
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    return () => { alive.current = false; if (timer.current) clearTimeout(timer.current); };
  }, [load]);

  const watch = useCallback((jobId: string, which: 'on' | 'off') => {
    const tick = async () => {
      const s = await load(jobId);
      if (!alive.current) return;
      const job = s?.job;
      if (s && job && job.state !== 'running' && !s.busy) {
        setWorking(null);
        if (job.state !== 'done') setError(job.error || 'That did not finish. Check the status line and try again.');
        return;
      }
      timer.current = setTimeout(tick, POLL_MS);
    };
    setWorking(which);
    timer.current = setTimeout(tick, POLL_MS);
  }, [load]);

  const start = async (action: 'on' | 'off') => {
    setError(null);
    setPreview(null);
    setWorking(action);
    const r = await call('POST', '/api/game-mode', { action });
    if (!r.ok) {
      setWorking(null);
      setError(String(r.data.error || 'Game Mode could not start.'));
      return;
    }
    watch(String(r.data.jobId), action);
  };

  const showPreview = async () => {
    setError(null);
    setPreviewing(true);
    const r = await call('POST', '/api/game-mode', { action: 'preview' });
    setPreviewing(false);
    if (!r.ok) { setError(String(r.data.error || 'The preview failed.')); return; }
    setPreview(r.data as unknown as Preview);
  };

  const phase = status?.phase ?? 'off';
  const isOn = phase === 'on' || phase === 'stopping';
  const incomplete = phase === 'restore-incomplete';
  const busy = working !== null || !!status?.busy;
  const items = status?.state?.items ?? [];
  const game = status?.game;

  return (
    <div className={`gmb${isOn ? ' gmb--on' : ''}`} data-testid="game-mode-bar">
      <div className="gmb__row">
        <div className="gmb__icon"><Gamepad2 size={18} /></div>
        <div className="gmb__text">
          <div className="gmb__title">
            Game Mode
            {game?.running ? <span className="gmb__chip gmb__chip--game">Game running · {gb(game.mb)}</span> : null}
          </div>
          <div className="gmb__line" aria-live="polite">{statusText(status, working)}</div>
        </div>
        <div className="gmb__actions">
          {!isOn && !busy && !incomplete && (
            <button className="gmb__link" onClick={showPreview} disabled={previewing}>{previewing ? 'Checking…' : 'What will it stop?'}</button>
          )}
          {busy && <Loader2 size={16} className="gmb__spin" aria-label="Working" />}
          {incomplete ? (
            <button className="gmb__btn" onClick={() => start('off')} disabled={busy}>Finish turning off</button>
          ) : (
            <button
              role="switch" aria-checked={isOn} aria-label="Game Mode"
              className={`gmb__switch${isOn ? ' gmb__switch--on' : ''}`}
              onClick={() => start(isOn ? 'off' : 'on')} disabled={busy || !!status?.profileError}
              title={isOn ? 'Turn Game Mode off and restart what it stopped' : 'Turn Game Mode on'}
            ><span className="gmb__knob" /></button>
          )}
        </div>
      </div>

      {error && <div className="gmb__error" role="alert">{error}</div>}
      {status?.profileError && <div className="gmb__error" role="alert">{status.profileError}</div>}
      {status && status.attention.length > 0 && (
        <div className="gmb__warn">
          {status.attention.map(a => <div key={a.label}>{a.label}: {a.detail || a.restore}</div>)}
        </div>
      )}

      {preview && (
        <div className="gmb__panel">
          <div className="gmb__panel-title">Turning it on would stop {plural(preview.totals.stop, 'thing')} and free about {gb(preview.totals.ramMb)}</div>
          <PreviewList rows={preview.plan.items} />
          <div className="gmb__fine">Never stopped: {preview.neverStop}.</div>
          <button className="gmb__link" onClick={() => setPreview(null)}>Close</button>
        </div>
      )}

      {items.length > 0 && (
        <div className="gmb__more">
          <button className="gmb__link" onClick={() => setShowItems(v => !v)}>
            {showItems ? <ChevronUp size={12} /> : <ChevronDown size={12} />} {showItems ? 'Hide' : 'Show'} what was stopped
          </button>
          {showItems && (
            <ul className="gmb__items">
              {items.filter(i => i.action !== 'already-stopped').map(i => (
                <li key={`${i.kind}:${i.label}`}>
                  <span>{i.label}</span>
                  <span className="gmb__item-state">{i.restore === 'pending' ? (isOn ? 'stopped' : i.action) : i.restore.replace('-', ' ')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function PreviewList({ rows }: { rows: PreviewRow[] }) {
  const stop = rows.filter(r => r.verdict === 'stop');
  const tiers = Array.from(new Set(stop.map(r => r.tierLabel)));
  const left = rows.filter(r => r.verdict === 'skip');
  const refused = rows.filter(r => r.verdict === 'protected');
  return (
    <div className="gmb__preview">
      {tiers.map(t => {
        const mine = stop.filter(r => r.tierLabel === t);
        return (
          <div key={t} className="gmb__tier">
            <div className="gmb__tier-name">{t} ({mine.length}, about {gb(mine.reduce((n, r) => n + r.rssMb, 0))})</div>
            <div className="gmb__tier-why">{mine[0].reason}</div>
            <div className="gmb__tier-names">{mine.map(r => r.label).join(', ')}</div>
          </div>
        );
      })}
      {left.length > 0 && <div className="gmb__fine">Left running because they are working: {left.map(r => r.label).join(', ')}</div>}
      {refused.length > 0 && <div className="gmb__fine">Protected: {refused.map(r => r.label).join(', ')}</div>}
    </div>
  );
}
