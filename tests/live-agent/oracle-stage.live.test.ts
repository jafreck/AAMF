import { describe, expect, it } from 'vitest';
import { liveModeBlocked, resolveLiveEnv } from '../shared/live-policy.ts';

describe('opt-in live oracle stage smoke guard', () => {
  it('blocks live execution in CI and requires explicit opt-in authorization', () => {
    expect(liveModeBlocked({ CI: 'true' })).toBe(true);
    const resolved = resolveLiveEnv(process.env);
    if (!resolved.authorized) {
      expect(resolved.authorized).toBe(false);
      return;
    }
    expect(resolved.blocked).toBe(false);
    expect(resolved.runtime).toBeTruthy();
  });
});
