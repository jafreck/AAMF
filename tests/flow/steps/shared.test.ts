import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { loadConfig } from '../../../src/config/loader.js';
import { AGENT_NAMES } from '../../../src/agents/registry.js';
import {
  classifyError,
  MigrationError,
  assertPhaseSuccess,
  normalizeFailureSummary,
  isTransientModelFailure,
  getConfiguredRuntimeModel,
  getRuntimeTimeout,
  resolveAgentProfile,
  applyRetryEscalation,
  checkBudget,
  taskScopePayload,
  buildRemediationContext,
  storeParityResult,
  checkParityResult,
  hasNonMinorParityIssues,
  getParityIssueSummary,
  resolverReducedScope,
  buildInvocation,
  AVG_TOKENS_PER_TASK,
  RETRY_OVERHEAD_MULTIPLIER,
} from '../../../src/flow/steps/shared.js';
import type { MigrationFlowContext } from '../../../src/flow/context.js';
import type { MigrationTask } from '../../../src/agents/types.js';

// ─── Minimal mock context factory ────────────────────────────────────────────

function mockContext(overrides: Record<string, unknown> = {}): MigrationFlowContext {
  const defaults: Record<string, unknown> = {
    config: {
      projectName: 'test-project',
      source: { path: '/src', language: 'python' },
      target: {
        language: 'typescript',
        outputPath: '/out',
        framework: 'node',
        git: { autoInit: true, authorName: 'AAMF Migration Bot', authorEmail: 'aamf@local.invalid' },
      },
      agent: { runtime: 'copilot', model: 'claude-sonnet-5.5', timeout: 300_000 },
      kb: { reuse: false, execution: {} },
      execution: {},
      pipeline: {
        migration: {
          epochs: { levelsPerSync: 2, testEveryNEpochs: 2, maxConvergenceIterations: 3 },
        },
      },
    },
    logger: {
      info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
      event: () => {}, setPhase: () => {},
    },
    tokenTracker: {
      getTotal: () => overrides.tokenTotal ?? 0,
      checkThreshold: (budget: number) => {
        const total = (overrides.tokenTotal ?? 0) as number;
        if (total > budget) return 'exceeded';
        if (total > budget * 0.8) return 'warning';
        return 'ok';
      },
      record: () => {},
      toCheckpointData: () => ({}),
    },
    costEstimator: {
      projectCost: (_model: string, _tokens: number) => ({ total: 0.01 }),
    },
    parityResults: new Map(),
    checkpoint: { getState: () => ({}), save: async () => {} },
    paths: { root: '/tmp/test', kbDbFile: '/tmp/test/kb.db' },
    kbServer: undefined,
    launcher: { getResolvedPath: () => undefined },
    gitLimiter: async (fn: () => unknown) => fn(),
  };

  for (const key of ['target', 'agent', 'kb', 'execution', 'pipeline'] as const) {
    if (overrides[key]) {
      const cfg = defaults.config as Record<string, Record<string, unknown>>;
      cfg[key] = { ...cfg[key], ...(overrides[key] as Record<string, unknown>) };
      delete overrides[key];
    }
  }

  return { ...defaults, ...overrides } as unknown as MigrationFlowContext;
}

function mockTask(overrides: Partial<MigrationTask> = {}): MigrationTask {
  return {
    id: 'task-001',
    name: 'Auth Module',
    sourceFiles: ['src/auth.py'],
    targetFiles: ['src/auth.ts'],
    knowledgeBaseRef: 'kb/auth.md',
    dependencies: [],
    complexity: 'moderate',
    description: 'Migrate auth',
    acceptanceCriteria: ['works'],
    parityChecks: ['matches'],
    lineRange: { start: 1, end: 200 },
    ...overrides,
  };
}

