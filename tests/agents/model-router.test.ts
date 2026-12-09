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
    expect(resolveAgentModel(spec, 'contract-designer').tier).toBe('frontier');
    expect(resolveAgentModel(spec, 'implementer').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'auditor').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'resolver').tier).toBe('frontier');
    expect(resolveAgentModel(spec, 'e2e-tester').tier).toBe('balanced');
    expect(resolveAgentModel(spec, 'doc-writer')).toEqual({
      tier: 'fast',
      model: DEFAULT_MODEL_TIERS.fast.model,
      effort: DEFAULT_MODEL_TIERS.fast.effort,
    });
    expect(resolveAgentModel(spec, 'refactorer').tier).toBe('balanced');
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

    // Attempt 3 also escalates
    expect(resolveAgentModel(spec, 'auditor', { attempt: 3 })).toEqual({
      tier: 'frontier',
      model: 'frontier-model',
      effort: 'max',
    });
  });
});
