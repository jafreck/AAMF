import { describe, expect, it } from 'vitest';
import { resolveAgentModel } from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import { DEFAULT_MODEL_TIERS } from '../../src/spec/schema.js';

function makeSpec(agentsOverrides: Record<string, unknown> = {}) {
  return parseMigrationSpec({
    projectName: 'router-test',
    source: { path: './src', language: 'c' },
    target: { outputPath: './out', language: 'rust' },
    agents: agentsOverrides,
  });
}

describe('resolveAgentModel (single-pass v2 model router)', () => {
  it('routes every role to its default tier profile when no overrides are configured', () => {
    const spec = makeSpec();

    expect(resolveAgentModel(spec, 'architect')).toEqual({
      tier: 'frontier',
      model: DEFAULT_MODEL_TIERS.frontier.model,
      effort: DEFAULT_MODEL_TIERS.frontier.effort,
    });
    expect(resolveAgentModel(spec, 'implementer').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'auditor').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'resolver').tier).toBe('frontier');
    expect(resolveAgentModel(spec, 'e2e-tester').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'doc-writer')).toEqual({
      tier: 'fast',
      model: DEFAULT_MODEL_TIERS.fast.model,
      effort: DEFAULT_MODEL_TIERS.fast.effort,
    });
  });

  it('routes implementer across fast / balanced / frontier by task difficulty', () => {
    const spec = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high', context: 'long_context' },
      },
    });

    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'low' })).toEqual({
      tier: 'fast',
      model: 'fast-model',
      effort: 'low',
    });
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'medium' })).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'medium',
    });
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'high' })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'high',
      context: 'long_context',
    });

    // Non-implementer roles ignore task difficulty
    expect(resolveAgentModel(spec, 'auditor', { difficulty: 'high' })).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'medium',
    });
  });

  it('applies per-role overrides with higher priority than difficulty routing and role defaults', () => {
    const spec = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      byRole: {
        implementer: { model: 'custom-impl', effort: 'xhigh' },
        'doc-writer': { tier: 'balanced', context: 'default' },
      },
    });

    // Overrides implementer even when difficulty is 'low'
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'low' })).toEqual({
      tier: 'fast',
      model: 'custom-impl',
      effort: 'xhigh',
    });

    // Switching tier in byRole pulls that tier's model & effort
    expect(resolveAgentModel(spec, 'doc-writer')).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'medium',
      context: 'default',
    });
  });

  it('triggers retryEscalation only when attempt >= onAttempt and overrides byRole', () => {
    const spec = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      byRole: {
        implementer: { model: 'role-impl-model', effort: 'medium' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'frontier',
        effort: 'max',
      },
    });

    // Attempt 1 does not escalate
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'low', attempt: 1 })).toEqual({
      tier: 'fast',
      model: 'role-impl-model',
      effort: 'medium',
    });

    // Attempt 2 escalates and overrides byRole
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'low', attempt: 2 })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // Attempt 3 also escalates for authoring/fixing roles
    expect(resolveAgentModel(spec, 'resolver', { attempt: 3 })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // Auditor is exempted from retryEscalation so bounded F_0 re-audits do not escalate effort
    expect(resolveAgentModel(spec, 'auditor', { attempt: 2 })).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'medium',
    });
    expect(resolveAgentModel(spec, 'auditor', { attempt: 3 })).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'medium',
    });
  });

  it('enforces strictly monotonic retryEscalation (never downgrading tier, effort, or frontier model)', () => {
    const spec = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'max' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'balanced',
        model: 'balanced-retry-model',
        effort: 'xhigh',
      },
    });

    // Frontier task with effort 'max' MUST NOT downgrade tier, model, or effort ('max' > 'xhigh')
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 2 })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // Fast task upgrades tier to balanced and effort to xhigh
    expect(resolveAgentModel(spec, 'implementer', { difficulty: 'low', attempt: 2 })).toEqual({
      tier: 'balanced',
      model: 'balanced-retry-model',
      effort: 'xhigh',
    });

    // Explicit model without tier does not overwrite an already-frontier model
    const specModelOnly = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      retryEscalation: {
        onAttempt: 2,
        model: 'alt-model',
        effort: 'max',
      },
    });
    expect(resolveAgentModel(specModelOnly, 'architect', { attempt: 2 })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });
    expect(resolveAgentModel(specModelOnly, 'implementer', { difficulty: 'medium', attempt: 2 })).toEqual({
      tier: 'balanced',
      model: 'alt-model',
      effort: 'max',
    });

    // Explicit tier='frontier' + model + context overrides frontier model when tier matches frontier
    const specFrontierUpgrade = makeSpec({
      tiers: {
        fast: { model: 'fast-model' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high', context: 'long_context' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'frontier',
        model: 'frontier-v2',
        effort: 'max',
        context: 'default',
      },
    });
    expect(resolveAgentModel(specFrontierUpgrade, 'architect', { attempt: 2 })).toEqual({
      tier: 'frontier',
      model: 'frontier-v2',
      effort: 'max',
      context: 'default',
    });
    // Undefined current effort upgrades to escalation effort when tier upgrades
    expect(resolveAgentModel(specFrontierUpgrade, 'doc-writer', { attempt: 2 })).toEqual({
      tier: 'frontier',
      model: 'frontier-v2',
      effort: 'max',
      context: 'default',
    });
  });

  it('prioritizes configured attempt-2 escalation over localized fixes and preserves the fallback when escalation is not active', () => {
    const spec = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium', context: 'default' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'frontier',
        effort: 'max',
      },
    });

    // Attempt 1 (greenfield): frontier
    expect(
      resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 1, retryKind: 'localized-fix' }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'high',
    });

    // An active configured escalation overrides the localized optimization.
    expect(
      resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 2, retryKind: 'localized-fix' }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // Attempt 2 with retryKind='full' or omitted: stays on frontier with monotonic escalation
    expect(
      resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 2, retryKind: 'full' }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });
    expect(
      resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 2 }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // Attempt 3+: always escalates back up to frontier even if retryKind='localized-fix'
    expect(
      resolveAgentModel(spec, 'implementer', { difficulty: 'high', attempt: 3, retryKind: 'localized-fix' }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });

    // A future escalation does not leak effort or model into attempt 2.
    const specNoEscEffort = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      retryEscalation: {
        onAttempt: 3,
        tier: 'frontier',
        model: 'future-model',
        effort: 'max',
      },
    });
    expect(
      resolveAgentModel(specNoEscEffort, 'implementer', {
        difficulty: 'high',
        attempt: 2,
        retryKind: 'localized-fix',
      }),
    ).toEqual({
      tier: 'balanced',
      model: 'balanced-model',
      effort: 'xhigh',
    });
    expect(resolveAgentModel(specNoEscEffort, 'implementer', {
      difficulty: 'high', attempt: 3, retryKind: 'localized-fix',
    })).toEqual({ tier: 'frontier', model: 'future-model', effort: 'max' });

    const specNoEscalation = makeSpec({ tiers: {
      balanced: { model: 'balanced-model', effort: 'medium', context: 'default' },
      frontier: { model: 'frontier-model', effort: 'high' },
    } });
    expect(resolveAgentModel(specNoEscalation, 'implementer', {
      difficulty: 'high', attempt: 2, retryKind: 'localized-fix',
    })).toEqual({ tier: 'balanced', model: 'balanced-model', effort: 'xhigh', context: 'default' });

    const claude = makeSpec({ runtime: 'claude-code', tiers: {
      balanced: { model: 'balanced-model', effort: 'medium' },
      frontier: { model: 'frontier-model', effort: 'high' },
    } });
    expect(resolveAgentModel(claude, 'implementer', {
      difficulty: 'high', attempt: 2, retryKind: 'localized-fix',
    })).toEqual({ tier: 'balanced', model: 'balanced-model', effort: 'max' });
    expect(resolveAgentModel(claude, 'implementer', {
      difficulty: 'high', attempt: 2, retryKind: 'full',
    })).toEqual({ tier: 'frontier', model: 'frontier-model', effort: 'high' });
    expect(resolveAgentModel(makeSpec({ runtime: 'claude-code', byRole: { implementer: { effort: 'xhigh' } } }),
      'implementer', { difficulty: 'low' }).effort).toBe('max');

    // Explicit byRole.implementer.model pin is respected and NOT downgraded to balanced
    const specPinned = makeSpec({
      tiers: {
        fast: { model: 'fast-model', effort: 'low' },
        balanced: { model: 'balanced-model', effort: 'medium' },
        frontier: { model: 'frontier-model', effort: 'high' },
      },
      byRole: {
        implementer: { model: 'pinned-frontier-model' },
      },
      retryEscalation: {
        onAttempt: 2,
        tier: 'frontier',
        effort: 'max',
      },
    });
    expect(
      resolveAgentModel(specPinned, 'implementer', {
        difficulty: 'high',
        attempt: 2,
        retryKind: 'localized-fix',
      }),
    ).toEqual({
      tier: 'frontier',
      model: 'pinned-frontier-model',
      effort: 'max',
    });

    // Non-implementer roles are unaffected by retryKind='localized-fix'
    expect(
      resolveAgentModel(spec, 'architect', { attempt: 2, retryKind: 'localized-fix' }),
    ).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });
  });
});
