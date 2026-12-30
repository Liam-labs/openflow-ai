/**
 * Strictly non-loading live runtime probe for local model servers.
 *
 * Hard safety rules:
 * - NEVER triggers a model load (reads Ollama GET /api/tags + GET /api/ps and
 *   optional server-configured LOCAL_ROUTER_HEALTH_URL GET only).
 * - NEVER accepts or probes arbitrary caller-supplied URLs — restricts probes
 *   to loopback endpoints (`127.0.0.1`, `localhost`, `::1`).
 * - NEVER substitutes `os.freemem()` for a remote or Windows-hosted engine:
 *   `freeRamGb` is populated ONLY when the health endpoint explicitly reports
 *   free memory for the engine's host (`freeRamGb`, `free_ram_gb`, or `hostFreeRamGb`).
 */

import type {
  LocalRuntimeSnapshot,
  ModelProfile,
  ModelRuntimeState,
  RuntimeStatus,
} from './types';

export interface ProbeOptions {
  /** Override fetch for unit/adversarial tests (mock servers, never loads models). */
  fetchImpl?: typeof fetch;
  /** Override env lookup for tests. */
  env?: Record<string, string | undefined>;
  /** Explicit loopback Ollama base URL (defaults to OLLAMA_HOST / OLLAMA_BASE_URL / http://127.0.0.1:11434). */
  ollamaBaseUrl?: string;
  /** Explicit loopback health URL (defaults to LOCAL_ROUTER_HEALTH_URL when set). */
  healthUrl?: string | null;
  /** Request timeout in ms (default 2000ms). */
  timeoutMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => Date;
}

const DEFAULT_OLLAMA_BASE = 'http://127.0.0.1:11434';
const DEFAULT_TIMEOUT_MS = 2000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Normalize and verify a URL points strictly to a loopback HTTP/HTTPS endpoint. */
export function parseLoopbackHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  if (parsed.username || parsed.password) return null;
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * OLLAMA_HOST is also Ollama's own bind setting, so follow its rules: a wildcard
 * address means this machine, and a missing port means 11434.
 */
function parseOllamaBase(raw: string): string | null {
  const trimmed = raw.trim();
  const hasScheme = /^https?:\/\//i.test(trimmed);
  const local = trimmed.replace(/^((?:https?:\/\/)?)(?:0\.0\.0\.0|\[::\])(?=[:/]|$)/i, '$1127.0.0.1');
  const base = parseLoopbackHttpUrl(local);
  if (!base || hasScheme) return base;
  const url = new URL(base);
  if (!/:\d+(?:\/|$)/.test(local)) url.port = '11434';
  return url.toString().replace(/\/+$/, '');
}

function normalizeOllamaName(name: string): string {
  const lower = name.trim().toLowerCase();
  return lower.includes(':') ? lower : `${lower}:latest`;
}

function readFiniteNonNegativeNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function readHostFreeRamGb(obj: Record<string, unknown>): number | null {
  const candidate =
    obj.hostFreeRamGb ?? obj.host_free_ram_gb ?? obj.freeRamGb ?? obj.free_ram_gb;
  return readFiniteNonNegativeNumber(candidate);
}

function mapHealthStatus(raw: Record<string, unknown>, httpStatus: number): RuntimeStatus {
  const s = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  const errMsg =
    typeof raw.error === 'string'
      ? raw.error.toLowerCase()
      : raw.error && typeof raw.error === 'object' && typeof (raw.error as Record<string, unknown>).message === 'string'
        ? ((raw.error as Record<string, unknown>).message as string).toLowerCase()
        : '';

  if (s === 'insufficient_ram' || s === 'oom') return 'insufficient_ram';
  if (s === 'busy' || s === 'loading' || raw.busy === true) return 'busy';
  if (s === 'on_demand' || s === 'standby' || s === 'idle_unloaded') return 'on_demand';
  if (s === 'ready' || s === 'ok' || s === 'healthy') return 'ready';
  if (s === 'offline' || s === 'down' || s === 'stopped') return 'offline';

  if (httpStatus === 503 && errMsg.includes('loading')) return 'busy';
  // A status word we do not know (for example "degraded") is never read as ready.
  if (s) return 'offline';
  if (httpStatus >= 200 && httpStatus < 300) return 'ready';
  return 'offline';
}

