import { describe, expect, it } from 'vitest';
import {
  buildDesktopDownloadLinks,
  detectDesktopPlatform,
  RELEASES_LATEST_URL,
  resolveReleaseVersion,
  WINDOWS_SMALL_FILENAME,
  WINDOWS_SMALL_LATEST_URL,
} from '@/lib/desktop-download';

describe('desktop app download link builder (S3O-FQXME-0002, S3O-E5N5E-0028)', () => {
  it('detects Windows, Mac, Linux, and other user agents', () => {
    expect(detectDesktopPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')).toBe('windows');
    expect(detectDesktopPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36')).toBe('mac');
    expect(detectDesktopPlatform('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36')).toBe('linux');
    expect(detectDesktopPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36')).toBe('other');
    expect(detectDesktopPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('other');
    expect(detectDesktopPlatform('')).toBe('other');
  });

  it('links Windows to the versionless small installer and Mac to the matching release dmg', () => {
    const win = buildDesktopDownloadLinks({ currentVersion: 'v0.1.6', platform: 'windows' });
    expect(win.runningVersion).toBe('v0.1.6');
    expect(win.usingLatestFallback).toBe(false);
    expect(win.windowsUrl).toBe('https://github.com/Liam-labs/openflow-ai/releases/latest/download/OpenFlow-Window-Setup.exe');
    expect(win.primary).toEqual({
      platform: 'windows',
      label: 'Download for Windows',
      url: WINDOWS_SMALL_LATEST_URL,
      fileName: WINDOWS_SMALL_FILENAME,
    });
    expect(win.secondary).toEqual({
      platform: 'mac',
      label: 'Download for Mac (Apple Silicon)',
      url: 'https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.6/OpenFlow-0.1.6.dmg',
      fileName: 'OpenFlow-0.1.6.dmg',
    });

    const mac = buildDesktopDownloadLinks({ currentVersion: '0.1.6', platform: 'mac' });
    expect(mac.primary?.platform).toBe('mac');
    expect(mac.primary?.url).toBe('https://github.com/Liam-labs/openflow-ai/releases/download/v0.1.6/OpenFlow-0.1.6.dmg');
    expect(mac.secondary?.platform).toBe('windows');
    expect(mac.secondary?.url).toBe(WINDOWS_SMALL_LATEST_URL);
    expect(mac.secondary?.fileName).toBe(WINDOWS_SMALL_FILENAME);
  });

  it('shows no download button on Linux', () => {
    const linux = buildDesktopDownloadLinks({ currentVersion: 'v0.1.6', platform: 'linux' });
    expect(linux.runningVersion).toBe('v0.1.6');
    expect(linux.primary).toBeNull();
    expect(linux.secondary).toBeNull();
  });

  it('keeps the direct small Windows download on unversioned or DevFlow builds while Mac falls back to latest release page', () => {
    expect(resolveReleaseVersion(null)).toBeNull();
    expect(resolveReleaseVersion('0.1.0')).toBeNull();
    expect(resolveReleaseVersion('0.1.5-rc1')).toBeNull();
    expect(resolveReleaseVersion('v0.1.7', 'v0.1.6')).toBeNull();
    expect(resolveReleaseVersion('v0.1.6', 'v0.1.6')).toBe('0.1.6');
    expect(resolveReleaseVersion('v0.1.5', 'v0.1.6')).toBe('0.1.5');

    const devflowWin = buildDesktopDownloadLinks({ currentVersion: 'v0.1.0', latestVersion: 'v0.1.6', platform: 'windows' });
    expect(devflowWin.usingLatestFallback).toBe(true);
    expect(devflowWin.runningVersion).toBe('v0.1.0');
    expect(devflowWin.primary).toEqual({
      platform: 'windows',
      label: 'Download for Windows',
      url: WINDOWS_SMALL_LATEST_URL,
      fileName: WINDOWS_SMALL_FILENAME,
    });
    expect(devflowWin.secondary?.url).toBe(RELEASES_LATEST_URL);
    expect(devflowWin.secondary?.fileName).toBeNull();

    const unknownMac = buildDesktopDownloadLinks({ currentVersion: null, platform: 'mac' });
    expect(unknownMac.usingLatestFallback).toBe(true);
    expect(unknownMac.runningVersion).toBeNull();
    expect(unknownMac.primary?.url).toBe(RELEASES_LATEST_URL);
    expect(unknownMac.primary?.fileName).toBeNull();
    expect(unknownMac.secondary?.url).toBe(WINDOWS_SMALL_LATEST_URL);
    expect(unknownMac.secondary?.fileName).toBe(WINDOWS_SMALL_FILENAME);
  });
});
