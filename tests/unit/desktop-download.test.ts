import { describe, expect, it } from 'vitest';
import {
  buildDesktopDownloadLinks,
  detectDesktopPlatform,
  RELEASES_LATEST_URL,
  resolveReleaseVersion,
} from '@/lib/desktop-download';

describe('desktop app download link builder (S3O-FQXME-0002)', () => {
  it('detects Windows, Mac, Linux, and other user agents', () => {
    expect(detectDesktopPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')).toBe('windows');
    expect(detectDesktopPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36')).toBe('mac');
    expect(detectDesktopPlatform('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36')).toBe('linux');
    expect(detectDesktopPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36')).toBe('other');
    expect(detectDesktopPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('other');
    expect(detectDesktopPlatform('')).toBe('other');
  });

  it('builds exact release asset URLs for Windows and Apple Silicon Mac', () => {
    const win = buildDesktopDownloadLinks({ currentVersion: 'v0.1.5', platform: 'windows' });
    expect(win.runningVersion).toBe('v0.1.5');
    expect(win.usingLatestFallback).toBe(false);
    expect(win.primary).toEqual({
      platform: 'windows',
      label: 'Download for Windows',
      url: 'https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.5/OpenFlow-Setup-0.1.5.exe',
      fileName: 'OpenFlow-Setup-0.1.5.exe',
    });
    expect(win.secondary).toEqual({
      platform: 'mac',
      label: 'Download for Mac (Apple Silicon)',
      url: 'https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.5/OpenFlow-0.1.5.dmg',
      fileName: 'OpenFlow-0.1.5.dmg',
    });

    const mac = buildDesktopDownloadLinks({ currentVersion: '0.1.5', platform: 'mac' });
    expect(mac.primary?.platform).toBe('mac');
    expect(mac.primary?.url).toBe('https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.5/OpenFlow-0.1.5.dmg');
    expect(mac.secondary?.platform).toBe('windows');
    expect(mac.secondary?.url).toBe('https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.5/OpenFlow-Setup-0.1.5.exe');
  });

  it('shows no download button on Linux', () => {
    const linux = buildDesktopDownloadLinks({ currentVersion: 'v0.1.5', platform: 'linux' });
    expect(linux.runningVersion).toBe('v0.1.5');
    expect(linux.primary).toBeNull();
    expect(linux.secondary).toBeNull();
  });

  it('falls back to the latest release page when the running version has no release', () => {
    expect(resolveReleaseVersion(null)).toBeNull();
    expect(resolveReleaseVersion('0.1.0')).toBeNull();
    expect(resolveReleaseVersion('0.1.5-rc1')).toBeNull();
    expect(resolveReleaseVersion('v0.1.6', 'v0.1.5')).toBeNull();
    expect(resolveReleaseVersion('v0.1.5', 'v0.1.5')).toBe('0.1.5');
    expect(resolveReleaseVersion('v0.1.4', 'v0.1.5')).toBe('0.1.4');

    const fallback = buildDesktopDownloadLinks({ currentVersion: 'v0.1.6', latestVersion: 'v0.1.5', platform: 'windows' });
    expect(fallback.usingLatestFallback).toBe(true);
    expect(fallback.runningVersion).toBe('v0.1.6');
    expect(fallback.primary?.url).toBe(RELEASES_LATEST_URL);
    expect(fallback.primary?.fileName).toBeNull();
    expect(fallback.secondary?.url).toBe(RELEASES_LATEST_URL);

    const unknown = buildDesktopDownloadLinks({ currentVersion: null, platform: 'mac' });
    expect(unknown.usingLatestFallback).toBe(true);
    expect(unknown.runningVersion).toBeNull();
    expect(unknown.primary?.url).toBe(RELEASES_LATEST_URL);
  });
});