describe('CoreCLR fixture invocation policy', () => {
  it('uses Gemini 4 Neon for every scenario and preserves per-agent effort pins', async () => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', 'coreclr-cpp-project', 'migration.config.json',
    ));
    const ctx = mockContext({ config });

    for (const agent of AGENT_NAMES) {
      expect(resolveAgentProfile(ctx, agent).model).toBe('gemini-4-neon');
    }

    for (const agent of [
      'knowledge-builder', 'migration-planner', 'adjudicator', 'interface-contract-designer',
      'parity-verifier', 'parity-failure-resolver', 'final-parity-checker', 'e2e-test-crafter',
      'idiomatic-reviewer', 'idiomatic-planner',
    ] as const) {
      expect(resolveAgentProfile(ctx, agent).effort).toBe('max');
    }
    for (const agent of ['code-migrator', 'test-writer', 'idiomatic-refactorer'] as const) {
      expect(resolveAgentProfile(ctx, agent).effort).toBe('medium');
    }
    expect(resolveAgentProfile(ctx, 'documentation-writer').effort).toBe('low');
  });
});

describe('SQLite-to-Rust fixture invocation policy', () => {
  it('routes planning steps to frontier gpt-6.2-astra at max effort and escalates retries to xhigh with 1M context', async () => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', 'sqlite-rust-project', 'migration.config.json',
    ));
    const ctx = mockContext({ config });

    for (const agent of [
      'knowledge-builder', 'migration-planner', 'adjudicator',
      'interface-contract-designer', 'idiomatic-planner',
    ] as const) {
      const profile = resolveAgentProfile(ctx, agent);
      expect(profile.model).toBe('gpt-6.2-astra');
      expect(profile.effort).toBe('max');
      expect(profile.context).toBe('long_context');
    }

    expect(resolveAgentProfile(ctx, 'code-migrator')).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'high',
      context: 'long_context',
      escalated: false,
    });
    expect(resolveAgentProfile(ctx, 'code-migrator', { retryAttempt: 2 })).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'xhigh',
      context: 'long_context',
      escalated: true,
    });
    expect(resolveAgentProfile(ctx, 'parity-failure-resolver').effort).toBe('xhigh');
    expect(resolveAgentProfile(ctx, 'final-parity-checker').effort).toBe('max');
  });
});

// ─── Constants ───────────────────────────────────────────────────────────────

describe('Constants', () => {
  it('should export AVG_TOKENS_PER_TASK as 100_000', () => {
    expect(AVG_TOKENS_PER_TASK).toBe(100_000);
  });

  it('should export RETRY_OVERHEAD_MULTIPLIER as 1.25', () => {
    expect(RETRY_OVERHEAD_MULTIPLIER).toBe(1.25);
  });
});

// ─── classifyError ───────────────────────────────────────────────────────────

describe('classifyError', () => {
  it('should return undefined for normal errors', () => {
    expect(classifyError('TypeError: undefined is not a function')).toBeUndefined();
  });

  it.each([
    ['blocking waiting for file lock on artifact', 'file-lock'],
    ['could not acquire lock on file', 'file-lock'],
    ['process killed by signal: killed', 'process-killed'],
    ['out of memory', 'oom'],
    ['Cannot allocate memory', 'oom'],
    ['no space left on device', 'disk-full'],
    ['ENOSPC', 'disk-full'],
    ['read-only file system', 'fs-readonly'],
    ['connection refused', 'network'],
    ['DNS resolution failed', 'network'],
    ['HTTP/2 GOAWAY', 'network'],
    ['503 service unavailable', 'network'],
    ['timed out', 'timeout'],
    ['deadline exceeded', 'timeout'],
    ['permission denied', 'permission'],
    ['EACCES', 'permission'],
  ])('should classify "%s" as %s', (input, expected) => {
    expect(classifyError(input)).toBe(expected);
  });
});

// ─── assertPhaseSuccess ──────────────────────────────────────────────────────

