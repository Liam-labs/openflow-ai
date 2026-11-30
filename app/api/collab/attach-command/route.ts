/**
 * GET /api/collab/attach-command?session=<tmux session name>[&diagnose=1&tool=<agentType>]
 *
 * The command to look at an agent's own terminal, right for where this app runs (inside a container or not). The page cannot tell, so it asks.
 * When `diagnose=1` is passed (once, after the 45-second silent-agent timer fires), reads the tmux pane once and returns { command, reason }.
 * Answers 400 for anything that is not a plain session name.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { attachCommand } from '@/lib/attach-command';
import { captureSilentAgentReason } from '@/lib/silent-agent-pane';

export const dynamic = 'force-dynamic';

export const GET = tracked('/api/collab/attach-command', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'read');
  if (denied) return denied;
  const session = request.nextUrl.searchParams.get('session');
  const command = attachCommand(session);
  if (!command || !session) {
    return NextResponse.json({ success: false, error: 'That is not a plain terminal session name.' }, { status: 400 });
  }
  const diagnose = request.nextUrl.searchParams.get('diagnose') === '1';
  if (!diagnose) {
    return NextResponse.json({ success: true, command }, { headers: { 'Cache-Control': 'no-store' } });
  }
  const tool = request.nextUrl.searchParams.get('tool') ?? undefined;
  const reason = await captureSilentAgentReason(session, tool, command);
  return NextResponse.json({ success: true, command, reason }, { headers: { 'Cache-Control': 'no-store' } });
});
