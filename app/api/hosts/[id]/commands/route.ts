import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { HOST_ID_RE, consumeHostOpToken, enqueue } from '@/lib/host-registry';

export const dynamic = 'force-dynamic';
const OPS = new Set(['spawn', 'kill', 'has', 'capture', 'inject', 'interrupt', 'status']);

function extractTargetSession(args: Record<string, unknown>): string | undefined {
  for (const key of ['session', 'target', 'name']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await requireAuthOrLocal(request, 'write');
  if (denied) return denied;
  const { id } = await params;
  const b = await request.json().catch(() => null);
  if (!HOST_ID_RE.test(id) || !b || !OPS.has(b.op)) return NextResponse.json({ error: 'bad request' }, { status: 400 });
  const args = b.args && typeof b.args === 'object' ? (b.args as Record<string, unknown>) : {};
  const session = extractTargetSession(args);
  if (!consumeHostOpToken(request.headers.get('x-host-op-token'), { hostId: id, op: b.op, session })) {
    return NextResponse.json({ error: 'per-op host token required or rejected' }, { status: 403 });
  }
  const waitMs = Math.min(Number(b.waitMs) || 0, 60_000);
  return NextResponse.json(await enqueue(id, b.op, args, waitMs));
}
