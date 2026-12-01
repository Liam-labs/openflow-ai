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

/** The full link to the built page, from the address the person's browser uses. Null for anything but an http(s) origin. */
export function samplePageLink(origin: unknown, pageUrl: string): string | null {
  if (typeof origin !== 'string') return null;
  try {
    const u = new URL(origin);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return `${u.origin}${pageUrl}`;
  } catch {
    return null;
  }
}

/**
 * The message the wizard posts to start the sample. Lead plans when it is running; otherwise the first agent does.
 * It names the page's link, because the person may not be at the machine that runs OpenFlow (a server): an agent that says
 * "open index.html on your laptop" sends them to a file they do not have.
 */
export function sampleKickoff(agents: string[], pageLink?: string | null): string {
  const names = [...new Set(agents)];
  const planner = names.includes('Lead') ? 'Lead' : names[0];
  const mentions = names.map(n => `@${n}`).join(' ');
  return [
    `${mentions} Let's try a sample project together.`,
    'Read BRIEF.md in your project folder: it describes a one-page website for a café.',
    `@${planner}, plan it on the board first: one task for each part of the page and one task to check the finished page, each with an owner.`,
    'Whoever can edit files builds index.html in the project folder and ticks the tasks off. Anyone who cannot edit files checks the finished page against the brief.',
    pageLink
      ? `When index.html is done, say so here in one line with this link, which opens the page in the person's browser: ${pageLink}`
      : 'When index.html is done, say so here in one line, and point to the "Open the café page" link in the setup wizard.',
    'Do not tell them to open index.html on their computer: it is on the machine that runs OpenFlow, which may be a server.',
  ].join('\n');
}
