/**
 * Sprint overwatch: per-project settings.
 *
 * Overwatch watches a channel for new work, task delivery and self-imposed holds and sends a quiet note. With autoWrite on it may also draft one Backlog task or add a progress
 * line to a task (lib/sprint-overwatch-writer.ts). It never creates or edits a sprint, and never marks a task done or blocked.
 *   feature   a message asks for new work and no open sprint covers it: tell the Team Lead (or Backend Dev) to create a sprint.
 *   delivery  a message delivers or updates a task: tell the poster to set the status and add a how-it-works note.
 *   selfGate  an agent holds its assigned work without a real blocker: a note to that agent, shadow until reviewed.
 *
 * Design, thresholds and backtest: the main project/Team/an agent/plans/sprint-overwatch/Design.md.
 * File: .AppData/sprint-overwatch/config.json. A missing file, an unreadable file or a project not listed means off.
 * This module is pure: it validates and reads values. It does no I/O.
 */

export type OverwatchMode = 'off' | 'shadow' | 'on';
/** What the board writer may do (lib/sprint-overwatch-writer.ts): off = nothing, shadow = work out and log the action, on = apply it. */
export type AutoWriteMode = 'off' | 'shadow' | 'on';
/**
 * How much the writer may do by itself when it is on. `narrow` (the default, Jack 9 Nov): only an unassigned Backlog draft from a message by the
 * owner; every note on an existing task, and every draft caused by anyone else, stays a suggestion. `full`: the wider writer, kept for a project
 * whose Undo rate has earned it.
 */
export type AutoWriteScope = 'narrow' | 'full';
export type Sensitivity = 'quiet' | 'normal' | 'eager';
export type FeatureRole = 'team_lead' | 'backend_dev';
export type DeliveryTarget = 'poster' | 'assignee' | 'team_lead';

export interface FeatureSettings {
  enabled: boolean;
  nudgeRole: FeatureRole;
  sensitivity: Sensitivity;
  cooldownMinutes: number;
}

export interface DeliverySettings {
  enabled: boolean;
  nudgeTo: DeliveryTarget;
  sensitivity: Sensitivity;
  cooldownMinutes: number;
  ask: { status: boolean; howItWorks: boolean };
}

export interface ProjectConfig {
  mode: OverwatchMode;
  /** The board writer, separate from the notes so the pilot can run in shadow while notes stay on. Off unless the file says otherwise. */
  autoWrite: AutoWriteMode;
  /** What the writer may do when it is on. Anything but `full` means narrow. */
  autoWriteScope: AutoWriteScope;
  /** Independent quiet-note category. Defaults to shadow until its commissioning log is reviewed. */
  selfGate?: OverwatchMode;
  feature: FeatureSettings;
  delivery: DeliverySettings;
}

export interface OverwatchConfig {
  version: 1;
  projects: Record<string, ProjectConfig>;
}

/** Feature detection: the lower of the "new work" question and the purpose choice must reach this. Measured on the main project history. */
export const FEATURE_THRESHOLD: Record<Sensitivity, number> = { quiet: 0.7, normal: 0.5, eager: 0.4 };
/** Delivery tracking: the best task match must reach this. The delivery question itself must reach DELIVERY_GATE. */
export const DELIVERY_MATCH: Record<Sensitivity, number> = { quiet: 0.6, normal: 0.5, eager: 0.4 };
/** 0.7 since 26 Oct: on the backtest it keeps all 9 right notes and drops the 1 non-delivery, and the live log's misfires scored 0.51 and 0.59. */
export const DELIVERY_GATE = 0.7;
/** "No open sprint covers this" must be at least this likely before a feature note is sent. */
export const NONE_COVERS_MIN = 0.5;
/**
 * A message is a knowledge candidate when the "knowledge" answer reaches this. 1 Nov backtest (plans/sprint-overwatch/jev_feature_v4.py):
 * 120 corpus + 197 live messages, 3 reached 0.5 and all 3 were real findings; the answer is cautious and misses some. Shadow measures it.
 */
export const KNOWLEDGE_MIN = 0.5;
/** Backtest 9 Nov: 40 real SG-1 agent messages all at 0.35 or less, six clear gates 0.53 to 0.88, four look-alikes 0.12 or less. An agent message scored at or above this as a self-imposed gate (a hold, an ask to proceed, an unrequested review hand-off) is logged. Shadow only until the log is clean. */
export const SELF_GATE_MIN = 0.5;

