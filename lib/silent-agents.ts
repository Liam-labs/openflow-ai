/**
 * Which agents were asked something and have not answered, and why.
 *
 * An agent that started but is stuck (most often at a sign-in or folder-trust prompt in its terminal) looks "Ready" in the roster and stays
 * silent. The person gets no clue. This finds those agents from what the channel already holds, and classifies a recorded tmux pane into
 * one clear reason and fix. Pure: no clock, no network.
 */

export const SILENT_AFTER_MS = 45_000;
/** Older questions are not worth raising: the person has moved on. */
const FORGET_AFTER_MS = 15 * 60_000;

export interface SilentMessage {
  id: string;
  from: { id: string; type?: string };
  content: string;
  timestamp: string;
  recipients?: string[];
  mentions?: string[];
}

export interface SilentRosterAgent {
  name: string;
  participantId: string;
  tmuxSessionName?: string;
  status?: string;
  agentType?: string;
}

export interface SilentParticipant {
  id: string;
  activityStatus?: string;
}

export interface SilentAgent {
  name: string;
  participantId: string;
  /** The agent's tmux session, when it has a plain one. The command to attach comes from the server (it depends on where the app runs). */
  tmuxSession?: string;
  agentType?: string;
  askedAt: number;
  /** Time at which this agent becomes "silent", for scheduling one timer. */
  dueAt: number;
}

export type SilentReasonCode = 'working' | 'not_installed' | 'no_credit' | 'not_signed_in' | 'prompt_waiting' | 'unknown';

export interface SilentReason {
  code: SilentReasonCode;
  tool?: string;
  reason: string;
  fix: string;
  command?: string;
}

const SAFE_SESSION = /^[A-Za-z0-9._:-]{1,120}$/;

/** The session name when it is a plain tmux name, otherwise nothing. */
export function plainSession(tmuxSessionName: string | undefined): string | undefined {
  return tmuxSessionName && SAFE_SESSION.test(tmuxSessionName) ? tmuxSessionName : undefined;
}

