/**
 * Skill router: when a channel message asks an agent to do work, score it against the skill index with
 * Jev (TypeSafe System One, through the DevFlow gateway) and, when sure enough, append one hint line to the
 * copy of the message that agent receives: "your task may need the skill X (or Y)".
 *
 * A hint, never a gate: it is added to the recipient's delivery copy only (the channel history is unchanged),
 * it fails open on any error or timeout, and every decision is logged.
 *
 * Design, tuning data and backtest: the main project/Team/an agent/plans/skill-router/Report.md.
 * Index:   data/skills/router-index.json   (built by scripts/build-skill-router-index.py)
 * Weights: data/skills/router-weights.json (small scorer fitted on blind-labelled messages)
 *
 * Modes (DEVFLOW_SKILL_ROUTER): 'off' (default) | 'shadow' (score and log, add no hint) | 'on'.
 * DEVFLOW_SKILL_ROUTER_AGENTS: optional comma-separated agent names; when set, only those agents are scored.
 */

import { promises as fs } from 'fs';
import path from 'path';
import { appPath } from '@/lib/app-paths';
import type { CollabChannel, CollabMessage, CollabParticipant } from '@/lib/types';
import { gatewayJev, jevConnection, resolveJev, type JevCall } from '@/lib/skill-router-jev';
export { gatewayJev } from '@/lib/skill-router-jev';

export type RouterMode = 'off' | 'shadow' | 'on';

export interface RouterSkill { routing: string; description: string }
export interface RouterIndex { version: number; skills: Record<string, RouterSkill> }
export interface RouterPrior { mean: number; k0: number; skills: Record<string, { hit: number; count: number }> }
export interface RouterWeights { tau: number; weights: number[]; prior?: RouterPrior }

/**
 * How often this skill, when Jev ranks it first, was a skill the judges said the recipient needed (smoothed toward the
 * overall rate). Some skills attract a high score on messages that merely mention them; this lets the scorer discount those.
 */
export function skillReliability(name: string, prior: RouterPrior): number {
  const s = prior.skills[name];
  return ((s?.hit ?? 0) + prior.k0 * prior.mean) / ((s?.count ?? 0) + prior.k0);
}

export interface RouterDecision {
  ts: string;
  mode: RouterMode;
  messageId: string;
  channelId: string;
  sender: string;
  recipient: string;
  decision: 'fired' | 'ready' | 'delivered' | 'ready_not_asked' | 'asked_not_ready' | 'shadow' | 'below_threshold' | 'cooldown' | 'skipped' | 'timeout' | 'error';
  reason?: string;
  score?: number;
  candidates?: { skill: string; p: number }[];
  stage1Top?: { skill: string; p: number }[];
  gates?: Record<string, number>;
  hint?: string[];
  latencyMs?: number;
  /** For delivered and asked_not_ready: how long the agent's wrapper waited for the answer. */
  waitedMs?: number;
}

export const ROUTER_BUDGET_MS = 900;
export const COOLDOWN_MS = 30 * 60 * 1000;
export const MIN_MESSAGE_CHARS = 40;
const STAGE2_K = 5;
const HINT_SKILLS = 2;

const NONE_TEXT = 'No listed skill is needed: chat, status, acknowledgement, a question, a decision, or work no listed skill covers.';
const STAGE1_INSTR = 'Judge what the recipient of this message is asked to do NEXT, not what the message is about. Which single skill, if any, would the recipient most need to do that work? A report, status update, answer, thanks or relay of work for someone else needs no skill.';
const STAGE2_INSTR = 'Judge what the recipient of this message is asked to do NEXT. The listed skills are the only candidates. Which one skill would the recipient most need to do that work well? Choose none if the message is a report, status update, answer, thanks, a relay of work for someone else, or work none of them covers.';
const GATES: Record<string, string> = {
  acts: 'Does the message ask someone to carry out work (build, test, fix, write, check, research), as opposed to chatting, acknowledging, thanking or reporting status?',
  report: 'Is the message mainly a report, status update, summary of finished work, or notice that something is done or live?',
  relay: 'Does the message mainly pass on, forward or route work or information for someone else to act on, without the recipient doing the work themselves?',
  question: 'Is the message mainly a question or opinion request that the recipient can answer from what they already know?',
  specialist: 'Does the recipient need to follow a specialised procedure, checklist or tool guide for this work, as opposed to ordinary conversation, a simple edit or a lookup?',
};

