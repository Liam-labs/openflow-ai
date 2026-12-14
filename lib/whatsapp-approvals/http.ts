import { NextResponse } from 'next/server';
import { isLocalRequest } from '@/lib/api-auth';
import { requestHasSession } from '@/lib/dashboard-auth';

export const noStore = { headers: { 'Cache-Control': 'no-store' } } as const;

export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function tapSource(request: Request): Promise<'signed-in browser' | 'browser on this machine' | null> {
  if (request.headers.get('authorization')) return null;
  if (await requestHasSession(request as never)) return 'signed-in browser';
  const browserHere = request.headers.get('sec-fetch-site') === 'same-origin' && isLocalRequest(request as never);
  return browserHere ? 'browser on this machine' : null;
}

export async function requireBrowserTap(request: Request): Promise<NextResponse | null> {
  if (request.headers.get('authorization')) {
    return NextResponse.json({ error: 'tap_only', message: 'Only a tap in a browser can approve. An API token cannot.' }, { status: 403, ...noStore });
  }
  if (!(await tapSource(request))) {
    return NextResponse.json({ error: 'tap_only', message: 'Open this page in your browser to approve.' }, { status: 403, ...noStore });
  }
  return null;
}
