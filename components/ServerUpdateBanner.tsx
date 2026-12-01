'use client';

/**
 * ServerUpdateBanner - shows a server-install release update banner when a newer
 * GitHub release exists, triggers the host updater in one click, and reports
 * running or rolled-back states. Server installs only (DEVFLOW_SERVER_MODE=1).
 * NewVersionPill stays separate and handles reloading after the container restarts.
 */

import { useEffect, useState } from 'react';
import type { UpdateCheckResponse } from '@/lib/system/update-check';

const CHECK_MS = 6 * 60 * 60 * 1000;

export type BannerView =
  | { kind: 'hidden' }
  | { kind: 'available'; version: string; canUpdate: boolean }
  | { kind: 'running'; version: string }
  | { kind: 'rolled-back'; version: string; at: string };

export function deriveBannerView(
  data: UpdateCheckResponse | null,
  triggering: boolean,
  dismissedRollbackAt: string | null,
): BannerView {
  if (!data || !data.enabled) return { kind: 'hidden' };
  const target = data.status?.to || data.latestVersion || 'the latest release';
  if (triggering || data.status?.state === 'running') {
    return { kind: 'running', version: target };
  }
  if (data.status?.state === 'rolled-back' && data.status.at !== dismissedRollbackAt) {
    return { kind: 'rolled-back', version: target, at: data.status.at };
  }
  if (data.updateAvailable && data.latestVersion) {
    return { kind: 'available', version: data.latestVersion, canUpdate: data.canUpdate };
  }
  return { kind: 'hidden' };
}

export function ServerUpdateBanner() {
  const [data, setData] = useState<UpdateCheckResponse | null>(null);
  const [triggering, setTriggering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissedRollbackAt, setDismissedRollbackAt] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch('/api/system/update', { cache: 'no-store' });
        if (cancelled || !res.ok) return;
        const body = (await res.json()) as UpdateCheckResponse;
        if (cancelled) return;
        setData(body);
        if (body.status?.state && body.status.state !== 'running') {
          setTriggering(false);
        }
      } catch {
        // Transient error while the server restarts under the page — keep current banner state.
      }
    };
    void check();
    const timer = setInterval(() => { void check(); }, CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const handleUpdate = async () => {
    setError(null);
    setTriggering(true);
    try {
      const res = await fetch('/api/system/update', { method: 'POST' });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setTriggering(false);
        setError(body.error || 'Could not start the update.');
      }
    } catch {
      setTriggering(false);
      setError('Could not reach the server to start the update.');
    }
  };

  const view = deriveBannerView(data, triggering, dismissedRollbackAt);
  if (view.kind === 'hidden') return null;

  return (
    <div
      role="status"
      className="fixed left-1/2 top-4 z-[9997] flex max-w-2xl -translate-x-1/2 items-center gap-3 rounded-xl border border-slate-700/80 bg-slate-900/95 px-4 py-2.5 text-sm text-slate-100 shadow-lg"
      style={{ backdropFilter: 'blur(8px)' }}
    >
      {view.kind === 'available' && (
        <>
          <span>
            {view.canUpdate
              ? `OpenFlow ${view.version} is available. Updating restarts OpenFlow for about two minutes. Agents that are working stop.`
              : `OpenFlow ${view.version} is available. Run the install command again on your server to update.`}
            {error ? ` ${error}` : ''}
          </span>
          {view.canUpdate && (
            <button
              type="button"
              onClick={handleUpdate}
              className="shrink-0 rounded-lg bg-sky-500 px-3 py-1 text-sm font-medium text-slate-950 hover:bg-sky-400"
            >
              Update
            </button>
          )}
        </>
      )}
      {view.kind === 'running' && (
        <span>
          {`Updating to ${view.version}. This page stops answering for about two minutes.`}
        </span>
      )}
      {view.kind === 'rolled-back' && (
        <>
          <span>
            {`The update to ${view.version} did not start properly. OpenFlow went back to the release you had. Your data was not changed.`}
          </span>
          <button
            type="button"
            aria-label="Dismiss rollback notice"
            onClick={() => setDismissedRollbackAt(view.at)}
            className="shrink-0 rounded-md px-2 py-0.5 text-slate-300 hover:bg-slate-800 hover:text-white"
          >
            Close
          </button>
        </>
      )}
    </div>
  );
}
