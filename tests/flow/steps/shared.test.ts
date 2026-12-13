import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { loadConfig } from '../../../src/config/loader.js';
import { AGENT_NAMES } from '../../../src/agents/registry.js';
import { selectEffortForInvocation } from '../../../src/flow/steps/model-routing.js';
import {
  classifyError,
  MigrationError,
  assertPhaseSuccess,
  normalizeFailureSummary,
  isTransientModelFailure,
  getConfiguredRuntimeModel,
  getRuntimeTimeout,
  getPhaseTimeout,
  getQualityGateMode,
  isGitAutomationEnabled,
  getFailureRecoveryModel,
  getDefaultRoutingModel,
  selectModelForInvocation,
  applyRoutingCaps,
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
  RoutingBudgetTracker,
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
        git: { enabled: false },
      },
      agent: { runtime: 'copilot', model: 'claude-sonnet-5.5', timeout: 300_000, routing: { enabled: false } },
      kb: { reuse: false, execution: {} },
      execution: {},
      pipeline: {
        migration: {
          mode: 'sync-epoch',
          qualityPolicy: 'strict',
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
    routingBudget: new RoutingBudgetTracker(),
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
  it('uses Gemini 4 Neon for every scenario and task complexity', async () => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', 'coreclr-cpp-project', 'migration.config.json',
    ));
    const ctx = mockContext({ config });

    for (const agent of AGENT_NAMES) {
      expect(selectModelForInvocation(ctx, undefined, agent).selectedModel).toBe('gemini-4-neon');
      for (const complexity of ['simple', 'moderate', 'complex'] as const) {
        const task = mockTask({
          complexity,
          lineRange: { start: 1, end: config.pipeline.maxLinesPerTask },
          dependencies: Array.from({ length: 10 }, (_, index) => `dependency-${index}`),
        });
        expect(selectModelForInvocation(ctx, task, agent).selectedModel).toBe('gemini-4-neon');
      }
    }
    expect(getFailureRecoveryModel(ctx)).toBe('gemini-4-neon');
  });

  it('keeps planning and boundary recovery at max effort without slowing routine implementation', async () => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', 'coreclr-cpp-project', 'migration.config.json',
    ));
    const ctx = mockContext({ config });
    const task = mockTask({
      complexity: 'complex',
      lineRange: { start: 1, end: config.pipeline.maxLinesPerTask },
    });

    for (const agent of [
      'knowledge-builder', 'migration-planner', 'adjudicator', 'interface-contract-designer',
      'parity-verifier', 'parity-failure-resolver', 'final-parity-checker', 'e2e-test-crafter',
      'idiomatic-reviewer', 'idiomatic-planner',
    ] as const) {
      expect(selectEffortForInvocation(ctx, task, agent)).toBe('max');
    }
    for (const agent of ['code-migrator', 'test-writer', 'idiomatic-refactorer'] as const) {
      expect(selectEffortForInvocation(ctx, task, agent)).toBe('medium');
      expect(selectEffortForInvocation(ctx, task, agent, { isFailureRecovery: true })).toBe('max');
    }
    expect(selectEffortForInvocation(ctx, task, 'documentation-writer')).toBe('low');
  });
});

