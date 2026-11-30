import { describe, expect, it } from 'vitest';
import { alignedOwnUrl, alignOwnUrlInEnv } from '@/lib/own-url';

describe('agents reach the app they belong to on any port (F17)', () => {
  it('points the default localhost:3000 address at the port the app listens on', () => {
    expect(alignedOwnUrl('http://localhost:3000', '3937')).toBe('http://localhost:3937');
    expect(alignedOwnUrl('http://127.0.0.1:3000/', '4100')).toBe('http://127.0.0.1:4100');
  });
  it('leaves a matching address alone', () => {
    expect(alignedOwnUrl('http://localhost:3000', '3000')).toBeUndefined();
  });
  it('never rewrites a server web address', () => {
    expect(alignedOwnUrl('https://rapid-robin.my.openflow-ai.com', '8080')).toBeUndefined();
    expect(alignedOwnUrl('http://192.168.1.20:3000', '3937')).toBeUndefined();
  });
  it('fills in a missing address and ignores a missing port', () => {
    expect(alignedOwnUrl(undefined, '3937')).toBe('http://localhost:3937');
    expect(alignedOwnUrl('http://localhost:3000', undefined)).toBeUndefined();
  });
  it('corrects the environment the agents inherit', () => {
    const env = { DEVFLOW_URL: 'http://localhost:3000', PORT: '3937' } as NodeJS.ProcessEnv;
    expect(alignOwnUrlInEnv(env)).toBe('http://localhost:3937');
    expect(env.DEVFLOW_URL).toBe('http://localhost:3937');
  });
});
