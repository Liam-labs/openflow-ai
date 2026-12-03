import { describe, it, expect } from 'vitest';
import { compactCommandFor, harnessCanCompact } from '@/lib/harness-compact';

describe('compactCommandFor', () => {
  it('uses /compact for Claude (the default harness), Codex, and Antigravity', () => {
    expect(compactCommandFor(undefined)).toBe('/compact');
    expect(compactCommandFor(null)).toBe('/compact');
    expect(compactCommandFor('claude')).toBe('/compact');
    expect(compactCommandFor('codex')).toBe('/compact');
    expect(compactCommandFor('antigravity')).toBe('/compact');
    expect(harnessCanCompact('antigravity')).toBe(true);
  });
  it('has no compact command for the retired Gemini CLI (R27+)', () => {
    expect(compactCommandFor('gemini')).toBeNull();
  });
  it('has no command for harnesses without a confirmed one', () => {
    expect(compactCommandFor('grok')).toBeNull();
    expect(harnessCanCompact('grok')).toBe(false);
    expect(harnessCanCompact('claude')).toBe(true);
  });
});
