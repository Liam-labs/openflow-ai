/**
 * Builds platform-appropriate download links for OpenFlow Desktop from the running version.
 * Pure client-safe helper — no Node APIs.
 */

export const RELEASES_BASE_URL = 'https://github.com/Liam-labs/openflow-ai/releases';
export const RELEASES_LATEST_URL = `${RELEASES_BASE_URL}/latest`;
/** Versionless filename for the small window-only Windows installer attached to every release. */
export const WINDOWS_SMALL_FILENAME = 'OpenFlow-Window-Setup.exe';
export const WINDOWS_SMALL_LATEST_URL = `${RELEASES_LATEST_URL}/download/${WINDOWS_SMALL_FILENAME}`;

export type DesktopPlatform = 'windows' | 'mac' | 'linux' | 'other';

export interface DesktopDownloadAction {
  platform: 'windows' | 'mac';
  label: string;
  url: string;
  fileName: string | null;
}

export interface DesktopDownloadPlan {
  platform: DesktopPlatform;
  runningVersion: string | null;
  usingLatestFallback: boolean;
  windowsUrl: string;
  macUrl: string;
  releasesUrl: string;
  primary: DesktopDownloadAction | null;
  secondary: DesktopDownloadAction | null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(value: string | null | undefined): [number, number, number] | null {
  if (!value) return null;
  const match = SEMVER_RE.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** First release that shipped OpenFlow Desktop installers. */
const MIN_DESKTOP_VERSION: [number, number, number] = [0, 1, 1];

export function detectDesktopPlatform(userAgent: string | null | undefined): DesktopPlatform {
  const ua = userAgent ?? '';
  if (/Windows/i.test(ua)) return 'windows';
  if (/(?:Macintosh|Mac OS X)/i.test(ua) && !/(?:iPhone|iPad|iPod)/i.test(ua)) return 'mac';
  if (/Linux/i.test(ua) && !/Android/i.test(ua)) return 'linux';
  return 'other';
}

/**
 * Returns the clean `X.Y.Z` version string when the running version has a matching desktop
 * release on GitHub, or `null` when we should fall back to the latest release page.
 */
export function resolveReleaseVersion(
  currentVersion: string | null | undefined,
  latestVersion?: string | null,
): string | null {
  const cur = parseVersion(currentVersion);
  if (!cur) return null;
  if (compareVersions(cur, MIN_DESKTOP_VERSION) < 0) return null;
  const latest = parseVersion(latestVersion);
  if (latest && compareVersions(cur, latest) > 0) return null;
  return `${cur[0]}.${cur[1]}.${cur[2]}`;
}

export function buildDesktopDownloadLinks(options: {
  currentVersion?: string | null;
  latestVersion?: string | null;
  platform: DesktopPlatform;
}): DesktopDownloadPlan {
  const parsedCurrent = parseVersion(options.currentVersion);
  const runningVersion = parsedCurrent ? `v${parsedCurrent[0]}.${parsedCurrent[1]}.${parsedCurrent[2]}` : null;
  const releaseVersion = resolveReleaseVersion(options.currentVersion, options.latestVersion);
  const usingLatestFallback = releaseVersion === null;

  const windowsFile = WINDOWS_SMALL_FILENAME;
  const macFile = releaseVersion ? `OpenFlow-${releaseVersion}.dmg` : null;

  const windowsUrl = WINDOWS_SMALL_LATEST_URL;
  const macUrl = releaseVersion
    ? `${RELEASES_BASE_URL}/download/v${releaseVersion}/${macFile}`
    : RELEASES_LATEST_URL;
  const releasesUrl = releaseVersion
    ? `${RELEASES_BASE_URL}/tag/v${releaseVersion}`
    : RELEASES_LATEST_URL;

  const windowsAction: DesktopDownloadAction = {
    platform: 'windows',
    label: 'Download for Windows',
    url: windowsUrl,
    fileName: windowsFile,
  };
  const macAction: DesktopDownloadAction = {
    platform: 'mac',
    label: 'Download for Mac (Apple Silicon)',
    url: macUrl,
    fileName: macFile,
  };

  if (options.platform === 'linux') {
    return {
      platform: 'linux',
      runningVersion,
      usingLatestFallback,
      windowsUrl,
      macUrl,
      releasesUrl,
      primary: null,
      secondary: null,
    };
  }

  if (options.platform === 'mac') {
    return {
      platform: 'mac',
      runningVersion,
      usingLatestFallback,
      windowsUrl,
      macUrl,
      releasesUrl,
      primary: macAction,
      secondary: windowsAction,
    };
  }

  return {
    platform: options.platform,
    runningVersion,
    usingLatestFallback,
    windowsUrl,
    macUrl,
    releasesUrl,
    primary: windowsAction,
    secondary: macAction,
  };
}
