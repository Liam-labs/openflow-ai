import { useEffect, useRef, type RefObject } from 'react';
import { inlineFeedbackPrompt, isSandboxFrameMessage, readInlineFeedback, type InlineFeedback } from '@/lib/artifact-inline-feedback';

export interface InlineFeedbackTarget {
  /** The publisher the panel resolved, or null when this person cannot comment here. The page never chooses it. */
  recipientName: string | null;
  /** Must be false for `type === 'live'` artifacts so an embedded live app can never trigger a chat post by itself. */
  enabled?: boolean;
  send: (item: InlineFeedback) => Promise<void>;
}

/**
 * Lets the sandboxed artifact in `frame` send a comment through the panel's own routing (see lib/artifact-inline-feedback.ts).
 * Only messages from that exact frame are read. Each send needs the person's native confirmation and a fresh click in the page.
 */
export function useInlineFeedback(frame: RefObject<HTMLIFrameElement | null>, target: InlineFeedbackTarget) {
  const latest = useRef(target);
  latest.current = target;
  const enabled = target.enabled !== false;
  useEffect(() => {
    if (!enabled) return;
    let busy = false;
    const receive = (event: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!isSandboxFrameMessage(event, win)) return;
      const item = readInlineFeedback(event.data);
      if (!item) return;
      const reply = (ok: boolean, error?: string) => {
        try {
          win?.postMessage({
            devflow: 'artifact',
            v: 1,
            type: 'feedback-result',
            id: item.id,
            ok,
            ...(ok ? { imagesDelivered: Boolean(item.images?.length) } : { error: error || 'Comment could not be sent.' }),
          }, '*');
        } catch { /* frame is gone */ }
      };
      void (async () => {
        const { recipientName, send } = latest.current;
        if (!recipientName) return reply(false, 'The comment cannot be sent from here.');
        if (busy) return reply(false, 'Another comment is being sent. Try again in a moment.');
        const active = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (active && !active.isActive) return reply(false, 'Select the send button again to send this comment.');
        if (!window.confirm(inlineFeedbackPrompt(recipientName, item))) return reply(false, 'Not sent. You cancelled.');
        busy = true;
        try { await send(item); reply(true); }
        catch (error) { reply(false, error instanceof Error ? error.message.slice(0, 200) : undefined); }
        finally { busy = false; }
      })();
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [frame, enabled]);
}
