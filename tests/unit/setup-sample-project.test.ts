/**
 * /api/setup/sample-project — the "Try the sample project" button on the wizard's last step.
 * The channel store is mocked; the brief is copied into a real temporary project folder.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import fs from 'node:fs';
import nodePath from 'node:path';

const { root, getChannel } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sample-project-'));
  fs.mkdirSync(path.join(root, 'data', 'examples', 'sample-project'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'examples', 'sample-project', 'BRIEF.md'), '# Café brief\n');
  return { root, getChannel: vi.fn() };
});

vi.mock('@/lib/api-auth', () => ({ requireAuthOrLocal: vi.fn(async () => null) }));
vi.mock('@/lib/api-tracking', () => ({ tracked: (_n: string, h: unknown) => h }));
vi.mock('@/lib/app-paths', () => ({ appPath: (...s: string[]) => nodePath.join(root, ...s) }));
vi.mock('@/app/api/agent/actions/collab', () => ({ getChannel }));

import { GET, POST } from '@/app/api/setup/sample-project/route';
import { sampleKickoff, samplePageLink, sampleWorkspace } from '@/lib/setup/sample-project';

const workspace = nodePath.join(root, 'first-project');
const post = (body: unknown) => POST(new NextRequest('http://localhost/api/setup/sample-project', { method: 'POST', body: JSON.stringify(body) }));
const get = (q = '') => GET(new NextRequest(`http://localhost/api/setup/sample-project${q}`));

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
  getChannel.mockResolvedValue({
    found: true,
    channel: { id: 'chan-1', projectPath: '/elsewhere', roster: { agents: [{ name: 'Lead', workingDirectory: workspace }, { name: 'McKay', workingDirectory: workspace }] } },
  });
});

describe('/api/setup/sample-project', () => {
  it('GET without a channel says the sample is offered', async () => {
    expect(await (await get()).json()).toEqual({ success: true, available: true });
  });

  it('POST copies the brief into the team folder and returns the kickoff for the running agents', async () => {
    const json = await (await post({ channelId: 'chan-1', agents: ['Lead', 'McKay', 'Ghost'] })).json();
    expect(json.success).toBe(true);
    expect(fs.readFileSync(nodePath.join(workspace, 'BRIEF.md'), 'utf-8')).toBe('# Café brief\n');
    expect(json.pagePath).toBe(nodePath.join(workspace, 'index.html'));
    expect(json.pageUrl).toBe('/api/setup/sample-project?channelId=chan-1');
    expect(json.kickoff).toContain('@Lead @McKay');
    expect(json.kickoff).not.toContain('Ghost');
    expect(json.kickoff).toContain('board');
  });

  it('POST never overwrites a brief the user already has', async () => {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(nodePath.join(workspace, 'BRIEF.md'), 'mine');
    expect((await post({ channelId: 'chan-1' })).status).toBe(200);
    expect(fs.readFileSync(nodePath.join(workspace, 'BRIEF.md'), 'utf-8')).toBe('mine');
  });

  it('POST refuses an unknown channel', async () => {
    getChannel.mockResolvedValue({ found: false, channel: null });
    const res = await post({ channelId: 'nope' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Start your team first/);
  });

  it('GET reports readiness and serves the built page in a sandbox', async () => {
    expect((await (await get('?channelId=chan-1&check=1')).json()).ready).toBe(false);
    const missing = await get('?channelId=chan-1');
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('not built yet');

    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(nodePath.join(workspace, 'index.html'), '<h1>The Copper Kettle</h1>');
    expect((await (await get('?channelId=chan-1&check=1')).json()).ready).toBe(true);
    const page = await get('?channelId=chan-1');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('The Copper Kettle');
    expect(page.headers.get('content-security-policy')).toMatch(/^sandbox;/);
  });
});

describe('sample project helpers', () => {
  it('uses the agents folder, then the channel project folder', () => {
    expect(sampleWorkspace({ projectPath: '/p', roster: { agents: [{ workingDirectory: '/w' }] } })).toBe('/w');
    expect(sampleWorkspace({ projectPath: '/p', roster: { agents: [] } })).toBe('/p');
    expect(sampleWorkspace({})).toBe('');
  });

  it('asks Lead to plan when Lead is running, otherwise the first agent', () => {
    expect(sampleKickoff(['McKay', 'Lead'])).toContain('@Lead, plan it on the board');
    expect(sampleKickoff(['Heimdall', 'McKay'])).toContain('@Heimdall, plan it on the board');
  });

  it('gives the agents the page link, never a file on the person\'s computer', () => {
    const link = samplePageLink('https://calm-otter-4821.my.openflow-ai.com', '/api/setup/sample-project?channelId=c1');
    expect(link).toBe('https://calm-otter-4821.my.openflow-ai.com/api/setup/sample-project?channelId=c1');
    const text = sampleKickoff(['Lead', 'McKay'], link);
    expect(text).toContain(`with this link, which opens the page in the person's browser: ${link}`);
    expect(text).toContain('Do not tell them to open index.html on their computer');
    expect(sampleKickoff(['Lead'])).toContain('"Open the café page" link');
  });

  it('accepts only a plain http(s) origin for the link', () => {
    expect(samplePageLink('http://localhost:3000', '/p')).toBe('http://localhost:3000/p');
    for (const bad of ['javascript:alert(1)', 'https://u:p@x.example', 'https://x.example/path', 'not a url', 42, undefined]) expect(samplePageLink(bad, '/p')).toBeNull();
  });
});
