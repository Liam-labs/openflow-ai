import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockEmitApiError = vi.fn();
const mockEmitApiEvent = vi.fn();
const mockValidateApiToken = vi.fn();
const mockGetActionHandler = vi.fn();

vi.mock('@/lib/event-bus', () => ({
  emitApiError: (...args: unknown[]) => mockEmitApiError(...args),
}));

vi.mock('@/lib/log-emitter', () => ({
  emitApiEvent: (...args: unknown[]) => mockEmitApiEvent(...args),
}));

vi.mock('@/lib/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-auth')>();
  return {
    ...actual,
    validateApiToken: (...args: unknown[]) => mockValidateApiToken(...args),
    hasScope: () => true,
  };
});

vi.mock('@/lib/api-logger', () => ({
  withApiLogging: (fn: unknown) => fn,
}));

vi.mock('@/lib/api-tracking', () => ({
  tracked: (_route: string, fn: unknown) => fn,
  withTiming: (_route: string, fn: unknown) => fn,
}));

vi.mock('@/lib/ask-owner/answer-proof', () => ({
  recordingAnswerProof: async (_req: unknown, _id: unknown, _src: unknown, fn: () => Promise<unknown>) => fn(),
  takeAnsweredQuestionId: () => null,
}));

vi.mock('@/app/api/agent/actions', () => ({
  getActionHandler: (...args: unknown[]) => mockGetActionHandler(...args),
  listAvailableActions: () => [],
  getActionPermission: () => 'tasks:write',
  getRequiredScope: () => 'write',
}));

describe('POST /api/agent client refusals (SG-1-PSS7M-0356)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateApiToken.mockResolvedValue({
      valid: true,
      token: {
        id: 'tok-1',
        name: 'test',
        scope: 'admin',
        permissions: ['*'],
        createdBy: 'test',
      },
    });
  });

  it('returns 403 AUTH_INSUFFICIENT and does NOT emitApiError when participant is not a channel member', async () => {
    mockGetActionHandler.mockReturnValue(async () => {
      throw new Error('Participant is not a member of this channel');
    });

    const { POST } = await import('@/app/api/agent/route');
    const req = new NextRequest('http://localhost:3000/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ action: 'tasks.create', channelId: 'ch-1', participantId: 'p-1', title: 'Test' }),
    });

    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body.success).toBe(false);
    expect(body.code).toBe('AUTH_INSUFFICIENT');
    expect(mockEmitApiError).not.toHaveBeenCalled();
  });

  it('returns 404 NOT_FOUND and does NOT emitApiError for bare Channel not found', async () => {
    mockGetActionHandler.mockReturnValue(async () => {
      throw new Error('Channel not found');
    });

    const { POST } = await import('@/app/api/agent/route');
    const req = new NextRequest('http://localhost:3000/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ action: 'tasks.create', channelId: 'missing', participantId: 'p-1', title: 'Test' }),
    });

    const res = await POST(req);
    const body = await res.json();

    expect(res.status).toBe(404);
    expect(body.success).toBe(false);
    expect(body.code).toBe('NOT_FOUND');
    expect(mockEmitApiError).not.toHaveBeenCalled();
  });

  it('still returns 500 and emits a critical API error for real server faults', async () => {
    mockGetActionHandler.mockReturnValue(async () => {
      throw new Error('EACCES: permission denied writing collab-tasks.json');
    });

    const { POST } = await import('@/app/api/agent/route');
    const req = new NextRequest('http://localhost:3000/api/agent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
      body: JSON.stringify({ action: 'tasks.create', channelId: 'ch-1', participantId: 'p-1', title: 'Test' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(500);
    expect(mockEmitApiError).toHaveBeenCalledTimes(1);
  });
});
