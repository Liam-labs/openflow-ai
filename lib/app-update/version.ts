// Update check for the DevFlow Android app (services/devflow-android). Pure logic, no Capacitor and no network of its own,
// so the older / same / newer / unreachable / malformed cases have plain unit tests (tests/unit/app-update.test.ts).
// Nothing here fails loudly: any problem means "no update", never an error banner.

/** What the server publishes (services/devflow-android/publish-apk.sh writes it; GET /api/app-version returns it). */
export interface AppVersionInfo {
  versionCode: number;
  versionName: string;
  /** Full https address of the APK. Same host as the site, behind the private download path. */
  apkUrl: string;
  sha256?: string;
  builtAt?: string;
  notes?: string;
}

/** Check a parsed JSON value. Returns null for anything that is not a usable, same-host https download. */
export function parseAppVersion(raw: unknown, allowedHost?: string): AppVersionInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const code = typeof r.versionCode === 'string' && /^\d+$/.test(r.versionCode) ? Number(r.versionCode) : r.versionCode;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 2_100_000_000) return null;
  if (typeof r.versionName !== 'string' || !r.versionName || r.versionName.length > 40) return null;
  if (typeof r.apkUrl !== 'string' || r.apkUrl.length > 500) return null;
  let url: URL;
  try { url = new URL(r.apkUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (allowedHost && url.host !== allowedHost) return null;
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);
  return {
    versionCode: code,
    versionName: r.versionName,
    apkUrl: url.toString(),
    sha256: text(r.sha256, 64),
    builtAt: text(r.builtAt, 40),
    notes: text(r.notes, 500),
  };
}

/** The installed build number from @capacitor/app getInfo (`build` is the versionCode as a string). NaN-safe: null if unreadable. */
export function installedVersionCode(build: unknown): number | null {
  const n = typeof build === 'number' ? build : typeof build === 'string' && /^\d+$/.test(build.trim()) ? Number(build.trim()) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** True only when the published build is strictly newer than the installed one. */
export function isNewer(installed: number | null, published: AppVersionInfo | null): boolean {
  return installed !== null && published !== null && published.versionCode > installed;
}

export interface UpdateCheckDeps {
  /** Reads the installed build number (App.getInfo().build). May reject. */
  getInstalledBuild: () => Promise<unknown>;
  /** Fetches the published version JSON. May reject or return anything. */
  fetchPublished: () => Promise<unknown>;
  /** Host the download must be on (the site's own host). */
  allowedHost?: string;
}

/** Returns the update to offer, or null. Never throws. */
export async function checkForAppUpdate(deps: UpdateCheckDeps): Promise<AppVersionInfo | null> {
  try {
    const [build, raw] = await Promise.all([deps.getInstalledBuild(), deps.fetchPublished()]);
    const published = parseAppVersion(raw, deps.allowedHost);
    return isNewer(installedVersionCode(build), published) ? published : null;
  } catch {
    return null;
  }
}