describe('SQLite-to-Rust fixture invocation policy', () => {
  it('routes planning steps to frontier gpt-6.2-astra at max effort and scales gpt-6.2-sol reasoning across high/xhigh/max with 1M context', async () => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', 'sqlite-rust-project', 'migration.config.json',
    ));
    const ctx = mockContext({ config });

    // Every planning agent uses frontier gpt-6.2-astra at max effort + 1M context.
    for (const agent of [
      'knowledge-builder', 'migration-planner', 'adjudicator',
      'interface-contract-designer', 'idiomatic-planner',
    ] as const) {
      const decision = selectModelForInvocation(ctx, undefined, agent);
      expect(decision.selectedModel).toBe('gpt-6.2-astra');
      expect(selectEffortForInvocation(ctx, undefined, agent, decision.tier)).toBe('max');
      expect(ctx.config.agent.context).toBe('long_context');
    }

    // Execution scales reasoning with task difficulty on gpt-6.2-sol across high -> xhigh -> max.
    const smallTask = mockTask({
      complexity: 'simple',
      totalLines: 700,
      sourceFiles: ['src/bitvec.c'],
      targetFiles: ['crates/sqlite-util/src/bitvec.rs'],
      dependencies: ['task-0'],
    });
    const mediumTask = mockTask({
      complexity: 'complex',
      totalLines: 2_200,
      sourceFiles: ['src/pager.c', 'src/pager.h', 'src/pcache.c'],
      targetFiles: ['crates/sqlite-pager/src/pager.rs', 'crates/sqlite-pager/src/pcache.rs'],
      dependencies: ['t1', 't2', 't3', 't4'],
    });
    const hardTask = mockTask({
      complexity: 'complex',
      totalLines: 2_950,
      sourceFiles: ['src/vdbe.c', 'src/vdbeaux.c', 'src/vdbeapi.c', 'src/vdbemem.c', 'src/vdbesort.c'],
      targetFiles: ['crates/sqlite-vdbe/src/vdbe.rs', 'crates/sqlite-vdbe/src/vdbeaux.rs', 'crates/sqlite-vdbe/src/vdbeapi.rs', 'crates/sqlite-vdbe/src/vdbemem.rs', 'crates/sqlite-vdbe/src/vdbesort.rs'],
      dependencies: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'],
    });

    const dSmall = selectModelForInvocation(ctx, smallTask, 'code-migrator');
    const dMedium = selectModelForInvocation(ctx, mediumTask, 'code-migrator');
    const dHard = selectModelForInvocation(ctx, hardTask, 'code-migrator');

    expect(dSmall.selectedModel).toBe('gpt-6.2-sol');
    expect(dMedium.selectedModel).toBe('gpt-6.2-sol');
    expect(dHard.selectedModel).toBe('gpt-6.2-sol');
    expect(dSmall.tier).toBe('normal');
    expect(dMedium.tier).toBe('heavy');
    expect(dHard.tier).toBe('critical');
    expect(selectEffortForInvocation(ctx, smallTask, 'code-migrator', dSmall.tier)).toBe('high');
    expect(selectEffortForInvocation(ctx, mediumTask, 'code-migrator', dMedium.tier)).toBe('xhigh');
    expect(selectEffortForInvocation(ctx, hardTask, 'code-migrator', dHard.tier)).toBe('max');

    // Per-task parity verification follows the same routing tiers.
    expect(selectEffortForInvocation(ctx, smallTask, 'parity-verifier', dSmall.tier)).toBe('high');
    expect(selectEffortForInvocation(ctx, mediumTask, 'parity-verifier', dMedium.tier)).toBe('xhigh');
    expect(selectEffortForInvocation(ctx, hardTask, 'parity-verifier', dHard.tier)).toBe('max');
    expect(selectEffortForInvocation(ctx, hardTask, 'code-migrator')).toBe('xhigh');
    expect(selectEffortForInvocation(ctx, smallTask, 'code-migrator', {
      routingTier: 'heavy', isFailureRecovery: true,
    })).toBe('xhigh');
    expect(selectEffortForInvocation(ctx, mediumTask, 'code-migrator', {
      routingTier: 'critical', isFailureRecovery: true,
    })).toBe('max');
    expect(selectEffortForInvocation(ctx, smallTask, 'parity-failure-resolver')).toBe('xhigh');
    expect(selectEffortForInvocation(ctx, undefined, 'final-parity-checker')).toBe('max');
    expect(getFailureRecoveryModel(ctx)).toBe('gpt-6.2-sol');
  });
});

