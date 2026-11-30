/** The sample project offered on the wizard's last step (see app/api/setup/sample-project/route.ts). */

interface ChannelLike {
  projectPath?: string;
  roster?: { agents?: Array<{ workingDirectory?: string }> };
}

/** The folder the channel's agents work in: the one the wizard gave them, else the channel's project folder. */
export function sampleWorkspace(channel: ChannelLike): string {
  const fromRoster = channel.roster?.agents?.find(a => typeof a.workingDirectory === 'string' && a.workingDirectory)?.workingDirectory;
  return fromRoster || channel.projectPath || '';
}

/** The message the wizard posts to start the sample. Lead plans when it is running; otherwise the first agent does. */
export function sampleKickoff(agents: string[]): string {
  const names = [...new Set(agents)];
  const planner = names.includes('Lead') ? 'Lead' : names[0];
  const mentions = names.map(n => `@${n}`).join(' ');
  return [
    `${mentions} Let's try a sample project together.`,
    'Read BRIEF.md in your project folder: it describes a one-page website for a café.',
    `@${planner}, plan it on the board first: one task for each part of the page and one task to check the finished page, each with an owner.`,
    'Whoever can edit files builds index.html in the project folder and ticks the tasks off. Anyone who cannot edit files checks the finished page against the brief.',
    'When index.html is done, say so here in one line.',
  ].join('\n');
}
