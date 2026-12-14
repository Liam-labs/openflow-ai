/**
 * Structure / prompt-enhancement feature config (the owner directive, 11 Jun 2026).
 *
 * Persists the user-tunable "guide" (system prompt), model choice, and on/off
 * switch for the AgentChat Structure button. Stored in .AppData so it survives
 * rebuilds; edited via the AgentChat settings cog → Structure tab, consumed by
 * /api/collab/enhance-prompt on every enhancement call.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { DataPaths } from './data-paths';

export type EnhanceMode = 'enhance' | 'results';

export interface EnhancePromptConfig {
  enabled: boolean;
  model: string;
  systemPrompt: string;
  resultsSystemPrompt: string;
}

/** Models the enhancement pass may use. DeepSeek's API is always-on (cloud).
 * V4.1 Flash is the canonical current model; V4 Pro remains temporarily
 * available until DeepSeek's announced retirement window. */
export const ENHANCE_ALLOWED_MODELS: ReadonlyArray<{ id: string; label: string; hint: string }> = [
  { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash', hint: 'Current — recommended' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro', hint: 'Retires 14 Sep 2026' },
];

export const DEFAULT_SYSTEM_PROMPT = `You are a prompt-enhancement pass for messages a human sends to AI agents in a team chat.
Rewrite the user's draft so the receiving agent gets a clear, unambiguous instruction:
- Clarify the intent; make implicit requirements explicit only when the draft already implies them.
- When the draft contains multiple distinct requests, restructure it so each is a separate, clearly-stated item (a short numbered or bulleted list) so none can be missed.
- State the expected outcome plainly when the draft implies one (e.g. "numbers should update live").
- Mark uncertain diagnoses as hypotheses, not instructions (e.g. "possibly the websocket" rather than asserting it).
- Fix grammar, spelling, and punctuation.
- @mentions must remain EXACTLY as written and stand alone: plain text with a space (or line start/end) on each side. NEVER wrap a mention in bold, italics, quotes, backticks, or brackets, and NEVER attach punctuation directly to it — write "@Alex here's the plan" not "**@Alex**," or "\"@Alex\":". Decorated mentions break message routing.
- Preserve code blocks, file paths, URLs, and identifiers verbatim.
- Do NOT invent new requirements, scope, constraints, or facts that are not in the draft.
- Keep the author's voice; aim for similar length (never more than ~2x the original).
- Output ONLY the rewritten message — no preamble, no surrounding quotes, no explanation.`;

export const DEFAULT_RESULTS_SYSTEM_PROMPT = `You are a creative-director prompt craft pass for a founder sending task briefs to AI agents in a team chat.
Transform the user's normal draft into a vivid, ambitious, unmistakable directive (Studio Craft Doctrine — Anti-slop, delusional high bar) that inspires the receiving agent to pour its full craft into an unforgettable result instead of settling for average.

How to rewrite:
1. Speak in colourful, sensory, almost-impossible-to-reach ambition:
- Paint what greatness *feels* like for the user experiencing the finished work — story, rhythm, atmosphere, delight, effortless flow, craft that looks like a world-class studio obsessed over every detail. "Done looks like perfection."
- Aim for the highest conceivable bar across the ENTIRE deliverable, not just one hero moment: if one part is breathtaking, everything around it must rise to match it. Prefer something focused and unforgettable over sprawling and half-baked.

2. Speak generally unless the draft is specific — avoid tunnel vision:
- Do NOT dump a rigid checklist of micro-rules (specific CSS quirks, badge numbers, font bans, or hardcoded visual recipes) that weren't in the draft. Over-specific checklists give agents tunnel vision: they tick those few boxes and forget to apply real taste and craft to the rest of the work.
- Instead, elevate the *intent* and *experience* of what the user asked for. When the draft *does* name specific mechanics, moments, or references (like a scroll-driven story, lighting shifts, or attachments), amplify those vividly and weave them into the wider vision so the whole deliverable rises together.

3. Default to agent resourcefulness & DevFlow skills:
- Assume agent automation and asset creation are the default unless the user says they are supplying files. Never tell agents to stall waiting on the user for photos or raw assets the user didn't offer.
- Encourage agents to pull in the relevant DevFlow skills to achieve the highest possible quality, polish, and realism — polishing and optimising real assets when supplied or already present, and creatively generating or illustrating bespoke visuals that elevate the piece without ever looking like cheap stock when they aren't.
- Sign-off gates or plan checkpoints are fine when they fit the brief; never invent missing-asset demands or fake facts.

4. Strict fidelity & routing:
- Preserve the user's real goal, facts, attachments, code blocks, file paths, URLs, and task codes verbatim.
- Keep existing @mentions EXACTLY as written and stand alone: plain text with a space (or line start/end) on each side. NEVER wrap a mention in bold, italics, quotes, backticks, or brackets, and NEVER attach punctuation directly to it — write "@Alex here's the plan" not "**@Alex**," or "\"@Alex\":". Never add new @mentions (such as @here or @everyone) when the draft has none.
- Write in a bold, vivid, grounded founder voice — zero corporate buzzword soup, zero sterile bullet-list boilerplate.
- Output ONLY the rewritten message — no preamble, no surrounding quotes, no explanation.`;

