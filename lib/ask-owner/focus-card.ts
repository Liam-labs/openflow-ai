/** The same, for a card named by an alert. When a newer version has replaced it, that one is shown. */
export function focusAlertedCard(questionId: string): () => void {
  let stop = () => {};
  let stopped = false;
  void fetch(`/api/ask-owner/${encodeURIComponent(questionId)}`, { cache: 'no-store' })
    .then(async r => (r.ok ? (await r.json() as { replacedBy?: string }).replacedBy : undefined)).catch(() => undefined)
    .then(newer => { if (!stopped) stop = focusAskCard(newer ?? questionId); });
  return () => { stopped = true; stop(); };
}

/**
 * Scroll the question card with this id into view and outline it briefly, once it appears.
 * Client only. Driven by DOM changes (MutationObserver), not a timer loop, and gives up after timeoutMs.
 * The chat auto-scrolls to the newest message while it loads, so the scroll is repeated once or twice after the card shows up.
 */
export function focusAskCard(questionId: string, timeoutMs = 30_000): () => void {
  if (typeof document === 'undefined' || !questionId) return () => {};
  const sel = `[data-ask-question-id="${questionId.replace(/["\\]/g, '')}"]`;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let observer: MutationObserver | null = null;

  const show = (el: HTMLElement) => {
    const go = () => el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    go();
    timers.push(setTimeout(go, 700), setTimeout(go, 1800));
    // Drawn inside the edge: the box round the card hides anything outside it (AC-RWBHA-0002).
    el.style.outline = '3px solid #3b82f6';
    el.style.outlineOffset = '-3px';
    el.style.transition = 'outline-color 0.6s';
    timers.push(setTimeout(() => { el.style.outline = ''; el.style.outlineOffset = ''; }, 7000));
  };

  const found = document.querySelector<HTMLElement>(sel);
  if (found) show(found);
  else {
    observer = new MutationObserver(() => {
      const el = document.querySelector<HTMLElement>(sel);
      if (!el) return;
      observer?.disconnect(); observer = null;
      show(el);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    timers.push(setTimeout(() => { observer?.disconnect(); observer = null; }, timeoutMs));
  }
  return () => { observer?.disconnect(); timers.forEach(clearTimeout); };
}