export const MIN_COOLDOWN_MINUTES = 30;
export const MAX_COOLDOWN_MINUTES = 1440;
/** Not a setting: no person gets more overwatch notes than this in an hour. */
export const MAX_NOTES_PER_PERSON_PER_HOUR = 3;

export const DEFAULT_PROJECT: ProjectConfig = {
  mode: 'off',
  autoWrite: 'off',
  autoWriteScope: 'narrow',
  selfGate: 'shadow',
  feature: { enabled: true, nudgeRole: 'team_lead', sensitivity: 'normal', cooldownMinutes: 120 },
  delivery: { enabled: true, nudgeTo: 'poster', sensitivity: 'normal', cooldownMinutes: 360, ask: { status: true, howItWorks: true } },
};

export const DEFAULT_CONFIG: OverwatchConfig = { version: 1, projects: {} };

export type ConfigResult =
  | { ok: true; config: OverwatchConfig }
  | { ok: false; error: string; field: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (field: string, error: string): ConfigResult => ({ ok: false, field, error });
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): v is T => typeof v === 'string' && (allowed as readonly string[]).includes(v);
const minutes = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= MIN_COOLDOWN_MINUTES && v <= MAX_COOLDOWN_MINUTES;

/** Checks one project block. Missing keys take the default. Returns the completed block or the first problem. */
export function validateProject(input: unknown, at = ''): { ok: true; project: ProjectConfig } | { ok: false; error: string; field: string } {
  const f = (k: string) => (at ? `${at}.${k}` : k);
  const fail = (field: string, error: string) => ({ ok: false as const, field, error });
  if (!isObj(input)) return fail(at, 'A project setting must be an object.');
  const d = DEFAULT_PROJECT;
  const mode = input.mode ?? d.mode;
  if (!oneOf(mode, ['off', 'shadow', 'on'] as const)) return fail(f('mode'), 'mode must be off, shadow or on.');

  const autoWrite = input.autoWrite ?? d.autoWrite;
  if (!oneOf(autoWrite, ['off', 'shadow', 'on'] as const)) return fail(f('autoWrite'), 'autoWrite must be off, shadow or on.');

  const autoWriteScope = input.autoWriteScope ?? d.autoWriteScope;
  if (!oneOf(autoWriteScope, ['narrow', 'full'] as const)) return fail(f('autoWriteScope'), 'autoWriteScope must be narrow or full.');

  const selfGate = input.selfGate ?? d.selfGate;
  if (!oneOf(selfGate, ['off', 'shadow', 'on'] as const)) return fail(f('selfGate'), 'selfGate must be off, shadow or on.');

  const fi = input.feature === undefined ? {} : input.feature;
  if (!isObj(fi)) return fail(f('feature'), 'feature must be an object.');
  const fEnabled = fi.enabled ?? d.feature.enabled;
  if (typeof fEnabled !== 'boolean') return fail(f('feature.enabled'), 'feature.enabled must be true or false.');
  const fRole = fi.nudgeRole ?? d.feature.nudgeRole;
  if (!oneOf(fRole, ['team_lead', 'backend_dev'] as const)) return fail(f('feature.nudgeRole'), 'feature.nudgeRole must be team_lead or backend_dev.');
  const fSens = fi.sensitivity ?? d.feature.sensitivity;
  if (!oneOf(fSens, ['quiet', 'normal', 'eager'] as const)) return fail(f('feature.sensitivity'), 'feature.sensitivity must be quiet, normal or eager.');
  const fCool = fi.cooldownMinutes ?? d.feature.cooldownMinutes;
  if (!minutes(fCool)) return fail(f('feature.cooldownMinutes'), `feature.cooldownMinutes must be a whole number from ${MIN_COOLDOWN_MINUTES} to ${MAX_COOLDOWN_MINUTES}.`);

  const de = input.delivery === undefined ? {} : input.delivery;
  if (!isObj(de)) return fail(f('delivery'), 'delivery must be an object.');
  const dEnabled = de.enabled ?? d.delivery.enabled;
  if (typeof dEnabled !== 'boolean') return fail(f('delivery.enabled'), 'delivery.enabled must be true or false.');
  const dTo = de.nudgeTo ?? d.delivery.nudgeTo;
  if (!oneOf(dTo, ['poster', 'assignee', 'team_lead'] as const)) return fail(f('delivery.nudgeTo'), 'delivery.nudgeTo must be poster, assignee or team_lead.');
  const dSens = de.sensitivity ?? d.delivery.sensitivity;
  if (!oneOf(dSens, ['quiet', 'normal', 'eager'] as const)) return fail(f('delivery.sensitivity'), 'delivery.sensitivity must be quiet, normal or eager.');
  const dCool = de.cooldownMinutes ?? d.delivery.cooldownMinutes;
  if (!minutes(dCool)) return fail(f('delivery.cooldownMinutes'), `delivery.cooldownMinutes must be a whole number from ${MIN_COOLDOWN_MINUTES} to ${MAX_COOLDOWN_MINUTES}.`);
  const ask = de.ask === undefined ? {} : de.ask;
  if (!isObj(ask)) return fail(f('delivery.ask'), 'delivery.ask must be an object.');
  const aStatus = ask.status ?? d.delivery.ask.status;
  const aHow = ask.howItWorks ?? d.delivery.ask.howItWorks;
  if (typeof aStatus !== 'boolean') return fail(f('delivery.ask.status'), 'delivery.ask.status must be true or false.');
  if (typeof aHow !== 'boolean') return fail(f('delivery.ask.howItWorks'), 'delivery.ask.howItWorks must be true or false.');

  return {
    ok: true,
    project: {
      mode,
      autoWrite,
      autoWriteScope,
      selfGate,
      feature: { enabled: fEnabled, nudgeRole: fRole, sensitivity: fSens, cooldownMinutes: fCool },
      delivery: { enabled: dEnabled, nudgeTo: dTo, sensitivity: dSens, cooldownMinutes: dCool, ask: { status: aStatus, howItWorks: aHow } },
    },
  };
}