export interface RouterConfig {
  /** The mode that applies now: 'off' whenever there is no Jev connection, whatever the file says. */
  mode: RouterMode;
  /** The mode the person asked for in the settings file. */
  requestedMode: RouterMode;
  agents: Set<string> | null;
  tau?: number;
  /** False when Jev is not connected: the router cannot run and cannot be switched on. */
  available: boolean;
  via: 'gateway' | 'key' | null;
  unavailableReason?: string;
}

let cachedConfig: { value: RouterConfig; at: number } | null = null;

/**
 * Mode and agent allow-list. Read from `.AppData/skill-router/config.json` ({"mode":"off|shadow|on","agents":["Name"],"tau":0.6})
 * so it can be switched without a restart; DEVFLOW_SKILL_ROUTER and DEVFLOW_SKILL_ROUTER_AGENTS override the file.
 * Missing or unreadable means off. Cached for 5 seconds.
 */
export async function getRouterConfig(): Promise<RouterConfig> {
  if (cachedConfig && Date.now() - cachedConfig.at < 5000) return cachedConfig.value;
  let file: { mode?: string; agents?: string[]; tau?: number } = {};
  try {
    file = JSON.parse(await fs.readFile(appPath('.AppData', 'skill-router', 'config.json'), 'utf-8'));
  } catch { /* no file: off */ }
  const rawMode = (process.env.DEVFLOW_SKILL_ROUTER || file.mode || 'off').toLowerCase();
  const mode: RouterMode = rawMode === 'on' || rawMode === 'shadow' ? rawMode : 'off';
  const envAgents = (process.env.DEVFLOW_SKILL_ROUTER_AGENTS || '').trim();
  const list = envAgents ? envAgents.split(',') : (Array.isArray(file.agents) ? file.agents : []);
  const names = list.map(x => String(x).trim().toLowerCase()).filter(Boolean);
  const conn = await jevConnection();
  const value: RouterConfig = {
    mode: conn.available ? mode : 'off', requestedMode: mode, agents: names.length ? new Set(names) : null,
    tau: typeof file.tau === 'number' ? file.tau : undefined, available: conn.available, via: conn.via, unavailableReason: conn.reason,
  };
  cachedConfig = { value, at: Date.now() };
  if (value.mode !== 'off' && !warmed) { warmed = true; void warmUp(); }
  return value;
}

let warmed = false;
/** Load the assets and open the gateway connection before the first real message (a cold first call timed out once). */
async function warmUp(): Promise<void> {
  try {
    await loadAssets();
    await jevConnection();
  } catch { /* warm-up is best effort */ }
}
export function resetConfigCacheForTests(): void { cachedConfig = null; warmed = true; }

export class RouterSettingsError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * Change the router settings (the file the Systems page and the API write). Switching on needs a Jev connection:
 * without one the answer is a plain-words refusal and nothing is written. Turning it off is always allowed.
 */
export async function saveRouterSettings(patch: { mode?: unknown; agents?: unknown; tau?: unknown }): Promise<RouterConfig> {
  const file = appPath('.AppData', 'skill-router', 'config.json');
  let current: { mode?: string; agents?: string[]; tau?: number } = {};
  try { current = JSON.parse(await fs.readFile(file, 'utf-8')); } catch { /* none yet */ }
  const next = { ...current };
  if (patch.mode !== undefined) {
    if (patch.mode !== 'off' && patch.mode !== 'shadow' && patch.mode !== 'on') throw new RouterSettingsError('Mode must be off, shadow or on.', 400);
    next.mode = patch.mode;
  }
  if (patch.agents !== undefined) {
    if (!Array.isArray(patch.agents) || patch.agents.length > 200 || !patch.agents.every(a => typeof a === 'string' && a.trim().length > 0 && a.length <= 60)) {
      throw new RouterSettingsError('Agents must be a list of names (up to 200), or empty for every agent.', 400);
    }
    next.agents = patch.agents.map(a => (a as string).trim());
  }
  if (patch.tau !== undefined) {
    if (typeof patch.tau !== 'number' || !(patch.tau >= 0.05 && patch.tau <= 0.95)) throw new RouterSettingsError('The cut-off must be between 0.05 and 0.95.', 400);
    next.tau = patch.tau;
  }
  if (next.mode && next.mode !== 'off') {
    const conn = await jevConnection();
    if (!conn.available) throw new RouterSettingsError(conn.reason || 'Connect TypeSafe Jev first.', 409);
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 1) + '\n');
  await fs.rename(tmp, file);
  cachedConfig = null;
  return getRouterConfig();
}

