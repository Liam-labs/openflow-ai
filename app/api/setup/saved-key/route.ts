/**
 * The AI keys the wizard's AI access step can remove. A saved key wins over a subscription sign-in, so a key with no credit leaves every
 * agent silent until it is removed.
 *
 * GET    /api/setup/saved-key                      which of these keys are saved (names only, never a value)
 * DELETE /api/setup/saved-key?provider=anthropic   remove one
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAuthOrLocal } from '@/lib/api-auth';
import { tracked } from '@/lib/api-tracking';
import { removeConnectorKey, savedConnectorKeyNames } from '@/lib/connectors/secrets';
import { ConnectorInputError } from '@/lib/connectors/errors';

export const dynamic = 'force-dynamic';

const KEYS = { anthropic: 'ANTHROPIC_API_KEY', deepseek: 'DEEPSEEK_API_KEY' } as const;
type Provider = keyof typeof KEYS;

export const GET = tracked('/api/setup/saved-key', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'admin');
  if (denied) return denied;
  const names = new Set(savedConnectorKeyNames());
  return NextResponse.json({ success: true, saved: { anthropic: names.has(KEYS.anthropic), deepseek: names.has(KEYS.deepseek) } });
});

export const DELETE = tracked('/api/setup/saved-key', async (request: NextRequest) => {
  const denied = await requireAuthOrLocal(request, 'admin');
  if (denied) return denied;
  const provider = request.nextUrl.searchParams.get('provider') ?? '';
  if (!Object.hasOwn(KEYS, provider)) return NextResponse.json({ success: false, error: 'Unknown provider.' }, { status: 400 });
  try {
    const removed = await removeConnectorKey(KEYS[provider as Provider], new Set(Object.values(KEYS)));
    // The wizard sets this next to an Anthropic key so that Claude agents use the key. Without the key they go back to the subscription.
    if (removed && provider === 'anthropic') {
      await removeConnectorKey('DEVFLOW_CLAUDE_AUTH', new Set(['DEVFLOW_CLAUDE_AUTH']));
    }
    return NextResponse.json({ success: true, removed });
  } catch (error) {
    const message = error instanceof ConnectorInputError ? error.message : 'Could not remove the key.';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
});
