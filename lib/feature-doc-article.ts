/**
 * The feature article for one finished sprint: the prompt, the guidelines it must follow, and the checks on what comes back.
 *
 * One sprint gives one article that explains what the feature does and how it works. It is never a task list.
 * The RAG writing guidelines are required: a missing or empty file stops the run with an error (no default prompt).
 */
import { promises as fs } from 'fs';
import path from 'path';
import { getDevflowHome } from '@/lib/home-dir';
import { taskLine } from '@/lib/feature-doc-lines';
import type { CollabSprint, CollabPhase, CollabTask } from '@/lib/types';

export class ArticleError extends Error {
  constructor(message: string, public readonly step: 'guidelines' | 'generate' | 'validate') {
    super(message);
    this.name = 'ArticleError';
  }
}

export function ragGuidelinesPath(): string {
  return path.join(/*turbopackIgnore: true*/ getDevflowHome(), 'data', 'central-knowledge-base', 'platform', 'rag-writing-guidelines.md');
}

/** Read the guidelines fresh each run. Throws when the file is missing, unreadable or nearly empty. */
export async function loadRagGuidelines(): Promise<string> {
  const file = ragGuidelinesPath();
  let text: string;
  try {
    text = await fs.readFile(file, 'utf-8');
  } catch (err) {
    throw new ArticleError(`The RAG writing guidelines file is missing or unreadable (${file}): ${(err as Error).message}. No article was written.`, 'guidelines');
  }
  if (text.trim().length < 200) {
    throw new ArticleError(`The RAG writing guidelines file is empty or too short (${file}). No article was written.`, 'guidelines');
  }
  return text;
}

export function articleSystemPrompt(guidelines: string): string {
  return `You are a technical documentation writer for a knowledge base that is searched by RAG. Follow these documentation guidelines strictly:\n\n${guidelines}`;
}

/** Tasks that count as delivered work, in board order, grouped by phase. Open and cancelled tasks are not part of the article. */
function deliveredSections(phases: CollabPhase[], tasks: CollabTask[]): string {
  const delivered = tasks.filter(t => t.status === 'done');
  const phaseIds = new Set(phases.map(p => p.id));
  const sections = [...phases].sort((a, b) => a.sortOrder - b.sortOrder).map(phase => {
    const lines = delivered.filter(t => t.phaseId === phase.id).sort((a, b) => a.sortOrder - b.sortOrder).map(taskLine).join('\n');
    return lines ? `### ${phase.name}\n${lines}` : '';
  });
  const loose = delivered.filter(t => !t.phaseId || !phaseIds.has(t.phaseId)).sort((a, b) => a.sortOrder - b.sortOrder).map(taskLine).join('\n');
  if (loose) sections.push(`### Tasks without a phase\n${loose}`);
  return sections.filter(Boolean).join('\n\n');
}

export function buildArticlePrompt(sprint: CollabSprint, phases: CollabPhase[], tasks: CollabTask[], delivered: string): string {
  const notes = deliveredSections(phases, tasks);
  return `Write ONE knowledge-base article that explains the feature delivered by the sprint below: what it does and how it works.

The article is documentation of the finished feature. It is NOT a task list, a changelog or a sprint report. The sprint has ${tasks.filter(t => t.status === 'done').length} finished tasks. They are source notes only. Combine them into one coherent description, organised by what the feature does and how its parts fit together, not by task. Never mention task titles as a list, and never write [DONE], [TODO] or checkbox lines.

Use this structure and leave out any section the notes give no information for. Never invent file names, settings, commands or behaviour that the notes do not state.
# <Feature name, as a person would search for it. Not the sprint name unless it is also the feature name.>
<Two or three sentences saying what the feature does, who uses it and why. At least 150 characters.>
**Delivered:** ${delivered} (sprint "${sprint.name}")
## What <Feature name> Does
## How <Feature name> Works   (use ### sub-headings when there are several parts)
## <Feature name> Components and Source Files   (name each part; give source file paths only where the notes name them)
## <Feature name> Configuration   (settings, environment variables, ports, API actions: only those in the notes)
## How to Use <Feature name>   (numbered steps for a person or an agent)
## <Feature name> Limits and What It Does Not Do

Rules: present tense, plain English, every heading contains the feature name, every section makes sense on its own (no "see above", no bare "it" or "this"), each section 150 to 1500 characters, no marketing language. Prefer the owner's "How it works" notes over task descriptions when both exist.

Sprint: ${sprint.name}${sprint.description ? `\nSprint description: ${sprint.description}` : ''}

Finished work (source notes):
${notes || '(none)'}

Respond with ONLY the markdown article. Start with the # title line.`;
}

/** Remove a wrapping code fence the model sometimes adds, then check the article is documentation and not a task list. */
export function finalizeArticle(raw: string, sprint: CollabSprint, delivered: string, supplied = false): { title: string; content: string } {
  let text = raw.trim().replace(/^```(?:markdown|md)?\s*\n/i, '').replace(/\n```\s*$/, '').trim();
  // Someone in the channel wrote this one: it may be short, and without a title it gets the sprint's name.
  if (supplied && !/^#\s+\S/.test(text)) text = `# ${sprint.name}\n\n${text}`;
  const h1 = text.match(/^#\s+(.+)$/m);
  if (!h1 || text.split('\n').find(l => l.trim()) !== h1[0]) {
    throw new ArticleError('The generated article does not start with a "# Title" line.', 'validate');
  }
  if (!supplied && text.length < 500) throw new ArticleError(`The generated article is too short to be useful (${text.length} characters).`, 'validate');
  const taskish = text.split('\n').filter(l => /\[(DONE|TODO|CANCELLED|IN PROGRESS)\]/i.test(l) || /^\s*[-*]\s*\[[ xX]\]/.test(l)).length;
  if (!supplied && taskish >= 2) throw new ArticleError('The generated article is a task checklist, not a feature explanation.', 'validate');

  if (!/\*\*Delivered:?\*\*|^Delivered:/im.test(text)) {
    // Put the Delivered line after the opening paragraph, so the title section still reads as one block.
    const parts = text.split(/\n\s*\n/);
    parts.splice(Math.min(2, parts.length), 0, `**Delivered:** ${delivered} (sprint "${sprint.name}")`);
    text = parts.join('\n\n');
  }
  return { title: h1[1].trim(), content: text };
}

export function articleFileName(title: string, sprintId: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'sprint-article';
  return `${slug}-${sprintId.slice(0, 8)}.md`;
}

/** The file written to sprint-summaries: front matter for people and tools (the chunker strips it) followed by the article. */
export function renderArticleFile(a: { title: string; content: string; sprint: CollabSprint; channelId: string; delivered: string }): string {
  const summary = (a.content.split(/\n\s*\n/).map(p => p.trim()).find(p => p && !p.startsWith('#') && !p.startsWith('**Delivered')) ?? '').replace(/\s+/g, ' ').slice(0, 300);
  const q = (s: string) => JSON.stringify(s);
  return `---\ntitle: ${q(a.title)}\nsummary: ${q(summary)}\ntype: sprint-feature-article\nsprint: ${q(a.sprint.name)}\nsprint_id: ${q(a.sprint.id)}\nchannel_id: ${q(a.channelId)}\ndelivered: ${a.delivered}\n---\n\n${a.content}\n`;
}