describe('assertPhaseSuccess', () => {
  it('should not throw for successful result', () => {
    expect(() => assertPhaseSuccess({ phase: 0, name: 'KB Indexing', success: true, duration: 100 })).not.toThrow();
  });

  it('should throw MigrationError for failed result', () => {
    const result = { phase: 2, name: 'KB Construction', success: false, duration: 100, error: 'build failed' };
    expect(() => assertPhaseSuccess(result)).toThrow(MigrationError);
  });
});

// ─── MigrationError ──────────────────────────────────────────────────────────

describe('MigrationError', () => {
  it('should construct with phase, name, and result', () => {
    const result = { phase: 2, name: 'KB Construction', success: false, duration: 100, error: 'something' };
    const err = new MigrationError(2, 'KB Construction', result);
    expect(err.phaseId).toBe(2);
    expect(err.phaseName).toBe('KB Construction');
    expect(err.result).toBe(result);
    expect(err.message).toContain('Phase 2');
    expect(err.message).toContain('something');
    expect(err.name).toBe('MigrationError');
  });
});

// ─── normalizeFailureSummary ─────────────────────────────────────────────────

describe('normalizeFailureSummary', () => {
  it('should collapse whitespace and trim', () => {
    expect(normalizeFailureSummary('  error  in\n  line  42  ')).toBe('error in line 42');
  });

  it('should truncate to 240 characters', () => {
    const long = 'a'.repeat(300);
    expect(normalizeFailureSummary(long).length).toBe(240);
  });
});

// ─── isTransientModelFailure ─────────────────────────────────────────────────

describe('isTransientModelFailure', () => {
  it.each([
    '503 Service Unavailable',
    '502 Bad Gateway',
    '504 Gateway Timeout',
    '429 Too Many Requests',
    "Sorry, you've hit a rate limit",
    'rate_limit',
    'HTTP/2 GOAWAY received',
    'read ECONNRESET',
    'connect ETIMEDOUT',
    'connection_error',
    'Failed to get response from the AI model',
    'service unavailable',
  ])('should detect "%s" as transient', (input) => {
    expect(isTransientModelFailure(input)).toBe(true);
  });

  it('should detect structured rate-limit and transport failureKind on AgentResult', () => {
    expect(isTransientModelFailure('Exit code: 1', {
      agent: 'code-migrator',
      workItemId: 'task-1',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 10,
      stdout: '',
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      extensions: { failureKind: 'rate-limit' },
    })).toBe(true);
    expect(isTransientModelFailure('Exit code: 1', {
      agent: 'code-migrator',
      workItemId: 'task-1',
      exitCode: 1,
      success: false,
      timedOut: false,
      duration: 10,
      stdout: '',
      stderr: '',
      tokenUsage: null,
      outputPath: '',
      outputExists: false,
      extensions: { failureKind: 'transport' },
    })).toBe(true);
  });

  it('should return false for non-transient errors', () => {
    expect(isTransientModelFailure('TypeError: something')).toBe(false);
    expect(isTransientModelFailure('invalid JSON')).toBe(false);
  });
});

// ─── Context helper functions ────────────────────────────────────────────────

describe('getConfiguredRuntimeModel', () => {
  it('should return config model', () => {
    const ctx = mockContext();
    expect(getConfiguredRuntimeModel(ctx)).toBe('claude-sonnet-5.5');
  });

  it('should label an unconfigured backend model as cli-default', () => {
    const ctx = mockContext({ agent: { runtime: 'copilot', model: undefined, timeout: 300_000 } });
    expect(getConfiguredRuntimeModel(ctx)).toBe('cli-default');
  });
});

describe('getRuntimeTimeout', () => {
  it('should return the configured timeout', () => {
    const ctx = mockContext();
    expect(getRuntimeTimeout(ctx)).toBe(300_000);
  });
});

// ─── Unified Agent Profile Resolution & Retry Escalation ─────────────────────

