/** Shared answers for the /api/local-router routes: always { success, ... } or { success: false, error }. */

import { NextResponse } from 'next/server';
import { JsonFileCorruptError } from '@/lib/data-io';
import { LocalRouterValidationError } from './schema';
import { LocalRouterProfileError } from './store';

export function badRequest(error: string, errors?: string[]): NextResponse {
  return NextResponse.json({ success: false, error, ...(errors ? { errors } : {}) }, { status: 400 });
}

/** A broken file on this machine. Say which one, never its full path, and never carry on with defaults. */
export function storedFileError(err: unknown): NextResponse {
  if (err instanceof LocalRouterProfileError) {
    return NextResponse.json({ success: false, code: err.code, error: err.message, errors: err.errors }, { status: 500 });
  }
  if (err instanceof JsonFileCorruptError || err instanceof LocalRouterValidationError) {
    return NextResponse.json(
      {
        success: false,
        code: 'invalid_policy',
        error: 'The saved router policy (.AppData/local-router-policy.json) is damaged. Fix or remove that file.',
      },
      { status: 500 },
    );
  }
  throw err;
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  const body: unknown = await request.json().catch(() => null);
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}
