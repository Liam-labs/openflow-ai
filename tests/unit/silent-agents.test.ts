import { describe, it, expect } from 'vitest';
import { classifySilentAgentPane, findSilentAgents, plainSession, SILENT_AFTER_MS } from '@/lib/silent-agents';

const T0 = Date.parse('2026-11-04T10:00:00Z');
const at = (ms: number) => new Date(T0 + ms).toISOString();
const roster = [{ name: 'Lead', participantId: 'a1', tmuxSessionName: 'collab-lead-1', status: 'running' }];
const ask = (over = {}) => ({ id: 'm1', from: { id: 'u', type: 'user' }, content: '@Lead hello', timestamp: at(0), ...over });
const run = (messages: ReturnType<typeof ask>[], nowMs: number, extra: Partial<Parameters<typeof findSilentAgents>[0]> = {}) =>
  findSilentAgents({ messages, roster, participants: [], now: T0 + nowMs, ...extra });

describe('findSilentAgents', () => {
  it('waits the full 45 seconds before calling an agent silent, then names the command', () => {
    expect(run([ask()], SILENT_AFTER_MS - 1)).toMatchObject({ silent: [], pending: [{ name: 'Lead', dueAt: T0 + SILENT_AFTER_MS }] });
    const r = run([ask()], SILENT_AFTER_MS);
    expect(r.pending).toEqual([]);
    expect(r.silent[0]).toMatchObject({ name: 'Lead', tmuxSession: 'collab-lead-1' });
  });

  it('is not silent once the agent has said anything after the question', () => {
    const reply = { id: 'm2', from: { id: 'a1', type: 'claude-terminal' }, content: 'hi', timestamp: at(10_000) };
    expect(run([ask(), reply], 120_000).silent).toEqual([]);
  });

  it('an old reply from before the latest question does not count', () => {
    const old = { id: 'm0', from: { id: 'a1', type: 'claude-terminal' }, content: 'earlier', timestamp: at(-60_000) };
    expect(run([old, ask()], 60_000).silent).toHaveLength(1);
  });

  it('finds the agent by recipient id as well as by @name', () => {
    const msg = ask({ content: 'are you there?', recipients: ['a1'] });
    expect(run([msg], 60_000).silent).toHaveLength(1);
    expect(run([ask({ content: 'not for you, @Leader' })], 60_000).silent).toEqual([]);
  });

  it('ignores stopped agents, busy agents, broadcasts to nobody, and questions older than 15 minutes', () => {
    expect(findSilentAgents({ messages: [ask()], roster: [{ ...roster[0], status: 'stopped' }], participants: [], now: T0 + 60_000 }).silent).toEqual([]);
    expect(run([ask()], 60_000, { participants: [{ id: 'a1', activityStatus: 'working' }] }).silent).toEqual([]);
    expect(run([ask({ content: 'general chat' })], 60_000).silent).toEqual([]);
    expect(run([ask()], 16 * 60_000).silent).toEqual([]);
  });

  it('does not count an agent talking to the agent as the person asking', () => {
    expect(run([ask({ from: { id: 'a2', type: 'claude-terminal' } })], 60_000).silent).toEqual([]);
  });
});

describe('plainSession', () => {
  it('only passes a plain tmux session name on', () => {
    expect(plainSession('collab-lead-1')).toBe('collab-lead-1');
    expect(plainSession(undefined)).toBeUndefined();
    expect(plainSession('x; rm -rf ~')).toBeUndefined();
    expect(plainSession('a b')).toBeUndefined();
  });
});