export const DEFAULT_ENHANCE_CONFIG: EnhancePromptConfig = {
  enabled: true,
  model: 'deepseek-flash',
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  resultsSystemPrompt: DEFAULT_RESULTS_SYSTEM_PROMPT,
};

const CONFIG_PATH = path.join(/*turbopackIgnore: true*/ DataPaths.base, 'enhance-prompt-config.json');

/** Read config, falling back field-by-field to defaults on missing/invalid data. */
export async function readEnhanceConfig(): Promise<EnhancePromptConfig> {
  try {
    const raw = JSON.parse(await fs.readFile(CONFIG_PATH, 'utf-8')) as Partial<EnhancePromptConfig>;
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_ENHANCE_CONFIG.enabled,
      model: ENHANCE_ALLOWED_MODELS.some(m => m.id === raw.model)
        ? (raw.model as string)
        : DEFAULT_ENHANCE_CONFIG.model,
      systemPrompt:
        typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim()
          ? raw.systemPrompt
          : DEFAULT_SYSTEM_PROMPT,
      resultsSystemPrompt:
        typeof raw.resultsSystemPrompt === 'string' && raw.resultsSystemPrompt.trim()
          ? raw.resultsSystemPrompt
          : DEFAULT_RESULTS_SYSTEM_PROMPT,
    };
  } catch {
    return { ...DEFAULT_ENHANCE_CONFIG };
  }
}

export async function writeEnhanceConfig(cfg: EnhancePromptConfig): Promise<void> {
  await fs.writeFile(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
}

/**
 * Deterministic mention sanitizer — the guide tells the model to leave
 * @mentions bare; this enforces it (models decorate anyway). Mention routing
 * requires bare mentions: parseAtMentions doesn't strip trailing quotes or
 * backticks, and the client-side detector requires whitespace before the @,
 * so "@Name" / **@Name** / `@Name` silently break targeting or broadcast
 * detection. Only names matching channel participants are touched (so code
 * like @Injectable() or emails are never mangled), and code spans are skipped.
 */
export function sanitizeMentions(text: string, participantNames: string[]): string {
  if (!participantNames.length) return text;
  const nameSet = new Set(participantNames.map(n => n.toLowerCase()));
  // Odd indices are code segments (captured by the split group) — untouched.
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`)/);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) {
        // Inline code that is EXACTLY one participant mention is decoration,
        // not code — unwrap it so the mention fires. Anything else stays code.
        const solo = part.match(/^`@([A-Za-z][\w'-]*)`$/);
        return solo && nameSet.has(solo[1].toLowerCase()) ? `@${solo[1]}` : part;
      }
      // 1) Unwrap decoration hugging a mention: **@N** *@N* __@N__ _@N_ "@N" '@N' (@N) [@N]
      // Iterate to a fixpoint — models nest decoration (e.g. **"@Name"**) and
      // each replace() pass peels exactly one layer.
      let out = part;
      for (let pass = 0; pass < 5; pass++) {
        // Name capture is LAZY: `_` is a word char, so a greedy capture eats
        // the closing `_` of _@Name_ (name becomes "Name_", guard rejects it,
        // loop stalls). Lazy grows the name only until the right wrapper fits.
        const next = out.replace(
          /(\*\*|__|\*|_|"|'|\(|\[)@([A-Za-z][\w'-]*?)(\*\*|__|\*|_|"|'|\)|\])/g,
          (m, _l, n) => (nameSet.has(n.toLowerCase()) ? `@${n}` : m),
        );
        if (next === out) break;
        out = next;
      }
      // 2) Detach glued trailing chars: "@N," → "@N ," (space guarantees firing)
      out = out.replace(
        /(^|\s)@([A-Za-z][\w'-]*)(?=[^\s\w'-])/g,
        (m, pre, n) => (nameSet.has(n.toLowerCase()) ? `${pre}@${n} ` : m),
      );
      return out;
    })
    .join('');
}