describe('resolveAgentProfile & applyRetryEscalation', () => {
  it('resolves global baseline, byAgent override, and retryEscalation in one pass', () => {
    const ctx = mockContext({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        model: 'gpt-6.2-sol',
        effort: 'medium',
        context: 'long_context',
        byAgent: {
          'test-writer': { model: 'gpt-6-luna', effort: 'low', context: null },
          'parity-verifier': { effort: 'high' },
        },
        retryEscalation: {
          model: 'claude-opus-5.5',
          effort: 'xhigh',
          onAttempt: 2,
        },
      },
    });

    expect(resolveAgentProfile(ctx, 'code-migrator')).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'medium',
      context: 'long_context',
      escalated: false,
    });
    expect(resolveAgentProfile(ctx, 'test-writer')).toEqual({
      model: 'gpt-6-luna',
      effort: 'low',
      context: null,
      escalated: false,
    });
    expect(resolveAgentProfile(ctx, 'parity-verifier')).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'high',
      context: 'long_context',
      escalated: false,
    });
    // Retry attempt 2 triggers retryEscalation while preserving byAgent context: null
    expect(resolveAgentProfile(ctx, 'test-writer', { retryAttempt: 2 })).toEqual({
      model: 'claude-opus-5.5',
      effort: 'xhigh',
      context: null,
      escalated: true,
    });
  });

  it('applyRetryEscalation mutates invocation overrides only once retryAttempt >= onAttempt', () => {
    const ctx = mockContext({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        model: 'gpt-6.2-sol',
        effort: 'medium',
        byAgent: { 'code-migrator': { model: 'gpt-6-luna', effort: 'low' } },
        retryEscalation: { model: 'gpt-6.2-sol', effort: 'max', context: 'long_context', onAttempt: 3 },
      },
    });
    const inv = buildInvocation(ctx, 'code-migrator', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 4, 'task-001');
    expect(inv.modelOverride).toBe('gpt-6-luna');
    expect(inv.effortOverride).toBe('low');

    expect(applyRetryEscalation(ctx, inv, 2)).toBe(false);
    expect(inv.modelOverride).toBe('gpt-6-luna');

    expect(applyRetryEscalation(ctx, inv, 3)).toBe(true);
    // Escalation back to global model clears modelOverride rather than leaving byAgent model
    expect(inv.modelOverride).toBeUndefined();
    expect(inv.effortOverride).toBe('max');
    expect(inv.contextOverride).toBe('long_context');
  });
});

// ─── checkBudget ─────────────────────────────────────────────────────────────

describe('checkBudget', () => {
  it('should return true when no budget configured', () => {
    const ctx = mockContext();
    expect(checkBudget(ctx)).toBe(true);
  });

  it('should return true when under budget', () => {
    const ctx = mockContext({ execution: { tokenBudget: 1_000_000 }, tokenTotal: 100_000 });
    expect(checkBudget(ctx)).toBe(true);
  });

  it('should return false when budget is exceeded', () => {
    const ctx = mockContext({ execution: { tokenBudget: 100_000 }, tokenTotal: 200_000 });
    expect(checkBudget(ctx)).toBe(false);
  });
});

// ─── taskScopePayload ────────────────────────────────────────────────────────

describe('taskScopePayload', () => {
  it('should produce expected payload with taskScope wrapper', () => {
    const task = mockTask();
    const payload = taskScopePayload(task);
    expect(payload).toHaveProperty('taskScope');
    const scope = (payload as any).taskScope;
    expect(scope).toHaveProperty('description', 'Migrate auth');
    expect(scope).toHaveProperty('acceptanceCriteria');
    expect(scope).toHaveProperty('parityChecks');
    expect(scope).toHaveProperty('lineRange');
  });
});

// ─── buildRemediationContext ─────────────────────────────────────────────────

