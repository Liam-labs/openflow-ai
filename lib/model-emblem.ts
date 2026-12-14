// Which animated emblem an agent gets, and which motion it plays.
// Pure functions so the mapping is tested without a browser.

export type EmblemFamily = 'claude' | 'openai' | 'gemini' | 'grok' | 'deepseek' | 'local';
export type EmblemState = 'idle' | 'thinking' | 'tool' | 'writing';

export interface EmblemHint {
  provider?: string | null;
  classification?: string | null;
  local?: boolean | null;
}

const LOCAL_PROVIDERS = new Set(['ollama', 'llamacpp']);
const CLAUDE_PATTERN = /(?:^|[/:-])claude(?:[-._\d[]|$)|^(?:opus|sonnet|haiku)(?:[-._\d\s[]|$)|anthropic/i;

export function isLocalModel(
  modelId: string | undefined | null,
  hint?: EmblemHint | null,
): boolean {
  if (hint?.local === true) return true;
  if (hint?.classification?.toLowerCase() === 'local') return true;
  if (hint?.provider && LOCAL_PROVIDERS.has(hint.provider.toLowerCase())) return true;
  if (!modelId) return false;
  return emblemFamily(modelId, hint) === 'local';
}

export function emblemFamily(
  modelId: string | undefined | null,
  hint?: EmblemHint | null,
): EmblemFamily | null {
  if (!modelId) return null;
  if (
    hint?.local === true ||
    hint?.classification?.toLowerCase() === 'local' ||
    (hint?.provider && LOCAL_PROVIDERS.has(hint.provider.toLowerCase()))
  ) {
    return 'local';
  }
  const m = modelId.trim().toLowerCase();
  if (!m) return null;
  if (m.startsWith('deepseek') || m === 'v4') return 'deepseek';
  if (m.includes('gemini')) return 'gemini';
  if (m.includes('grok')) return 'grok';
  if (/gpt|openai|codex/.test(m)) return 'openai';
  if (CLAUDE_PATTERN.test(m)) return 'claude';
  // Any non-cloud / self-hosted model (Qwen, Gemma, Llama, Mistral, custom local builds, etc.)
  // automatically gets the dedicated local-model emblem and animations with zero per-model UI work.
  return 'local';
}

/**
 * What the agent is doing right now. `activity` is the live presence value
 * ('typing' | 'working'); `detail` is the granular label ("Reading file…",
 * "Thinking…", "Running command…"). Not working at all means idle.
 */
export function emblemState(
  activity: 'typing' | 'working' | null | undefined,
  detail: string | null | undefined,
): EmblemState {
  if (!activity) return 'idle';
  if (activity === 'typing') return 'writing';
  const d = (detail ?? '').toLowerCase().trim();
  if (!d || /think|reason|plan|ponder/.test(d)) return 'thinking';
  if (/writ|respond|repl|compos|draft|typing/.test(d)) return 'writing';
  return 'tool';
}
