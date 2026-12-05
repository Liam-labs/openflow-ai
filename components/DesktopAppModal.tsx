'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Info, Monitor, X } from 'lucide-react';
import { PRODUCT_NAME } from '@/lib/brand';
import {
  buildDesktopDownloadLinks,
  detectDesktopPlatform,
  type DesktopPlatform,
} from '@/lib/desktop-download';

interface DesktopAppModalProps {
  onClose: () => void;
}

interface UpdateInfo {
  currentVersion: string | null;
  latestVersion: string | null;
}

export function DesktopAppModal({ onClose }: DesktopAppModalProps) {
  const [info, setInfo] = useState<UpdateInfo>({ currentVersion: null, latestVersion: null });
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);

  const platform: DesktopPlatform = typeof navigator !== 'undefined'
    ? detectDesktopPlatform(navigator.userAgent)
    : 'other';
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';

  useEffect(() => {
    let active = true;
    fetch('/api/system/update', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { currentVersion?: string | null; latestVersion?: string | null } | null) => {
        if (!active || !data) return;
        setInfo({
          currentVersion: typeof data.currentVersion === 'string' ? data.currentVersion : null,
          latestVersion: typeof data.latestVersion === 'string' ? data.latestVersion : null,
        });
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const plan = buildDesktopDownloadLinks({
    currentVersion: info.currentVersion,
    latestVersion: info.latestVersion,
    platform,
  });

  const handleCopyAddress = async () => {
    if (!currentOrigin) return;
    try {
      await navigator.clipboard.writeText(currentOrigin);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* ignore */ }
  };

  return (
    <div
      className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="desktop-app-modal-title"
        className="w-full max-w-lg glass-card border border-white/10 rounded-2xl shadow-2xl p-6 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 mb-5">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-blue-500/20">
              <Monitor className="w-5 h-5 text-blue-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 id="desktop-app-modal-title" className="text-lg font-bold text-white">
                  Desktop app
                </h2>
                {!loading && (
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-white/10 text-white/70">
                    {plan.runningVersion ?? 'Latest release'}
                  </span>
                )}
              </div>
              <p className="text-xs text-white/50 mt-0.5">
                Open {PRODUCT_NAME} in its own window, with full screen (F11).
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 text-white/40 hover:text-white rounded-lg hover:bg-white/10 transition-colors"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {plan.platform === 'linux' ? (
          <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4 space-y-2">
            <p className="text-sm font-semibold text-white">Use your browser on Linux.</p>
            <p className="text-xs text-white/60 leading-relaxed">
              There is no Linux desktop app. Open {PRODUCT_NAME} directly in your browser.
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Primary download button */}
            {plan.primary && (
              <div className="space-y-2">
                <a
                  href={plan.primary.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-sm font-semibold transition-colors"
                >
                  <Download className="w-4 h-4" />
                  {plan.primary.label}
                </a>
                {plan.primary.fileName ? (
                  <p className="text-[11px] text-white/45 font-mono truncate">
                    {plan.primary.fileName}
                  </p>
                ) : plan.usingLatestFallback ? (
                  <p className="text-[11px] text-white/50">
                    No matching release exists for this build, so this opens the latest release page on GitHub.
                  </p>
                ) : null}
              </div>
            )}

            {/* Mac-specific honest status note */}
            {plan.platform === 'mac' && (
              <div className="rounded-xl border border-amber-400/20 bg-amber-500/10 p-3 text-xs text-amber-100/90 leading-relaxed">
                The Mac installer is for Apple Silicon (M1 and newer). It is built and tested by machine,
                and no person has run the .dmg on a real Mac yet. Intel Macs have no download.
              </div>
            )}

            {/* Secondary system link */}
            {plan.secondary && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/10 bg-white/[0.02] px-3.5 py-2.5 text-xs">
                <span className="text-white/55">
                  Other system:
                </span>
                <a
                  href={plan.secondary.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 text-blue-300 hover:text-blue-200 underline underline-offset-2 font-medium"
                >
                  {plan.secondary.label}
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
                {plan.secondary.platform === 'mac' && (
                  <p className="w-full text-[11px] text-white/45">
                    Apple Silicon only (tested by machine, not yet run on a real Mac). Intel Macs have no download.
                  </p>
                )}
              </div>
            )}

            {/* How to connect this OpenFlow */}
            <div className="rounded-xl border border-white/10 bg-white/[0.03] p-3.5 space-y-2">
              <p className="text-xs font-semibold text-white/85">After you install</p>
              <ol className="text-xs text-white/65 space-y-1.5 list-decimal list-inside leading-relaxed">
                <li>Open the desktop app and choose <span className="text-white font-medium">I already have OpenFlow</span>.</li>
                <li>Paste your address below and sign in.</li>
                <li>Press <span className="text-white font-medium">F11</span> (Windows) or <span className="text-white font-medium">Control+Command+F</span> (Mac) for full screen.</li>
              </ol>
              {currentOrigin && (
                <div className="flex items-center gap-2 pt-1">
                  <code className="flex-1 min-w-0 truncate rounded-lg bg-black/30 border border-white/10 px-2.5 py-1.5 text-[11px] text-white/80 font-mono">
                    {currentOrigin}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyAddress}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs text-white/85 transition-colors shrink-0"
                  >
                    {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    {copied ? 'Copied' : 'Copy'}
                  </button>
                </div>
              )}
            </div>

            {/* Not code-signed warning */}
            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3.5 flex gap-2.5 text-xs text-white/60 leading-relaxed">
              <Info className="w-4 h-4 text-white/45 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="font-semibold text-white/80">This app is not code-signed yet</p>
                <p>
                  On Windows, if you see &ldquo;Windows protected your PC&rdquo;, choose{' '}
                  <span className="text-white/90 font-medium">More info</span>, then{' '}
                  <span className="text-white/90 font-medium">Run anyway</span>. On Mac, open{' '}
                  <span className="text-white/90 font-medium">System Settings → Privacy &amp; Security</span>{' '}
                  and choose <span className="text-white/90 font-medium">Open Anyway</span>.
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