function isAddressedTo(msg: SilentMessage, agent: SilentRosterAgent): boolean {
  if (msg.recipients?.includes(agent.participantId) || msg.mentions?.includes(agent.participantId)) return true;
  const escaped = agent.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)@${escaped}(?![\\w-])`, 'i').test(msg.content);
}

/**
 * For each running agent: take the person's latest message addressed to it. It is silent when nothing from that agent came after it, the
 * message is at least `afterMs` old (and under 15 minutes), and the agent is not shown as busy.
 * `pending` are agents asked recently that may become silent; `silent` are the ones to warn about now.
 */
export function findSilentAgents(input: {
  messages: SilentMessage[];
  roster: SilentRosterAgent[];
  participants: SilentParticipant[];
  now: number;
  afterMs?: number;
}): { silent: SilentAgent[]; pending: SilentAgent[] } {
  const afterMs = input.afterMs ?? SILENT_AFTER_MS;
  const silent: SilentAgent[] = [];
  const pending: SilentAgent[] = [];
  const times = input.messages.map((m) => ({ m, t: Date.parse(m.timestamp) })).filter((x) => Number.isFinite(x.t));

  for (const agent of input.roster) {
    if (agent.status && agent.status !== 'running') continue;
    const asked = times.filter(({ m }) => m.from.type === 'user' && isAddressedTo(m, agent)).sort((a, b) => b.t - a.t)[0];
    if (!asked) continue;
    const answered = times.some(({ m, t }) => m.from.id === agent.participantId && t >= asked.t);
    if (answered) continue;
    const age = input.now - asked.t;
    if (age > FORGET_AFTER_MS) continue;
    const busy = input.participants.find((p) => p.id === agent.participantId)?.activityStatus;
    if (busy === 'working' || busy === 'typing') continue;
    const entry: SilentAgent = {
      name: agent.name,
      participantId: agent.participantId,
      tmuxSession: plainSession(agent.tmuxSessionName),
      agentType: agent.agentType,
      askedAt: asked.t,
      dueAt: asked.t + afterMs,
    };
    (age >= afterMs ? silent : pending).push(entry);
  }
  return { silent, pending };
}

interface ToolInfo {
  label: string;
  installCommand: string;
}

const TOOLS: Record<'claude' | 'codex' | 'antigravity' | 'gemini', ToolInfo> = {
  claude: { label: 'Claude Code', installCommand: 'npm install -g @anthropic-ai/claude-code' },
  codex: { label: 'Codex', installCommand: 'npm install -g @openai/codex' },
  antigravity: { label: 'Antigravity', installCommand: 'curl -fsSL https://antigravity.google/cli/install.sh | bash' },
  gemini: { label: 'Gemini CLI', installCommand: 'npm install -g @google/gemini-cli' },
};

const OSC_RE = new RegExp('\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)', 'g');
const CSI_RE = new RegExp('\\u001b\\[[0-9;?]*[ -/]*[@-~]', 'g');

export function stripTerminalAnsi(text: string): string {
  return text.replace(OSC_RE, '').replace(CSI_RE, '').replace(/\r/g, '');
}

function detectTool(pane: string, toolHint?: string): ToolInfo | undefined {
  if (
    /\bClaude Code\b/i.test(pane) ||
    /\bError:\s*Claude not found\b/i.test(pane) ||
    /\bclaude(?::\s*command)?\s+not found\b/i.test(pane) ||
    /command not found:\s*claude\b/i.test(pane) ||
    /\bPlease run \/login\b/i.test(pane) ||
    /\bYes, I trust this folder\b|\bYes, allow external imports\b|\bfullscreen renderer\b/i.test(pane)
  ) {
    return TOOLS.claude;
  }
  if (
    /\bCodex\b|\bSign in with ChatGPT\b|\bDo you trust the contents of this directory\?/i.test(pane) ||
    /\bcodex(?::\s*command)?\s+not found\b/i.test(pane) ||
    /command not found:\s*codex\b/i.test(pane)
  ) {
    return TOOLS.codex;
  }
  if (/\bAntigravity\b|\bagy(?::\s*command)?\s+not found\b|command not found:\s*agy\b/i.test(pane)) {
    return TOOLS.antigravity;
  }
  if (/\bGemini\b|\bgemini(?::\s*command)?\s+not found\b|command not found:\s*gemini\b/i.test(pane)) {
    return TOOLS.gemini;
  }
  if (toolHint === 'claude' || toolHint === 'codex' || toolHint === 'antigravity' || toolHint === 'gemini') {
    return TOOLS[toolHint];
  }
  return undefined;
}

// What Claude Code and Codex keep at the bottom of the screen only while a turn is running: "esc to interrupt". Claude Code's spinner line
// ("✽ Herding… (1m 15s)") backs it up where a narrow screen cuts the footer short.
const WORKING_PATTERNS = [
  /\besc to interrupt\b/i,
  /^\s*[·✢✳✶✻✽*]\s+\p{Lu}\p{Ll}+…\s+\((?:\d+m )?\d+s\b/mu,
];
/** Only the bottom of the screen counts: older text higher up can quote the same words. */
const WORKING_TAIL_LINES = 8;

const NOT_INSTALLED_PATTERNS = [
  /(?:^|[\s:/])(?:claude|codex|gemini|agy|antigravity)(?::\s*command)?\s+not found\b/im,
  /command not found:\s*(?:claude|codex|gemini|agy|antigravity)\b/im,
  /\bError:\s*(?:Claude|Gemini)\s+not found\b/i,
  /\bError:\s*Codex is not installed\b/i,
  /\b(?:Claude(?:\s+Code)?|Codex|Gemini(?:\s+CLI)?|Antigravity|AI tool)\s+(?:is\s+)?not installed\b/i,
  /\b(?:claude|codex|gemini|agy)\b[^\n]*(?:No such file or directory|not executable)\b/i,
];

// Matched against the screen with line breaks collapsed, so a wrapped message still matches. Each one is a whole error message, not just
// the words "insufficient balance", which a person's own task could contain.
const NO_CREDIT_PATTERNS = [
  /\bCredit balance (?:is )?too low · Add funds\b/i, // Claude Code's own line
  /\bYour credit balance is too low to access the Anthropic API\b/i, // the API's message
  /\bAPI Error:\s*402\b.{0,200}?\bInsufficient Balance\b/i, // a provider's 402, for example DeepSeek's
  /"message"\s*:\s*"Insufficient Balance"/i,
];

const NOT_SIGNED_IN_PATTERNS = [
  /\bNot logged in\b/i,
  /\bPlease run \/login\b/i,
  /\bInvalid API key\b/i,
  /\bnot signed in\b/i,
  /\bOAuth token has expired\b/i,
  /\bChoose how you want to use Codex\b/i,
  /\bSign in with ChatGPT\b/i,
  /\bPlease (?:log|sign) in\b/i,
  /\bauthentication_error\b|\bAuthentication failed\b/i,
];

const TRUST_PROMPT_PATTERNS = [
  /\bYes, I trust this folder\b/i,
  /\bDo you trust the contents of this directory\?/i,
  /\bQuick safety check:\s*Is this a project you created or one you trust\?/i,
  /\bYes, allow external imports\b/i,
  /\bnew MCP servers found in this project\b/i,
];

const SIGNIN_PROMPT_PATTERNS = [
  /\bPaste code here if prompted\b/i,
  /\bpaste the authorization code\b/i,
  /\bSelect login method\b/i,
  /\bSign in with Google\b/i,
  /\bEnter (?:the )?(?:one-time|authorization) code\b/i,
];

const SETUP_PROMPT_PATTERNS = [
  /\bTry the new fullscreen renderer\?/i,
  /\bChoose the text style that looks best with your terminal\b/i,
  /\bBypass Permissions mode\b[\s\S]*\bYes, I accept\b/i,
];

/**
 * Inspect the visible tail of an agent's tmux pane and pick one reason why it has not answered.
 * Unknown screens return `code: 'unknown'` so the UI keeps its generic fallback text.
 */
export function classifySilentAgentPane(rawPane: string, toolHint?: string, attachCmd?: string): SilentReason {
  const cleaned = stripTerminalAnsi(rawPane || '');
  const lines = cleaned.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const tail = lines.slice(-40).join('\n').trim();
  if (!tail) return { code: 'unknown', reason: '', fix: '' };

  const tool = detectTool(tail, toolHint);

  // First: while a turn is running, error words higher up the screen are the agent's work, not the reason for its silence.
  const bottom = lines.filter((line) => line.trim() !== '').slice(-WORKING_TAIL_LINES).join('\n');
  if (WORKING_PATTERNS.some((re) => re.test(bottom))) {
    return { code: 'working', tool: tool?.label, reason: '', fix: '' };
  }

  if (NOT_INSTALLED_PATTERNS.some((re) => re.test(tail))) {
    return {
      code: 'not_installed',
      tool: tool?.label,
      reason: tool ? `${tool.label} is not installed on this machine.` : "This agent's AI tool is not installed on this machine.",
      fix: 'Install it with this command, then restart the agent:',
      command: tool?.installCommand ?? './scripts/setup',
    };
  }

  const unwrapped = tail.replace(/\s+/g, ' ');
  if (NO_CREDIT_PATTERNS.some((re) => re.test(unwrapped))) {
    return {
      code: 'no_credit',
      tool: tool?.label,
      reason: 'The API key saved for this AI has no credit.',
      fix: 'Remove it on the AI access step to use your subscription, or add credit.',
    };
  }

  if (NOT_SIGNED_IN_PATTERNS.some((re) => re.test(tail))) {
    return {
      code: 'not_signed_in',
      tool: tool?.label,
      reason: tool ? `${tool.label} is not signed in.` : "This agent's AI tool is not signed in.",
      fix: 'Open Logins to sign in, or add an API key in Setup, then restart the agent.',
    };
  }

  const isTrust = TRUST_PROMPT_PATTERNS.some((re) => re.test(tail));
  const isSignInQuestion = SIGNIN_PROMPT_PATTERNS.some((re) => re.test(tail));
  const isSetupPrompt = SETUP_PROMPT_PATTERNS.some((re) => re.test(tail));

  if (isTrust || isSignInQuestion || isSetupPrompt) {
    const subject = tool?.label ?? 'Its AI tool';
    return {
      code: 'prompt_waiting',
      tool: tool?.label,
      reason: isTrust
        ? `${subject} is waiting at a folder-trust question in its terminal.`
        : isSignInQuestion
          ? `${subject} is waiting at a sign-in question in its terminal.`
          : `${subject} is waiting at a setup question in its terminal.`,
      fix: attachCmd ? 'Attach to its terminal and answer it:' : 'Attach to its terminal and answer it, then restart if needed.',
      ...(attachCmd ? { command: attachCmd } : {}),
    };
  }

  return { code: 'unknown', reason: '', fix: '' };
}
