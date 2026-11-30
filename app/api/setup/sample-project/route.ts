/**
 * /api/setup/sample-project — the "Try the sample project" button on the wizard's last step.
 *
 * GET (no channelId)       → { success, available: true }. The wizard shows the button only when this answers.
 * GET ?channelId=&check=1  → { success, ready } — whether the team has written index.html yet.
 * GET ?channelId=          → the team's index.html, served read-only inside a sandbox, or a short "not built yet" page.
 * POST { channelId }       → copies BRIEF.md into the team's project folder (never over an existing file) and returns the
 *                            kickoff message the wizard posts to the channel, plus where the page will be.
 *
 * The sample reuses the channel and agents the wizard already started: a second channel would start a second team and double the spend.
 */

import { NextRequest, NextResponse } from 'next/server';
import { promises as fs } from 'fs';
import path from 'path';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { appPath } from '@/lib/app-paths';
import { getChannel } from '@/app/api/agent/actions/collab';
import { sampleKickoff, samplePageLink, sampleWorkspace } from '@/lib/setup/sample-project';
import type { AgentApiRequest, AgentAuthContext } from '@/lib/types';

export const dynamic = 'force-dynamic';

const AUTH: AgentAuthContext = { tokenId: 'setup-wizard', tokenName: 'Setup wizard', scope: 'write', createdBy: 'setup-wizard' };
const PAGE = 'index.html';
const BRIEF = 'BRIEF.md';

async function workspaceFor(channelId: string): Promise<{ workspace: string; agents: string[] } | null> {
  if (!channelId) return null;
  const { channel, found } = await getChannel({ action: 'collab.channels.get', channelId } as AgentApiRequest, AUTH);
  if (!found || !channel) return null;
  const workspace = sampleWorkspace(channel);
  if (!workspace) return null;
  return { workspace, agents: (channel.roster?.agents ?? []).map(a => a.name) };
}

async function exists(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

const notBuilt = `<!doctype html><meta charset="utf-8"><title>Not built yet</title>
<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#f8fafc;padding:2rem;line-height:1.5">
<h1 style="font-size:1.25rem">The page is not built yet</h1>
<p>Your team is still working on it. Watch the board and the channel, then open this link again.</p></body>`;

export const GET = tracked('/api/setup/sample-project', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'read');
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const channelId = params.get('channelId') || '';
  if (!channelId) return NextResponse.json({ success: true, available: true });

  const found = await workspaceFor(channelId);
  if (!found) return NextResponse.json({ success: false, error: 'That channel has no project folder.' }, { status: 404 });
  const page = path.join(found.workspace, PAGE);
  const ready = await exists(page);
  if (params.get('check')) return NextResponse.json({ success: true, ready, pagePath: page });

  const html = ready ? await fs.readFile(page, 'utf-8') : notBuilt;
  return new NextResponse(html, {
    status: ready ? 200 : 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // The page is written by an AI agent: show it, but give it no scripts, no access to this app and no outside requests.
      'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

export const POST = tracked('/api/setup/sample-project', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'admin');
  if (denied) return denied;
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid request body' }, { status: 400 });
  }
  const channelId = typeof body.channelId === 'string' ? body.channelId : '';
  const found = await workspaceFor(channelId);
  if (!found) return NextResponse.json({ success: false, error: 'Start your team first: the sample project needs its channel.' }, { status: 400 });
  const started = Array.isArray(body.agents) ? body.agents.map(String).filter(n => found.agents.includes(n)) : found.agents;
  if (started.length === 0) return NextResponse.json({ success: false, error: 'No agent is running in this channel.' }, { status: 400 });

  const briefPath = path.join(found.workspace, BRIEF);
  try {
    await fs.mkdir(found.workspace, { recursive: true });
    if (!(await exists(briefPath))) await fs.copyFile(appPath('data', 'examples', 'sample-project', BRIEF), briefPath);
  } catch (error) {
    return NextResponse.json({ success: false, error: `Could not put the brief in the project folder: ${error instanceof Error ? error.message : 'unknown error'}` }, { status: 500 });
  }

  const pageUrl = `/api/setup/sample-project?channelId=${encodeURIComponent(channelId)}`;
  return NextResponse.json({
    success: true,
    briefPath,
    pagePath: path.join(found.workspace, PAGE),
    pageUrl,
    // The browser's own address, so the link works where the person is, on a server too.
    kickoff: sampleKickoff(started, samplePageLink(body.origin, pageUrl)),
  });
});