/** Checks a whole config. The result holds every project completed with defaults. Unknown top-level keys are dropped. */
export function validateConfig(input: unknown): ConfigResult {
  if (!isObj(input)) return bad('', 'Config must be a JSON object.');
  if (input.version !== 1) return bad('version', 'version must be 1.');
  if (input.projects !== undefined && !isObj(input.projects)) return bad('projects', 'projects must be an object.');
  const projects: Record<string, ProjectConfig> = {};
  for (const [id, raw] of Object.entries(input.projects ?? {})) {
    const r = validateProject(raw, `projects.${id}`);
    if (!r.ok) return bad(r.field, r.error);
    projects[id] = r.project;
  }
  return { ok: true, config: { version: 1, projects } };
}

/** The settings that apply to a channel. A channel that is not listed is off. */
export function projectConfig(config: OverwatchConfig, channelId: string): ProjectConfig {
  return config.projects[channelId] ?? structuredClone(DEFAULT_PROJECT);
}

/** Reads a config file's text. Anything wrong means the default (nothing is on). `problem` says why, in plain words. */
export function parseConfigText(text: string | null): { config: OverwatchConfig; problem: string | null } {
  if (text === null) return { config: structuredClone(DEFAULT_CONFIG), problem: null };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { config: structuredClone(DEFAULT_CONFIG), problem: 'The overwatch config is not valid JSON. Overwatch is off.' }; }
  const v = validateConfig(raw);
  if (!v.ok) return { config: structuredClone(DEFAULT_CONFIG), problem: `The overwatch config is invalid (${v.field || 'root'}): ${v.error} Overwatch is off.` };
  return { config: v.config, problem: null };
}

/**
 * What the board writer may really do for a project. It never goes beyond the project's mode: overwatch off means no writer, and a project in
 * shadow can only shadow the writer, whatever autoWrite says.
 */
export function effectiveAutoWrite(project: Pick<ProjectConfig, 'mode' | 'autoWrite'>): AutoWriteMode {
  if (project.mode === 'off' || project.autoWrite === 'off') return 'off';
  if (project.mode === 'shadow') return 'shadow';
  return project.autoWrite;
}

/** A category can never exceed the project's mode. Legacy projects keep the existing shadow-only scoring. */
export function effectiveSelfGateMode(project: Pick<ProjectConfig, 'mode' | 'selfGate'>): OverwatchMode {
  const category = project.selfGate ?? 'shadow';
  if (project.mode === 'off' || category === 'off') return 'off';
  return project.mode === 'shadow' ? 'shadow' : category;
}
