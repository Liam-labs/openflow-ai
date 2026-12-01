'use client';

/**
 * Says so when an agent that was asked something has not answered after 45 seconds. Without it a stuck agent (usually waiting at a sign-in or
 * folder-trust prompt in its own terminal) looks "Ready" and the person is left guessing. When it fires, the server reads the agent's tmux
 * pane once to pick a specific reason and fix, and falls back to the generic note + attach command when the cause is unknown.
 * One timer, set for the next agent about to be overdue. An agent whose screen shows it is still working gets no note. Its screen sends
 * no event when it stops, so only that agent's screen is read again, every 30 seconds, until it answers, stops working or is forgotten.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Copy, Check, KeyRound, X } from 'lucide-react';
import { LoginsDialog } from '@/components/LoginsDialog';
import {
  findSilentAgents,
  type SilentAgent,
  type SilentMessage,
  type SilentParticipant,
  type SilentReason,
  type SilentRosterAgent,
} from '@/lib/silent-agents';

interface Props {
  messages: SilentMessage[];
  roster: SilentRosterAgent[];
  participants: SilentParticipant[];
}

interface DiagnosisState {
  /** False until the screen has been read: no note shows before that. */
  checked?: boolean;
  command?: string;
  reason?: SilentReason;
}

const RECHECK_WORKING_MS = 30_000;

/** Asks the server once for the attach command and a one-shot pane diagnosis when the 45-second mark passes. */
function useSilentDiagnosis(session: string | undefined, agentType: string | undefined): DiagnosisState {
  const [state, setState] = useState<DiagnosisState>({});
  useEffect(() => {
    if (!session) return;
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const params = new URLSearchParams({ session, diagnose: '1' });
        if (agentType) params.set('tool', agentType);
        const res = await fetch(`/api/collab/attach-command?${params.toString()}`, { cache: 'no-store' });
        const json = await res.json();
        if (!alive) return;
        const command = res.ok && typeof json.command === 'string' ? json.command : `tmux attach -t ${session}`;
        const reason = res.ok && json.reason && typeof json.reason === 'object' && typeof json.reason.code === 'string'
          ? (json.reason as SilentReason)
          : undefined;
        setState({ checked: true, command, reason });
        if (reason?.code === 'working') again = setTimeout(() => void check(), RECHECK_WORKING_MS);
      } catch {
        if (alive) setState({ checked: true, command: `tmux attach -t ${session}` });
      }
    };
    void check();
    return () => { alive = false; clearTimeout(again); };
  }, [session, agentType]);
  return session ? state : { checked: true };
}

function SilentAgentCard({
  agent,
  copied,
  onCopy,
  onDismiss,
  onOpenLogins,
}: {
  agent: SilentAgent;
  copied: string | null;
  onCopy: (c: string) => void;
  onDismiss: () => void;
  onOpenLogins: () => void;
}) {
  const { checked, command, reason } = useSilentDiagnosis(agent.tmuxSession, agent.agentType);
  const specific = reason && reason.code !== 'unknown' ? reason : undefined;
  const displayCommand = specific
    ? (specific.command ?? (specific.code === 'prompt_waiting' ? command : undefined))
    : command;
  const showDetachHint = !!displayCommand && (!specific || specific.code === 'prompt_waiting');

  if (!checked || reason?.code === 'working') return null;

  return (
    <div role="status" className="rounded-xl border border-yellow-400/30 bg-yellow-400/10 p-3 text-sm text-yellow-100">
      <div className="flex items-start gap-2">
        <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-yellow-300" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="font-medium">{agent.name} has not answered in 45 seconds.</p>
          {specific ? (
            <p className="mt-1 text-yellow-100/80">
              {specific.reason} {specific.fix}
            </p>
          ) : (
            <p className="mt-1 text-yellow-100/80">
              The roster can show Ready while an agent is stuck. The usual cause is that its terminal is waiting for you at a sign-in or a trust question,
              or that no AI is signed in on this computer.
              {agent.tmuxSession ? ' To see what it is waiting for, run this in a terminal:' : ' Check that the AI you chose is installed and signed in.'}
            </p>
          )}
          {specific?.code === 'not_signed_in' && (
            <div className="mt-2">
              <button
                type="button"
                onClick={onOpenLogins}
                className="inline-flex items-center gap-1.5 rounded-md border border-yellow-300/40 px-2.5 py-1 text-xs font-medium hover:bg-yellow-300/10 min-h-8"
              >
                <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                Open Logins
              </button>
            </div>
          )}
          {displayCommand && (
            <div className="mt-2 flex items-center gap-2">
              <code className="rounded-md bg-black/30 px-2 py-1 text-xs break-all">{displayCommand}</code>
              <button
                type="button"
                onClick={() => onCopy(displayCommand)}
                className="inline-flex items-center gap-1 rounded-md border border-yellow-300/40 px-2 py-1 text-xs hover:bg-yellow-300/10 min-h-8"
              >
                {copied === displayCommand ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                {copied === displayCommand ? 'Copied' : 'Copy'}
              </button>
            </div>
          )}
          {showDetachHint && <p className="mt-2 text-xs text-yellow-100/60">Press Ctrl+B then D to leave it running when you are done.</p>}
        </div>
        <button type="button" onClick={onDismiss} aria-label={`Dismiss the note about ${agent.name}`} className="p-1 rounded hover:bg-yellow-300/10">
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function SilentAgentNotice({ messages, roster, participants }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [dismissed, setDismissed] = useState<Record<string, number>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [showLogins, setShowLogins] = useState(false);

  const { silent, pending } = useMemo(
    () => findSilentAgents({ messages, roster, participants, now }),
    [messages, roster, participants, now],
  );

  // Wake once, at the moment the next asked agent becomes overdue.
  useEffect(() => {
    if (pending.length === 0) return;
    const next = Math.min(...pending.map((p) => p.dueAt));
    const timer = setTimeout(() => setNow(Date.now()), Math.max(next - Date.now(), 0) + 50);
    return () => clearTimeout(timer);
  }, [pending]);

  const shown = silent.filter((s) => dismissed[s.participantId] !== s.askedAt);
  if (shown.length === 0 && !showLogins) return null;

  const copy = async (command: string) => {
    try { await navigator.clipboard.writeText(command); setCopied(command); } catch { /* the command is shown, so it can be selected by hand */ }
  };

  return (
    <>
      {shown.length > 0 && (
        <div className="mx-4 my-3 flex flex-col gap-2 empty:hidden" data-testid="silent-agents">
          {shown.map((agent) => (
            <SilentAgentCard
              key={`${agent.participantId}-${agent.askedAt}`}
              agent={agent}
              copied={copied}
              onCopy={(c) => void copy(c)}
              onDismiss={() => setDismissed((d) => ({ ...d, [agent.participantId]: agent.askedAt }))}
              onOpenLogins={() => setShowLogins(true)}
            />
          ))}
        </div>
      )}
      {showLogins && <LoginsDialog onClose={() => setShowLogins(false)} />}
    </>
  );
}