describe('buildRemediationContext', () => {
  it('should build from failure input', () => {
    const ctx = buildRemediationContext({
      failureKind: 'compile-error',
      failureSummary: 'Build failed on line 42',
      taskId: 'task-001',
      wave: 1,
      check: 'build',
      artifactPaths: ['/out/task-001.ts', '/out/task-001.ts'],
      expectedSuccessCondition: 'builds without errors',
    });

    expect(ctx.failureKind).toBe('compile-error');
    expect(ctx.failureSummary).toBe('Build failed on line 42');
    expect(ctx.failureTarget.taskId).toBe('task-001');
    expect(ctx.failureTarget.wave).toBe(1);
    // Deduplicates artifact paths
    expect(ctx.artifactPaths).toEqual(['/out/task-001.ts']);
  });
});

// ─── Parity Helpers ──────────────────────────────────────────────────────────

describe('storeParityResult', () => {
  it('should store parity result in context map', async () => {
    const ctx = mockContext();
    const agentResult = {
      extensions: {
        outputParsed: true,
        structuredOutput: {
          agent: 'parity-verifier', status: 'completed',
          parity: 'partial',
          issues: [{ severity: 'major', description: 'divergence', details: 'test', sourceLocation: 'a.py:1', targetLocation: 'a.ts:1' }],
        },
      },
    };
    await storeParityResult(ctx, agentResult as any, 'task-001');
    expect(ctx.parityResults.get('task-001')).toBeDefined();
    expect(ctx.parityResults.get('task-001')!.parity).toBe('partial');
  });

  it('should not store when outputParsed is false', async () => {
    const ctx = mockContext();
    await storeParityResult(ctx, { extensions: { outputParsed: false } } as any, 'task-001');
    expect(ctx.parityResults.has('task-001')).toBe(false);
  });
});

describe('checkParityResult', () => {
  it('should return true for pass', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', { parity: 'pass', issues: [] });
    expect(checkParityResult(ctx, 'task-001')).toBe(true);
  });

  it('should return true for partial with only minor issues', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', {
      parity: 'partial',
      issues: [{ severity: 'minor', description: 'style', details: 'nit', sourceLocation: 'a:1' }],
    } as any);
    expect(checkParityResult(ctx, 'task-001')).toBe(true);
  });

  it('should return false for fail', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', {
      parity: 'fail',
      issues: [{ severity: 'critical', description: 'missing', details: 'gone', sourceLocation: 'a:1' }],
    } as any);
    expect(checkParityResult(ctx, 'task-001')).toBe(false);
  });

  it('should return false when no result exists (fail-closed)', () => {
    const ctx = mockContext();
    expect(checkParityResult(ctx, 'nonexistent')).toBe(false);
  });
});

describe('hasNonMinorParityIssues', () => {
  it('should return true when critical issues exist', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', {
      parity: 'fail',
      issues: [{ severity: 'critical', description: 'missing', details: 'test', sourceLocation: 'a:1' }],
    } as any);
    expect(hasNonMinorParityIssues(ctx, 'task-001')).toBe(true);
  });

  it('should return false when only minor issues', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', {
      parity: 'partial',
      issues: [{ severity: 'minor', description: 'style', details: 'nit', sourceLocation: 'a:1' }],
    } as any);
    expect(hasNonMinorParityIssues(ctx, 'task-001')).toBe(false);
  });

  it('should return false for empty issues', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', { parity: 'pass', issues: [] });
    expect(hasNonMinorParityIssues(ctx, 'task-001')).toBe(false);
  });

  it('should return true when no result exists (fail-closed)', () => {
    const ctx = mockContext();
    expect(hasNonMinorParityIssues(ctx, 'nonexistent')).toBe(true);
  });
});

describe('getParityIssueSummary', () => {
  it('should return undefined when no result exists', () => {
    const ctx = mockContext();
    expect(getParityIssueSummary(ctx, 'nonexistent')).toBeUndefined();
  });

  it('should return summary string for issues', () => {
    const ctx = mockContext();
    ctx.parityResults.set('task-001', {
      parity: 'fail',
      issues: [
        { severity: 'critical', description: 'missing export', details: '', sourceLocation: 'a:1' },
        { severity: 'major', description: 'wrong logic', details: '', sourceLocation: 'a:2' },
      ],
    } as any);
    const summary = getParityIssueSummary(ctx, 'task-001');
    expect(summary).toBeDefined();
    expect(summary).toContain('critical');
  });
});

