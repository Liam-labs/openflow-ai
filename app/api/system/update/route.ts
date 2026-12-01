import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { getUpdateCheckState, isUpdateCheckEnabled, readUpdateStatus, writeUpdateRequest } from '@/lib/system/update-check';

export async function GET(request: NextRequest) {
  const denied = await requireAuthOrLocal(request, 'read');
  if (denied) return denied;
  const data = await getUpdateCheckState();
  return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
  const denied = await requireAuthOrLocal(request, 'write');
  if (denied) return denied;
  if (!isUpdateCheckEnabled()) {
    return NextResponse.json(
      { error: 'Server updates are disabled on this installation.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const status = await readUpdateStatus();
  if (!status) {
    return NextResponse.json(
      { error: 'This server does not have the automatic updater installed yet. Run the install command again on your server.' },
      { status: 409, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const { requestedAt } = await writeUpdateRequest();
  return NextResponse.json(
    { ok: true, requestedAt },
    { status: 202, headers: { 'Cache-Control': 'no-store' } },
  );
}