describe('classifySilentAgentPane', () => {
  // Recorded 30 Nov 2026 from Claude Code 2.1.332 in a container with no network, 100 columns wide. A local stand-in answered with the
  // provider's no-credit error. The key was made up.
  const recorded = (answer: string) => [
    ' ▐▛███▛█   Claude Code v2.1.332',
    '▝▜██████▀  Opus 5.5 · API Usage Billing',
    ' ▝▝   ▝▝   /tmp/w',
    '',
    '❯ hello',
    answer,
    '',
    '────────────────────────────────────────────────────────────────────────────────────────────────────',
    '  ⏵⏵ auto mode on (shift+tab to cycle)',
  ].join('\n');

  it.each([
    ['Claude credit balance, as Claude Code shows it', recorded('  ⎿  Credit balance too low · Add funds: https://platform.claude.com/settings/billing')],
    ['DeepSeek insufficient balance, as Claude Code shows it', recorded('● API Error: 402 Insufficient Balance')],
    ['the same line wrapped by a narrow terminal', recorded('  ⎿  Credit balance too low · Add\n     funds: https://platform.claude.com/settings/billing')],
    ["the API's own message", 'API Error: 400 {"type":"error","error":{"message":"Your credit balance is too low to access the Anthropic API."}}'],
    ["a provider's raw reply", '{"error":{"message":"Insufficient Balance","type":"unknown_error"}}'],
  ])('says the saved key has no credit: %s', (_name, pane) => {
    expect(classifySilentAgentPane(pane, 'claude')).toMatchObject({
      code: 'no_credit',
      reason: 'The API key saved for this AI has no credit.',
      fix: 'Remove it on the AI access step to use your subscription, or add credit.',
    });
  });

  it('does not read the words in a task as a billing error', () => {
    const pane = recorded('● I will show "Insufficient balance" when a card payment fails, and "credit balance too low" in the log.');
    expect(classifySilentAgentPane(pane, 'claude').code).toBe('unknown');
  });

  it('identifies AI tool not installed from recorded shell and wrapper pane text', () => {
    const claudeMissing = classifySilentAgentPane('bash: claude: command not found\n');
    expect(claudeMissing).toMatchObject({
      code: 'not_installed',
      tool: 'Claude Code',
      command: 'npm install -g @anthropic-ai/claude-code',
    });
    expect(claudeMissing.reason).toContain('not installed');

    const codexMissing = classifySilentAgentPane('\u001b[31mError: Codex is not installed or executable on PATH or in a supported installation\u001b[0m\n');
    expect(codexMissing).toMatchObject({
      code: 'not_installed',
      tool: 'Codex',
      command: 'npm install -g @openai/codex',
    });
  });

  it('identifies not signed in from recorded Claude Code, Codex and Antigravity pane text', () => {
    const claudeSignedOut = [
      ' \u001b[38;5;209m▐▛███▛█\u001b[0m   Claude Code v2.1.332',
      '▝▜██████▀  Opus 5.5 · API Usage Billing',
      ' ▝▝   ▝▝   ~/proj',
      '',
      '❯ hello',
      '  ⎿  Not logged in · Please run /login',
      '────────────────────────────────────────',
      '❯ Once fixed, resend your message',
    ].join('\n');
    expect(classifySilentAgentPane(claudeSignedOut)).toMatchObject({
      code: 'not_signed_in',
      tool: 'Claude Code',
    });

    const codexSignedOut = [
      '  Welcome to Codex, OpenAI\'s command-line coding agent',
      '',
      '  Choose how you want to use Codex.',
      '',
      '> 1. Sign in with ChatGPT',
      '     Usage included with Plus, Pro, Business, and Enterprise plans',
      '',
      '  2. Sign in with Device Code',
    ].join('\n');
    expect(classifySilentAgentPane(codexSignedOut)).toMatchObject({
      code: 'not_signed_in',
      tool: 'Codex',
    });

    expect(classifySilentAgentPane('Welcome to the Antigravity CLI. You are currently not signed in.\nSelect login method:\n')).toMatchObject({
      code: 'not_signed_in',
      tool: 'Antigravity',
    });
  });

  it('identifies a trust or sign-in question waiting on screen', () => {
    const claudeTrust = [
      ' Accessing workspace:',
      '',
      ' /home/user/project',
      '',
      ' Quick safety check: Is this a project you created or one you trust?',
      ' ❯ No, exit',
      '   Yes, I trust this folder',
      '',
      ' Enter to confirm · Esc to cancel',
    ].join('\n');
    expect(classifySilentAgentPane(claudeTrust, 'claude', 'tmux attach -t collab-lead-1')).toMatchObject({
      code: 'prompt_waiting',
      tool: 'Claude Code',
      command: 'tmux attach -t collab-lead-1',
    });

    const codexTrust = 'Do you trust the contents of this directory?\n1. Yes, continue\n2. No, quit\n';
    expect(classifySilentAgentPane(codexTrust, 'codex', 'tmux attach -t collab-codex-1')).toMatchObject({
      code: 'prompt_waiting',
      tool: 'Codex',
      command: 'tmux attach -t collab-codex-1',
    });

    const signInQuestion = 'Open this link in your browser:\nhttps://claude.ai/oauth/authorize\nPaste code here if prompted > ';
    const promptResult = classifySilentAgentPane(signInQuestion, 'claude', 'tmux attach -t collab-lead-1');
    expect(promptResult).toMatchObject({
      code: 'prompt_waiting',
      command: 'tmux attach -t collab-lead-1',
    });
    expect(promptResult.reason).toContain('sign-in question');
  });

  it('returns unknown for empty, normal idle, or unrelated screens (and ignores stale scrollback)', () => {
    expect(classifySilentAgentPane('')).toMatchObject({ code: 'unknown' });
    expect(classifySilentAgentPane('❯ hello\n  Thinking...\nFile not found: foo.txt\n')).toMatchObject({ code: 'unknown' });
    const staleTrustPlusHealthy = ['Yes, I trust this folder', ...Array.from({ length: 45 }, (_, i) => `output line ${i}`)].join('\n');
    expect(classifySilentAgentPane(staleTrustPlusHealthy)).toMatchObject({ code: 'unknown' });
  });
});

// Recorded from Claude Code 2.1.332 in a container, with a local stand-in API that did not answer.
const stillThinking = (spinner: string) => [
  ' ▐▛███▛█   Claude Code v2.1.332',
  '❯ hello',
  '',
  spinner,
  '─'.repeat(100),
  '❯ ',
  '─'.repeat(100),
  '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt',
].join('\n');

it('reads a recorded screen of an agent still thinking after 45 seconds as working', () => {
  for (const spinner of ['· Herding… (49s)', '✽ Herding… (1m 15s)']) {
    expect(classifySilentAgentPane(stillThinking(spinner), 'claude').code).toBe('working');
  }
  // A narrow screen that cut the footer off still shows the spinner and its timer.
  expect(classifySilentAgentPane('❯ hello\n\n✽ Herding… (1m 15s)\n', 'claude').code).toBe('working');
  // Codex's own working line.
  expect(classifySilentAgentPane('› hello\n\n• Working (49s • esc to interrupt)\n', 'codex').code).toBe('working');
});

it('still gives the reason when the words of a running turn are only higher up the screen', () => {
  const stuck = ['the log said "esc to interrupt"', ...Array.from({ length: 10 }, (_, i) => `line ${i}`), 'Not logged in · Please run /login'].join('\n');
  expect(classifySilentAgentPane(stuck, 'claude').code).toBe('not_signed_in');
  expect(classifySilentAgentPane(stillThinking('· Herding… (49s)').replace('❯ hello', '❯ why does it say Not logged in?'), 'claude').code).toBe('working');
});