describe('resolverReducedScope', () => {
  it('should return true when scopeReduced is true', () => {
    const result = { extensions: { outputParsed: true, structuredOutput: { scopeReduced: true } } };
    expect(resolverReducedScope(result as any)).toBe(true);
  });

  it('should return false when scopeReduced is false', () => {
    const result = { extensions: { outputParsed: true, structuredOutput: { scopeReduced: false } } };
    expect(resolverReducedScope(result as any)).toBe(false);
  });

  it('should return false when outputParsed is false', () => {
    const result = { extensions: { outputParsed: false } };
    expect(resolverReducedScope(result as any)).toBe(false);
  });

  it('should return false when scopeReduced is absent', () => {
    const result = { extensions: { outputParsed: true, structuredOutput: { status: 'completed' } } };
    expect(resolverReducedScope(result as any)).toBe(false);
  });
});

// ─── buildInvocation ─────────────────────────────────────────────────────────

describe('buildInvocation', () => {
  it('should construct a basic invocation with agent and phase', () => {
    const ctx = mockContext();
    const inv = buildInvocation(ctx, 'knowledge-builder', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 2);
    expect(inv.agent).toBe('knowledge-builder');
    expect(inv.contextPath).toBe('/tmp/ctx.json');
    expect(inv.phase).toBe(2);
    expect(inv.timeout).toBe(300_000);
  });

  it('should include workItemId when provided', () => {
    const ctx = mockContext();
    const inv = buildInvocation(ctx, 'code-migrator', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 4, 'task-001');
    expect(inv.workItemId).toBe('task-001');
  });

  it('should not set mcpConfig when kbServer is undefined', () => {
    const ctx = mockContext();
    const inv = buildInvocation(ctx, 'knowledge-builder', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 2);
    expect(inv.extensions?.mcpConfig).toBeUndefined();
  });

  it('resolves model, effort, and context uniformly across global, byAgent, and retryEscalation', () => {
    const ctx = mockContext({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        model: 'gpt-6.2-sol',
        effort: 'medium',
        context: 'default_ctx',
        byAgent: {
          'test-writer': { model: 'gpt-6-luna', effort: 'minimal', context: null },
          'parity-failure-resolver': { model: 'gpt-6.2-astra', effort: 'xhigh', context: 'recovery_ctx' },
        },
        retryEscalation: {
          model: 'claude-opus-5.5',
          effort: 'max',
          context: 'long_context',
          onAttempt: 2,
        },
      },
    });
    const info = { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' };

    const defaultInv = buildInvocation(ctx, 'code-migrator', info, 4, 't-1');
    expect(defaultInv.modelOverride).toBeUndefined();
    expect(defaultInv.effortOverride).toBe('medium');
    expect(defaultInv.contextOverride).toBe('default_ctx');

    const twInv = buildInvocation(ctx, 'test-writer', info, 4, 't-1');
    expect(twInv.modelOverride).toBe('gpt-6-luna');
    expect(twInv.effortOverride).toBe('minimal');
    expect(twInv.contextOverride).toBeNull();

    const resolverInv = buildInvocation(ctx, 'parity-failure-resolver', info, 4, 't-1');
    expect(resolverInv.modelOverride).toBe('gpt-6.2-astra');
    expect(resolverInv.effortOverride).toBe('xhigh');
    expect(resolverInv.contextOverride).toBe('recovery_ctx');

    const escalatedInv = buildInvocation(ctx, 'code-migrator', info, 4, 't-1', { retryAttempt: 2 });
    expect(escalatedInv.modelOverride).toBe('claude-opus-5.5');
    expect(escalatedInv.effortOverride).toBe('max');
    expect(escalatedInv.contextOverride).toBe('long_context');
  });
});
