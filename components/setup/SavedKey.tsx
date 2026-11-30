'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';

export type SavedKeyProvider = 'anthropic' | 'deepseek';
type SavedKeys = Record<SavedKeyProvider, boolean>;

const LABEL: Record<SavedKeyProvider, string> = { anthropic: 'An Anthropic key', deepseek: 'A DeepSeek key' };

/** Which keys are already saved. Leaving a key field empty keeps the saved key, so the step has to say it is there. */
export function useSavedKeys() {
  const [saved, setSaved] = useState<SavedKeys>({ anthropic: false, deepseek: false });
  useEffect(() => {
    let alive = true;
    fetch('/api/setup/saved-key', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (alive && json?.saved) setSaved({ anthropic: json.saved.anthropic === true, deepseek: json.saved.deepseek === true });
      })
      .catch(() => { /* nothing to offer */ });
    return () => { alive = false; };
  }, []);
  const forget = useCallback((provider: SavedKeyProvider) => setSaved((s) => ({ ...s, [provider]: false })), []);
  return { saved, forget };
}

export function SavedKey({ provider, saved, onRemoved }: { provider: SavedKeyProvider; saved: boolean; onRemoved: () => void }) {
  const [state, setState] = useState<'idle' | 'removing' | 'removed' | 'error'>('idle');

  const remove = async () => {
    setState('removing');
    try {
      const res = await fetch(`/api/setup/saved-key?provider=${provider}`, { method: 'DELETE' });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json.success !== true) throw new Error('remove');
      setState('removed');
      onRemoved();
    } catch {
      setState('error');
    }
  };

  if (state === 'removed') {
    return <p role="status" className="text-xs text-green-400">Saved key removed. Restart any agent that is already running.</p>;
  }
  if (!saved) return null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid={`saved-key-${provider}`}>
      <p className="text-xs text-white/55">{LABEL[provider]} is saved. Leaving the field empty keeps it.</p>
      <button
        type="button"
        onClick={() => void remove()}
        disabled={state === 'removing'}
        className="glass-button inline-flex min-h-8 items-center gap-1.5 px-3 py-1.5 text-xs text-[#60a5fa] disabled:opacity-40"
      >
        {state === 'removing' && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
        Remove saved key
      </button>
      {state === 'error' && <p role="alert" className="text-xs text-red-400">Could not remove the key. Try again.</p>}
    </div>
  );
}
