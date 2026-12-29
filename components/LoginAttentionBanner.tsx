'use client';

import React, { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { KeyRound, X } from 'lucide-react';
import { useHarnessAuth } from '@/components/useHarnessAuth';
import { LoginsDialog } from '@/components/LoginsDialog';
import { credentialTitle, type HarnessCredential } from '@/lib/harness-auth';

const DISMISSED_KEY = 'devflow:login-banner-dismissed';

function readDismissed(): string {
  try { return window.localStorage.getItem(DISMISSED_KEY) ?? ''; } catch { return ''; }
}

function writeDismissed(value: string): void {
  try {
    if (value) window.localStorage.setItem(DISMISSED_KEY, value);
    else window.localStorage.removeItem(DISMISSED_KEY);
  } catch { /* storage blocked: the banner just comes back on reload */ }
}

/** Pages where the notice stays hidden: the setup wizard signs Claude in as one of its own steps (BUG-47, 30 Oct 2026). */
export function bannerHiddenOn(pathname: string | null): boolean {
  return !!pathname && (pathname === '/setup' || pathname.startsWith('/setup/'));
}

/** The notice text. The check cannot tell a login that expired from one that never happened, so the words fit both. */
export function loginNoticeText(names: string[]): string {
  return names.length === 1
    ? `${names[0]} needs you to sign in.`
    : `${names.length} logins need you to sign in: ${names.join(', ')}.`;
}

/** Keep each credential's last known good (`ok`) state while a transient check reports `unknown`, so a slow probe never flashes a false sign-in alert. */
export function mergeBannerCredentials(
  previous: HarnessCredential[] | null,
  incoming: HarnessCredential[] | null,
): HarnessCredential[] | null {
  if (!incoming) return previous;
  if (!previous) return incoming;
  const prevById = new Map(previous.map(c => [c.id, c]));
  return incoming.map(cred => {
    if (cred.state === 'unknown') {
      const prior = prevById.get(cred.id);
      if (prior && prior.state === 'ok') return prior;
    }
    return cred;
  });
}

/**
 * Top-of-app notice when a Claude or Codex login needs signing in. "Sign in" opens the Logins list.
 * Dismissing hides it for that set of logins: it returns when another login needs signing in, or the same one fails again later.
 */
export function LoginAttentionBanner() {
  const hiddenHere = bannerHiddenOn(usePathname());
  const { credentials: rawCredentials } = useHarnessAuth(true, 30_000);
  const [credentials, setCredentials] = useState<HarnessCredential[] | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [showLogins, setShowLogins] = useState(false);

  useEffect(() => { setDismissed(readDismissed()); }, []);
  useEffect(() => {
    setCredentials(prev => mergeBannerCredentials(prev, rawCredentials));
  }, [rawCredentials]);

  const needing = (credentials ?? []).filter(credential => credential.state === 'needs_login');
  const signature = needing.map(credential => credential.id).sort().join(',');

  // Everything is signed in again: forget the dismissal so the next failure is announced.
  useEffect(() => {
    if (credentials && !signature && dismissed) { writeDismissed(''); setDismissed(''); }
  }, [credentials, signature, dismissed]);

  const visible = !hiddenHere && needing.length > 0 && dismissed !== null && dismissed !== signature;
  if (!visible && !showLogins) return null;

  const message = loginNoticeText(needing.map(credentialTitle));

  return (
    <>
      {visible && (
        <div role="alert" className="login-attention fixed left-1/2 top-3 z-[9000] flex w-[min(42rem,calc(100vw-1.5rem))] -translate-x-1/2 items-center gap-3 rounded-xl border border-amber-400/40 bg-[#1a1408]/95 px-4 py-2.5 text-sm text-amber-50 shadow-2xl backdrop-blur">
          <KeyRound className="h-4 w-4 flex-shrink-0 text-amber-300" aria-hidden />
          <span className="min-w-0 flex-1">{message}</span>
          <button type="button" onClick={() => setShowLogins(true)} className="flex-shrink-0 rounded-lg border border-amber-300/50 bg-amber-400/20 px-3 py-1 text-xs font-medium text-amber-50 hover:bg-amber-400/30">
            Sign in
          </button>
          <button type="button" onClick={() => { writeDismissed(signature); setDismissed(signature); }} aria-label="Dismiss" className="flex-shrink-0 rounded p-1 text-amber-100/60 hover:bg-white/10 hover:text-amber-50">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {showLogins && <LoginsDialog onClose={() => setShowLogins(false)} />}
    </>
  );
}
