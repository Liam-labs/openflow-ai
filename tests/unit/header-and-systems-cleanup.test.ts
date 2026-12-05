import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SHOW_ANDROID_STUDIO, SHOW_PA_SYSTEM } from '@/lib/brand';
import { buildMachineMemory, type MemoryRaw } from '@/lib/system-memory';

const SAMPLE_MEMINFO = [
  'MemTotal:       16384000 kB',
  'MemFree:         4096000 kB',
  'MemAvailable:    8192000 kB',
  'Buffers:          512000 kB',
  'Cached:          3584000 kB',
  'SwapTotal:       2048000 kB',
  'SwapFree:        2048000 kB',
].join('\n');

const sampleRaw = async (): Promise<MemoryRaw> => ({
  meminfo: SAMPLE_MEMINFO,
  pressure: {},
  wslconfig: null,
});

describe('Header and Systems fresh-install cleanup', () => {
  it('keeps no fixed SG-1 label in components/Header.tsx', () => {
    const headerSource = readFileSync(join(process.cwd(), 'components/Header.tsx'), 'utf-8');
    expect(headerSource).not.toMatch(/SG-1/);
  });

  it('hides PA system and Android Studio in OpenFlow brand config', () => {
    expect(SHOW_PA_SYSTEM).toBe(false);
    expect(SHOW_ANDROID_STUDIO).toBe(false);
  });

  it('omits Desktop PC (WSL) memory when no desktop helper is configured', async () => {
    const report = await buildMachineMemory(sampleRaw, sampleRaw, () => new Date('2026-12-05T19:00:00Z'), false);
    expect(report.machines).toHaveLength(1);
    expect(report.machines[0].id).toBe('server');
    expect(report.machines[0].label).toBe('Server');
    expect(report.machines[0].reachable).toBe(true);
  });

  it('includes both server and desktop memory when a desktop helper is configured', async () => {
    const report = await buildMachineMemory(sampleRaw, sampleRaw, () => new Date('2026-12-05T19:00:00Z'), true);
    expect(report.machines).toHaveLength(2);
    expect(report.machines.map((m) => m.id)).toEqual(['server', 'desktop']);
  });
});