function parseSingleHealthEntry(
  raw: Record<string, unknown>,
  httpStatus: number,
): ModelRuntimeState {
  const status = mapHealthStatus(raw, httpStatus);
  const activeRaw = raw.activeSeats ?? raw.active_seats;
  const activeSeats =
    typeof activeRaw === 'number' && Number.isInteger(activeRaw) && activeRaw >= 0
      ? activeRaw
      : undefined;
  const freeRamGb = readHostFreeRamGb(raw);
  // A bare `held` is ignored: it can mean another caller holds the engine.
  const heldRaw = raw.heldForCaller ?? raw.held_for_caller;
  const heldForCaller = typeof heldRaw === 'boolean' ? heldRaw : undefined;
  const detail =
    typeof raw.detail === 'string'
      ? raw.detail
      : typeof raw.message === 'string'
        ? raw.message
        : undefined;

  return {
    status,
    ...(activeSeats !== undefined ? { activeSeats } : {}),
    freeRamGb,
    ...(heldForCaller !== undefined ? { heldForCaller } : {}),
    ...(detail ? { detail } : {}),
  };
}

async function fetchJsonSafe(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; data: unknown } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      // A redirect could lead off this machine, past the loopback check.
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    let data: unknown = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text.slice(0, 200) };
      }
    }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Inspect local model servers without loading any model.
 */
