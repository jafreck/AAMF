import { describe, expect, it } from 'vitest';
import {
  LiveBudgetExceededError,
  liveMatches,
  liveModeBlocked,
  PRIMARY_LIVE_RUNTIME,
  resolveLiveEnv,
  resolveLiveRuntime,
} from '../shared/live-policy.ts';

describe('live-agent policy and runtime selection', () => {
  it('blocks live execution in CI and defaults local runtime to antigravity', () => {
    expect(PRIMARY_LIVE_RUNTIME).toBe('antigravity');
    expect(liveModeBlocked({ CI: 'true' })).toBe(true);
    expect(liveModeBlocked({})).toBe(false);
    expect(resolveLiveRuntime(undefined)).toBe('antigravity');
    expect(resolveLiveRuntime('claude-code')).toBe('claude-code');
    expect(resolveLiveRuntime('copilot')).toBe('copilot');
    expect(resolveLiveRuntime('deepseek')).toBe('deepseek');
    expect(() => resolveLiveRuntime('unknown')).toThrow();
  });

  it('resolves environment overrides and requires explicit non-CI authorization', () => {
    expect(resolveLiveEnv({ CI: 'true', AAMF_LIVE_AUTHORIZE: '1' })).toEqual({
      blocked: true,
      authorized: false,
      runtime: 'antigravity',
      model: undefined,
      cliCommand: undefined,
    });

    expect(resolveLiveEnv({
      AAMF_LIVE_AUTHORIZE: '1',
      AAMF_LIVE_RUNTIME: 'claude-code',
      AAMF_LIVE_MODEL: 'sonnet',
      AAMF_LIVE_CLI: '/custom/claude',
    })).toEqual({
      blocked: false,
      authorized: true,
      runtime: 'claude-code',
      model: 'sonnet',
      cliCommand: '/custom/claude',
    });

    expect(resolveLiveEnv({}).authorized).toBe(false);
    expect(new LiveBudgetExceededError(3).maxCalls).toBe(3);
  });

  it('matches live selectors by role, job, unit, and path scope', () => {
    const assignment = {
      role: 'worker' as const,
      job: 'task' as const,
      unit: { id: 'math', root: 'src/math', contract: 'Exports add', dependsOn: [] },
      scope: ['src/math/math.js'],
    };
    expect(liveMatches(undefined, assignment)).toBe(true);
    expect(liveMatches({ role: 'worker', job: 'task', unitId: 'math', scope: 'src/math' }, assignment)).toBe(true);
    expect(liveMatches({ role: 'reviewer' }, assignment)).toBe(false);
    expect(liveMatches({ unitId: 'app' }, assignment)).toBe(false);
    expect(liveMatches({ scope: 'src/other' }, assignment)).toBe(false);
  });
});
