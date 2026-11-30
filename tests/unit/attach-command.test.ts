import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { attachCommand } from '@/lib/attach-command';

const mocks = vi.hoisted(() => ({
  tmuxRun: vi.fn(),
}));

vi.mock('@/lib/api-auth', () => ({ requireAuthOrLocal: vi.fn(async () => null) }));
vi.mock('@/lib/api-tracking', () => ({ tracked: (_n: string, h: unknown) => h }));
vi.mock('@/lib/host-executor', () => ({ tmuxRun: mocks.tmuxRun }));

describe('attachCommand', () => {
  it('is the bare tmux command outside a container', () => {
    expect(attachCommand('collab-lead-1', false)).toBe('tmux attach -t collab-lead-1');
  });
  it('goes through docker compose inside a container, where the tmux server lives', () => {
    expect(attachCommand('collab-lead-1', true)).toBe('docker compose exec -it openflow tmux attach -t collab-lead-1');
  });
  it('refuses a name that is not a plain session name, in both places', () => {
    for (const bad of [undefined, null, '', 'a b', 'x; rm -rf ~', '$(id)', 'a'.repeat(121)]) {
      expect(attachCommand(bad as string, false)).toBeUndefined();
      expect(attachCommand(bad as string, true)).toBeUndefined();
    }
  });
});

describe('GET /api/collab/attach-command', () => {
  beforeEach(() => {
    mocks.tmuxRun.mockReset();
  });

  it('answers a command for a plain session name and 400 for anything else', async () => {
    const { GET } = await import('@/app/api/collab/attach-command/route');
    const ok = await GET(new NextRequest('http://localhost/api/collab/attach-command?session=collab-lead-1'));
    const json = await ok.json();
    expect(ok.status).toBe(200);
    expect(json.command).toMatch(/tmux attach -t collab-lead-1$/);
    expect(mocks.tmuxRun).not.toHaveBeenCalled();
    const bad = await GET(new NextRequest('http://localhost/api/collab/attach-command?session=' + encodeURIComponent('x; rm -rf ~')));
    expect(bad.status).toBe(400);
    expect((await GET(new NextRequest('http://localhost/api/collab/attach-command'))).status).toBe(400);
  });

  it('reads the tmux pane once when diagnose=1 and returns the classified reason', async () => {
    mocks.tmuxRun.mockResolvedValueOnce({
      stdout: 'Claude Code v2.1\n❯ hello\n  ⎿  Not logged in · Please run /login\n',
      stderr: '',
    });
    const { GET } = await import('@/app/api/collab/attach-command/route');
    const res = await GET(new NextRequest('http://localhost/api/collab/attach-command?session=collab-lead-1&diagnose=1&tool=claude'));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(mocks.tmuxRun).toHaveBeenCalledTimes(1);
    expect(mocks.tmuxRun).toHaveBeenCalledWith(['capture-pane', '-p', '-t', 'collab-lead-1', '-S', '-40'], { timeout: 3000 });
    expect(json.reason).toMatchObject({ code: 'not_signed_in', tool: 'Claude Code' });
  });

  it('falls back to unknown when capturing the tmux pane fails', async () => {
    mocks.tmuxRun.mockRejectedValueOnce(new Error('can\'t find session'));
    const { GET } = await import('@/app/api/collab/attach-command/route');
    const res = await GET(new NextRequest('http://localhost/api/collab/attach-command?session=collab-lead-1&diagnose=1'));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.reason).toMatchObject({ code: 'unknown' });
  });
});