/** True when a skill's own name is already in the message ("load testing-playbook"): a hint adds nothing. */
export function namesSkill(text: string, skill: string): boolean {
  const esc = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9-])/?${esc}([^a-z0-9-]|$)`, 'i').test(text);
}

// ─── Assets ──────────────────────────────────────────────────────────────────

let assets: { index: RouterIndex; weights: RouterWeights; loadedAt: number } | null = null;

export function resetAssetsCacheForTests(): void { assets = null; }

export async function loadAssets(force = false): Promise<{ index: RouterIndex; weights: RouterWeights }> {
  if (!force && assets && Date.now() - assets.loadedAt < 60_000) return assets;
  const dir = appPath('data', 'skills');
  const index = JSON.parse(await fs.readFile(path.join(/*turbopackIgnore: true*/ dir, 'router-index.json'), 'utf-8')) as RouterIndex;
  const w = JSON.parse(await fs.readFile(path.join(/*turbopackIgnore: true*/ dir, 'router-weights.json'), 'utf-8')) as RouterWeights;
  assets = { index, weights: w, loadedAt: Date.now() };
  return assets;
}

// ─── Pure helpers (unit tested) ───────────────────────────────────────────────

/** Why a message must not be scored, or null when it may be. No Jev call is made for any of these. */
/** Text that looks like a credential is never sent to Jev (channel text leaves the machine). */
const SENSITIVE = [
  /\bdvf_[A-Za-z0-9]{8,}/, /\bsk-[A-Za-z0-9_-]{16,}/, /\b(?:ghp|gho|ghs|github_pat|xox[bapr]|AKIA)[A-Za-z0-9_-]{12,}/,
  /\b[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/])/, /\b[0-9a-fA-F]{32,}\b/,
  /\b(?:password|passwd|passphrase|secret|api[ _-]?key|token|bearer)\s*[:=]\s*\S{6,}/i, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
export function looksSensitive(text: string): boolean {
  return SENSITIVE.some(re => re.test(text));
}

export function skipReason(
  message: CollabMessage, recipient: CollabParticipant | { name: string; type?: string },
): string | null {
  if (!recipient || recipient.type === 'user') return 'recipient_is_human';
  const senderName = message.from?.name || '';
  if (senderName === 'System' || senderName === 'DevFlow') return 'automated_sender';
  if (message.metadata?.voice) return 'voice_message';
  const text = (message.content || '').trim();
  if (text.length < MIN_MESSAGE_CHARS) return 'too_short';
  if (looksSensitive(text)) return 'looks_like_credential';
  return null;
}

export interface Features { name: string; x: number[] }

interface JevChoice { probabilities?: Record<string, number> }

function sortedNonNone(p: Record<string, number>): [string, number][] {
  return Object.entries(p).filter(([k]) => k !== 'none').sort((a, b) => b[1] - a[1]);
}

/** A Jev probability map is usable only when every value is a finite number from 0 to 1. */
function validProbabilities(p: unknown): p is Record<string, number> {
  return !!p && typeof p === 'object' && Object.values(p as object).every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1);
}

/**
 * Feature vector for the scorer. Must match plans/skill-router/combiner.py `feats` exactly:
 * [1, q, q-q2, p_none, acts, report, relay, question, specialist, ln(q+1e-3), ln(p_none+1e-3),
 *  stage-1 p of the candidate, 1 when stage 1 agrees on the top skill, stage-1 p_none].
 */
export function buildFeatures(stage2: Record<string, number>, stage1: Record<string, number>, gates: Record<string, number>): Features | null {
  const cand = sortedNonNone(stage2);
  if (cand.length === 0) return null;
  const [name, q] = cand[0];
  const q2 = cand.length > 1 ? cand[1][1] : 0;
  const pn = stage2.none ?? 0;
  const s1 = sortedNonNone(stage1);
  const same = s1.length > 0 && s1[0][0] === name ? 1 : 0;
  const g = (k: string) => gates[k] ?? 0;
  return {
    name,
    x: [1, q, q - q2, pn, g('acts'), g('report'), g('relay'), g('question'), g('specialist'),
      Math.log(q + 1e-3), Math.log(pn + 1e-3), stage1[name] ?? 0, same, stage1.none ?? 0],
  };
}

export function scoreFeatures(x: number[], w: number[]): number {
  let z = 0;
  for (let i = 0; i < w.length; i++) z += w[i] * (x[i] ?? 0);
  z = Math.max(-30, Math.min(30, z));
  return 1 / (1 + Math.exp(-z));
}

export function hintLine(skills: string[]): string {
  const [first, second] = skills;
  const names = second ? `"${first}" (or "${second}")` : `"${first}"`;
  return `[DevFlow hint] Your task may need the skill ${names}. Load it if it helps; ignore this if not.`;
}

/** Append the hint to a delivery copy only. The channel history keeps the original content. */
export function withHint(message: CollabMessage, skills: string[]): CollabMessage {
  return {
    ...message,
    content: `${message.content}\n\n${hintLine(skills)}`,
    metadata: { ...message.metadata, skillHint: { skills } } as unknown as CollabMessage['metadata'],
  };
}

// ─── Cooldown ────────────────────────────────────────────────────────────────

const lastHinted = new Map<string, number>();
export function cooldownActive(recipient: string, skills: string[], now = Date.now()): boolean {
  return skills.some(s => (lastHinted.get(`${recipient.toLowerCase()}|${s}`) ?? 0) > now - COOLDOWN_MS);
}
export function markHinted(recipient: string, skills: string[], now = Date.now()): void {
  for (const s of skills) lastHinted.set(`${recipient.toLowerCase()}|${s}`, now);
  if (lastHinted.size > 2000) for (const [k, t] of lastHinted) if (t < now - COOLDOWN_MS) lastHinted.delete(k);
}
export function resetCooldownForTests(): void { lastHinted.clear(); }

// ─── Jev calls ───────────────────────────────────────────────────────────────

export type { JevCall };

interface Scoring {
  score: number; candidates: { skill: string; p: number }[]; stage1Top: { skill: string; p: number }[]; gates: Record<string, number>;
}

export async function scoreMessage(
  state: Record<string, unknown>, index: RouterIndex, weights: RouterWeights, call: JevCall, signal: AbortSignal,
): Promise<Scoring | null> {
  const names = Object.keys(index.skills);
  const crit1: Record<string, string> = { none: NONE_TEXT };
  for (const n of names) crit1[n] = index.skills[n].routing.slice(0, 220);
  const questions: Record<string, unknown> = { which: { type: 'choice', instructions: STAGE1_INSTR, criteria: crit1 } };
  for (const [k, v] of Object.entries(GATES)) questions[k] = { type: 'noul', instructions: v };
  const a1 = await call({ state, questions }, signal);
  const stage1 = (a1.which as JevChoice)?.probabilities;
  if (!validProbabilities(stage1)) return null;
  const gates: Record<string, number> = {};
  for (const k of Object.keys(GATES)) {
    const v = a1[k]?.noul;
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    gates[k] = v;
  }

  const top = sortedNonNone(stage1).slice(0, STAGE2_K).map(([n]) => n);
  const crit2: Record<string, string> = { none: NONE_TEXT };
  for (const n of top) crit2[n] = `${index.skills[n].routing} | ${index.skills[n].description.slice(0, 300)}`;
  const a2 = await call({ state, questions: { which: { type: 'choice', instructions: STAGE2_INSTR, criteria: crit2 } } }, signal);
  const stage2 = (a2.which as JevChoice)?.probabilities;
  if (!validProbabilities(stage2)) return null;

  const f = buildFeatures(stage2, stage1, gates);
  if (!f) return null;
  if (weights.prior) f.x.push(skillReliability(f.name, weights.prior));
  return {
    score: scoreFeatures(f.x, weights.weights),
    candidates: sortedNonNone(stage2).slice(0, HINT_SKILLS).map(([skill, p]) => ({ skill, p })),
    stage1Top: sortedNonNone(stage1).slice(0, 3).map(([skill, p]) => ({ skill, p })),
    gates,
  };
}

// ─── Log ─────────────────────────────────────────────────────────────────────

/** Routine skips are counted by their absence: logging them would write a line per agent per message. */
const UNLOGGED_SKIPS = new Set(['agent_not_enabled', 'too_short', 'recipient_is_human', 'automated_sender', 'voice_message']);
const LOG_MAX_BYTES = 5 * 1024 * 1024;

export async function logDecision(d: RouterDecision): Promise<void> {
  if (d.decision === 'skipped' && d.reason && UNLOGGED_SKIPS.has(d.reason)) return;
  try {
    const dir = appPath('.AppData', 'skill-router');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(/*turbopackIgnore: true*/ dir, 'decisions.jsonl');
    const size = await fs.stat(file).then(st => st.size).catch(() => 0);
    if (size > LOG_MAX_BYTES) await fs.rename(file, file + '.1').catch(() => undefined); // keeps one older file
    await fs.appendFile(file, JSON.stringify(d) + '\n');
  } catch { /* logging must never break delivery */ }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export interface RouterContext {
  message: CollabMessage;
  channel: CollabChannel;
  recipients: CollabParticipant[];
  recipientRoles?: Record<string, string>;
  /** Up to two earlier channel messages, oldest first (short follow-ups lose meaning without them). */
  earlier?: { from: string; text: string }[];
}

type Ready = Map<string, { name: string; skills: string[]; record: RouterDecision }>;

/** Score every eligible recipient inside the time budget. Pure scoring: no cooldown is started here. */
async function scoreRecipients(ctx: RouterContext, given?: JevCall): Promise<Ready> {
  const cfg = await getRouterConfig();
  const mode = cfg.mode;
  if (mode === 'off') return new Map();
  const call = given ?? await resolveJev();
  if (!call) return new Map();
  const allow = cfg.agents;
  const started = Date.now();
  const base = { mode, messageId: ctx.message.id, channelId: ctx.channel.id, sender: ctx.message.from?.name || '?' };

  let loaded: { index: RouterIndex; weights: RouterWeights };
  try { loaded = await loadAssets(); } catch (e) {
    await logDecision({ ...base, ts: new Date().toISOString(), recipient: '*', decision: 'error', reason: `assets: ${(e as Error).message}` });
    return new Map();
  }

  const controller = new AbortController();
  let timedOut = false;
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    budgetTimer = setTimeout(() => { timedOut = true; controller.abort(); resolve(); }, ROUTER_BUDGET_MS);
  });
  // Recipients whose answer arrived inside the budget. Only these are returned, and only these start a cooldown.
  const ready = new Map<string, { name: string; skills: string[]; record: RouterDecision }>();
  try {
    await Promise.race([budget, Promise.all(ctx.recipients.map(async (r) => {
      const rec = { ...base, ts: new Date().toISOString(), recipient: r.name };
      const skip = skipReason(ctx.message, r) || (allow && !allow.has(r.name.toLowerCase()) ? 'agent_not_enabled' : null);
      if (skip) { await logDecision({ ...rec, decision: 'skipped', reason: skip }); return; }
      try {
        const state = {
          from: ctx.message.from?.name || '?', message: (ctx.message.content || '').slice(0, 2500),
          recipient: r.name, recipient_role: ctx.recipientRoles?.[r.id] || 'Agent',
          earlier_messages_in_channel: (ctx.earlier ?? []).filter(e => !looksSensitive(e.text)),
        };
        const s = await scoreMessage(state, loaded.index, loaded.weights, call, controller.signal);
        const latencyMs = Date.now() - started;
        // A call that ignores the abort signal can still finish late. A late answer is dropped, never delivered.
        if (timedOut) { await logDecision({ ...rec, decision: 'timeout', reason: 'answer_after_budget', latencyMs }); return; }
        if (!s) { await logDecision({ ...rec, decision: 'error', reason: 'no_candidates', latencyMs }); return; }
        const common = { ...rec, score: Number(s.score.toFixed(3)), candidates: s.candidates, stage1Top: s.stage1Top, gates: s.gates, latencyMs };
        if (!(s.score >= (cfg.tau ?? loaded.weights.tau))) { await logDecision({ ...common, decision: 'below_threshold' }); return; }
        const text = ctx.message.content || '';
        const skills = s.candidates.map(c => c.skill).filter(n => !namesSkill(text, n));
        if (skills.length === 0 || skills[0] !== s.candidates[0].skill) {
          await logDecision({ ...common, decision: 'skipped', reason: 'skill_already_named' }); return;
        }
        if (cooldownActive(r.name, skills)) { await logDecision({ ...common, decision: 'cooldown', hint: skills }); return; }
        if (mode === 'shadow') { await logDecision({ ...common, decision: 'shadow', hint: skills }); return; }
        ready.set(r.id, { name: r.name, skills, record: { ...common, decision: 'ready', hint: skills } });
      } catch (e) {
        const aborted = controller.signal.aborted;
        await logDecision({ ...rec, decision: aborted ? 'timeout' : 'error', reason: (e as Error).message, latencyMs: Date.now() - started });
      }
    }))]);
  } finally { clearTimeout(budgetTimer); }
  return new Map(ready);
}

/**
 * Inline use (legacy call sites): score now and return recipientId -> skills. Starts each cooldown straight away.
 * Prefer startScoring + takeHint, which keep scoring outside any lock and start the cooldown only when a hint is handed out.
 */
export async function computeSkillHints(ctx: RouterContext, call?: JevCall): Promise<Record<string, string[]>> {
  const ready = await scoreRecipients(ctx, call);
  const out: Record<string, string[]> = {};
  for (const [id, h] of ready) {
    markHinted(h.name, h.skills);
    out[id] = h.skills;
    await logDecision({ ...h.record, decision: 'fired' });
  }
  return out;
}

// ─── Background scoring, handed out on request ───────────────────────────────

const STORE_TTL_MS = 5 * 60 * 1000;
const store = new Map<string, { at: number; promise: Promise<Ready>; handedOut: Set<string>; lateLogged: Set<string>; channelId: string; sender: string; names: Map<string, string> }>();

/** Start scoring a posted message in the background. Returns at once; never throws. Call it after any lock is released. */
export function startScoring(ctx: RouterContext, call?: JevCall): void {
  try {
    const now = Date.now();
    for (const [k, v] of store) {
      if (v.at >= now - STORE_TTL_MS) continue;
      store.delete(k);
      // A hint that was scored but never asked for would otherwise leave no trace (the wrapper may have given up, or the agent was busy).
      void v.promise.then(async ready => {
        for (const [id, h] of ready) {
          if (!v.handedOut.has(id)) await logDecision({ ...h.record, decision: 'ready_not_asked', ts: new Date().toISOString() });
        }
      }).catch(() => undefined);
    }
    if (store.has(ctx.message.id)) return;
    const promise = scoreRecipients(ctx, call).catch((): Ready => new Map());
    store.set(ctx.message.id, { at: now, promise, handedOut: new Set(), lateLogged: new Set(), channelId: ctx.channel.id, sender: ctx.message.from?.name || '?', names: new Map(ctx.recipients.map(r => [r.id, r.name])) });
  } catch { /* scoring must never affect delivery */ }
}

/**
 * The hint for one recipient of one message, or null. Waits up to waitMs for scoring that has not finished.
 * The first time a hint is handed out it starts that agent's cooldown for the skills and is logged as delivered.
 */
export async function takeHint(messageId: string, participantId: string, waitMs = 300): Promise<string[] | null> {
  const entry = store.get(messageId);
  if (!entry) return null;
  const t0 = Date.now();
  const ready = await Promise.race([entry.promise, new Promise<null>(resolve => setTimeout(() => resolve(/*turbopackIgnore: true*/ null), Math.max(0, waitMs)))]);
  const waitedMs = Date.now() - t0;
  if (!ready) {
    // The wrapper asked and scoring was still running: a hint, if there is one, will not make it onto this message.
    if (!entry.lateLogged.has(participantId)) {
      entry.lateLogged.add(participantId);
      await logDecision({ mode: (await getRouterConfig()).mode, messageId, channelId: entry.channelId, sender: entry.sender, ts: new Date().toISOString(),
        recipient: entry.names.get(participantId) ?? participantId, decision: 'asked_not_ready', waitedMs });
    }
    return null;
  }
  const hint = ready.get(participantId);
  if (!hint) return null;
  if (!entry.handedOut.has(participantId)) {
    entry.handedOut.add(participantId);
    markHinted(hint.name, hint.skills);
    await logDecision({ ...hint.record, decision: 'delivered', ts: new Date().toISOString(), waitedMs });
  }
  return hint.skills;
}
export function resetStoreForTests(): void { store.clear(); }
