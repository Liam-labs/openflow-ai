import { expect, it, vi } from 'vitest';
const hostCall = vi.hoisted(() => vi.fn(async (_h: string, _op: string, a: { path: string }) => ({ path: a.path })));
vi.mock('@/lib/host-executor', () => ({ hostCall }));
import { pushFile } from '@/lib/remote-spawn';

// SG-1-PSS7M-0372: role prompts go to the host's durable folder; /tmp is emptied when WSL restarts.
it('a role prompt is sent with the role-prompts area and the old /tmp path as a fallback', async () => {
  await pushFile('desktop', 'role', 'manager-b22beefa-role.md');
  expect(hostCall).toHaveBeenLastCalledWith('desktop', 'write-file',
    { path: '/tmp/devflow-remote/manager-b22beefa-role.md', content: 'role', mode: 0o600, area: 'role-prompts' });
});
it('an API key file stays in the private /tmp folder with no area', async () => {
  await pushFile('desktop', 'K=v', 'collab-agent-x-key.env');
  expect(hostCall.mock.lastCall?.[2]).not.toHaveProperty('area');
});
it('the path the host answers with is the one used', async () => {
  hostCall.mockResolvedValueOnce({ path: '/home/u/.local/state/devflow/role-prompts/s-role.md' });
  await expect(pushFile('desktop', 'r', 's-role.md')).resolves.toBe('/home/u/.local/state/devflow/role-prompts/s-role.md');
});
