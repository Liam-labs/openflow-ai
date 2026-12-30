import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { badRequest, readJsonObject, storedFileError } from '@/lib/local-router/http';
import { validateRouterPolicy } from '@/lib/local-router/schema';
import { readPolicy, savePolicy } from '@/lib/local-router/store';

export const dynamic = 'force-dynamic';

/** Change some or all of the router policy. */
export const POST = tracked('/api/local-router/policy', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'write');
  if (denied) return denied;

  const patch = await readJsonObject(request);
  if (!patch) return badRequest('Send a JSON object with the policy fields to change.');

  try {
    // Checked here first so a bad request (400) is told apart from a damaged saved file (500).
    const checked = validateRouterPolicy({ ...(await readPolicy()), ...patch });
    if (!checked.ok) return badRequest(`Invalid policy: ${checked.errors.join('; ')}`, checked.errors);
    return NextResponse.json({ success: true, policy: await savePolicy(patch) });
  } catch (err) {
    return storedFileError(err);
  }
});
