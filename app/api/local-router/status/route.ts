import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { storedFileError } from '@/lib/local-router/http';
import { probeLocalRuntimes } from '@/lib/local-router/probe';
import { loadProfileCatalog, readPolicy, readRecentReceipts } from '@/lib/local-router/store';
import { keyConfigured } from '@/lib/model-features/resolve';

export const dynamic = 'force-dynamic';

const RECENT_RECEIPTS = 20;

/** Policy, profiles, live local state (looked at, never loaded) and recent receipts. */
export const GET = tracked('/api/local-router/status', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'read');
  if (denied) return denied;

  try {
    const [policy, loaded, recentReceipts] = await Promise.all([
      readPolicy(),
      loadProfileCatalog(),
      readRecentReceipts(RECENT_RECEIPTS),
    ]);
    const { catalog } = loaded;
    const cloudProviders = [...new Set(catalog.models.filter((m) => !m.local).map((m) => m.provider))];
    const warnings: string[] = [];
    if (loaded.overrideMissing) {
      warnings.push('LOCAL_ROUTER_PROFILES_PATH names a file that does not exist, so example profiles are in use.');
    }

    return NextResponse.json({
      success: true,
      policy,
      catalog,
      runtimeSnapshot: await probeLocalRuntimes(catalog.models),
      configuredCloudProviders: cloudProviders.filter((provider) => keyConfigured(provider)),
      recentReceipts,
      profileSource: {
        source: loaded.source,
        updatedAt: catalog.updatedAt,
        modelCount: catalog.models.length,
        usingExamples: loaded.filePath === null,
        supplementedCloudDefaults: loaded.supplementedCloudDefaults,
      },
      warnings,
      overrideMissing: loaded.overrideMissing,
    });
  } catch (err) {
    return storedFileError(err);
  }
});