describe('Rust showcase fixture invocation policy (libarchive, Slang, JTS)', () => {
  it.each([
    'libarchive-rust-project',
    'slang-rust-project',
    'jts-rust-project',
  ])('routes %s planning to gpt-6.2-astra/max and scales gpt-6.2-sol execution tiers', async (fixtureDir) => {
    const config = await loadConfig(join(
      import.meta.dirname, '..', '..', 'fixtures', fixtureDir, 'migration.config.json',
    ));
    const ctx = mockContext({ config });

    for (const agent of [
      'knowledge-builder', 'migration-planner', 'adjudicator',
      'interface-contract-designer', 'idiomatic-planner',
    ] as const) {
      const decision = selectModelForInvocation(ctx, undefined, agent);
      expect(decision.selectedModel).toBe('gpt-6.2-astra');
      expect(selectEffortForInvocation(ctx, undefined, agent, decision.tier)).toBe('max');
    }

    const simpleTask = mockTask({ complexity: 'simple', totalLines: 500, dependencies: ['t0'] });
    const criticalTask = mockTask({
      complexity: 'complex',
      totalLines: 2_900,
      sourceFiles: ['a', 'b', 'c', 'd', 'e'],
      targetFiles: ['a.rs', 'b.rs', 'c.rs', 'd.rs', 'e.rs'],
      dependencies: ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10'],
    });
    const dSimple = selectModelForInvocation(ctx, simpleTask, 'code-migrator');
    const dCritical = selectModelForInvocation(ctx, criticalTask, 'code-migrator');
    expect(dSimple.selectedModel).toBe('gpt-6.2-sol');
    expect(dSimple.tier).toBe('normal');
    expect(selectEffortForInvocation(ctx, simpleTask, 'code-migrator', dSimple.tier)).toBe('high');
    expect(dCritical.selectedModel).toBe('gpt-6.2-sol');
    expect(dCritical.tier).toBe('critical');
    expect(selectEffortForInvocation(ctx, criticalTask, 'code-migrator', dCritical.tier)).toBe('max');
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

describe('getPhaseTimeout', () => {
  it('should return runtime timeout when no phase-specific timeout', () => {
    const ctx = mockContext();
    expect(getPhaseTimeout(ctx, 3)).toBe(300_000);
  });

  it('should return phase-specific timeout when configured', () => {
    const ctx = mockContext({ agent: { runtime: 'copilot', timeout: 300_000, phaseTimeouts: { 5: 600_000 } } });
    expect(getPhaseTimeout(ctx, 5)).toBe(600_000);
    expect(getPhaseTimeout(ctx, 3)).toBe(300_000);
  });
});

describe('getQualityGateMode', () => {
  it('should return enforce for strict policy', () => {
    const ctx = mockContext({ pipeline: { migration: { qualityPolicy: 'strict' } } });
    expect(getQualityGateMode(ctx)).toBe('enforce');
  });

  it('should return advisory for advisory policy', () => {
    const ctx = mockContext({ pipeline: { migration: { qualityPolicy: 'advisory' } } });
    expect(getQualityGateMode(ctx)).toBe('advisory');
  });
});

describe('isGitAutomationEnabled', () => {
  it('should return false when git is not enabled', () => {
    const ctx = mockContext();
    expect(isGitAutomationEnabled(ctx)).toBe(false);
  });

  it('should return true when git.enabled is true', () => {
    const ctx = mockContext({ target: { git: { enabled: true } } });
    expect(isGitAutomationEnabled(ctx)).toBe(true);
  });
});

describe('getFailureRecoveryModel', () => {
  it('should return undefined when not configured', () => {
    const ctx = mockContext();
    expect(getFailureRecoveryModel(ctx)).toBeUndefined();
  });

  it('should return the configured model', () => {
    const ctx = mockContext({ agent: { model: 'claude-sonnet-5.5', failureRecovery: { model: 'claude-opus-5.5' } } });
    expect(getFailureRecoveryModel(ctx)).toBe('claude-opus-5.5');
  });
});

describe('getDefaultRoutingModel', () => {
  it('should use agent.model when routing is configured', () => {
    const ctx = mockContext({ agent: { model: 'gpt-6.2-sol', routing: { enabled: true } } });
    expect(getDefaultRoutingModel(ctx)).toBe('gpt-6.2-sol');
  });

  it('should fall back to agent.model', () => {
    const ctx = mockContext();
    expect(getDefaultRoutingModel(ctx)).toBe('claude-sonnet-5.5');
  });
});

// ─── Model Routing ───────────────────────────────────────────────────────────

describe('selectModelForInvocation', () => {
  it('should return normal when routing is disabled', () => {
    const ctx = mockContext();
    const result = selectModelForInvocation(ctx, undefined, 'code-migrator');
    expect(result.tier).toBe('normal');
    expect(result.reason).toBe('routing-disabled');
  });

  it('should score based on task complexity', () => {
    const routing = {
      enabled: true, critical: { model: 'critical' },
      heavy: { model: 'heavy' }, criticalThreshold: 60, heavyThreshold: 30,
      criticalTaskPatterns: [], criticalAgents: [],
      maxEscalatedTasks: 10, maxEscalationCostUsd: 100,
    };
    const ctx = mockContext({ agent: { model: 'base', routing } });
    const simple = mockTask({ complexity: 'simple', sourceFiles: ['a.py'], targetFiles: ['a.ts'], dependencies: [] });
    const complex = mockTask({ complexity: 'complex', sourceFiles: Array(10).fill('a.py'), targetFiles: Array(10).fill('a.ts'), dependencies: Array(10).fill('dep') });

    const simpleResult = selectModelForInvocation(ctx, simple, 'code-migrator');
    const complexResult = selectModelForInvocation(ctx, complex, 'code-migrator');

    expect(complexResult.score).toBeGreaterThan(simpleResult.score);
  });

  it('should route to critical for task matching criticalTaskPatterns', () => {
    const routing = {
      enabled: true, critical: { model: 'opus' },
      heavy: { model: 'heavy' }, criticalThreshold: 60, heavyThreshold: 30,
      criticalTaskPatterns: ['task-auth-*'], criticalAgents: [],
      maxEscalatedTasks: 10, maxEscalationCostUsd: 100,
    };
    const ctx = mockContext({ agent: { model: 'base', routing } });
    const task = mockTask({ id: 'task-auth-001' });
    const result = selectModelForInvocation(ctx, task, 'code-migrator');
    expect(result.tier).toBe('critical');
    expect(result.reason).toBe('critical-task-pattern');
  });

  it('should route to critical for agents in criticalAgents list', () => {
    const routing = {
      enabled: true, critical: { model: 'opus' },
      heavy: { model: 'heavy' }, criticalThreshold: 60, heavyThreshold: 30,
      criticalTaskPatterns: [], criticalAgents: ['adjudicator'],
      maxEscalatedTasks: 10, maxEscalationCostUsd: 100,
    };
    const ctx = mockContext({ agent: { model: 'base', routing } });
    const result = selectModelForInvocation(ctx, undefined, 'adjudicator');
    expect(result.tier).toBe('critical');
    expect(result.reason).toBe('critical-agent');
  });
});

describe('applyRoutingCaps', () => {
  it('should pass through normal tier decisions', () => {
    const ctx = mockContext();
    const decision = { tier: 'normal' as const, selectedModel: 'base', reason: 'score-normal', score: 10, escalated: false };
    expect(applyRoutingCaps(ctx, decision)).toBe(decision);
  });

  it('should cap when maxEscalatedTasks is exceeded', () => {
    const routing = {
      enabled: true, critical: { model: 'opus' },
      heavy: { model: 'heavy' }, criticalThreshold: 60, heavyThreshold: 30,
      criticalTaskPatterns: [], criticalAgents: [],
      maxEscalatedTasks: 1, maxEscalationCostUsd: 100,
    };
    const ctx = mockContext({ agent: { model: 'base', routing } });
    // Already have one routed task
    ctx.routingBudget.recordEscalation(0.01, 'task-existing');
    const decision = { tier: 'critical' as const, selectedModel: 'opus', reason: 'score-critical', score: 70, escalated: false };
    const result = applyRoutingCaps(ctx, decision, 'task-new');
    expect(result.tier).toBe('normal');
    expect(result.reason).toContain('capped-max-tasks');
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

  it('should use phase-specific timeout', () => {
    const ctx = mockContext({ agent: { runtime: 'copilot', timeout: 300_000, phaseTimeouts: { 4: 600_000 } } });
    const inv = buildInvocation(ctx, 'code-migrator', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 4);
    expect(inv.timeout).toBe(600_000);
  });

  it('should apply failureRecovery model for parity-failure-resolver', () => {
    const ctx = mockContext({ agent: { model: 'claude-sonnet-5.5', failureRecovery: { model: 'gpt-6.2-astra' } } });
    const inv = buildInvocation(ctx, 'parity-failure-resolver', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 4);
    expect(inv.modelOverride).toBe('gpt-6.2-astra');
  });

  it('should not set mcpConfig when kbServer is undefined', () => {
    const ctx = mockContext();
    const inv = buildInvocation(ctx, 'knowledge-builder', { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' }, 2);
    expect(inv.extensions?.mcpConfig).toBeUndefined();
  });

  it('resolves model and effort by task complexity, agent role, routing tier, and failure recovery by precedence', () => {
    const ctx = mockContext({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        model: 'gpt-6.2-sol',
        effort: 'medium',
        failureRecovery: { model: 'gpt-6.2-sol', effort: 'high' },
        byComplexity: {
          simple: { model: 'gpt-6-luna', effort: 'low' },
          moderate: { model: 'gpt-6.2-sol', effort: 'medium' },
          complex: { model: 'gpt-6.2-sol', effort: 'high' },
        },
        byAgent: {
          'test-writer': { effort: 'minimal' },
          'parity-verifier': { effort: 'medium' },
        },
        routing: {
          enabled: true,
          heavy: { model: 'gpt-6.2-sol', effort: 'high' },
          critical: { model: 'gpt-6.2-sol', effort: 'xhigh' },
          heavyThreshold: 40,
          criticalThreshold: 70,
          maxEscalatedTasks: 0,
          maxEscalationCostUsd: 0,
          escalateOnRetryAttempt: 2,
        },
      },
    });
    const baseTask = {
      id: 'task-simple',
      name: 'Simple',
      sourceFiles: ['a.c'],
      targetFiles: ['a.rs'],
      knowledgeBaseRef: 'kb/a',
      dependencies: [],
      complexity: 'simple' as const,
      description: 'simple',
      acceptanceCriteria: [],
      parityChecks: [],
    };
    const info = { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' };

    // Complexity simple -> byComplexity model (gpt-6-luna) + effortByComplexity (low)
    const simpleInv = buildInvocation(ctx, 'code-migrator', info, 4, 'task-simple', baseTask);
    expect(simpleInv.modelOverride).toBe('gpt-6-luna');
    expect(simpleInv.effortOverride).toBe('low');

    // Per-agent effort override beats complexity effort
    expect(buildInvocation(ctx, 'test-writer', info, 4, 'task-simple', baseTask).effortOverride).toBe('minimal');

    // Routing heavy tier (complex + many deps -> score >= 40) -> heavy model & heavyEffort
    const heavyTask = { ...baseTask, id: 'task-heavy', complexity: 'complex' as const, dependencies: ['d1', 'd2', 'd3', 'd4'] };
    const heavyInv = buildInvocation(ctx, 'code-migrator', info, 4, 'task-heavy', heavyTask);
    expect(heavyInv.modelOverride).toBe('gpt-6.2-sol');
    expect(heavyInv.effortOverride).toBe('high');

    // Failure recovery agent -> failureRecovery model & effort
    const recoveryInv = buildInvocation(ctx, 'parity-failure-resolver', info, 4, 'task-simple', baseTask);
    expect(recoveryInv.modelOverride).toBe('gpt-6.2-sol');
    expect(recoveryInv.effortOverride).toBe('high');
  });

  it('resolves context uniformly across failureRecovery, byAgent, routing tier, byComplexity, and default', () => {
    const ctx = mockContext({
      agent: {
        runtime: 'copilot',
        timeout: 300_000,
        model: 'gpt-6.2-sol',
        context: 'default_ctx',
        failureRecovery: { context: 'recovery_ctx' },
        byAgent: { 'test-writer': { context: null } },
        byComplexity: { simple: { context: 'simple_ctx' } },
        routing: {
          enabled: true,
          heavy: { model: 'gpt-6.2-sol', context: 'heavy_ctx' },
          critical: { model: 'gpt-6.2-sol', context: 'critical_ctx' },
          heavyThreshold: 40,
          criticalThreshold: 70,
          maxEscalatedTasks: 0,
          maxEscalationCostUsd: 0,
          escalateOnRetryAttempt: 2,
        },
      },
    });
    const info = { contextPath: '/tmp/ctx.json', outputPath: '/tmp/out' };
    const simpleTask = mockTask({ id: 't-simple', complexity: 'simple', sourceFiles: ['a.c'], targetFiles: ['a.rs'], dependencies: [] });
    const moderateTask = mockTask({ id: 't-mod', complexity: 'moderate', sourceFiles: ['a.c'], targetFiles: ['a.rs'], dependencies: [] });
    const heavyTask = mockTask({ id: 't-heavy', complexity: 'complex', dependencies: ['d1', 'd2', 'd3', 'd4'] });

    expect(buildInvocation(ctx, 'parity-failure-resolver', info, 4, 't-simple', simpleTask).contextOverride).toBe('recovery_ctx');
    expect(buildInvocation(ctx, 'test-writer', info, 4, 't-heavy', heavyTask).contextOverride).toBeNull();
    expect(buildInvocation(ctx, 'code-migrator', info, 4, 't-heavy', heavyTask).contextOverride).toBe('heavy_ctx');
    expect(buildInvocation(ctx, 'code-migrator', info, 4, 't-simple', simpleTask).contextOverride).toBe('simple_ctx');
    expect(buildInvocation(ctx, 'code-migrator', info, 4, 't-mod', moderateTask).contextOverride).toBe('default_ctx');
  });
});
