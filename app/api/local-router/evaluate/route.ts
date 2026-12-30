import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { routeJob } from '@/lib/local-router/engine';
import { badRequest, readJsonObject, storedFileError } from '@/lib/local-router/http';
import { probeLocalRuntimes } from '@/lib/local-router/probe';
import { validateJobProfile, validateRuntimeSnapshot } from '@/lib/local-router/schema';
import { appendReceipt, loadProfileCatalog, readPolicy } from '@/lib/local-router/store';
import type { LocalRuntimeSnapshot } from '@/lib/local-router/types';

export const dynamic = 'force-dynamic';

const BODY_KEYS = new Set(['job', 'runtimeSnapshot', 'record']);

/** Ask the router about one job. It only answers: nothing is run, loaded or switched. */
export const POST = tracked('/api/local-router/evaluate', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'read');
  if (denied) return denied;

  const body = await readJsonObject(request);
  if (!body) return badRequest('Send a JSON object with a job.');
  const unknownKeys = Object.keys(body).filter((key) => !BODY_KEYS.has(key));
  if (unknownKeys.length > 0) return badRequest(`Unexpected field(s): ${unknownKeys.join(', ')}`);
  if (body.record !== undefined && typeof body.record !== 'boolean') return badRequest('record must be true or false.');

  if (body.record === true) {
    const writeDenied = await requireAuthOrLocal(request, 'write');
    if (writeDenied) return writeDenied;
  }

  const job = validateJobProfile(body.job);
  if (!job.ok) return badRequest(`Invalid job: ${job.errors.join('; ')}`, job.errors);

  let pretend: LocalRuntimeSnapshot | null = null;
  if (body.runtimeSnapshot !== undefined) {
    const parsed = validateRuntimeSnapshot(body.runtimeSnapshot);
    if (!parsed.ok) return badRequest(`Invalid runtimeSnapshot: ${parsed.errors.join('; ')}`, parsed.errors);
    pretend = parsed.value;
    // `detail` is the caller's free text and would end up in the saved receipt.
    for (const state of Object.values(pretend.models)) delete state.detail;
  }

  try {
    const [policy, { catalog }] = await Promise.all([readPolicy(), loadProfileCatalog()]);
    const receipt = routeJob(job.value, catalog, pretend ?? (await probeLocalRuntimes(catalog.models)), policy);
    if (pretend) receipt.warnings.push('Simulated: this used pretend local model states, not the live ones.');
    if (body.record === true) await appendReceipt(receipt);
    return NextResponse.json({ success: true, receipt });
  } catch (err) {
    return storedFileError(err);
  }
});