export async function probeLocalRuntimes(
  catalogModels: ModelProfile[],
  options: ProbeOptions = {},
): Promise<LocalRuntimeSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probedAt = (options.now ? options.now() : new Date()).toISOString();

  const localModels = catalogModels.filter((m) => m.local);
  const ollamaModels = localModels.filter((m) => m.provider === 'ollama');
  const healthManagedModels = localModels.filter((m) => m.provider !== 'ollama');

  const states: Record<string, ModelRuntimeState> = {};
  const probeNotes: string[] = [];

  // 1. Ollama non-loading probe (GET /api/tags and GET /api/ps only)
  const rawOllama =
    options.ollamaBaseUrl || env.OLLAMA_HOST?.trim() || env.OLLAMA_BASE_URL?.trim() || DEFAULT_OLLAMA_BASE;
  const ollamaBase = parseOllamaBase(rawOllama);
  let ollamaReachable = false;

  if (!ollamaBase) {
    probeNotes.push('Ignored non-loopback Ollama address; only loopback endpoints are probed.');
    for (const m of ollamaModels) {
      states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Non-loopback endpoint rejected' };
    }
  } else if (ollamaModels.length > 0) {
    const [tagsRes, psRes] = await Promise.all([
      fetchJsonSafe(fetchImpl, `${ollamaBase}/api/tags`, timeoutMs),
      fetchJsonSafe(fetchImpl, `${ollamaBase}/api/ps`, timeoutMs),
    ]);

    if (tagsRes?.ok && tagsRes.data && typeof tagsRes.data === 'object') {
      ollamaReachable = true;
      const installedRaw = Array.isArray((tagsRes.data as Record<string, unknown>).models)
        ? ((tagsRes.data as Record<string, unknown>).models as Array<Record<string, unknown>>)
        : [];
      const installed = new Set(
        installedRaw
          .map((item) => (typeof item?.name === 'string' ? normalizeOllamaName(item.name) : ''))
          .filter(Boolean),
      );

      // Ollama lists its cloud-hosted models beside local ones. They run off this PC.
      const remote = new Set(
        installedRaw
          .filter((item) => typeof item?.name === 'string' && (item.remote_host || item.remote_model))
          .map((item) => normalizeOllamaName(item.name as string)),
      );

      const runningRaw =
        psRes?.ok && psRes.data && typeof psRes.data === 'object' && Array.isArray((psRes.data as Record<string, unknown>).models)
          ? ((psRes.data as Record<string, unknown>).models as Array<Record<string, unknown>>)
          : [];
      const running = new Set(
        runningRaw
          .map((item) => (typeof item?.name === 'string' ? normalizeOllamaName(item.name) : ''))
          .filter(Boolean),
      );

      for (const m of ollamaModels) {
        const key = normalizeOllamaName(m.modelId);
        if (remote.has(key) || /[:-]cloud$/.test(key)) {
          states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Ollama runs this model in its cloud, not on this PC' };
        } else if (running.has(key)) {
          states[m.modelId] = { status: 'ready', freeRamGb: null, detail: 'Loaded in Ollama (/api/ps)' };
        } else if (installed.has(key)) {
          states[m.modelId] = { status: 'on_demand', freeRamGb: null, detail: 'Installed in Ollama (/api/tags), not loaded' };
        } else {
          states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Not installed in Ollama' };
        }
      }
    } else {
      probeNotes.push('Local Ollama endpoint did not respond on loopback.');
      for (const m of ollamaModels) {
        states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Ollama unreachable' };
      }
    }
  }

  // 2. Optional server-configured health endpoint (GET only, loopback only)
  const rawHealthUrl =
    options.healthUrl !== undefined ? options.healthUrl : (env.LOCAL_ROUTER_HEALTH_URL ?? null);
  let healthEndpointReachable: boolean | null = null;

  if (rawHealthUrl && rawHealthUrl.trim()) {
    const healthUrl = parseLoopbackHttpUrl(rawHealthUrl);
    if (!healthUrl) {
      healthEndpointReachable = false;
      probeNotes.push('Ignored non-loopback LOCAL_ROUTER_HEALTH_URL; only loopback health endpoints are probed.');
      for (const m of healthManagedModels) {
        states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Non-loopback health URL rejected' };
      }
    } else {
      const res = await fetchJsonSafe(fetchImpl, healthUrl, timeoutMs);
      if (!res) {
        healthEndpointReachable = false;
        probeNotes.push('Configured LOCAL_ROUTER_HEALTH_URL did not respond.');
        for (const m of healthManagedModels) {
          states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Health endpoint unreachable' };
        }
      } else {
        healthEndpointReachable = res.ok || res.status === 503;
        const body = (res.data && typeof res.data === 'object' ? res.data : {}) as Record<string, unknown>;

        // Case A: Multi-model map `{ models: { [modelId]: { status, ... } } }`
        if (body.models && typeof body.models === 'object' && !Array.isArray(body.models)) {
          const map = body.models as Record<string, unknown>;
          for (const m of healthManagedModels) {
            const entry = map[m.modelId];
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
              states[m.modelId] = parseSingleHealthEntry(entry as Record<string, unknown>, res.status);
            } else {
              states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Not reported by health endpoint' };
            }
          }
        } else if (Array.isArray(body.models)) {
          // Case B: Array `{ models: [{ modelId | model, status, ... }] }`
          const byId = new Map<string, Record<string, unknown>>();
          for (const row of body.models) {
            if (!row || typeof row !== 'object') continue;
            const rec = row as Record<string, unknown>;
            const id = typeof rec.modelId === 'string' ? rec.modelId : typeof rec.model === 'string' ? rec.model : '';
            if (id) byId.set(id, rec);
          }
          for (const m of healthManagedModels) {
            const rec = byId.get(m.modelId);
            states[m.modelId] = rec
              ? parseSingleHealthEntry(rec, res.status)
              : { status: 'offline', freeRamGb: null, detail: 'Not reported by health endpoint' };
          }
        } else {
          // Case C: Single-engine health response (e.g. llama.cpp / local bridge `/health`)
          const parsed = parseSingleHealthEntry(body, res.status);
          const namedModel =
            typeof body.modelId === 'string'
              ? body.modelId
              : typeof body.model === 'string'
                ? body.model
                : null;
          for (const m of healthManagedModels) {
            if (!namedModel && healthManagedModels.length > 1) {
              // One unnamed answer cannot be pinned on several engines.
              states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'Health endpoint does not say which model it serves' };
            } else if (!namedModel || namedModel === m.modelId) {
              states[m.modelId] = { ...parsed };
            } else {
              states[m.modelId] = { status: 'offline', freeRamGb: null, detail: `Health endpoint serves "${namedModel}"` };
            }
          }
        }
      }
    }
  } else if (healthManagedModels.length > 0) {
    probeNotes.push('No LOCAL_ROUTER_HEALTH_URL configured; non-Ollama local engines default to offline until probed or simulated.');
    for (const m of healthManagedModels) {
      states[m.modelId] = { status: 'offline', freeRamGb: null, detail: 'No health endpoint configured' };
    }
  }

  return {
    probedAt,
    models: states,
    defaultLocalStatus: 'offline',
    ollamaReachable,
    healthEndpointReachable,
    probeNotes,
  };
}
